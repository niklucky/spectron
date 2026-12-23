import { domainWebhookActor, type WebhookActorType, type WebhookEmitter } from "./webhooks/emitter";
import { recordLinkChange, visibleLinkHistory } from "./link-history";
import { ISSUE_TITLE_MAX_LENGTH, ISSUE_DESCRIPTION_MAX_LENGTH, ISSUE_SNOOZE_MAX_DAYS, isOptionIcon, linkHistoryText, type IssueOptionKind } from "@spectron/shared";
import { enqueueExport, removedLinkHash } from "./integrations/export-events";
import { queueSentryStatus } from "./integrations/sentry-events";
import {
  historyChanges as changes,
  historyDisplayDate,
  normalizeHistoryChanges,
} from "./history-changes";
import { and, asc, desc, eq, gt, isNull, inArray, getTableColumns, lt, max, ne, or, sql } from "drizzle-orm";
import { schema, type Database } from "@spectron/db";
import {
  BOARD_RANK_STEP,
  boardRankBetween,
  compareBoardRank,
  filePreviewKind,
  formatWorklogDuration,
  issueTimestamp,
  validateIssueTiming,
} from "@spectron/shared";
import type {
  BoardPlace,
  IssueCover,
  IssueFields,
  IssueLink,
  IssueOptionInput,
  IssueOptionMoveInput,
  IssueOptionStyleInput,
  IssueSettings,
  IssueSnooze,
  IssueSummary,
} from "@spectron/shared";
import { findExternalIdentity } from "./external-identities";
import { validateFieldValues } from "./fields";
import { ProjectAccessError } from "./projects";
import { attachInTx } from "./files";
import { issueSprintIds, keepSprintResults, projectIssueSprints, projectSprintResults, projectSprints, setIssueSprints, validateSprintIds } from "./sprints";

const {
  project,
  projectMember,
  issue,
  issueState,
  issuePriority,
  issueType, tag, issueTag,
  issueHistory,
  issueHistorySourceDate,
  projectHistory,
  user,
} = schema;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type OptionalFields = { [K in keyof IssueFields]?: IssueFields[K] | undefined };
export class IssueInputError extends Error {}
export class IssueConflictError extends Error {}

const optionTables = { state: issueState, priority: issuePriority, type: issueType, tag } as const;
const optionTable = (kind: IssueOptionKind) => optionTables[kind];
const maxPosition = 2147483647;
type OptionTable = (typeof optionTables)[IssueOptionKind];
/**
 * The one order for options everywhere: position, then name, then id. Moves
 * and renumbering use it too, so they never reshuffle tied rows (such as
 * imports that share a position) that the user did not touch.
 */
export const optionOrder = (table: OptionTable) => [asc(table.position), asc(table.name), asc(table.id)] as const;

/**
 * Position after the last live option of `kind`. Call it under the project
 * lock. Deleted options do not count; when the integer range runs out, the
 * live options are renumbered from 0 first.
 */
export async function nextOptionPosition(tx: Tx, projectId: string, kind: IssueOptionKind) {
  const table = optionTable(kind);
  const live = and(eq(table.projectId, projectId), isNull(table.deletedAt));
  const [last] = await tx.select({ position: max(table.position) }).from(table).where(live);
  if (last?.position == null) return 0;
  if (last.position < maxPosition) return last.position + 1;
  const rows = await tx.select({ id: table.id }).from(table).where(live).orderBy(...optionOrder(table));
  for (const [position, row] of rows.entries())
    await tx.update(table).set({ position }).where(eq(table.id, row.id));
  return rows.length;
}

export async function issueTagIds(tx: Tx | Database, issueId: string): Promise<string[]> {
  return (await tx.select({ id: issueTag.tagId }).from(issueTag).where(eq(issueTag.issueId, issueId))).map(t => t.id).sort();
}
export async function setIssueTags(tx: Tx, projectId: string, issueId: string, ids: string[]) {
  await tx.delete(issueTag).where(eq(issueTag.issueId, issueId));
  if (ids.length) await tx.insert(issueTag).values([...new Set(ids)].map(tagId => ({ projectId, issueId, tagId })));
}
export async function seedIssueSettings(tx: Tx, projectId: string) {
  await tx.insert(issueState).values(
    [
      { name: "Todo", trigger: "opened" as const, isDefault: true },
      { name: "In progress", trigger: "in_progress" as const },
      { name: "Blocked", trigger: "blocked" as const },
      { name: "Cancelled", trigger: "cancelled" as const },
      { name: "Done", trigger: "finished" as const },
    ].map((s, position) => ({ ...s, projectId, position })),
  );
  await tx.insert(issueType).values(["Story", "Epic", "Bug", "Task"].map((name, position) => ({ projectId, name, position })));
  await tx.insert(issuePriority).values(
    ["Urgent", "High", "Normal", "Low"].map((name, position) => ({
      projectId,
      name,
      position,
    })),
  );
}
/**
 * Every issue's links in the project, as seen from each end. The other end can
 * be in another project: links into projects the user isn't a member of are
 * left out entirely, so nothing about that project shows, not even whether its
 * issue is deleted. Jira links stay within one project.
 */
async function projectLinks(tx: Tx, userId: string, projectId: string): Promise<Map<string, IssueLink[]>> {
  const { issueLink } = schema;
  const rows = await tx
    .select({ link: issueLink })
    .from(issueLink)
    .where(or(eq(issueLink.projectId, projectId), eq(issueLink.targetProjectId, projectId)))
    .orderBy(asc(issueLink.createdAt), asc(issueLink.id));
  const ends = [...new Set(rows.flatMap(({ link }) => [link.issueId, link.targetIssueId].filter((id): id is string => !!id)))];
  const others = new Map((ends.length ? await tx
    .select({
      id: issue.id, projectId: issue.projectId, number: issue.number, title: issue.title,
      deletedAt: issue.deletedAt, projectKey: project.key,
      stateName: issueState.name, trigger: issueState.trigger, color: issueState.color,
    })
    .from(issue)
    .innerJoin(project, eq(project.id, issue.projectId))
    .leftJoin(issueState, and(eq(issueState.projectId, issue.projectId), eq(issueState.id, issue.stateId)))
    .where(inArray(issue.id, ends)) : []).map(row => [row.id, row]));
  const memberOf = new Set((await tx.select({ projectId: projectMember.projectId }).from(projectMember)
    .where(eq(projectMember.userId, userId))).map(row => row.projectId));
  const byIssue = new Map<string, IssueLink[]>();
  const add = (issueId: string, link: IssueLink) => byIssue.set(issueId, [...(byIssue.get(issueId) ?? []), link]);
  // `issueId` is seen from `fromId`, an issue of this project.
  const local = (id: string, fromId: string, otherId: string, label: string | null, fromJira: boolean) => {
    const other = others.get(otherId);
    if (!other || (other.projectId !== projectId && !memberOf.has(other.projectId)) || other.deletedAt) return;
    const state = other.stateName ? { name: other.stateName, trigger: other.trigger!, color: other.color } : null;
    const linked = { projectId: other.projectId, key: `${other.projectKey}-${other.number}`, title: other.title, state };
    add(fromId, { id, issueId: other.id, issue: linked, external: null, label, fromJira });
  };
  for (const { link } of rows) {
    const fromJira = link.source === "jira";
    if (link.projectId === projectId) {
      const target = link.externalTarget;
      if (target)
        add(link.issueId, { id: link.id, issueId: null, issue: null, external: { key: target.key, title: target.title, status: target.status, done: target.done }, label: link.label, fromJira });
      else local(link.id, link.issueId, link.targetIssueId!, link.label, fromJira);
    }
    if (link.targetIssueId && link.targetProjectId === projectId)
      local(link.id, link.targetIssueId, link.issueId, link.targetLabel, fromJira);
  }
  // Jira links group by their wording; local links follow in the order they were made.
  for (const list of byIssue.values())
    list.sort((a, b) => Number(!a.fromJira) - Number(!b.fromJira) || (a.label ?? "").localeCompare(b.label ?? ""));
  return byIssue;
}
/**
 * Changing a link needs write access to the issue's project and read access to
 * the other end's. Projects lock in id order so links made from both sides at
 * once can't deadlock. Both projects must be active: a link shows on both ends.
 * The caller's own project is checked first, so its errors never depend on the other end.
 */
async function linkAccess(tx: Tx, userId: string, projectId: string, otherProjectId: string, missing: string) {
  if (otherProjectId === projectId) return issueAccess(tx, userId, projectId, true);
  // Check membership before taking any lock, so a rejected request never waits
  // on (and so can't time) writes in a project the caller can't read.
  // The caller's own project is checked in full first, as issueAccess would.
  for (const id of [projectId, otherProjectId]) {
    const [row] = await tx.select({ state: project.state }).from(project)
      .innerJoin(projectMember, and(eq(projectMember.projectId, project.id), eq(projectMember.userId, userId)))
      .where(eq(project.id, id));
    if (!row) throw new ProjectAccessError(id === projectId ? "Project not found or not editable." : missing);
    if (id === projectId && row.state !== "active") throw new IssueInputError("Archived projects are read-only.");
  }
  for (const id of [projectId, otherProjectId].sort())
    await tx.select({ id: project.id }).from(project).where(eq(project.id, id)).for(id === projectId ? "update" : "share");
  const own = await issueAccess(tx, userId, projectId, true);
  // The other project's issues read as missing to non-members.
  const other = await issueAccess(tx, userId, otherProjectId).catch((error: unknown) => {
    throw error instanceof ProjectAccessError ? new ProjectAccessError(missing) : error;
  });
  if (other.state !== "active") throw new IssueInputError("Archived projects are read-only.");
  return own;
}
const summary = (
  row: typeof issue.$inferSelect,
  prefix: string,
): IssueSummary => ({
  ...row,
  startAt: issueTimestamp(row.startAt),
  finishAt: issueTimestamp(row.finishAt),
  resolvedAt: row.resolvedAt?.toISOString() ?? null,
  authorId: row.authorId ?? row.externalAuthorId!,
  assigneeId: row.assigneeId ?? row.externalAssigneeId,
  key: `${prefix}-${row.number}`,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  deletedAt: row.deletedAt?.toISOString() ?? null,
});
export async function issueAccess(
  tx: Tx,
  userId: string,
  projectId: string,
  write = false,
  owner = false,
) {
  // All project writes share this lock: allocation, parenting, config and archive.
  const [p] = await tx
    .select()
    .from(project)
    .where(eq(project.id, projectId))
    .for(write ? "update" : "share");
  const [member] = await tx
    .select()
    .from(projectMember)
    .where(
      and(
        eq(projectMember.projectId, projectId),
        eq(projectMember.userId, userId),
      ),
    )
    .for("share");
  if (!p || !member || (owner && member.role !== "owner"))
    throw new ProjectAccessError("Project not found or not editable.");
  if (write && p.state !== "active")
    throw new IssueInputError("Archived projects are read-only.");
  return p;
}
async function validate(
  tx: Tx,
  projectId: string,
  input: OptionalFields,
  current?: typeof issue.$inferSelect,
) {
  try {
    validateIssueTiming({
      ...current,
      ...Object.fromEntries(
        Object.entries(input).filter(([, v]) => v !== undefined),
      ),
    });
  } catch (e) {
    throw new IssueInputError((e as Error).message);
  }
  if (input.issueTypeId && input.issueTypeId !== current?.issueTypeId) {
    const [type] = await tx.select().from(issueType).where(and(eq(issueType.id, input.issueTypeId), eq(issueType.projectId, projectId), isNull(issueType.deletedAt)));
    if (!type) throw new IssueInputError("Choose an active issue type from this project.");
  }
  if (input.tagIds !== undefined) {
    if (input.tagIds.length > 100 || new Set(input.tagIds).size !== input.tagIds.length) throw new IssueInputError("Choose up to 100 distinct tags.");
    const available = input.tagIds.length ? await tx.select().from(tag).where(and(eq(tag.projectId, projectId), inArray(tag.id, input.tagIds), isNull(tag.deletedAt))) : [];
    const existingTags = current ? await issueTagIds(tx, current.id) : [];
    if (input.tagIds.some(id => !available.some(t => t.id === id) && !existingTags.includes(id))) throw new IssueInputError("Choose tags from this project.");
  }
  if (input.sprintIds !== undefined) await validateSprintIds(tx, projectId, input.sprintIds);
  if (input.fieldValues !== undefined)
    await validateFieldValues(tx, projectId, input.fieldValues);
  if (
    input.title !== undefined &&
    (!input.title.trim() || input.title.length > ISSUE_TITLE_MAX_LENGTH)
  )
    throw new IssueInputError(`Enter a title of up to ${ISSUE_TITLE_MAX_LENGTH} characters.`);
  if (input.description !== undefined && input.description.length > ISSUE_DESCRIPTION_MAX_LENGTH)
    throw new IssueInputError(`Description must be at most ${ISSUE_DESCRIPTION_MAX_LENGTH.toLocaleString("en-US")} characters.`);
  if (input.stateId !== undefined && input.stateId !== current?.stateId) {
    const [state] = await tx
      .select()
      .from(issueState)
      .where(
        and(
          eq(issueState.id, input.stateId),
          eq(issueState.projectId, projectId),
          isNull(issueState.deletedAt),
        ),
      );
    if (!state)
      throw new IssueInputError("Choose an active state from this project.");
  }
  if (input.priorityId && input.priorityId !== current?.priorityId) {
    const [priority] = await tx
      .select()
      .from(issuePriority)
      .where(
        and(
          eq(issuePriority.id, input.priorityId),
          eq(issuePriority.projectId, projectId),
          isNull(issuePriority.deletedAt),
        ),
      );
    if (!priority)
      throw new IssueInputError("Choose an active priority from this project.");
  }
  if (input.assigneeId && input.assigneeId !== current?.assigneeId) {
    const [member] = await tx
      .select()
      .from(projectMember)
      .where(
        and(
          eq(projectMember.projectId, projectId),
          eq(projectMember.userId, input.assigneeId),
        ),
      )
      .for("share");
    if (
      !member &&
      !(await findExternalIdentity(tx, projectId, input.assigneeId))
    )
      throw new IssueInputError("Assignee must belong to this project.");
  }
  if (input.parentId && input.parentId !== current?.parentId) {
    let parentId: string | null = input.parentId;
    const seen = new Set<string>(current ? [current.id] : []);
    while (parentId) {
      if (seen.has(parentId))
        throw new IssueInputError("An issue cannot be its own ancestor.");
      seen.add(parentId);
      const [parent] = await tx
        .select()
        .from(issue)
        .where(
          and(
            eq(issue.id, parentId),
            eq(issue.projectId, projectId),
            isNull(issue.deletedAt),
          ),
        );
      if (!parent)
        throw new IssueInputError(
          "Choose a non-deleted parent from this project.",
        );
      parentId = parent.parentId;
    }
  }
}
function activityPreview(entry: typeof issueHistory.$inferSelect): string {
  if (entry.entityType === "link") {
    const text = linkHistoryText(entry);
    return (text[0]!.toUpperCase() + text.slice(1)).slice(0, 240);
  }
  if (entry.action === "deleted")
    return `${entry.entityType === "issue" ? "Issue" : entry.entityType === "comment" ? "Comment" : entry.entityType === "worklog" ? "Worklog" : "Attachment"} deleted`;
  const changes = normalizeHistoryChanges(entry.changes);
  const body = changes.body?.after;
  if (Array.isArray(body)) {
    const text = body
      .map((node) =>
        node && typeof node === "object" && !Array.isArray(node)
          ? String(node.text ?? (node.label ? `@${node.label}` : ""))
          : "",
      )
      .join("");
    if (text.trim()) return text.replace(/\s+/g, " ").slice(0, 240);
  }
  const attachment = changes.attachment?.after;
  const files = changes.files?.after;
  const file = attachment ?? (Array.isArray(files) ? files[0] : null);
  if (
    file &&
    typeof file === "object" &&
    !Array.isArray(file) &&
    typeof file.filename === "string"
  ) {
    const kind = /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(file.filename)
      ? "Image"
      : /\.(mp4|mov|webm|mkv)$/i.test(file.filename)
        ? "Video"
        : "File";
    return `${kind}: ${file.filename}`.slice(0, 240);
  }
  if (entry.entityType === "worklog") {
    const seconds = changes.durationSeconds?.after;
    if (typeof seconds === "number")
      return `${entry.action === "created" ? "logged" : "updated work to"} ${formatWorklogDuration(seconds)}`;
    return entry.action === "created" ? "Logged work" : "Updated worklog";
  }
  if (entry.entityType === "issue" && entry.action === "created")
    return "Created issue";
  if (entry.action === "restored") return "Restored issue";
  const labels: Record<string, string> = {
    title: "title",
    description: "description",
    stateId: "state",
    priorityId: "priority",
    issueTypeId: "issue type",
    tagIds: "tags",
    sprintIds: "sprints",
    assigneeId: "assignee",
    parentId: "parent",
    estimateTime: "estimate",
    startAt: "start date",
    finishAt: "finish date",
  };
  const fields = Object.keys(changes).map(
    (key) =>
      labels[key] ?? (key.startsWith("fieldValues.") ? "custom field" : key),
  );
  return (
    fields.length
      ? `Updated ${[...new Set(fields)].join(", ")}`
      : `Updated ${entry.entityType}`
  ).slice(0, 240);
}

export function createIssueService(db: Database, webhooks?: WebhookEmitter) {
  return {
    async list(userId: string, projectId: string): Promise<IssueSummary[]> {
      return db.transaction(async (tx) => {
        const p = await issueAccess(tx, userId, projectId);
        const { issueReadReceipt, issueSnooze, issueComment, commentMention } = schema;
        const rows = await tx
          .select({
            ...getTableColumns(issue),
            seenThrough: issueReadReceipt.seenThrough,
            snoozeUntil: issueSnooze.until,
            snoozedAt: issueSnooze.snoozedAt,
          })
          .from(issue)
          .leftJoin(issueReadReceipt, and(eq(issueReadReceipt.issueId, issue.id), eq(issueReadReceipt.userId, userId)))
          .leftJoin(issueSnooze, and(eq(issueSnooze.issueId, issue.id), eq(issueSnooze.userId, userId)))
          .where(eq(issue.projectId, projectId))
          .orderBy(desc(issue.updatedAt), desc(issue.number));
        const mentions = await tx
          .selectDistinctOn([issueComment.issueId], { issueId: issueComment.issueId, at: commentMention.updatedAt })
          .from(commentMention)
          .innerJoin(issueComment, eq(issueComment.id, commentMention.commentId))
          .where(and(
            eq(issueComment.projectId, projectId),
            eq(commentMention.userId, userId),
            isNull(commentMention.deletedAt),
            isNull(issueComment.deletedAt),
            sql`${issueComment.authorId} IS DISTINCT FROM ${userId}`,
          ))
          .orderBy(issueComment.issueId, desc(commentMention.updatedAt));
        const mentionedAt = new Map(mentions.map(m => [m.issueId, m.at.toISOString()]));
        const external = await tx
          .select()
          .from(schema.externalIdentity)
          .where(eq(schema.externalIdentity.projectId, projectId));
        const userIds = [
          ...new Set(
            [...rows.flatMap((row) => [row.authorId, row.assigneeId]), ...external.map(person => person.localUserId)]
              .filter((id): id is string => !!id),
          ),
        ];
        const people = userIds.length
          ? await tx
              .select({ id: user.id, name: user.name, image: user.image })
              .from(user)
              .where(inArray(user.id, userIds))
          : [];
        const identities = new Map<
          string,
          { name: string; image: string | null }
        >([
          ...people.map(
            (person) =>
              [person.id, { name: person.name, image: person.image }] as const,
          ),
          ...external.map(
            (person) =>
              [
                person.id,
                { name: people.find(user => user.id === person.localUserId)?.name ?? person.displayName, image: people.find(user => user.id === person.localUserId)?.image ?? person.avatarUrl },
              ] as const,
          ),
        ]);
        const latest = await tx
          .selectDistinctOn([issueHistory.issueId], {
            entry: issueHistory,
            createdAt: historyDisplayDate,
            actorName: user.name,
            actorImage: user.image,
          })
          .from(issueHistory)
          .leftJoin(issueHistorySourceDate, eq(issueHistorySourceDate.historyId, issueHistory.id))
          .innerJoin(issue, eq(issue.id, issueHistory.issueId))
          .innerJoin(user, eq(user.id, issueHistory.actorUserId))
          .where(and(eq(issue.projectId, projectId), visibleLinkHistory(userId, projectId)))
          .orderBy(
            issueHistory.issueId,
            desc(historyDisplayDate),
            desc(issueHistory.id),
          );
        const activity = new Map(
          latest.map(({ entry, createdAt, actorName, actorImage }) => {
            // Imported issues are created by the sync on behalf of the remote
            // author: credit the author, not the importing user.
            const row =
              entry.entityType === "issue" && entry.action === "created"
                ? rows.find((r) => r.id === entry.issueId)
                : undefined;
            const author = row
              ? identities.get(row.authorId ?? row.externalAuthorId ?? "")
              : undefined;
            return [
              entry.issueId,
              {
                actorName: author?.name ?? actorName,
                actorImage: author?.image ?? actorImage,
                preview: activityPreview(entry),
                createdAt: createdAt.toISOString(),
              },
            ];
          }),
        );
        const handoff = schema.localHandoff;
        const latestHandoffs = await tx
          .selectDistinctOn([handoff.issueId], {
            issueId: handoff.issueId,
            agentName: handoff.agentName,
            actorName: user.name,
            actorImage: user.image,
            createdAt: handoff.createdAt,
          })
          .from(handoff)
          .innerJoin(user, eq(user.id, handoff.ownerId))
          .where(eq(handoff.projectId, projectId))
          .orderBy(handoff.issueId, desc(handoff.createdAt), desc(handoff.id));
        for (const row of latestHandoffs) {
          const createdAt = row.createdAt.toISOString();
          const previous = activity.get(row.issueId);
          if (!previous || createdAt > previous.createdAt) {
            activity.set(row.issueId, {
              actorName: row.actorName,
              actorImage: row.actorImage,
              preview: `Passing work to ${row.agentName}`,
              createdAt,
            });
          }
        }
        const links = await tx.select().from(issueTag).where(eq(issueTag.projectId, projectId));
        const sprintsByIssue = await projectIssueSprints(tx, projectId);
        const resultsByIssue = await projectSprintResults(tx, projectId);
        const trackerLinks = await tx
          .select({ localId: schema.integrationEntity.localId, key: schema.integrationEntity.externalKey })
          .from(schema.integrationEntity)
          .innerJoin(schema.projectIntegration, eq(schema.projectIntegration.id, schema.integrationEntity.integrationId))
          .where(and(eq(schema.projectIntegration.projectId, projectId), eq(schema.integrationEntity.entityType, "issue")));
        const trackerKeys = new Map(trackerLinks.map(link => [link.localId, link.key]));
        const issueLinks = await projectLinks(tx, userId, projectId);
        const { issueAttachment, projectFile, storedFile } = schema;
        const attached = await tx
          .select({
            issueId: issueAttachment.issueId,
            projectFileId: issueAttachment.projectFileId,
            filename: storedFile.filename,
            contentType: storedFile.contentType,
          })
          .from(issueAttachment)
          .innerJoin(projectFile, eq(projectFile.id, issueAttachment.projectFileId))
          .innerJoin(storedFile, eq(storedFile.id, projectFile.fileId))
          .where(and(
            eq(issueAttachment.projectId, projectId),
            isNull(issueAttachment.deletedAt),
            isNull(projectFile.deletedAt),
            isNull(storedFile.deletedAt),
            eq(storedFile.status, "ready"),
          ))
          .orderBy(asc(issueAttachment.position), asc(issueAttachment.id));
        // Files posted with comments are the issue's files too, as in its Files panel.
        const { commentAttachment } = schema;
        const commented = await tx
          .select({
            issueId: issueComment.issueId,
            projectFileId: commentAttachment.projectFileId,
            filename: storedFile.filename,
            contentType: storedFile.contentType,
          })
          .from(commentAttachment)
          .innerJoin(issueComment, eq(issueComment.id, commentAttachment.commentId))
          .innerJoin(projectFile, eq(projectFile.id, commentAttachment.projectFileId))
          .innerJoin(storedFile, eq(storedFile.id, projectFile.fileId))
          .where(and(
            eq(commentAttachment.projectId, projectId),
            isNull(commentAttachment.deletedAt),
            isNull(projectFile.deletedAt),
            isNull(storedFile.deletedAt),
            eq(storedFile.status, "ready"),
          ))
          .orderBy(asc(commentAttachment.createdAt), asc(commentAttachment.position), asc(commentAttachment.id));
        const attachmentCounts = new Map<string, number>();
        const covers = new Map<string, IssueCover>();
        const counted = new Set<string>();
        // The issue's own attachments come first, so they win the cover.
        for (const file of [...attached, ...commented]) {
          const key = `${file.issueId}:${file.projectFileId}`;
          if (counted.has(key)) continue;
          counted.add(key);
          attachmentCounts.set(file.issueId, (attachmentCounts.get(file.issueId) ?? 0) + 1);
          if (!covers.has(file.issueId) && filePreviewKind(file.contentType) === "image")
            covers.set(file.issueId, { projectFileId: file.projectFileId, filename: file.filename });
        }
        return rows.map(({ seenThrough, snoozeUntil, snoozedAt, ...row }) => {
          const lastActivity = activity.get(row.id) ?? null;
          const mention = mentionedAt.get(row.id) ?? null;
          let activityAt = row.updatedAt.toISOString();
          if (lastActivity && lastActivity.createdAt > activityAt) activityAt = lastActivity.createdAt;
          if (mention && mention > activityAt) activityAt = mention;
          return {
            tagIds: links.filter(link => link.issueId === row.id).map(link => link.tagId).sort(),
            sprintIds: sprintsByIssue.get(row.id) ?? [],
            sprintResults: resultsByIssue.get(row.id) ?? {},
            links: issueLinks.get(row.id) ?? [],
            ...summary(row, p.key),
            authorId: row.authorId ?? external.find(person => person.id === row.externalAuthorId)?.localUserId ?? row.externalAuthorId!,
            trackerKey: trackerKeys.get(row.id) ?? null,
            cover: covers.get(row.id) ?? null,
            attachmentCount: attachmentCounts.get(row.id) ?? 0,
            lastActivity,
            readState: { activityAt, seenThrough: seenThrough?.toISOString() ?? null, mentionedAt: mention },
            snooze: snoozedAt ? { until: snoozeUntil?.toISOString() ?? null, snoozedAt: snoozedAt.toISOString() } : null,
            author:
              identities.get(row.authorId ?? row.externalAuthorId ?? "") ?? null,
            assignee:
              identities.get(row.assigneeId ?? row.externalAssigneeId ?? "") ??
              null,
          };
        });
      });
    },
    async markRead(userId: string, projectId: string, id: string, seenThrough: string) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId);
        const [row] = await tx.select({ id: issue.id }).from(issue)
          .where(and(eq(issue.id, id), eq(issue.projectId, projectId)));
        if (!row) throw new ProjectAccessError("Issue not found.");
        const receipt = schema.issueReadReceipt;
        const [saved] = await tx.insert(receipt).values({ issueId: id, userId, seenThrough: new Date(seenThrough) })
          .onConflictDoUpdate({
            target: [receipt.userId, receipt.issueId],
            set: { seenThrough: sql`greatest(${receipt.seenThrough}, excluded.seen_through)` },
          })
          .returning({ seenThrough: receipt.seenThrough });
        return saved!.seenThrough.toISOString();
      });
    },
    /** Hides the issue from the user's Flow until `until`, or until it changes when `until` is null. */
    async snooze(userId: string, projectId: string, id: string, until: string | null): Promise<IssueSnooze> {
      if (until !== null) {
        const time = Date.parse(until);
        if (!Number.isFinite(time) || time <= Date.now()) throw new IssueInputError("Choose a time in the future.");
        if (time > Date.now() + ISSUE_SNOOZE_MAX_DAYS * 86_400_000) throw new IssueInputError("Snooze for at most a year.");
      }
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId);
        const [row] = await tx.select({ id: issue.id }).from(issue)
          .where(and(eq(issue.id, id), eq(issue.projectId, projectId)));
        if (!row) throw new ProjectAccessError("Issue not found.");
        const snooze = schema.issueSnooze;
        const value = { until: until === null ? null : new Date(until), snoozedAt: sql`now()` };
        const [saved] = await tx.insert(snooze).values({ issueId: id, userId, ...value })
          .onConflictDoUpdate({ target: [snooze.userId, snooze.issueId], set: value })
          .returning();
        return { until: saved!.until?.toISOString() ?? null, snoozedAt: saved!.snoozedAt.toISOString() };
      });
    },
    /**
     * Links an issue of the project to another issue, in this project or any
     * other the user can read. Links have no type: they read as "Related" from both sides.
     */
    async link(userId: string, projectId: string, id: string, targetId: string): Promise<IssueLink> {
      if (id === targetId) throw new IssueInputError("An issue can't link to itself.");
      return db.transaction(async (tx) => {
        const [located] = await tx.select({ projectId: issue.projectId }).from(issue).where(eq(issue.id, targetId));
        // A target the user can't read reads as missing, like any other issue.
        const targetProjectId = located?.projectId ?? projectId;
        await linkAccess(tx, userId, projectId, targetProjectId, "Issue not found.");
        const found = await tx.select({ id: issue.id, deletedAt: issue.deletedAt }).from(issue).where(or(
          and(eq(issue.projectId, projectId), eq(issue.id, id)),
          and(eq(issue.projectId, targetProjectId), eq(issue.id, targetId)),
        ));
        if (found.length !== 2) throw new ProjectAccessError("Issue not found.");
        if (found.some(row => row.deletedAt)) throw new IssueInputError("Restore the issue before linking it.");
        const { issueLink } = schema;
        // Jira links to the same issue can coexist: they come and go with Jira.
        const [existing] = await tx.select({ id: issueLink.id }).from(issueLink).where(and(
          eq(issueLink.source, "spectron"),
          sql`least(${issueLink.issueId}, ${issueLink.targetIssueId}) = least(${id}::text, ${targetId}::text)`,
          sql`greatest(${issueLink.issueId}, ${issueLink.targetIssueId}) = greatest(${id}::text, ${targetId}::text)`,
        ));
        if (existing) throw new IssueInputError("These issues are already linked.");
        const [row] = await tx.insert(issueLink)
          .values({ projectId, issueId: id, targetProjectId, targetIssueId: targetId, createdBy: userId })
          .returning();
        await recordLinkChange(tx, userId, row!.id, null, row!);
        // Sent once both issues are in this project's Jira; otherwise it stays in Spectron.
        if (targetProjectId === projectId) await enqueueExport(tx, projectId, id, row!.id, "link.create");
        const linked = (await projectLinks(tx, userId, projectId)).get(id)?.find(link => link.id === row!.id);
        return linked ?? { id: row!.id, issueId: targetId, issue: null, external: null, label: null, fromJira: false };
      });
    },
    /**
     * Removes a Spectron link seen from an issue of the project, and through
     * export its Jira copy. Its other end can be in another project the user
     * can read. Links imported from Jira change only in Jira.
     */
    async unlink(userId: string, projectId: string, linkId: string) {
      return db.transaction(async (tx) => {
        const { issueLink, integrationRecord } = schema;
        const [located] = await tx.select({ projectId: issueLink.projectId, targetProjectId: issueLink.targetProjectId }).from(issueLink)
          .where(and(eq(issueLink.id, linkId), or(eq(issueLink.projectId, projectId), eq(issueLink.targetProjectId, projectId))));
        const otherProjectId = located?.projectId === projectId ? located.targetProjectId ?? projectId : located?.projectId ?? projectId;
        await linkAccess(tx, userId, projectId, otherProjectId, "Link not found.");
        const [row] = await tx.select({ link: issueLink, record: integrationRecord.id }).from(issueLink)
          .leftJoin(integrationRecord, and(eq(integrationRecord.kind, "link"), eq(integrationRecord.localId, issueLink.id)))
          .where(and(eq(issueLink.id, linkId), or(eq(issueLink.projectId, projectId), eq(issueLink.targetProjectId, projectId))));
        if (!row) throw new ProjectAccessError("Link not found.");
        const ends = await tx.select({ deletedAt: issue.deletedAt }).from(issue)
          .innerJoin(issueLink, and(eq(issueLink.id, linkId), or(eq(issueLink.issueId, issue.id), eq(issueLink.targetIssueId, issue.id))));
        if (ends.some(end => end.deletedAt)) throw new IssueInputError("Restore the issue before changing its links.");
        if (row.link.source === "jira") throw new IssueInputError("This link comes from Jira. Remove it in Jira, then re-import.");
        if (row.record) {
          // Sent to Jira: export deletes it there, and its record keeps imports from bringing it back.
          if (!(await enqueueExport(tx, row.link.projectId, row.link.issueId, linkId, "link.delete")).includes("jira"))
            throw new IssueInputError("This link is also in Jira. Turn on link deletion in Jira export, or remove it in Jira.");
          await tx.update(integrationRecord).set({ localHash: removedLinkHash }).where(eq(integrationRecord.id, row.record));
        }
        // The project lock already serializes unlinks; don't record a removal that didn't happen.
        const [deleted] = await tx.delete(issueLink).where(eq(issueLink.id, linkId)).returning({ id: issueLink.id });
        if (!deleted) throw new ProjectAccessError("Link not found.");
        await recordLinkChange(tx, userId, linkId, row.link, null);
      });
    },
    async unsnooze(userId: string, projectId: string, id: string) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId);
        const snooze = schema.issueSnooze;
        await tx.delete(snooze).where(and(
          eq(snooze.issueId, id),
          eq(snooze.userId, userId),
          sql`exists (select 1 from ${issue} where ${issue.id} = ${id} and ${issue.projectId} = ${projectId})`,
        ));
      });
    },
    async settings(userId: string, projectId: string): Promise<IssueSettings> {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId);
        const states = await tx
          .select()
          .from(issueState)
          .where(eq(issueState.projectId, projectId))
          .orderBy(...optionOrder(issueState));
        const priorities = await tx
          .select()
          .from(issuePriority)
          .where(eq(issuePriority.projectId, projectId))
          .orderBy(...optionOrder(issuePriority));
        const fields = await tx
          .select()
          .from(schema.projectField)
          .where(
            and(
              eq(schema.projectField.projectId, projectId),
              isNull(schema.projectField.deletedAt),
            ),
          )
          .orderBy(asc(schema.projectField.createdAt));
        const [integration] = await tx
          .select({ id: schema.jiraIntegration.id, baseUrl: schema.jiraIntegration.baseUrl, enabled: schema.jiraIntegration.enabled })
          .from(schema.jiraIntegration)
          .where(eq(schema.jiraIntegration.projectId, projectId));
        // Switched off counts as not connected: issues offer no push to Tracker.
        const [tracker] = await tx.select({ id: schema.projectIntegration.id })
          .from(schema.projectIntegration).where(and(eq(schema.projectIntegration.projectId, projectId), eq(schema.projectIntegration.enabled, true)));
        return {
          issueTypes: (await tx.select().from(issueType).where(eq(issueType.projectId, projectId)).orderBy(...optionOrder(issueType))).map(t => ({ ...t, deletedAt: t.deletedAt?.toISOString() ?? null })),
          tags: (await tx.select().from(tag).where(eq(tag.projectId, projectId)).orderBy(...optionOrder(tag))).map(t => ({ ...t, deletedAt: t.deletedAt?.toISOString() ?? null })),
          sprints: await projectSprints(tx, projectId),
          // Switched off counts as not connected: issues offer no push. Links to Jira stay.
          jiraConnected: !!integration?.enabled,
          trackerConnected: !!tracker,
          jiraBaseUrl: integration?.baseUrl ?? null,
          externalIdentities: await tx
            .select({
              id: schema.externalIdentity.id,
              source: sql<"jira" | "tracker" | "sentry">`CASE WHEN ${schema.externalIdentity.integrationId} IS NOT NULL THEN 'jira' WHEN ${schema.externalIdentity.trackerIntegrationId} IS NOT NULL THEN 'tracker' ELSE 'sentry' END`,
              externalId: schema.externalIdentity.externalId,
              displayName: schema.externalIdentity.displayName,
              localUserId: schema.externalIdentity.localUserId,
            })
            .from(schema.externalIdentity)
            .where(eq(schema.externalIdentity.projectId, projectId)),
          fields: fields.map(({ id, name, type, externalId }) => ({
            id,
            name,
            type,
            externalId,
          })),
          states: states.map((s) => ({
            ...s,
            deletedAt: s.deletedAt?.toISOString() ?? null,
          })),
          priorities: priorities.map((s) => ({
            ...s,
            deletedAt: s.deletedAt?.toISOString() ?? null,
          })),
        };
      });
    },
    async create(
      userId: string,
      input: {
        projectId: string;
        title: string;
        projectFileIds?: string[] | undefined;
        useDefaultIssueType?: boolean | undefined;
      } & Omit<OptionalFields, "title">,
      actorType: WebhookActorType = "user",
    ) {
      return db.transaction(async (tx) => {
        const p = await issueAccess(tx, userId, input.projectId, true);
        const [defaultState] = await tx
          .select()
          .from(issueState)
          .where(
            and(
              eq(issueState.projectId, p.id),
              eq(issueState.isDefault, true),
              isNull(issueState.deletedAt),
            ),
          );
        if (!defaultState)
          throw new IssueInputError(
            "Select a default Opened state in project settings.",
          );
        let issueTypeId = input.issueTypeId;
        if (issueTypeId === undefined && input.useDefaultIssueType) {
          const [defaultType] = await tx.select({ id: issueType.id }).from(issueType).where(
            and(eq(issueType.projectId, p.id), eq(issueType.isDefault, true), isNull(issueType.deletedAt)),
          );
          issueTypeId = defaultType?.id;
        }
        const values: IssueFields = {
          estimateTime: input.estimateTime ?? null,
          startAt: issueTimestamp(input.startAt),
          finishAt: issueTimestamp(input.finishAt),
          fieldValues: input.fieldValues ?? {},
          title: input.title.trim(),
          description: input.description ?? "",
          parentId: input.parentId ?? null,
          assigneeId: input.assigneeId ?? null,
          priorityId: input.priorityId ?? null,
          issueTypeId: issueTypeId ?? null,
          tagIds: [...(input.tagIds ?? [])].sort(),
          sprintIds: [...(input.sprintIds ?? [])].sort(),
          stateId: input.stateId ?? defaultState.id,
        };
        await validate(tx, p.id, values);
        const attachmentIds = [...new Set(input.projectFileIds ?? [])];
        if (attachmentIds.length > 20)
          throw new IssueInputError("Attach up to 20 files per issue.");
        const attachments = [];
        for (const id of attachmentIds) {
          const [file] = await tx
            .select({
              association: schema.projectFile,
              file: schema.storedFile,
            })
            .from(schema.projectFile)
            .innerJoin(
              schema.storedFile,
              eq(schema.storedFile.id, schema.projectFile.fileId),
            )
            .where(
              and(
                eq(schema.projectFile.id, id),
                eq(schema.projectFile.projectId, p.id),
                isNull(schema.projectFile.deletedAt),
                isNull(schema.storedFile.deletedAt),
                eq(schema.storedFile.status, "ready"),
              ),
            );
          if (!file)
            throw new IssueInputError(
              "An attachment is unavailable in this project. Remove it and try again.",
            );
          attachments.push(file);
        }
        const number = p.issueCounter + 1;
        await tx
          .update(project)
          .set({ issueCounter: number })
          .where(eq(project.id, p.id));
        const identity = values.assigneeId
          ? await findExternalIdentity(tx, p.id, values.assigneeId)
          : undefined;
        const [row] = await tx
          .insert(issue)
          .values({
            ...values,
            assigneeId: identity ? null : values.assigneeId,
            externalAssigneeId: identity?.id ?? null,
            projectId: p.id,
            number,
            authorId: userId,
          })
          .returning();
        await setIssueTags(tx, p.id, row!.id, values.tagIds ?? []);
        await setIssueSprints(tx, p.id, row!.id, values.sprintIds ?? []);
        const result = { ...summary(row!, p.key), tagIds: values.tagIds ?? [], sprintIds: values.sprintIds ?? [] };
        // The board place is not part of the issue's record.
        const { boardRank: _place, ...recorded } = result;
        await tx.insert(issueHistory).values({
          issueId: row!.id,
          actorUserId: userId,
          action: "created",
          createdAt: row!.createdAt,
          changes: changes({}, recorded),
        });
        for (const [position, { association, file }] of attachments.entries()) {
          const [attachment] = await tx
            .insert(schema.issueAttachment)
            .values({
              projectId: p.id,
              issueId: row!.id,
              projectFileId: association.id,
              position,
            })
            .returning();
          await tx.insert(issueHistory).values({
            issueId: row!.id,
            actorUserId: userId,
            entityType: "attachment",
            entityId: attachment!.id,
            action: "created",
            changes: {
              attachment: {
                before: null,
                after: {
                  filename: file.filename,
                  fileId: file.id,
                  projectFileId: association.id,
                },
              },
            },
          });
        }
        await enqueueExport(tx, p.id, row!.id, row!.id, "issue.create");
        await webhooks?.issueChanged(tx, domainWebhookActor(userId, actorType), row!);
        return result;
      });
    },
    async update(
      userId: string,
      input: {
        projectId: string;
        id: string;
        /** Omit to apply only the given fields to whatever is current. */
        expectedUpdatedAt?: string | undefined;
        projectFileIds?: string[] | undefined;
      } & OptionalFields,
      actorType: WebhookActorType = "user",
    ) {
      return db.transaction(async (tx) => {
        const p = await issueAccess(tx, userId, input.projectId, true);
        const [row] = await tx
          .select()
          .from(issue)
          .where(and(eq(issue.id, input.id), eq(issue.projectId, p.id)));
        if (!row) throw new ProjectAccessError("Issue not found.");
        if (row.deletedAt)
          throw new IssueInputError("Restore the issue before editing it.");
        if (
          input.expectedUpdatedAt !== undefined &&
          row.updatedAt.toISOString() !== input.expectedUpdatedAt
        )
          throw new IssueConflictError(
            "This issue changed. Reload it before saving your edits.",
          );
        const {
          projectId: _,
          id: __,
          expectedUpdatedAt: ___,
          projectFileIds,
          ...values
        } = input;
        const oldTagIds = await issueTagIds(tx, row.id);
        const oldSprintIds = await issueSprintIds(tx, row.id);
        if (values.tagIds) values.tagIds = [...values.tagIds].sort();
        if (values.sprintIds) values.sprintIds = [...values.sprintIds].sort();
        if (values.startAt !== undefined)
          values.startAt = issueTimestamp(values.startAt);
        if (values.finishAt !== undefined)
          values.finishAt = issueTimestamp(values.finishAt);
        if (values.title !== undefined) values.title = values.title.trim();
        await validate(tx, p.id, values, row);
        const clean = Object.fromEntries(
          Object.entries(values).filter(([, value]) => value !== undefined),
        );
        const diff = changes(
          {
            ...row,
            tagIds: oldTagIds,
            sprintIds: oldSprintIds,
            startAt: issueTimestamp(row.startAt),
            finishAt: issueTimestamp(row.finishAt),
            assigneeId: row.assigneeId ?? row.externalAssigneeId,
          },
          clean,
        );
        const identity = values.assigneeId
          ? await findExternalIdentity(tx, p.id, values.assigneeId)
          : undefined;
        const attachments = new Set(projectFileIds);
        if (attachments.size > 20) throw new IssueInputError("Attach up to 20 files per issue.");
        for (const projectFileId of attachments) {
          await attachInTx(tx, userId, { projectId: p.id, issueId: row.id, sourceProjectId: p.id, projectFileId });
        }
        if (!Object.keys(diff).length) return { ...summary(row, p.key), tagIds: oldTagIds, sprintIds: oldSprintIds };
        if (diff.stateId || diff.estimateTime) await keepSprintResults(tx, p.id, { issueId: row.id });
        const [updated] = await tx
          .update(issue)
          .set({
            ...values,
            ...(values.assigneeId !== undefined
              ? {
                  assigneeId: identity ? null : values.assigneeId,
                  externalAssigneeId: identity?.id ?? null,
                }
              : {}),
            updatedAt: new Date(
              Math.max(Date.now(), row.updatedAt.getTime() + 1),
            ),
          })
          .where(eq(issue.id, row.id))
          .returning();
        await tx.insert(issueHistory).values({
          issueId: row.id,
          actorUserId: userId,
          action: "updated",
          createdAt: updated!.updatedAt,
          changes: diff,
        });
        if (values.tagIds !== undefined) await setIssueTags(tx, p.id, row.id, values.tagIds);
        if (values.sprintIds !== undefined) await setIssueSprints(tx, p.id, row.id, values.sprintIds);
        if (diff.stateId) await queueSentryStatus(tx, row.id, updated!.stateId);
        // Sprints are not sent to Jira or Tracker, so a change of sprints alone has nothing to export.
        if (Object.keys(diff).some(key => key !== "sprintIds"))
          await enqueueExport(tx, p.id, row.id, row.id, "issue.update");
        await webhooks?.issueChanged(tx, domainWebhookActor(userId, actorType), updated!, row);
        if (diff.sprintIds) await webhooks?.issueSprintsChanged(tx, domainWebhookActor(userId, actorType), updated!, oldSprintIds, values.sprintIds!);
        return { ...summary(updated!, p.key), tagIds: values.tagIds ?? oldTagIds, sprintIds: values.sprintIds ?? oldSprintIds };
      });
    },
    /**
     * Puts an issue in another place within its board column (see `BoardPlace`).
     * Nothing else about the issue changes: not `updatedAt`, and no history,
     * export or webhook, since the order of a column belongs to the board.
     * Done and cancelled columns show their latest issues first and refuse it.
     */
    async reorder(userId: string, input: { projectId: string; id: string } & BoardPlace) {
      if (!input.after && !input.before && !input.edge)
        throw new IssueInputError("Say where to put the issue: next to another issue, or at the top or bottom.");
      return db.transaction(async (tx) => {
        const p = await issueAccess(tx, userId, input.projectId, true);
        const load = async (id: string) =>
          (await tx.select().from(issue).where(and(eq(issue.id, id), eq(issue.projectId, p.id))))[0];
        const seen = await load(input.id);
        if (!seen) throw new ProjectAccessError("Issue not found.");
        if (seen.deletedAt) throw new IssueInputError("Restore the issue before moving it.");
        const key = (row: { number: number }) => `${p.key}-${row.number}`;
        const [state] = await tx.select().from(issueState).where(eq(issueState.id, seen.stateId));
        if (state?.trigger === "finished" || state?.trigger === "cancelled")
          throw new IssueInputError(`${state.name} shows its latest issues first, so its order can't be changed.`);
        // One move at a time per column, so two of them never split the same gap or space it out at once.
        // The column lock comes before the issue's own row lock: spacing a column out updates every
        // card in it, so a row lock taken first could wait on a move that waits on this column.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`board:${p.id}:${seen.stateId}`}, 0))`);
        // Locked until the end, so a change of state can't land between reading the column and saving
        // the place: that change then puts the card on top of its new column, as any change of state does.
        const [first] = await tx.select().from(issue).where(eq(issue.id, seen.id)).for("update");
        if (!first || first.deletedAt || first.stateId !== seen.stateId)
          throw new IssueConflictError("This issue changed. Reload it before continuing.");
        /** A card to place the issue next to; with `quiet`, null instead of an error when it has moved away or gone. */
        const anchor = async (id: string, quiet = false) => {
          const row = await load(id);
          if (row?.id === first.id) throw new IssueInputError("Place the issue next to another issue.");
          const fault = !row
            ? "The issue to place it next to isn't in this project."
            : row.deletedAt
              ? `${key(row)} is deleted.`
              : row.stateId !== first.stateId
                ? `${key(first)} and ${key(row)} are in different states. Change the state first.`
                : null;
          if (!fault) return row!;
          if (quiet) return null;
          throw new IssueInputError(fault);
        };
        // Deleted cards count as neighbours, as they do when the column is spaced out, so the
        // issue never shares a rank with one and a restored card comes back on its own side.
        const column = and(eq(issue.projectId, p.id), eq(issue.stateId, first.stateId), ne(issue.id, first.id));
        type Row = typeof issue.$inferSelect;
        const pick = async (where: ReturnType<typeof and>, up: boolean) =>
          (await tx.select().from(issue).where(and(column, where))
            .orderBy(up ? desc(issue.boardRank) : asc(issue.boardRank), up ? asc(issue.number) : desc(issue.number))
            .limit(1))[0] ?? null;
        // Neighbours in column order: by rank, the newer issue first on a tie.
        const next = (row: Row) =>
          pick(or(gt(issue.boardRank, row.boardRank), and(eq(issue.boardRank, row.boardRank), lt(issue.number, row.number))), false);
        const previous = (row: Row) =>
          pick(or(lt(issue.boardRank, row.boardRank), and(eq(issue.boardRank, row.boardRank), gt(issue.number, row.number))), true);
        const neighbours = async (): Promise<[Row | null, Row | null]> => {
          // With two cards, as the board sends them, one that a teammate has just moved away or deleted
          // is left out and the issue goes next to the other; only both gone is an error.
          const both = !!input.after && !!input.before;
          const after = input.after ? await anchor(input.after, both) : null;
          const before = input.before ? await anchor(input.before, both && !!after) : null;
          // Right below the card above, even when the one below isn't next to it any more: a card hidden by a
          // filter, deleted, or added since may sit between the two, and the issue then goes above it.
          if (after) return [after, await next(after)];
          if (before) return [await previous(before), before];
          return input.edge === "top" ? [null, await pick(undefined, false)] : [await pick(undefined, true), null];
        };
        let row = first;
        for (let attempt = 0; ; attempt++) {
          const [above, below] = await neighbours();
          const result = async (saved: Row) => ({
            ...summary(saved, p.key),
            tagIds: await issueTagIds(tx, saved.id),
            sprintIds: await issueSprintIds(tx, saved.id),
          });
          // Already there.
          if ((!above || compareBoardRank(above, row) < 0) && (!below || compareBoardRank(row, below) < 0)) return result(row);
          const rank = boardRankBetween(above?.boardRank, below?.boardRank);
          if (rank !== null) {
            const [saved] = await tx
              .update(issue)
              // Keeps the time of the last change, which the schema would otherwise set to now.
              .set({ boardRank: rank, updatedAt: sql`${issue.updatedAt}` })
              .where(eq(issue.id, row.id))
              .returning();
            return result(saved!);
          }
          if (attempt) throw new Error("No room left in the board column after spacing it out.");
          // No room between the two: space the column out evenly, in the order it has now, and try again.
          // Deleted cards keep their place among the rest, so a restored one comes back where it was.
          // The state is checked again on write, for a card that leaves the column meanwhile.
          await tx.execute(sql`
            UPDATE ${issue} AS i SET board_rank = r.n * ${BOARD_RANK_STEP}
            FROM (
              SELECT id, row_number() OVER (ORDER BY board_rank, number DESC) AS n FROM ${issue}
              WHERE project_id = ${p.id} AND state_id = ${first.stateId}
            ) r
            WHERE i.id = r.id AND i.state_id = ${first.stateId}`);
          row = (await load(first.id))!;
        }
      });
    },
    async setDeleted(
      userId: string,
      input: {
        projectId: string;
        id: string;
        deleted: boolean;
        expectedUpdatedAt: string;
      },
    ) {
      return db.transaction(async (tx) => {
        const p = await issueAccess(tx, userId, input.projectId, true);
        const [row] = await tx
          .select()
          .from(issue)
          .where(and(eq(issue.id, input.id), eq(issue.projectId, p.id)));
        if (!row) throw new ProjectAccessError("Issue not found.");
        if (row.updatedAt.toISOString() !== input.expectedUpdatedAt)
          throw new IssueConflictError(
            "This issue changed. Reload it before continuing.",
          );
        if (Boolean(row.deletedAt) === input.deleted)
          return { ...summary(row, p.key), tagIds: await issueTagIds(tx, row.id), sprintIds: await issueSprintIds(tx, row.id) };
        if (input.deleted) {
          const [child] = await tx
            .select({ id: issue.id })
            .from(issue)
            .where(and(eq(issue.parentId, row.id), isNull(issue.deletedAt)))
            .limit(1);
          if (child)
            throw new IssueInputError(
              "Reparent or delete this issue’s children first.",
            );
        } else if (row.parentId) {
          await validate(tx, p.id, { parentId: row.parentId });
        }
        const deletedAt = input.deleted ? new Date() : null;
        const [updated] = await tx
          .update(issue)
          .set({
            deletedAt,
            updatedAt: new Date(
              Math.max(Date.now(), row.updatedAt.getTime() + 1),
            ),
          })
          .where(eq(issue.id, row.id))
          .returning();
        await tx.insert(issueHistory).values({
          issueId: row.id,
          actorUserId: userId,
          action: input.deleted ? "deleted" : "restored",
          changes: {
            deletedAt: {
              before: row.deletedAt?.toISOString() ?? null,
              after: deletedAt?.toISOString() ?? null,
            },
          },
        });
        return { ...summary(updated!, p.key), tagIds: await issueTagIds(tx, updated!.id), sprintIds: await issueSprintIds(tx, updated!.id) };
      });
    },
    async history(userId: string, projectId: string, id: string, offset = 0) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId);
        const [row] = await tx
          .select({ id: issue.id })
          .from(issue)
          .where(and(eq(issue.id, id), eq(issue.projectId, projectId)));
        if (!row) throw new ProjectAccessError("Issue not found.");
        const rows = await tx
          .select({ entry: issueHistory, createdAt: historyDisplayDate, actorName: user.name })
          .from(issueHistory)
          .leftJoin(issueHistorySourceDate, eq(issueHistorySourceDate.historyId, issueHistory.id))
          .innerJoin(user, eq(user.id, issueHistory.actorUserId))
          .where(and(eq(issueHistory.issueId, id), visibleLinkHistory(userId, projectId)))
          .orderBy(asc(historyDisplayDate), asc(issueHistory.id))
          .limit(100)
          .offset(offset);
        return rows.map(({ entry, createdAt, actorName }) => ({
          ...entry,
          changes: normalizeHistoryChanges(entry.changes),
          actorName,
          createdAt: createdAt.toISOString(),
        }));
      });
    },
    async saveOption(userId: string, input: IssueOptionInput) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId, true, true);
        if (!input.name.trim() || input.name.length > 80)
          throw new IssueInputError("Enter a name of up to 80 characters.");
        const table = optionTable(input.kind);
        const [before] = input.id
          ? await tx
              .select()
              .from(table)
              .where(
                and(
                  eq(table.id, input.id),
                  eq(table.projectId, input.projectId),
                ),
              )
          : [];
        if (input.id && (!before || before.deletedAt))
          throw new IssueInputError("Option not found or deleted.");
        if (!isOptionIcon(input.kind, input.icon))
          throw new IssueInputError(`This icon does not suit a ${input.kind}.`);
        const position = input.position ?? before?.position ?? (await nextOptionPosition(tx, input.projectId, input.kind));
        const common = {
          name: input.name.trim(),
          position,
          // A color or icon left out keeps the current one.
          color: input.color === undefined ? (before?.color ?? null) : input.color,
          icon: input.icon === undefined ? (before?.icon ?? null) : input.icon,
        };
        const defaultTable = input.kind === "state" ? issueState : input.kind === "type" ? issueType : undefined;
        const wasDefault = before && "isDefault" in before ? before.isDefault : false;
        const isDefault = input.isDefault ?? wasDefault;
        if (input.kind === "state") {
          if (!input.trigger)
            throw new IssueInputError("Choose a canonical state.");
          if (isDefault && input.trigger !== "opened")
            throw new IssueInputError("The default state must map to Opened.");
          if (wasDefault && !isDefault)
            throw new IssueInputError("Choose another default state first.");
          // Historical use also locks the mapping, including after issues move away.
          if (before && "trigger" in before && before.trigger !== input.trigger) {
            throw new IssueInputError(
              "Canonical mappings are fixed. Create a replacement state instead.",
            );
          }
        }
        if (defaultTable && isDefault && !wasDefault) {
          const [previousDefault] = await tx
            .update(defaultTable)
            .set({ isDefault: false })
            .where(and(eq(defaultTable.projectId, input.projectId), eq(defaultTable.isDefault, true)))
            .returning({ id: defaultTable.id });
          if (previousDefault)
            await tx.insert(projectHistory).values({
              projectId: input.projectId,
              actorUserId: userId,
              entityId: previousDefault.id,
              entityType: input.kind,
              changes: { isDefault: { before: true, after: false } },
            });
        }
        const values = {
          ...common,
          ...(input.kind === "state" ? { trigger: input.trigger } : {}),
          ...(defaultTable ? { isDefault } : {}),
        };
        const [result] = input.id
          ? await tx.update(table).set(values).where(eq(table.id, input.id)).returning()
          : await tx.insert(table).values({ ...values, projectId: input.projectId }).returning();
        await tx.insert(projectHistory).values({
          projectId: input.projectId,
          actorUserId: userId,
          entityType: input.kind,
          entityId: result!.id,
          changes: changes(before ?? {}, result!),
        });
        return { id: result!.id, position: result!.position };
      });
    },
    /** Changes only an option's color and icon; fields left out stay as they are. */
    async styleOption(userId: string, input: IssueOptionStyleInput) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId, true, true);
        const table = optionTable(input.kind);
        const [before] = await tx
          .select()
          .from(table)
          .where(and(eq(table.id, input.id), eq(table.projectId, input.projectId)));
        if (!before || before.deletedAt) throw new IssueInputError("Option not found or deleted.");
        if (!isOptionIcon(input.kind, input.icon))
          throw new IssueInputError(`This icon does not suit a ${input.kind}.`);
        const patch = {
          ...(input.color !== undefined ? { color: input.color } : {}),
          ...(input.icon !== undefined ? { icon: input.icon } : {}),
        };
        if (!Object.keys(patch).length) return;
        await tx.update(table).set(patch).where(eq(table.id, before.id));
        const changed = changes(before, patch);
        if (Object.keys(changed).length)
          await tx.insert(projectHistory).values({
            projectId: input.projectId,
            actorUserId: userId,
            entityType: input.kind,
            entityId: before.id,
            changes: changed,
          });
      });
    },
    /**
     * Moves one option before `beforeId`, or to the end when it is null, and
     * numbers the live options from 0. Other options keep their order, so a
     * tab with a stale list cannot undo someone else's moves.
     */
    async moveOption(userId: string, input: IssueOptionMoveInput) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId, true, true);
        const table = optionTable(input.kind);
        const live = await tx
          .select({ id: table.id, position: table.position })
          .from(table)
          .where(and(eq(table.projectId, input.projectId), isNull(table.deletedAt)))
          .orderBy(...optionOrder(table));
        const known = new Set(live.map((row) => row.id));
        if (!known.has(input.id) || input.beforeId === input.id || (input.beforeId !== null && !known.has(input.beforeId)))
          throw new IssueInputError("Some options were changed or deleted. Reload and try again.");
        const order = live.map((row) => row.id).filter((id) => id !== input.id);
        order.splice(input.beforeId === null ? order.length : order.indexOf(input.beforeId), 0, input.id);
        const before = new Map(live.map((row) => [row.id, row.position]));
        for (const [position, id] of order.entries()) {
          if (before.get(id) === position) continue;
          await tx.update(table).set({ position }).where(eq(table.id, id));
          await tx.insert(projectHistory).values({
            projectId: input.projectId,
            actorUserId: userId,
            entityType: input.kind,
            entityId: id,
            changes: { position: { before: before.get(id) ?? null, after: position } },
          });
        }
      });
    },
    async deleteOption(
      userId: string,
      input: { projectId: string; kind: "state" | "priority" | "type" | "tag"; id: string },
    ) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, input.projectId, true, true);
        const table = optionTable(input.kind);
        const [row] = await tx
          .select()
          .from(table)
          .where(
            and(eq(table.id, input.id), eq(table.projectId, input.projectId)),
          );
        if (!row) throw new IssueInputError("Option not found.");
        if (row.deletedAt) return;
        const wasDefault = "isDefault" in row && row.isDefault;
        if (input.kind === "state" && wasDefault)
          throw new IssueInputError(
            "Choose another default state before deleting this one.",
          );
        const patch = { deletedAt: new Date(), ...(wasDefault ? { isDefault: false } : {}) };
        await tx.update(table).set(patch).where(eq(table.id, row.id));
        await tx.insert(projectHistory).values({
          projectId: input.projectId,
          actorUserId: userId,
          entityId: row.id,
          entityType: input.kind,
          changes: changes(row, patch),
        });
      });
    },
  };
}
export type IssueService = ReturnType<typeof createIssueService>;
