import type { WebhookEmitter } from "../webhooks/emitter";
import { createFileService } from "../files";
import { ISSUE_TITLE_MAX_LENGTH, ISSUE_DESCRIPTION_MAX_LENGTH, issueTimestamp, trackerReservedFields, trackerTimingFields, type HistoryChanges, type TrackerImportInterval, type TrackerIssueSyncResult } from "@spectron/shared";
import { matchesProjectFileLabels, projectFileLinkLabels } from "./attachment-references";
import { exportWorklog, trackerWorklogExternalId } from "./export-worklogs";
import { stable } from "./jira";
import { queueSyncedSentryStatus } from "./sentry-events";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { schema, type Database } from "@spectron/db";
import { type CommentBody } from "@spectron/shared";
import { issueAccess, IssueInputError, IssueConflictError } from "../issues";
import { ProjectAccessError } from "../projects";
import { keepSprintResults } from "../sprints";
import { validateFieldValues } from "../fields";
import { historyChanges, saveHistorySourceDate } from "../history-changes";
import { worklogFields } from "../worklogs";
import { exportTrackerTiming, importTrackerTiming, parseTrackerDuration, trackerTimingKeys, trackerTimingValue } from "./tracker-timing";
import {
  YandexTrackerClient,
  YTApiError,
  trackerUserId,
  type YTIssue,
  type YTComment,
  type YTIssueUpdate,
  type YTWorklog,
} from "./yandex-client";
const {
  projectIntegration: integration,
  integrationEntity: entity,
  issue,
  issueComment,
  issueHistory,
  issueHistorySourceDate,
  projectField,
  project,
  issueState,
  issuePriority,
  issueType,
  projectMember,
  user,
  trackerImportRetry,
  trackerIncrementalIssue,
  exportSetting,
  exportJob,
  exportWorklog: worklogLink,
  issueWorklog,
} = schema;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Config = typeof integration.$inferSelect;
type Mappings = Config["mappings"];

function sameTrackerTarget(config: Config, input: TrackerInput) {
  return config.queue === input.queue && config.organizationId === input.organizationId &&
    config.organizationType === input.organizationType;
}

function trackerDate(value: string | undefined) {
  const date = value ? new Date(value) : undefined;
  return date && Number.isFinite(date.getTime()) ? date : undefined;
}

function trackerCreationDate(value: string) {
  const createdAt = trackerDate(value);
  if (!createdAt) throw new IssueInputError("Tracker returned an invalid creation date.");
  return createdAt;
}

function issueCreationHistory(tx: Tx, issueId: string) {
  return tx.select({ entry: issueHistory, sourceDate: issueHistorySourceDate.createdAt }).from(issueHistory)
    .leftJoin(issueHistorySourceDate, eq(issueHistorySourceDate.historyId, issueHistory.id))
    .where(and(eq(issueHistory.issueId, issueId), eq(issueHistory.entityType, "issue"), eq(issueHistory.action, "created")))
    .orderBy(asc(issueHistory.createdAt)).limit(1);
}

async function repairIssueCreation(
  tx: Tx, row: typeof issue.$inferSelect, link: typeof entity.$inferSelect, createdAt: Date,
) {
  const [creation] = await issueCreationHistory(tx, row.id);
  if (creation?.entry.changes.externalId?.after !== link.externalId) return;
  const historyNeedsRepair = (creation.sourceDate ?? creation.entry.createdAt).getTime() !== createdAt.getTime();
  if (!historyNeedsRepair && row.createdAt.getTime() === createdAt.getTime()) return;

  let updatedAt = row.updatedAt;
  if (historyNeedsRepair && !creation.sourceDate && updatedAt.getTime() === link.localUpdatedAt.getTime()) {
    const [later] = await tx.select({ id: issueHistory.id }).from(issueHistory)
      .where(and(eq(issueHistory.issueId, row.id), eq(issueHistory.entityType, "issue"), ne(issueHistory.id, creation.entry.id))).limit(1);
    if (!later) updatedAt = trackerDate(link.remoteUpdatedAt) ?? createdAt;
  }
  await tx.update(issue).set({ createdAt, updatedAt }).where(eq(issue.id, row.id));
  if (updatedAt.getTime() !== row.updatedAt.getTime()) {
    await tx.update(entity).set({ localUpdatedAt: updatedAt })
      .where(identity({ id: link.integrationId }, "issue", row.id));
  }
  if (historyNeedsRepair)
    await saveHistorySourceDate(tx, creation.entry.id, createdAt);
}

const trackerAuthorId = (person: YTComment["createdBy"] | undefined) => trackerUserId(person) || "__unknown__";
async function hasTrackerAuthor(tx: Tx, c: Config, identityId: string | null, person: YTComment["createdBy"] | undefined) {
  if (!identityId) return false;
  const [identity] = await tx.select().from(schema.externalIdentity).where(eq(schema.externalIdentity.id, identityId));
  return identity?.trackerIntegrationId === c.id && identity.externalId === trackerAuthorId(person);
}

async function trackerAuthor(tx: Tx, c: Config, person: YTComment["createdBy"] | undefined) {
  const externalId = trackerAuthorId(person);
  const localUserId = c.mappings.users[externalId] ?? null;
  if (localUserId) {
    const [member] = await tx.select().from(projectMember).where(and(
      eq(projectMember.projectId, c.projectId), eq(projectMember.userId, localUserId),
    ));
    if (!member) throw new IssueInputError("A mapped author is no longer a project member. Update the Tracker user mapping.");
  }
  const displayName = person?.display || person?.login || "Unknown Tracker author";
  const [identity] = await tx.insert(schema.externalIdentity).values({
    projectId: c.projectId, trackerIntegrationId: c.id,
    externalId, displayName, localUserId,
  }).onConflictDoUpdate({
    target: [schema.externalIdentity.trackerIntegrationId, schema.externalIdentity.externalId],
    set: { displayName, localUserId },
  }).returning();
  return { authorId: null, externalAuthorId: identity!.id };
}

// Older Tracker imports used the importing user as the author. The creation
// history identifies imported issues without reattributing locally created ones.
async function correctIssueAuthor(tx: Tx, c: Config, row: typeof issue.$inferSelect, remote: YTIssue) {
  if (await hasTrackerAuthor(tx, c, row.externalAuthorId, remote.createdBy)) return;
  const [identity] = row.externalAuthorId ? await tx.select().from(schema.externalIdentity)
    .where(eq(schema.externalIdentity.id, row.externalAuthorId)) : [];
  if (identity?.trackerIntegrationId !== c.id) {
    const [creation] = await issueCreationHistory(tx, row.id);
    if (creation?.entry.changes.externalId?.after !== remote.id || creation.entry.changes.externalKey?.after !== remote.key) return;
  }
  const author = await trackerAuthor(tx, c, remote.createdBy);
  await tx.update(issue).set({ ...author, updatedAt: sql`${issue.updatedAt}` }).where(eq(issue.id, row.id));
}
export type TrackerInput = {
  projectId: string;
  token?: string | undefined;
  organizationId: string;
  organizationType: "cloud" | "360";
  queue: string;
  mappings: Mappings;
};
export function sealToken(token: string, secret: string) {
  const key = Buffer.from(secret, "base64");
  if (key.length !== 32)
    throw new IssueInputError(
      "Set INTEGRATION_ENCRYPTION_KEY to a base64-encoded 32-byte key on the API server.",
    );
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data]
    .map((b) => b.toString("base64"))
    .join(".");
}
export function openToken(token: string, secret: string) {
  const key = Buffer.from(secret, "base64");
  if (key.length !== 32)
    throw new IssueInputError(
      "Set INTEGRATION_ENCRYPTION_KEY to a base64-encoded 32-byte key on the API server.",
    );
  try {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("Invalid token");
    const [iv, tag, data] = parts.map((part) => Buffer.from(part, "base64"));
    if (iv?.length !== 12 || tag?.length !== 16 || !data?.length)
      throw new Error("Invalid token");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString(
      "utf8",
    );
  } catch {
    throw new IssueInputError(
      "Could not decrypt the Tracker token. Restore the original INTEGRATION_ENCRYPTION_KEY or save a new OAuth token.",
    );
  }
}
export function reverseMapping(
  map: Record<string, string | null>,
  local: string,
) {
  const matches = Object.entries(map).filter(([, value]) => value === local);
  if (matches.length > 1)
    throw new IssueInputError(
      "Outbound mappings must have one remote value per local value.",
    );
  return matches[0]?.[0];
}
const identity = (c: Pick<Config, "id">, kind: "issue" | "comment", id: string) =>
  and(
    eq(entity.integrationId, c.id),
    eq(entity.entityType, kind),
    eq(entity.localId, id),
  );
const marker = (id: string) => `<!-- spectron-comment:${id} -->`;
const stripMarker = (text: string) =>
  text.replace(/\n?<!-- spectron-comment:[^>]+ -->/g, "");
const plain = (body: CommentBody) =>
  body.map((b) => (b.type === "text" ? b.text : `@${b.label}`)).join("");
const turnedOff = "Yandex Tracker is turned off for this project. Turn it on in the project's integration settings.";
// What a problem from importing one issue is about: a record that changed in
// Spectron and in Tracker, or anything else, which picking a side won't fix.
function syncProblem(error: unknown): "issue" | "comment" | "worklog" | "other" {
  if (!(error instanceof IssueConflictError)) return "other";
  const text = error.message;
  if (/ has local edits\. Push them before importing remote changes\.$/.test(text)) return "issue";
  if (/^A comment on \S+ has local edits\.$|: an unsynced comment has local changes\./.test(text)) return "comment";
  if (/unconfirmed/.test(text)) return "other";
  if (/^(Worklog \S+ (changed in Spectron and Tracker|was deleted in Tracker and changed in Spectron)\. ?)+$/.test(text)) return "worklog";
  return "other";
}
function syncFailed(failures: unknown[]) {
  const unexpected = failures.find((error) => !(error instanceof IssueInputError || error instanceof IssueConflictError));
  if (unexpected) return unexpected;
  return new IssueConflictError([...new Set(failures.map((error) => (error as Error).message))].join("\n"));
}
const scheduleOwnerRequired = "Save the import schedule as a current project owner to resume it.";
const scheduledImportGapMs = 20_000;
const importRetryDelayMs = 5 * 60_000;
const importRetryMaxDelayMs = 24 * 60 * 60_000;
const scheduledPageSize = 10;
const scheduledWorklogPageSize = 20;
export const trackerBusyRetryDelayMs = 5_000;
export class TrackerSyncBusyError extends IssueConflictError {}
const stoppedResult = (processed: number) =>
  `Stopped: Yandex Tracker was turned off. ${processed} processed ${processed === 1 ? "issue is" : "issues are"} saved.`;
const hasScheduleOwner = sql<boolean>`exists (
  select 1 from ${projectMember} where ${projectMember.projectId} = ${integration.projectId}
  and ${projectMember.userId} = ${integration.scheduleUserId} and ${projectMember.role} = 'owner'
)`;
// Include jobs just deferred because a Tracker sync held the lock.
const dueExports = (now: Date) => sql<boolean>`exists (
    select 1 from ${exportSetting} join ${exportJob} on ${exportJob.settingId} = ${exportSetting.id}
    where ${exportSetting.projectId} = ${integration.projectId} and ${exportSetting.provider} = 'tracker'
      and (${exportSetting.config}->>'mode' = 'on_save' or (
        ${exportSetting.config}->>'mode' = 'scheduled'
        and (${exportSetting.nextRunAt} is null or ${exportSetting.nextRunAt} <= ${now.toISOString()}::timestamptz)
      ))
      and (${exportJob.status} = 'running' or (
        ${exportJob.status} = 'pending'
        and ${exportJob.availableAt} <= ${new Date(now.getTime() + trackerBusyRetryDelayMs).toISOString()}::timestamptz
      ))
  )`;
const scheduledDue = (now: Date) => and(
  eq(integration.enabled, true), isNotNull(integration.scheduleMinutes),
  isNotNull(integration.scheduleUserId), lte(integration.nextImportAt, now),
  hasScheduleOwner, sql`not ${dueExports(now)}`,
);
export function createTrackerService(
  db: Database,
  secret = process.env.INTEGRATION_ENCRYPTION_KEY ?? "",
  factory = (c: Pick<Config, "token" | "organizationId" | "organizationType">) =>
    new YandexTrackerClient(
      openToken(c.token, secret),
      c.organizationType === "360" ? c.organizationId : undefined,
      c.organizationType === "cloud" ? c.organizationId : undefined,
    ),
  files?: ReturnType<typeof createFileService>,
  webhooks?: WebhookEmitter,
) {
  async function lock(tx: Tx, projectId: string) {
    const result = await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtext(${`tracker:${projectId}`})) as locked`,
    );
    if (!result.rows[0]?.locked)
      throw new IssueConflictError(
        "Integration is busy. Try again after the current operation finishes.",
      );
  }
  async function config(tx: Tx, actor: string, projectId: string) {
    await issueAccess(tx, actor, projectId, true, true);
    const [c] = await tx
      .select()
      .from(integration)
      .where(eq(integration.projectId, projectId));
    if (!c) throw new IssueInputError("Configure Yandex Tracker first.");
    return c;
  }
  // Every import and push goes through here, the export worker's included.
  // Reading Tracker's options for the mapping stays possible while it is off.
  // `since` is the `stops` count the caller saw when it decided to sync: the
  // export worker passes it, so a job cancelled by the off switch is not sent
  // when the integration is back on by the time the job gets here.
  async function runnable(tx: Tx, actor: string, projectId: string, since?: number) {
    const saved = await config(tx, actor, projectId);
    if (!saved.enabled || (since !== undefined && saved.stops !== since)) throw new IssueInputError(turnedOff);
    // Issue types are optional on import. Check each mapped type when applying it.
    await validateMappings(tx, projectId, { ...saved.mappings, issueTypes: undefined });
    return saved;
  }
  async function checkpoint(
    c: Config,
    kind: "issue" | "comment",
    localId: string,
    localUpdatedAt: Date,
    remote: { id: string; updatedAt: string; key?: string },
    pendingTransition = false,
  ) {
    await db.transaction(async (tx) => {
      const values = {
        integrationId: c.id,
        entityType: kind,
        localId,
        externalId: String(remote.id),
        externalKey: remote.key ?? null,
        localUpdatedAt,
        remoteUpdatedAt: remote.updatedAt,
        pendingTransition,
      };
      await tx
        .insert(entity)
        .values(values)
        .onConflictDoUpdate({
          target: [entity.integrationId, entity.entityType, entity.localId],
          set: values,
        });
      if (kind === "issue")
        await tx
          .update(issue)
          .set({
            externalId: String(remote.id),
            externalKey: remote.key!,
            updatedAt: sql`${issue.updatedAt}`,
          })
          .where(eq(issue.id, localId));
      else
        await tx
          .update(issueComment)
          .set({
            externalId: String(remote.id),
            updatedAt: sql`${issueComment.updatedAt}`,
          })
          .where(eq(issueComment.id, localId));
    });
  }
  async function validateMappings(tx: Tx, projectId: string, maps: Mappings) {
    const typeIds = Object.values(maps.issueTypes ?? {}).filter((id) => id !== null);
    const options = {
      statuses: (
        await tx
          .select()
          .from(issueState)
          .where(
            and(
              eq(issueState.projectId, projectId),
              isNull(issueState.deletedAt),
            ),
          )
      ).map((r) => r.id),
      priorities: (
        await tx
          .select()
          .from(issuePriority)
          .where(
            and(
              eq(issuePriority.projectId, projectId),
              isNull(issuePriority.deletedAt),
            ),
          )
      ).map((r) => r.id),
      issueTypes: typeIds.length ? (
        await tx.select({ id: issueType.id }).from(issueType).where(and(
          eq(issueType.projectId, projectId), isNull(issueType.deletedAt), inArray(issueType.id, typeIds),
        ))
      ).map((r) => r.id) : [],
      users: (
        await tx
          .select()
          .from(projectMember)
          .where(eq(projectMember.projectId, projectId))
      ).map((r) => r.userId),
      fields: (
        await tx
          .select()
          .from(projectField)
          .where(
            and(
              eq(projectField.projectId, projectId),
              isNull(projectField.deletedAt),
            ),
          )
      ).map((r) => r.id),
    };
    for (const kind of ["statuses", "priorities", "issueTypes", "users", "fields"] as const) {
      const used = new Set<string>();
      for (const [remote, local] of Object.entries(maps[kind] ?? {})) {
        if (
          !remote ||
          remote.length > 255 ||
          [
            "__proto__",
            "constructor",
            "prototype",
            "undefined",
            "null",
          ].includes(remote)
        )
          throw new IssueInputError("Invalid remote mapping key.");
        if (kind === "fields" && trackerReservedFields.includes(remote))
          throw new IssueInputError(
            "Use dedicated mappings for built-in fields.",
          );
        if (local === null) continue;
        if (!options[kind].includes(local) || used.has(local))
          throw new IssueInputError(
            `Choose a distinct project value for each ${kind === "issueTypes" ? "issue type" : kind} mapping.`,
          );
        used.add(local);
      }
    }
  }
  async function timingForPush(
    row: typeof issue.$inferSelect,
    c: Config,
    overwrite: boolean,
    remote?: YTIssue,
    link?: typeof entity.$inferSelect,
  ) {
    const values = exportTrackerTiming(row);
    const changed = trackerTimingKeys.filter((key) =>
      !c.mappings.fields[key] &&
      (key === "estimation" ? row.estimateTime : values[key]) !== (remote ? trackerTimingValue(remote, key) : null),
    );
    // Older links have no timing baseline. Only replace populated Tracker
    // fields after an edit to that field or an explicit overwrite.
    const replacesTrackerTiming = (key: (typeof trackerTimingKeys)[number]) =>
      remote && trackerTimingValue(remote, key) !== null;
    const history = link && link.localUpdatedAt.getTime() !== 0 && !overwrite && changed.some(replacesTrackerTiming)
      ? await db.select({ changes: issueHistory.changes }).from(issueHistory).where(and(
        eq(issueHistory.issueId, row.id), eq(issueHistory.entityType, "issue"),
        eq(issueHistory.action, "updated"), gt(issueHistory.createdAt, link.localUpdatedAt),
        lte(issueHistory.createdAt, row.updatedAt),
      ))
      : [];
    const payload: YTIssueUpdate = {};
    for (const key of changed) {
      if (overwrite || !replacesTrackerTiming(key) || history.some(({ changes }) => changes[trackerTimingFields[key]]))
        payload[key] = values[key];
    }
    return payload;
  }
  async function importIssue(
    actor: string,
    c: Config,
    remote: YTIssue,
    overwriteConflicts: boolean,
  ) {
    const result = await db.transaction(async (tx) => {
      const p = await issueAccess(tx, actor, c.projectId, true, true);
      const [link] = await tx
        .select()
        .from(entity)
        .where(
          and(
            eq(entity.integrationId, c.id),
            eq(entity.entityType, "issue"),
            eq(entity.externalId, String(remote.id)),
          ),
        );
      const [current] = link
        ? await tx.select().from(issue).where(eq(issue.id, link.localId)).for("update")
        : [];
      if (current?.deletedAt) return current.id;
      const createdAt = trackerCreationDate(remote.createdAt);
      const mappedTypeId = current?.issueTypeId == null && remote.type
        ? c.mappings.issueTypes?.[String(remote.type.id)]
        : undefined;
      const [type] = mappedTypeId
        ? await tx.select({ id: issueType.id }).from(issueType).where(and(
            eq(issueType.id, mappedTypeId), eq(issueType.projectId, p.id), isNull(issueType.deletedAt),
          ))
        : [];
      const importedTypeId = type?.id;
      if (current) await correctIssueAuthor(tx, c, current, remote);
      const now = new Date(
        Math.max(Date.now(), (current?.updatedAt.getTime() ?? 0) + 1),
      );
      if (current && link) {
        await repairIssueCreation(tx, current, link, createdAt);
        const remoteUnchanged = link.remoteUpdatedAt === remote.updatedAt;
        const localEdited = link.pendingTransition || current.updatedAt.getTime() !== link.localUpdatedAt.getTime();
        if (!overwriteConflicts && (remoteUnchanged || localEdited)) {
          const conflict = remoteUnchanged ? null : new IssueConflictError(
            `${remote.key} has local edits. Push them before importing remote changes.`,
          );
          // Fill blank timing fields on older links even when Tracker's last
          // update predates timing sync. Leave pending local edits alone.
          const timing = localEdited ? {} : importTrackerTiming(remote, c.mappings.fields, current, true);
          const patch = { ...timing, ...(importedTypeId && { issueTypeId: importedTypeId }) };
          const before = { ...current, startAt: issueTimestamp(current.startAt), finishAt: issueTimestamp(current.finishAt) };
          const changes = Object.fromEntries(
            Object.entries(patch).flatMap(([key, after]) => {
              const value = before[key as keyof typeof before];
              return value === after ? [] : [[key, { before: value, after }]];
            }),
          ) as HistoryChanges;
          if (Object.keys(changes).length) {
            if (changes.estimateTime) await keepSprintResults(tx, p.id, { issueId: current.id });
            const [row] = await tx.update(issue).set({ ...patch, updatedAt: now }).where(eq(issue.id, current.id)).returning();
            if (!localEdited)
              await tx.update(entity).set({ localUpdatedAt: now }).where(identity(c, "issue", current.id));
            await tx.insert(issueHistory).values({
              issueId: current.id,
              actorUserId: actor,
              action: "updated",
              createdAt: now,
              changes,
            });
            if (changes.estimateTime || changes.startAt || changes.finishAt)
              await webhooks?.issueChanged(tx, { type: "system" }, row!, current);
          }
          // Worklogs can import independently of a conflict on the issue fields.
          return { issueId: current.id, conflict };
        }
      }
      const stateId =
        c.mappings.statuses[String(remote.status?.id)] ??
        c.mappings.statuses[remote.status?.key ?? ""];
      if (!stateId)
        throw new IssueInputError(
          `Map status ${remote.status?.display ?? remote.status?.key ?? "unknown"} before importing ${remote.key}.`,
        );
      const fieldValues = { ...current?.fieldValues };
      const fields = await tx
        .select()
        .from(projectField)
        .where(
          and(eq(projectField.projectId, p.id), isNull(projectField.deletedAt)),
        );
      for (const [key, id] of Object.entries(c.mappings.fields)) {
        if (!id) continue;
        const field = fields.find((f) => f.id === id);
        if (!field)
          throw new IssueInputError(
            `Mapped project field ${id} for Tracker field ${key} was deleted. Update the field mapping.`,
          );
        const value = remote[key];
        if (field.type === "user")
          fieldValues[id] = value
            ? (c.mappings.users[
                trackerUserId(value as { id?: string; uid?: number })
              ] ?? null)
            : null;
        else if (value === undefined || value === null) fieldValues[id] = null;
        else if (
          field.type === "text" &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          typeof (value as { display?: unknown }).display === "string"
        )
          fieldValues[id] = (value as { display: string }).display;
        else if (typeof value === "string" || typeof value === "number")
          fieldValues[id] = value;
        else
          throw new IssueInputError(
            `Tracker field ${key} cannot be imported into ${field.name}.`,
          );
      }
      await validateFieldValues(tx, p.id, fieldValues);
      const assigneeId = remote.assignee
        ? (c.mappings.users[trackerUserId(remote.assignee)] ?? null)
        : null;
      const importedDescription = remote.description ?? "";
      const values = {
        title: remote.summary,
        description: current && matchesProjectFileLabels(current.description, importedDescription)
          ? current.description : importedDescription,
        ...importTrackerTiming(remote, c.mappings.fields, current),
        stateId,
        priorityId:
          c.mappings.priorities[String(remote.priority?.id)] ??
          c.mappings.priorities[remote.priority?.key ?? ""] ??
          null,
        assigneeId,
        issueTypeId: current?.issueTypeId ?? importedTypeId ?? null,
        fieldValues,
        externalId: String(remote.id),
        externalKey: remote.key,
      };
      if (!values.title || values.title.length > ISSUE_TITLE_MAX_LENGTH)
        throw new IssueInputError(
          `Yandex title must contain 1–${ISSUE_TITLE_MAX_LENGTH} characters (received ${values.title?.length ?? 0}).`,
        );
      if (values.description.length > ISSUE_DESCRIPTION_MAX_LENGTH)
        throw new IssueInputError(
          `Yandex description has ${values.description.length} characters; Spectron allows ${ISSUE_DESCRIPTION_MAX_LENGTH.toLocaleString("en-US")}.`,
        );
      let row: typeof issue.$inferSelect;
      if (current && (current.stateId !== values.stateId || current.estimateTime !== values.estimateTime))
        await keepSprintResults(tx, p.id, { issueId: current.id });
      if (current)
        [row] = (await tx
          .update(issue)
          .set({ ...values, updatedAt: now })
          .where(eq(issue.id, current.id))
          .returning()) as [typeof issue.$inferSelect];
      else {
        await tx
          .update(project)
          .set({ issueCounter: p.issueCounter + 1 })
          .where(eq(project.id, p.id));
        [row] = (await tx
          .insert(issue)
          .values({
            ...values,
            projectId: p.id,
            number: p.issueCounter + 1,
            createdAt,
            ...await trackerAuthor(tx, c, remote.createdBy),
            updatedAt: trackerDate(remote.updatedAt) ?? createdAt,
          })
          .returning()) as [typeof issue.$inferSelect];
      }
      // Tracker moved an issue that came from Sentry: tell Sentry too.
      if (current) await queueSyncedSentryStatus(tx, row.id, current.stateId, row.stateId);
      const before = { ...current, startAt: issueTimestamp(current?.startAt), finishAt: issueTimestamp(current?.finishAt) };
      await tx.insert(issueHistory).values({
        issueId: row.id,
        actorUserId: actor,
        action: current ? "updated" : "created",
        createdAt: current ? now : createdAt,
        changes: Object.fromEntries(
          Object.entries(values)
            .filter(
              ([key, value]) =>
                JSON.stringify(before[key as keyof typeof before] ?? null) !== JSON.stringify(value),
            )
            .map(([key, value]) => [
              key,
              {
                before: before[key as keyof typeof before] ?? null,
                after: value,
              },
            ]),
        ) as HistoryChanges,
      });
      const checkpoint = {
        integrationId: c.id,
        entityType: "issue" as const,
        localId: row.id,
        externalId: String(remote.id),
        externalKey: remote.key,
        localUpdatedAt: row.updatedAt,
        remoteUpdatedAt: remote.updatedAt,
        pendingTransition: false,
      };
      await tx
        .insert(entity)
        .values(checkpoint)
        .onConflictDoUpdate({
          target: [entity.integrationId, entity.entityType, entity.localId],
          set: checkpoint,
        });
      await webhooks?.issueChanged(tx, { type: "system" }, row, current);
      return row.id;
    });
    return typeof result === "string" ? { issueId: result, conflict: null } : result;
  }
  async function importComments(
    actor: string,
    c: Config,
    client: YandexTrackerClient,
    remote: YTIssue,
    issueId: string,
    overwriteConflicts: boolean,
  ) {
    for (const comment of await client.getComments(remote.key))
      await db.transaction(async (tx) => {
        await issueAccess(tx, actor, c.projectId, true, true);
        const [parent] = await tx
          .select()
          .from(issue)
          .where(eq(issue.id, issueId));
        if (parent?.deletedAt) return;
        const externalId = `${remote.id}:${comment.id}`;
        const [link] = await tx
          .select()
          .from(entity)
          .where(
            and(
              eq(entity.integrationId, c.id),
              eq(entity.entityType, "comment"),
              eq(entity.externalId, externalId),
            ),
          );
        const markerId = comment.text.match(
          /<!-- spectron-comment:([^>]+) -->/,
        )?.[1];
        if (!link && markerId) {
          const [pending] = await tx
            .select()
            .from(issueComment)
            .where(
              and(
                eq(issueComment.id, markerId),
                eq(issueComment.issueId, issueId),
                isNull(issueComment.externalId),
              ),
            );
          if (pending) {
            if (projectFileLinkLabels(plain(pending.body)) !== stripMarker(comment.text))
              throw new IssueConflictError(
                `${remote.key}: an unsynced comment has local changes. Push it before importing.`,
              );
            await tx.insert(entity).values({
              integrationId: c.id,
              entityType: "comment",
              localId: pending.id,
              externalId,
              externalKey: String(comment.id),
              preserveAuthor: true,
              localUpdatedAt: pending.updatedAt,
              remoteUpdatedAt: comment.updatedAt,
            });
            await tx
              .update(issueComment)
              .set({
                externalId: String(comment.id),
                updatedAt: sql`${issueComment.updatedAt}`,
              })
              .where(eq(issueComment.id, pending.id));
            return;
          }
        }
        const [current] = link
          ? await tx
              .select()
              .from(issueComment)
              .where(eq(issueComment.id, link.localId))
          : [];
        if (current?.deletedAt) return;
        if (current && link && !markerId && !link.preserveAuthor) {
          const createdAt = trackerCreationDate(comment.createdAt);
          const author = await hasTrackerAuthor(tx, c, current.externalAuthorId, comment.createdBy)
            ? undefined : await trackerAuthor(tx, c, comment.createdBy);
          const [creation] = await tx.select({
            id: issueHistory.id, createdAt: issueHistory.createdAt, sourceDate: issueHistorySourceDate.createdAt,
          }).from(issueHistory)
            .leftJoin(issueHistorySourceDate, eq(issueHistorySourceDate.historyId, issueHistory.id))
            .where(and(eq(issueHistory.issueId, issueId), eq(issueHistory.entityType, "comment"),
              eq(issueHistory.entityId, current.id), eq(issueHistory.action, "created"))).limit(1);
          const historyNeedsRepair = creation && (creation.sourceDate ?? creation.createdAt).getTime() !== createdAt.getTime();
          const keepRevision = !historyNeedsRepair || !!creation.sourceDate || current.updatedAt.getTime() !== creation.createdAt.getTime()
            || current.updatedAt.getTime() !== link.localUpdatedAt.getTime();
          const updatedAt = keepRevision ? current.updatedAt : (trackerDate(link.remoteUpdatedAt) ?? createdAt);
          if (author || current.createdAt.getTime() !== createdAt.getTime() || !keepRevision)
            await tx.update(issueComment).set({ ...author, createdAt, updatedAt }).where(eq(issueComment.id, current.id));
          if (!keepRevision)
            await tx.update(entity).set({ localUpdatedAt: updatedAt }).where(identity(c, "comment", current.id));
          if (historyNeedsRepair)
            await saveHistorySourceDate(tx, creation.id, createdAt);
        }
        if (!overwriteConflicts && link?.remoteUpdatedAt === comment.updatedAt)
          return;
        if (
          !overwriteConflicts &&
          current &&
          link &&
          current.updatedAt.getTime() !== link.localUpdatedAt.getTime()
        )
          throw new IssueConflictError(
            `A comment on ${remote.key} has local edits.`,
          );
        const importedText = stripMarker(comment.text);
        if (current && link && matchesProjectFileLabels(plain(current.body), importedText)) {
          await tx.update(entity).set({ localUpdatedAt: current.updatedAt, remoteUpdatedAt: comment.updatedAt })
            .where(identity(c, "comment", current.id));
          return;
        }
        const body: CommentBody = [{ type: "text", text: importedText }];
        const now = new Date(
          Math.max(Date.now(), (current?.updatedAt.getTime() ?? 0) + 1),
        );
        const createdAt = current ? current.createdAt : trackerCreationDate(comment.createdAt);
        const [row] = current
          ? await tx
              .update(issueComment)
              .set({ body, updatedAt: now })
              .where(eq(issueComment.id, current.id))
              .returning()
          : await tx
              .insert(issueComment)
              .values({
                projectId: c.projectId,
                issueId,
                createdAt,
                updatedAt: trackerDate(comment.updatedAt) ?? createdAt,
                ...await trackerAuthor(tx, c, comment.createdBy),
                body,
                externalId: String(comment.id),
              })
              .returning();
        const values = {
          integrationId: c.id,
          entityType: "comment" as const,
          localId: row!.id,
          externalId,
          externalKey: String(comment.id),
          localUpdatedAt: row!.updatedAt,
          remoteUpdatedAt: comment.updatedAt,
        };
        await tx
          .insert(entity)
          .values(values)
          .onConflictDoUpdate({
            target: [entity.integrationId, entity.entityType, entity.localId],
            set: values,
          });
        await tx.insert(issueHistory).values({
          issueId,
          entityType: "comment",
          entityId: row!.id,
          actorUserId: actor,
          action: current ? "updated" : "created",
          createdAt: current ? now : createdAt,
          changes: { body: { before: current?.body ?? null, after: body } },
        });
        await webhooks?.commentChanged(tx, { type: "system" }, row!, current);
      });
  }
  async function withSyncLock<T>(projectId: string, work: () => Promise<T>, scheduled = false) {
    // Session advisory locks do not hold an idle transaction during HTTP requests.
    // Two database-wide slots bound Tracker concurrency across API replicas.
    const guard = await db.$client.connect();
    let slot: string | undefined;
    let projectLocked = false;
    let broken = false;
    try {
      // Leave the second slot available for manual syncs and outbound work.
      for (let index = 0; index < (scheduled ? 1 : 2); index++) {
        const key = `tracker:sync-slot:${index}`;
        const result = await guard.query(
          "select pg_try_advisory_lock(hashtext($1)) as locked",
          [key],
        );
        if (result.rows[0]?.locked) {
          slot = key;
          break;
        }
      }
      if (!slot)
        throw new TrackerSyncBusyError(
          "Two Tracker sync operations are running. Try again when one finishes.",
        );
      const result = await guard.query(
        "select pg_try_advisory_lock(hashtext($1)) as locked",
        [`tracker:${projectId}`],
      );
      projectLocked = !!result.rows[0]?.locked;
      if (!projectLocked)
        throw new TrackerSyncBusyError(
          "Integration is busy. Try again after the current operation finishes.",
        );
      return await work();
    } finally {
      try {
        if (projectLocked)
          await guard.query("select pg_advisory_unlock(hashtext($1))", [
            `tracker:${projectId}`,
          ]);
        if (slot)
          await guard.query("select pg_advisory_unlock(hashtext($1))", [
            slot,
          ]);
      } catch {
        broken = true;
      }
      guard.release(broken);
    }
  }
  async function switchedOff(c: Config) {
    const [now] = await db.select({ enabled: integration.enabled, stops: integration.stops })
      .from(integration).where(eq(integration.id, c.id));
    return !now?.enabled || now.stops !== c.stops;
  }
  async function importWorklogs(
    actor: string, c: Config, client: YandexTrackerClient, remote: YTIssue, issueId: string, overwrite: boolean,
  ) {
    const logs = await client.getWorklogs(remote.key);
    if (!Array.isArray(logs))
      throw new IssueInputError("Tracker returned an invalid worklog list.");
    const byId = new Map<string, YTWorklog>();
    for (const log of logs) {
      if (!log || !/^\d+$/.test(String(log.id)) || (log.issue && log.issue.key !== remote.key))
        throw new IssueInputError("Tracker returned a worklog with an invalid issue or ID.");
      const id = trackerWorklogExternalId(issueId, log.id);
      if (byId.has(id)) throw new IssueInputError("Tracker returned a duplicate worklog ID.");
      byId.set(id, log);
    }

    const conflicts = await db.transaction(async (tx) => {
      await issueAccess(tx, actor, c.projectId, true, true);
      const [parent] = await tx.select({ id: issue.id }).from(issue).where(and(
        eq(issue.id, issueId), eq(issue.projectId, c.projectId), isNull(issue.deletedAt),
      ));
      if (!parent) return [];
      const links = await tx.select({ link: worklogLink, row: issueWorklog }).from(worklogLink)
        .innerJoin(issueWorklog, eq(issueWorklog.id, worklogLink.localId))
        .where(and(eq(worklogLink.provider, "tracker"), eq(worklogLink.projectId, c.projectId), eq(issueWorklog.issueId, issueId)));
      const linked = new Map(links.map(entry => [entry.link.externalId, entry]));
      const pendingCreate = links.some(({ link }) => link.pendingCreate);
      const problems: string[] = [];
      let blockedByPending = false;
      for (const [externalId, log] of byId) {
        const entry = linked.get(externalId);
        const existing = entry?.row;
        const importedAt = entry?.link.importedLocalUpdatedAt;
        // An outbound checkpoint already represents this record, including its local worker.
        if ((entry && !importedAt) || existing?.deletedAt) continue;
        if (!entry && pendingCreate) {
          blockedByPending = true;
          continue;
        }
        const remoteVersion = stable(log);
        if (entry && importedAt && !overwrite) {
          if (entry.link.remoteVersion === remoteVersion) continue;
          if (entry.row.updatedAt.getTime() !== importedAt.getTime()) {
            problems.push(`Worklog ${log.id} changed in Spectron and Tracker.`);
            continue;
          }
        }
        const startedAt = trackerDate(log.start);
        const createdAt = trackerDate(log.createdAt);
        const durationSeconds = typeof log.duration === "string" ? parseTrackerDuration(log.duration) : undefined;
        if (!startedAt || !createdAt || !durationSeconds || (log.comment != null && typeof log.comment !== "string"))
          throw new IssueInputError(`Tracker returned an invalid worklog ${log.id}.`);
        const { externalAuthorId } = await trackerAuthor(tx, c, log.createdBy);
        const values = { workerUserId: null, externalWorkerId: externalAuthorId, startedAt, durationSeconds, description: log.comment ?? "" };
        const changes = historyChanges(
          existing ? worklogFields(existing) : {},
          { ...worklogFields(values), ...(!existing && { recordedBy: actor }) },
        );
        let row = existing;
        if (!existing) {
          [row] = await tx.insert(issueWorklog).values({
            ...values, projectId: c.projectId, issueId, externalId: String(log.id),
            recordedBy: actor, createdAt, updatedAt: trackerDate(log.updatedAt) ?? createdAt,
          }).returning();
        } else if (Object.keys(changes).length) {
          const updatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
          [row] = await tx.update(issueWorklog).set({ ...values, updatedAt }).where(eq(issueWorklog.id, existing.id)).returning();
        }
        if (Object.keys(changes).length) {
          const [event] = await tx.insert(issueHistory).values({
            issueId, entityType: "worklog", entityId: row!.id, actorUserId: actor,
            action: existing ? "updated" : "created", changes,
          }).returning({ id: issueHistory.id });
          if (!existing) await saveHistorySourceDate(tx, event!.id, createdAt);
        }
        const checkpoint = { remoteVersion, importedLocalUpdatedAt: row!.updatedAt };
        if (entry) {
          await tx.update(worklogLink).set(checkpoint).where(eq(worklogLink.id, entry.link.id));
        } else {
          await tx.insert(worklogLink).values({ provider: "tracker", projectId: c.projectId, localId: row!.id, externalId, ...checkpoint });
        }
      }

      for (const { link, row } of links) {
        if (!link.externalId || !link.importedLocalUpdatedAt || byId.has(link.externalId) || row.deletedAt) continue;
        if (!overwrite && row.updatedAt.getTime() !== link.importedLocalUpdatedAt.getTime()) {
          problems.push(`Worklog ${row.externalId} was deleted in Tracker and changed in Spectron.`);
          continue;
        }
        const deletedAt = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
        await tx.update(issueWorklog).set({ deletedAt, updatedAt: deletedAt }).where(eq(issueWorklog.id, row.id));
        await tx.update(worklogLink).set({ remoteVersion: "deleted", importedLocalUpdatedAt: deletedAt }).where(eq(worklogLink.id, link.id));
        await tx.insert(issueHistory).values({
          issueId, entityType: "worklog", entityId: row.id, actorUserId: actor, action: "deleted",
          changes: { deletedAt: { before: null, after: deletedAt.toISOString() } },
        });
      }
      if (blockedByPending) problems.push("Resolve the unconfirmed Tracker worklog export before importing new worklogs for this issue.");
      return problems;
    });
    if (conflicts.length) throw new IssueConflictError(conflicts.join(" "));
  }

  async function importQueue(
    actor: string, c: Config, overwriteConflicts: boolean,
    schedule?: { updatedAfter: Date | undefined; shouldStop: () => boolean; runStartedAt: Date; scanStartedAt: Date },
    /** One linked issue instead of the whole queue. */
    only?: { id: string; key: string },
  ) {
    const client = factory(c);
    let processed = 0;
    let scanned = false;
    let yielded = false;
    let stopped = false;
    const errors: string[] = [];
    const checkedWorklogIssues = new Set<string>();
    const retries = eq(trackerImportRetry.integrationId, c.id);
    const clearRetry = (id: string) => db.delete(trackerImportRetry)
      .where(and(retries, eq(trackerImportRetry.externalId, id)));
    const halted = async () => {
      if (stopped) return true;
      if (!schedule?.shouldStop()) {
        if (!await switchedOff(c)) return false;
        errors.push(stoppedResult(processed));
      }
      stopped = true;
      return true;
    };
    async function yieldToExport() {
      if (!schedule) return false;
      const [waiting] = await db.select({ id: integration.id }).from(integration)
        .where(and(eq(integration.id, c.id), dueExports(new Date())));
      yielded = !!waiting;
      return yielded;
    }
    async function saveFullScanCursor(cursor: string | null) {
      if (!schedule) return;
      await db.update(integration).set({
        scheduledFullScanCursor: cursor, scheduledFullScanStartedAt: cursor ? schedule.scanStartedAt : null,
      }).where(and(eq(integration.id, c.id), eq(integration.lastScheduledAt, schedule.runStartedAt)));
    }
    async function recordFailure(externalId: string, externalKey: string, failures: unknown[], previousAttempts = 0) {
      const messages = new Set(failures.map(error => error instanceof IssueInputError || error instanceof IssueConflictError
        ? error.message
        : "import failed. Retry after checking Tracker access."));
      errors.push(`${externalKey}: ${[...messages].join(" ")}`);
      if (schedule) {
        const attempts = previousAttempts + 1;
        const delay = Math.min(importRetryMaxDelayMs, importRetryDelayMs * 2 ** previousAttempts);
        const availableAt = new Date(Date.now() + delay);
        await db.insert(trackerImportRetry).values({ integrationId: c.id, externalId, externalKey, availableAt, attempts })
          .onConflictDoUpdate({ target: [trackerImportRetry.integrationId, trackerImportRetry.externalId], set: { externalKey, availableAt, attempts } });
      }
    }
    let onlyFailures: unknown[] = [];
    async function importOne(remote: YTIssue, retry?: typeof trackerImportRetry.$inferSelect) {
      const failures: unknown[] = [];
      try {
        const { issueId, conflict } = await importIssue(actor, c, remote, overwriteConflicts);
        if (schedule) checkedWorklogIssues.add(issueId);
        await importWorklogs(actor, c, client, remote, issueId, overwriteConflicts)
          .catch((error: unknown) => { failures.push(error); });
        // One issue: comments still come in, so every conflict shows before a side is picked.
        if (conflict && !only) throw conflict;
        if (conflict) failures.push(conflict);
        await importComments(actor, c, client, remote, issueId, overwriteConflicts);
        if (files) for (const attachment of await client.getAttachments(remote.key)) {
          const externalId = `yandex:${c.id}:${attachment.id}`;
          const imported = { externalId, createdAt: trackerDate(attachment.createdAt) };
          const [saved] = await db.select({ id: schema.projectFile.id }).from(schema.projectFile).where(and(
            eq(schema.projectFile.projectId, c.projectId), eq(schema.projectFile.externalId, externalId),
          ));
          if (saved) {
            await files.link(actor, {
              projectId: c.projectId, issueId, sourceProjectId: c.projectId, projectFileId: saved.id,
            }, imported);
          } else {
            await files.upload(actor, c.projectId, attachment.name,
              await client.downloadAttachment(remote.key, String(attachment.id), attachment.name),
              attachment.size, { attachToIssueId: issueId, imported });
          }
        }
      } catch (error) {
        failures.unshift(error);
      }
      onlyFailures = failures;
      if (failures.length) {
        await recordFailure(String(remote.id), remote.key, failures, retry?.attempts);
        return;
      }
      if (retry) await clearRetry(String(remote.id));
      processed++;
    }
    // Worklog-only edits don't always advance the issue's updatedAt in Tracker.
    // Sweep a bounded slice of linked issues alongside the incremental issue scan.
    async function sweepWorklogs(run: NonNullable<typeof schedule>) {
      const links = await db.select({
        issueId: entity.localId, externalId: entity.externalId, externalKey: entity.externalKey,
      }).from(entity)
        .innerJoin(issue, eq(issue.id, entity.localId))
        .leftJoin(trackerImportRetry, and(retries, eq(trackerImportRetry.externalId, entity.externalId)))
        .where(and(
          eq(entity.integrationId, c.id), eq(entity.entityType, "issue"), isNull(issue.deletedAt),
          isNull(trackerImportRetry.externalId),
          c.worklogImportCursor ? gt(entity.localId, c.worklogImportCursor) : undefined,
        )).orderBy(asc(entity.localId)).limit(scheduledWorklogPageSize + 1);
      let cursor = c.worklogImportCursor;
      let visited = 0;
      for (const link of links.slice(0, scheduledWorklogPageSize)) {
        if (await halted() || await yieldToExport()) break;
        if (!checkedWorklogIssues.has(link.issueId)) {
          try {
            const remote = await client.getIssue(link.externalId);
            if (remote.queue ? remote.queue.key === c.queue : remote.key.startsWith(`${c.queue}-`))
              await importWorklogs(actor, c, client, remote, link.issueId, false);
          } catch (error) {
            if (!(error instanceof YTApiError && error.status === 404))
              await recordFailure(link.externalId, link.externalKey ?? link.externalId, [error]);
          }
        }
        cursor = link.issueId;
        visited++;
      }
      if (visited === links.length && !await halted()) cursor = null;
      if (cursor !== c.worklogImportCursor) await db.update(integration).set({ worklogImportCursor: cursor })
        .where(and(eq(integration.id, c.id), eq(integration.stops, c.stops), eq(integration.lastScheduledAt, run.runStartedAt)));
    }
    async function importByReference(
      { externalId, externalKey }: { externalId: string; externalKey: string },
      retry?: typeof trackerImportRetry.$inferSelect,
    ) {
      let remote: YTIssue;
      try {
        remote = await client.getIssue(externalId);
      } catch (error) {
        if (error instanceof YTApiError && error.status === 404) {
          if (retry) await clearRetry(externalId);
        } else {
          await recordFailure(externalId, externalKey, [error], retry?.attempts);
        }
        return true;
      }
      if (await halted()) return false;
      if (remote.queue ? remote.queue.key === c.queue : remote.key.startsWith(`${c.queue}-`)) {
        await importOne(remote, retry);
      } else if (retry) {
        await clearRetry(externalId);
      }
      return true;
    }
    async function drainIncrementalScan(updatedAfter: Date, scan: NonNullable<typeof schedule>) {
      const queued = eq(trackerIncrementalIssue.integrationId, c.id);
      if (!c.scheduledIncrementalStartedAt) {
        // Snapshot discovery is fast and holds no database transaction. Persist
        // only issue references before importing anything from the snapshot.
        const refs = await client.getUpdatedIssueRefs(c.queue, updatedAfter, halted);
        if (!refs || await halted()) return false;
        const saved = await db.transaction(async tx => {
          const [current] = await tx.update(integration).set({ scheduledIncrementalStartedAt: scan.scanStartedAt })
            .where(and(eq(integration.id, c.id), eq(integration.lastScheduledAt, scan.runStartedAt),
              eq(integration.enabled, true), eq(integration.stops, c.stops)))
            .returning({ id: integration.id });
          if (!current) return false;
          for (let offset = 0; offset < refs.length; offset += 1000) {
            await tx.insert(trackerIncrementalIssue).values(
              refs.slice(offset, offset + 1000).map(ref => ({ ...ref, integrationId: c.id })),
            );
          }
          return true;
        });
        if (!saved) return false;
      }
      while (!await halted()) {
        const batch = await db.select({ ref: trackerIncrementalIssue, retry: trackerImportRetry })
          .from(trackerIncrementalIssue)
          .leftJoin(trackerImportRetry, and(retries, eq(trackerImportRetry.externalId, trackerIncrementalIssue.externalId)))
          .where(queued).orderBy(asc(trackerIncrementalIssue.externalId)).limit(scheduledPageSize);
        if (!batch.length) return true;
        if (await yieldToExport()) return false;
        for (const { ref, retry } of batch) {
          if (await halted()) return false;
          if (!retry || retry.availableAt <= new Date()) {
            if (!await importByReference(ref, retry ?? undefined)) return false;
          }
          await db.delete(trackerIncrementalIssue).where(and(queued, eq(trackerIncrementalIssue.externalId, ref.externalId)));
        }
      }
      return false;
    }
    if (only) {
      let remote: YTIssue;
      try {
        remote = await client.getIssue(only.id);
      } catch (error) {
        if (error instanceof YTApiError && (error.status === 404 || error.status === 403))
          throw new IssueInputError(`${only.key} is gone from Tracker, or the token’s owner cannot see it.`);
        throw error;
      }
      if (!(remote.queue ? remote.queue.key === c.queue : remote.key.startsWith(`${c.queue}-`)))
        throw new IssueInputError(`${only.key} moved to ${remote.key}, outside ${c.queue}, so it no longer syncs with this project.`);
      if (await halted()) throw new IssueInputError(turnedOff);
      const [retry] = await db.select().from(trackerImportRetry)
        .where(and(retries, eq(trackerImportRetry.externalId, String(remote.id))));
      await importOne(remote, retry);
      return { processed, errors, scanned, waiting: 0, yielded, failures: onlyFailures };
    }
    if (schedule?.updatedAfter) {
      scanned = await drainIncrementalScan(schedule.updatedAfter, schedule);
    } else {
      let cursor = c.scheduledFullScanCursor;
      pages: for (let page = 1; ; page++) {
        if (await halted() || await yieldToExport()) break;
        let result: { issues: YTIssue[]; hasMore: boolean };
        if (schedule) {
          try {
            const next = await client.getQueueIssuesPage(c.queue, cursor ?? undefined, scheduledPageSize);
            cursor = next.nextCursor;
            result = { issues: next.issues, hasMore: !!cursor };
          } catch (error) {
            // A vanished continuation can be retried from the start on the next run.
            if (cursor && error instanceof YTApiError && (error.status === 400 || error.status === 404))
              await saveFullScanCursor(null);
            throw error;
          }
        } else {
          result = await client.getIssuesPaginated({ queue: c.queue, page });
        }
        const inRetry = new Map<string, typeof trackerImportRetry.$inferSelect>();
        if (schedule && result.issues.length) {
          const pending = await db.select().from(trackerImportRetry).where(and(
            retries, inArray(trackerImportRetry.externalId, result.issues.map(remote => String(remote.id))),
          ));
          for (const row of pending) inRetry.set(row.externalId, row);
        }
        for (const remote of result.issues) {
          if (await halted()) break pages;
          const retry = inRetry.get(String(remote.id));
          if (!retry || retry.availableAt <= new Date()) await importOne(remote, retry);
        }
        if (schedule && cursor) await saveFullScanCursor(cursor);
        if (!result.hasMore) {
          scanned = true;
          break;
        }
      }
    }
    let waiting = 0;
    if (schedule && scanned) {
      // Retries remain pending across restarts and do not hold back the queue search.
      const due = await db.select().from(trackerImportRetry)
        .where(and(retries, lte(trackerImportRetry.availableAt, new Date())))
        .orderBy(asc(trackerImportRetry.availableAt), asc(trackerImportRetry.externalId)).limit(25);
      for (const pending of due) {
        if (await halted() || await yieldToExport()) break;
        if (!await importByReference(pending, pending)) break;
      }
      if (schedule.updatedAfter && !yielded && !await halted()) await sweepWorklogs(schedule);
      const [count] = await db.select({ value: sql<number>`count(*)::int` }).from(trackerImportRetry).where(retries);
      waiting = count?.value ?? 0;
    }
    return { processed, errors, scanned, waiting, yielded, failures: [] as unknown[] };
  }
  type PushTarget = { issueId: string; commentId?: string; worklogId?: string; remove?: boolean; reconcileId?: string; since?: number };
  // Callers hold the sync lock.
  async function pushIssues(actor: string, c: Config, overwriteConflicts: boolean, target?: PushTarget) {
    const client = factory(c);
    let processed = 0;
    const errors: string[] = [];
    const rows = await db
      .select()
      .from(issue)
      .where(
        and(eq(issue.projectId, c.projectId), isNull(issue.deletedAt), target ? eq(issue.id, target.issueId) : undefined),
      );
    for (const row of rows) {
      if (await switchedOff(c)) {
        if (target) throw new IssueInputError(turnedOff);
        errors.push(stoppedResult(processed));
        break;
      }
      try {
        const [link] = await db
          .select()
          .from(entity)
          .where(identity(c, "issue", row.id));
        let remote = link
          ? await client.getIssue(link.externalKey!)
          : undefined;
        if (
          (!target?.commentId && !target?.worklogId) && (overwriteConflicts ||
          !link ||
          link.pendingTransition ||
          row.updatedAt.getTime() !== link.localUpdatedAt.getTime())
        ) {
          if (
            !overwriteConflicts &&
            remote &&
            link &&
            remote.updatedAt !== link.remoteUpdatedAt
          )
            throw new IssueConflictError(
              `${row.externalKey}: Tracker changed. Import before pushing; resolve simultaneous edits first.`,
            );
          const status = reverseMapping(c.mappings.statuses, row.stateId);
          if (!status)
            throw new IssueInputError(
              `${row.title}: map its status before pushing.`,
            );
          const payload: YTIssueUpdate = {
            summary: row.title,
            description: projectFileLinkLabels(row.description),
            ...await timingForPush(row, c, overwriteConflicts, remote, link),
          };
          if (row.priorityId) {
            const id = reverseMapping(
              c.mappings.priorities,
              row.priorityId,
            );
            if (!id)
              throw new IssueInputError(
                `${row.title}: map its priority.`,
              );
            payload.priority = { id };
          } else if (
            remote &&
            c.mappings.priorities[String(remote.priority?.id)]
          )
            payload.priority = null;
          if (row.assigneeId) {
            const id = reverseMapping(c.mappings.users, row.assigneeId);
            if (!id)
              throw new IssueInputError(
                `${row.title}: map its assignee.`,
              );
            payload.assignee = { id };
          } else if (
            remote?.assignee &&
            c.mappings.users[trackerUserId(remote.assignee)]
          )
            payload.assignee = null;
          const fields = await db
            .select()
            .from(projectField)
            .where(
              and(
                eq(projectField.projectId, c.projectId),
                isNull(projectField.deletedAt),
              ),
            );
          for (const [key, id] of Object.entries(c.mappings.fields))
            if (id) {
              const value = row.fieldValues[id] ?? null;
              if (
                fields.find((f) => f.id === id)?.type === "user" &&
                value !== null
              ) {
                const remoteUser = reverseMapping(
                  c.mappings.users,
                  String(value),
                );
                if (!remoteUser)
                  throw new IssueInputError(
                    `${row.title}: map the user in field ${key}.`,
                  );
                payload[key] = { id: remoteUser };
              } else if (
                remote &&
                typeof remote[key] === "object" &&
                remote[key] !== null &&
                !Array.isArray(remote[key]) &&
                typeof (remote[key] as { display?: unknown }).display ===
                  "string"
              ) {
                if (
                  value !== null &&
                  value !== (remote[key] as { display: string }).display
                )
                  throw new IssueInputError(
                    `${remote.key}: change reference field ${key} in Tracker, then import it.`,
                  );
                // Retain the remote reference when another local field changes.
              } else payload[key] = value;
            }
          if (remote)
            remote = await client.updateIssue(
              remote.key,
              payload,
              remote.version,
            );
          else {
            // A stable unique value allows recovery when the create response is lost.
            remote = await client.findByUnique(row.id);
            if (!remote)
              remote = await client.createIssue({
                ...payload,
                queue: c.queue,
                summary: row.title,
                unique: row.id,
              } as Parameters<YandexTrackerClient["createIssue"]>[0]);
          }
          if (
            String(remote.status?.id) !== status &&
            remote.status?.key !== status
          ) {
            // The fields have been sent. Retain their checkpoint separately
            // from the pending transition so a retry only sees later edits.
            await checkpoint(c, "issue", row.id, row.updatedAt, remote, true);
            const transitions = await client.getTransitions(remote.key);
            const transition = transitions.find(
              (t) => String(t.to.id) === status || t.to.key === status,
            );
            if (!transition)
              throw new IssueInputError(
                `${remote.key}: no transition to the mapped status is available.`,
              );
            await client.executeTransition(remote.key, transition.id);
            remote = await client.getIssue(remote.key);
          }
          await checkpoint(c, "issue", row.id, row.updatedAt, remote);
        }
        if (!remote) {
          if (target) throw new IssueInputError("Export the issue before its comments or worklogs.");
          continue;
        }
        // Child writes advance Tracker's issue timestamp too. Refresh that
        // checkpoint only if mapped issue values stayed unchanged, preserving
        // unrelated remote edits as conflicts.
        const issueBeforeChildren = remote;
        const checkpointAfterChildren = async () => {
          const [before] = await db.select().from(entity).where(identity(c, "issue", row.id));
          if (!before || before.remoteUpdatedAt !== issueBeforeChildren.updatedAt) return;
          const after = await client.getIssue(issueBeforeChildren.key);
          const mappedContent = (r: YTIssue) => ({
            summary: r.summary, description: r.description,
            status: r.status?.id, priority: r.priority?.id,
            assignee: r.assignee ? trackerUserId(r.assignee) : null,
            estimation: trackerTimingValue(r, "estimation"), start: r.start ?? null,
            deadline: trackerTimingValue(r, "deadline"),
            deadlineType: typeof r.deadline === "object" ? r.deadline?.deadlineType : undefined,
            fields: Object.fromEntries(Object.entries(c.mappings.fields).filter(([, local]) => !!local).map(([key]) => [key, r[key]])),
          });
          if (stable(mappedContent(after)) === stable(mappedContent(issueBeforeChildren))) {
            await db.update(entity).set({ remoteUpdatedAt: after.updatedAt }).where(and(identity(c, "issue", row.id), eq(entity.remoteUpdatedAt, before.remoteUpdatedAt)));
          }
        };
        if (target?.worklogId) {
          const [log] = await db.select().from(schema.issueWorklog).where(and(eq(schema.issueWorklog.id, target.worklogId), eq(schema.issueWorklog.issueId, row.id)));
          if (!log) throw new IssueInputError("Worklog not found.");
          const key = remote.key;
          await exportWorklog(db, {
            provider: "tracker", projectId: c.projectId, row: log, remove: !!target.remove, reconcileId: target.reconcileId,
            list: () => client.getWorklogs(key),
            create: () => client.addWorklog(key, { start: log.startedAt, durationMinutes: log.durationSeconds / 60, comment: log.description }),
            delete: id => client.deleteWorklog(key, id), fingerprint: stable,
          });
          await checkpointAfterChildren();
          processed++;
          continue;
        }
        if (target && !target.commentId) { processed++; continue; }
        const remoteComments = await client.getComments(remote.key);
        const comments = await db
          .select()
          .from(issueComment)
          .where(
            and(
              eq(issueComment.issueId, row.id),
              target?.commentId ? eq(issueComment.id, target.commentId) : undefined,
              isNull(issueComment.deletedAt),
            ),
          );
        for (const comment of comments) {
          const [cl] = await db
            .select()
            .from(entity)
            .where(identity(c, "comment", comment.id));
          if (
            !overwriteConflicts &&
            cl &&
            cl.localUpdatedAt.getTime() === comment.updatedAt.getTime()
          )
            continue;
          let rc = cl
            ? remoteComments.find((r) => String(r.id) === cl.externalKey)
            : remoteComments.find((r) =>
                r.text.includes(marker(comment.id)),
              );
          if (
            cl &&
            (!rc ||
              (!overwriteConflicts &&
                rc.updatedAt !== cl.remoteUpdatedAt))
          )
            throw new IssueConflictError(
              `${remote.key}: comment changed in Tracker. Import before pushing.`,
            );
          const text = projectFileLinkLabels(plain(comment.body));
          rc = rc
            ? await client.updateComment(remote.key, String(rc.id), text)
            : await client.createComment(remote.key, text);
          await db.transaction(async (tx) => {
            const values = {
              integrationId: c.id,
              entityType: "comment" as const,
              localId: comment.id,
              externalId: `${remote!.id}:${rc!.id}`,
              externalKey: String(rc!.id),
              preserveAuthor: true,
              localUpdatedAt: comment.updatedAt,
              remoteUpdatedAt: rc!.updatedAt,
            };
            await tx
              .insert(entity)
              .values(values)
              .onConflictDoUpdate({
                target: [
                  entity.integrationId,
                  entity.entityType,
                  entity.localId,
                ],
                set: values,
              });
            await tx
              .update(issueComment)
              .set({
                externalId: String(rc!.id),
                updatedAt: sql`${issueComment.updatedAt}`,
              })
              .where(eq(issueComment.id, comment.id));
          });
        }
        await checkpointAfterChildren();
        processed++;
      } catch (error) {
        if (target) throw error;
        errors.push(
          error instanceof IssueInputError ||
            error instanceof IssueConflictError
            ? error.message
            : error instanceof YTApiError && (error.status === 400 || error.status === 422)
              ? `${row.title}: ${error.message}`
              : `${row.title}: push failed. Retry after checking Tracker access.`,
        );
      }
    }
    return { processed, errors };
  }
  return {
    // Read-only at Tracker: repair local attribution without importing content
    // or exporting changes. Used for repairing legacy imports explicitly.
    async repairAuthors(actor: string, projectId: string, issueId: string) {
      const c = await db.transaction(tx => config(tx, actor, projectId));
      const [link] = await db.select().from(entity).where(and(
        eq(entity.integrationId, c.id), eq(entity.entityType, "issue"), eq(entity.localId, issueId),
      ));
      if (!link?.externalKey) throw new IssueInputError("Issue is not linked to Tracker.");
      const client = factory(c);
      const remote = await client.getIssue(link.externalKey);
      const comments = await client.getComments(remote.key);
      await db.transaction(async tx => {
        await lock(tx, projectId);
        const currentConfig = await config(tx, actor, projectId);
        const [row] = await tx.select().from(issue).where(and(eq(issue.id, issueId), eq(issue.projectId, projectId)));
        if (!row || row.deletedAt) throw new IssueInputError("Issue is unavailable.");
        await correctIssueAuthor(tx, currentConfig, row, remote);
        for (const comment of comments) {
          if (comment.text.includes("<!-- spectron-comment:")) continue;
          const [linked] = await tx.select({ id: issueComment.id, externalAuthorId: issueComment.externalAuthorId, preserveAuthor: entity.preserveAuthor }).from(issueComment)
            .innerJoin(entity, and(eq(entity.localId, issueComment.id), eq(entity.integrationId, c.id), eq(entity.entityType, "comment")))
            .where(and(eq(issueComment.issueId, issueId), eq(entity.externalId, `${remote.id}:${comment.id}`)));
          if (linked && !linked.preserveAuthor && !await hasTrackerAuthor(tx, currentConfig, linked.externalAuthorId, comment.createdBy)) await tx.update(issueComment).set({
            ...await trackerAuthor(tx, currentConfig, comment.createdBy), updatedAt: sql`${issueComment.updatedAt}`,
          }).where(eq(issueComment.id, linked.id));
        }
      });
    },
    async get(actor: string, projectId: string) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, actor, projectId, false, true);
        const [saved] = await tx
          // Keep the table qualifiers in the correlated membership query.
          .select({ connection: integration, scheduleHasOwner: sql<boolean>`${hasScheduleOwner}` })
          .from(integration)
          .where(eq(integration.projectId, projectId));
        if (!saved) return null;
        const c = saved.connection;
        const scheduleNeedsOwner = c.scheduleMinutes !== null && !saved.scheduleHasOwner;
        const [linked] = await tx
          .select({
            any: sql<number>`count(*)::int`,
            issues: sql<number>`count(*) filter (where ${entity.entityType} = 'issue')::int`,
          })
          .from(entity)
          .where(eq(entity.integrationId, c.id));
        return {
          organizationId: c.organizationId,
          organizationType: c.organizationType,
          queue: c.queue,
          mappings: c.mappings,
          hasToken: true,
          enabled: c.enabled,
          createdAt: c.createdAt.toISOString(),
          // Once anything has synced, save() refuses another organization or queue.
          synced: (linked?.any ?? 0) > 0,
          linkedIssues: linked?.issues ?? 0,
          scheduleMinutes: c.scheduleMinutes,
          scheduleNeedsOwner,
          nextImportAt: c.enabled && !scheduleNeedsOwner ? (c.nextImportAt?.toISOString() ?? null) : null,
          lastScheduledAt: c.lastScheduledAt?.toISOString() ?? null,
          lastScheduleResult: c.lastScheduleResult,
        };
      });
    },
    async schedule(actor: string, projectId: string, minutes: TrackerImportInterval | null) {
      return db.transaction(async (tx) => {
        const c = await config(tx, actor, projectId);
        await tx.update(integration).set({
          scheduleMinutes: minutes,
          scheduleUserId: minutes ? actor : null,
          nextImportAt: minutes ? new Date(Date.now() + minutes * 60_000) : null,
        }).where(eq(integration.id, c.id));
        return { saved: true };
      });
    },
    async runScheduledImports(shouldStop: () => boolean) {
      const due = await db.select({ id: integration.id, projectId: integration.projectId })
        .from(integration).where(scheduledDue(new Date()))
        .orderBy(asc(integration.nextImportAt)).limit(10);
      for (const { id, projectId } of due) {
        if (shouldStop()) break;
        try {
          await withSyncLock(projectId, async () => {
            const startedAt = new Date();
            const [c] = await db.update(integration).set({
              lastScheduledAt: startedAt, lastScheduleResult: "Running…",
            }).where(and(eq(integration.id, id), scheduledDue(startedAt))).returning();
            if (!c?.scheduleMinutes || !c.scheduleUserId) return;
            const actor = c.scheduleUserId;
            // Retry an overlap for indexing delays. Keep the same bound on every page.
            const updatedAfter = c.scheduledImportWatermark
              ? new Date(c.scheduledImportWatermark.getTime() - 5 * 60_000) : undefined;
            const scanStartedAt = c.scheduledFullScanStartedAt ?? c.scheduledIncrementalStartedAt ?? startedAt;
            let result: string;
            let scanned = false;
            let yielded = false;
            try {
              const saved = await db.transaction(tx => runnable(tx, actor, projectId, c.stops));
              const outcome = await importQueue(actor, saved, false, { updatedAfter, shouldStop, runStartedAt: startedAt, scanStartedAt });
              scanned = outcome.scanned;
              yielded = outcome.yielded;
              const waiting = outcome.waiting ? ` ${outcome.waiting} awaiting retry.` : "";
              const pause = yielded ? " Paused for pending exports." : "";
              result = `${outcome.processed} processed, ${outcome.errors.length} problems.${waiting}${pause} ${outcome.errors.slice(0, 3).join(" ")}`.trimEnd();
            } catch (error) {
              result = error instanceof ProjectAccessError ? scheduleOwnerRequired
                : error instanceof IssueInputError || error instanceof IssueConflictError
                  ? error.message : "Import failed. Check Tracker access and try again.";
            }
            const interrupted = shouldStop();
            const afterGap = Date.now() + scheduledImportGapMs;
            const nextImportAt = new Date(yielded && !scanned ? afterGap : Math.max(startedAt.getTime() + c.scheduleMinutes * 60_000, afterGap));
            const stillEnabled = sql`${integration.enabled} AND ${integration.stops} = ${c.stops}`;
            await db.update(integration).set({
              lastScheduleResult: interrupted ? "Import interrupted by server shutdown." : result.slice(0, 4000),
              // If the owner changed the schedule during this run, keep their choice.
              ...(!interrupted && { nextImportAt: sql`CASE WHEN ${integration.nextImportAt} <= ${startedAt.toISOString()}::timestamptz
                THEN ${nextImportAt.toISOString()}::timestamptz ELSE ${integration.nextImportAt} END` }),
              ...(scanned && !interrupted && {
                scheduledImportWatermark: sql`CASE WHEN ${stillEnabled}
                  THEN ${scanStartedAt.toISOString()}::timestamptz ELSE ${integration.scheduledImportWatermark} END`,
                scheduledFullScanCursor: sql`CASE WHEN ${stillEnabled} THEN NULL ELSE ${integration.scheduledFullScanCursor} END`,
                scheduledFullScanStartedAt: sql`CASE WHEN ${stillEnabled} THEN NULL ELSE ${integration.scheduledFullScanStartedAt} END`,
                scheduledIncrementalStartedAt: sql`CASE WHEN ${stillEnabled} THEN NULL ELSE ${integration.scheduledIncrementalStartedAt} END`,
              }),
            }).where(and(eq(integration.id, c.id), eq(integration.lastScheduledAt, startedAt)));
          }, true);
        } catch (error) {
          // A manual sync, an export, or another worker holds the lock. Leave the import due.
          if (!(error instanceof TrackerSyncBusyError)) throw error;
        }
      }
    },
    async save(actor: string, input: TrackerInput) {
      const snapshot = await db.transaction(async (tx) => {
        await issueAccess(tx, actor, input.projectId, true, true);
        const [saved] = await tx.select().from(integration).where(eq(integration.projectId, input.projectId));
        return saved;
      });
      const token = input.token ? sealToken(input.token, secret) : snapshot?.token;
      if (!token) throw new IssueInputError("Enter an OAuth token.");
      const previousPriorities = snapshot && sameTrackerTarget(snapshot, input) ? snapshot.mappings.priorities : {};
      let priorities = input.mappings.priorities;
      if (Object.entries(priorities).some(([remote, local]) =>
        !Object.hasOwn(previousPriorities, remote) || (local !== null && previousPriorities[remote] !== local),
      )) {
        const client = factory({ ...input, token });
        const catalogue = await client.getPriorities();
        const byId = new Map(catalogue.map((priority) => [priority.id, priority]));
        const byKey = new Map(catalogue.map((priority) => [priority.key, priority]));
        const normalized = new Map<string, string | null>();
        for (const [remote, local] of Object.entries(priorities)) {
          const priority = byId.get(remote) ?? byKey.get(remote);
          const id = priority?.id ?? remote;
          if (normalized.has(id))
            throw new IssueInputError("Choose one mapping for each Tracker priority.");
          normalized.set(id, local);
          if (local === null || (previousPriorities[id] ?? previousPriorities[priority?.key ?? remote]) === local)
            continue;
          if (!priority)
            throw new IssueInputError(`Tracker no longer lists priority ${remote}. Refresh the Tracker options.`);
          if ((await client.acceptsIssuePriority(input.queue, id)) === false)
            throw new IssueInputError(`Tracker queue ${input.queue} does not accept priority ${priority.name || id}.`);
        }
        priorities = Object.fromEntries(normalized);
      }

      return db.transaction(async (tx) => {
        await lock(tx, input.projectId);
        await issueAccess(tx, actor, input.projectId, true, true);
        const [old] = await tx
          .select()
          .from(integration)
          .where(eq(integration.projectId, input.projectId));
        // The Tracker requests run outside the transaction. Recheck what they
        // depended on before saving, without treating scheduler updates as edits.
        if (old?.id !== snapshot?.id || (old && snapshot && (
          !sameTrackerTarget(old, snapshot) || old.token !== snapshot.token ||
          stable(old.mappings.priorities) !== stable(snapshot.mappings.priorities)
        ))) {
          throw new IssueConflictError("Tracker settings changed while verifying priorities. Refresh and save again.");
        }
        const targetChanged = old && !sameTrackerTarget(old, input);
        const mappings = {
          ...input.mappings,
          priorities,
          // Older clients omit issue types when saving other mappings.
          issueTypes: input.mappings.issueTypes ?? (targetChanged ? undefined : old?.mappings.issueTypes),
        };
        await validateMappings(tx, input.projectId, { ...mappings, issueTypes: input.mappings.issueTypes });
        if (targetChanged) {
          const [synced] = await tx
            .select({ localId: entity.localId })
            .from(entity)
            .where(eq(entity.integrationId, old.id))
            .limit(1);
          if (synced)
            throw new IssueInputError(
              "This connection has synced records. Keep its organization and queue, or connect another queue in a separate project.",
            );
          await tx
            .update(project)
            .set({ externalId: null })
            .where(eq(project.id, input.projectId));
          await tx.delete(trackerImportRetry).where(eq(trackerImportRetry.integrationId, old.id));
        }
        const backfillTypes = Object.entries(mappings.issueTypes ?? {}).some(
          ([remote, local]) => local && local !== old?.mappings.issueTypes?.[remote],
        );
        const backfillTiming = trackerTimingKeys.some((key) => old?.mappings.fields[key] && !mappings.fields[key]);
        const rescanQueue = targetChanged || backfillTypes || backfillTiming;
        const resetScan = rescanQueue || !!input.token;
        if (old && resetScan)
          await tx.delete(trackerIncrementalIssue).where(eq(trackerIncrementalIssue.integrationId, old.id));
        if (old && (backfillTypes || backfillTiming))
          await tx.update(trackerImportRetry).set({ availableAt: new Date() })
            .where(eq(trackerImportRetry.integrationId, old.id));
        const values = { ...input, mappings, token };
        await tx
          .insert(integration)
          .values(values)
          .onConflictDoUpdate({
            target: integration.projectId,
            set: {
              ...values,
              ...(rescanQueue && { scheduledImportWatermark: null }),
              ...(resetScan && {
                scheduledFullScanCursor: null, scheduledFullScanStartedAt: null, scheduledIncrementalStartedAt: null,
              }),
            },
          });
        if (old) {
          const identities = await tx.select().from(schema.externalIdentity).where(eq(schema.externalIdentity.trackerIntegrationId, old.id));
          for (const identity of identities) await tx.update(schema.externalIdentity)
            .set({ localUserId: input.mappings.users[identity.externalId] ?? null })
            .where(eq(schema.externalIdentity.id, identity.id));
        }
        // Tracker option links live only in its own mappings; externalId belongs to Jira.
        // User identities are integration-scoped in mappings; never overwrite another organization's identity.
        for (const [remote, local] of Object.entries(input.mappings.users))
          if (local)
            await tx
              .update(user)
              .set({ externalId: remote })
              .where(and(eq(user.id, local), isNull(user.externalId)));
        return { saved: true };
      });
    },
    /**
     * The owner's off switch. Off refuses imports and pushes until it is back
     * on; nothing else changes.
     */
    async setEnabled(actor: string, projectId: string, enabled: boolean, clearQueue?: (tx: Tx) => Promise<void>) {
      return db.transaction(async (tx) => {
        const c = await config(tx, actor, projectId);
        // The row stays locked to the end, so two flips cannot cross and the
        // export queue is emptied together with the flip.
        const [was] = await tx.select({ enabled: integration.enabled }).from(integration).where(eq(integration.id, c.id)).for("update");
        // Going off, or coming back on: nothing queued before this moment is sent.
        if (!(was?.enabled && enabled)) await clearQueue?.(tx);
        await tx
          .update(integration)
          .set({
            enabled,
            // Turning it off also stops the sync that is running: see `halted` in run().
            ...(!enabled && { stops: sql`${integration.stops} + 1` }),
            updatedAt: new Date(),
          })
          .where(eq(integration.id, c.id));
        return { enabled };
      });
    },
    async test(actor: string, input: Omit<TrackerInput, "mappings">) {
      const saved = await db.transaction(async (tx) => {
        await issueAccess(tx, actor, input.projectId, false, true);
        const [row] = await tx.select().from(integration).where(eq(integration.projectId, input.projectId));
        return row;
      });
      const token = input.token ? sealToken(input.token, secret) : saved?.token;
      if (!token) throw new IssueInputError("Enter an OAuth token.");
      await factory({ ...input, token }).getQueue(input.queue);
      return { success: true };
    },
    async metadata(actor: string, projectId: string) {
      const c = await db.transaction((tx) => config(tx, actor, projectId));
      const client = factory(c);
      const queue = await client.getQueue(c.queue);
      await db.transaction(async (tx) => {
        await issueAccess(tx, actor, projectId, true, true);
        await tx
          .update(project)
          .set({ externalId: String(queue.id) })
          .where(eq(project.id, projectId));
      });
      const [statuses, priorities, issueTypes, fields, localFields, users] =
        await Promise.all([
          client.getQueueStatuses(c.queue),
          client.getQueuePriorities(c.queue),
          client.getIssueTypes(),
          client.getFields(),
          client.getQueueFields(c.queue),
          client.getUsers(),
        ]);
      return {
        statuses,
        priorities,
        issueTypes,
        fields: [...fields, ...localFields],
        users,
      };
    },
    async run(
      actor: string,
      projectId: string,
      direction: "import" | "push",
      overwriteConflicts = false,
      target?: { issueId: string; commentId?: string; worklogId?: string; remove?: boolean; reconcileId?: string; since?: number },
    ) {
      // Reject unauthorized callers before occupying a sync slot.
      await db.transaction((tx) => runnable(tx, actor, projectId, target?.since));
      return withSyncLock(projectId, async () => {
        const c = await db.transaction((tx) => runnable(tx, actor, projectId, target?.since));
        if (direction === "push") return pushIssues(actor, c, overwriteConflicts, target);
        const { processed, errors } = await importQueue(actor, c, overwriteConflicts);
        return { processed, errors };
      });
    },
    /**
     * The issue menu's sync: brings in what changed in Tracker, then sends
     * what changed here: the issue, comments and worklogs not in Tracker yet.
     * An issue that is not in Tracker yet is created there.
     *
     * When something changed on both sides nothing is sent until the caller
     * picks a side: "tracker" takes Tracker's issue, comments and worklogs;
     * "mine" sends this issue and the comments changed here. Worklogs changed on
     * both sides can only take Tracker's version, so "mine" is refused for them.
     * Every conflict is found before the first write to Tracker.
     */
    async syncIssue(actor: string, projectId: string, issueId: string, keep?: "mine" | "tracker"): Promise<TrackerIssueSyncResult> {
      await db.transaction((tx) => runnable(tx, actor, projectId));
      return withSyncLock(projectId, async () => {
        const c = await db.transaction((tx) => runnable(tx, actor, projectId));
        const [row] = await db.select({ deletedAt: issue.deletedAt }).from(issue)
          .where(and(eq(issue.id, issueId), eq(issue.projectId, projectId)));
        if (!row || row.deletedAt) throw new IssueInputError("Issue could not be synced. It may have been deleted.");
        const [link] = await db.select().from(entity).where(identity(c, "issue", issueId));
        const pull = async (overwrite: boolean) => (await importQueue(actor, c, overwrite, undefined,
          { id: link!.externalId, key: link!.externalKey ?? "The issue" })).failures;
        let conflicted = false;
        let worklogConflict = false;
        // Worklogs deleted here that changed in Tracker since: the import skips
        // deleted worklogs and the export refuses to delete a changed one.
        const changedDeletions: { id: string; deletedAt: Date; remoteVersion: string }[] = [];
        if (link) {
          const deleted = await db.select({ id: issueWorklog.id, deletedAt: issueWorklog.deletedAt, externalId: worklogLink.externalId, remoteVersion: worklogLink.remoteVersion })
            .from(issueWorklog)
            .innerJoin(worklogLink, and(eq(worklogLink.localId, issueWorklog.id), eq(worklogLink.provider, "tracker"), eq(worklogLink.projectId, c.projectId)))
            .where(and(eq(issueWorklog.issueId, issueId), isNotNull(issueWorklog.deletedAt), isNotNull(worklogLink.externalId),
              eq(worklogLink.pendingCreate, false), sql`${worklogLink.remoteVersion} IS DISTINCT FROM 'deleted'`));
          if (deleted.length) {
            const remoteLogs = new Map((await factory(c).getWorklogs(link.externalKey ?? link.externalId))
              .map((log) => [trackerWorklogExternalId(issueId, log.id), log]));
            for (const log of deleted) {
              const remoteLog = remoteLogs.get(log.externalId!);
              if (remoteLog && log.remoteVersion && stable(remoteLog) !== log.remoteVersion)
                changedDeletions.push({ id: log.id, deletedAt: log.deletedAt!, remoteVersion: stable(remoteLog) });
            }
          }
          if (keep === "tracker") {
            // Tracker's side is that they still exist: bring them back with Tracker's values.
            for (const log of changedDeletions) {
              const restoredAt = new Date();
              await db.transaction(async (tx) => {
                await tx.update(issueWorklog).set({ deletedAt: null, updatedAt: restoredAt }).where(eq(issueWorklog.id, log.id));
                await tx.update(worklogLink).set({ remoteVersion: null, importedLocalUpdatedAt: restoredAt })
                  .where(and(eq(worklogLink.localId, log.id), eq(worklogLink.provider, "tracker"), eq(worklogLink.projectId, c.projectId)));
                await tx.insert(issueHistory).values({
                  issueId, entityType: "worklog", entityId: log.id, actorUserId: actor, action: "updated",
                  changes: { deletedAt: { before: log.deletedAt.toISOString(), after: null } },
                });
              });
            }
          }
          const failures = await pull(keep === "tracker");
          const kinds = new Set(failures.map(syncProblem));
          if (failures.length && (keep === "tracker" || kinds.has("other"))) throw syncFailed(failures);
          conflicted = failures.length > 0;
          worklogConflict = kinds.has("worklog");
          if (keep === "mine" && worklogConflict)
            throw new IssueConflictError(`Worklogs of ${link.externalKey} changed here and in Tracker. Only Tracker’s version can be kept for them.`);
        }
        // Comments changed here since the last sync, or not sent yet.
        const comments = (await db.select({
          id: issueComment.id, updatedAt: issueComment.updatedAt,
          linkId: entity.localId, synced: entity.localUpdatedAt, remoteId: entity.externalKey,
        }).from(issueComment)
          .leftJoin(entity, and(eq(entity.integrationId, c.id), eq(entity.entityType, "comment"), eq(entity.localId, issueComment.id)))
          .where(and(eq(issueComment.issueId, issueId), isNull(issueComment.deletedAt)))
          .orderBy(asc(issueComment.createdAt)))
          .filter((comment) => comment.synced?.getTime() !== comment.updatedAt.getTime());
        // Tracker deletions don't come in, so an edited comment may have nothing left to update there.
        let gone: typeof comments = [];
        if (link && comments.some((comment) => comment.linkId)) {
          const remoteIds = new Set((await factory(c).getComments(link.externalKey ?? link.externalId)).map((r) => String(r.id)));
          gone = comments.filter((comment) => comment.linkId && !remoteIds.has(comment.remoteId ?? ""));
        }
        if (!keep && (conflicted || gone.length || changedDeletions.length))
          return { key: link!.externalKey, created: false, conflict: true, canKeepMine: !worklogConflict, waitingWorklogs: 0 };
        if (keep === "mine") {
          // The deletion wins over Tracker's later change.
          for (const log of changedDeletions)
            await db.update(worklogLink).set({ remoteVersion: log.remoteVersion })
              .where(and(eq(worklogLink.localId, log.id), eq(worklogLink.provider, "tracker"), eq(worklogLink.projectId, c.projectId)));
        }
        if (gone.length) {
          for (const comment of gone) {
            if (keep === "mine") {
              // Sent again as a new comment.
              await db.delete(entity).where(identity(c, "comment", comment.id));
            } else {
              // Tracker's side is that it is gone: stop sending the local edit.
              await db.update(entity).set({ localUpdatedAt: comment.updatedAt }).where(identity(c, "comment", comment.id));
            }
          }
        }
        await pushIssues(actor, c, keep === "mine", { issueId });
        for (const comment of comments)
          if (keep === "mine" || !gone.includes(comment))
            await pushIssues(actor, c, keep === "mine", { issueId, commentId: comment.id });
        // Worklogs added or deleted here and not sent yet. Uncertain creates wait for the export log.
        const logs = await db.select({
          id: issueWorklog.id, deletedAt: issueWorklog.deletedAt,
          externalId: worklogLink.externalId, remoteVersion: worklogLink.remoteVersion, pendingCreate: worklogLink.pendingCreate,
        }).from(issueWorklog)
          .leftJoin(worklogLink, and(eq(worklogLink.localId, issueWorklog.id), eq(worklogLink.provider, "tracker"), eq(worklogLink.projectId, c.projectId)))
          .where(eq(issueWorklog.issueId, issueId))
          .orderBy(asc(issueWorklog.createdAt));
        let waitingWorklogs = 0;
        for (const log of logs) {
          if (log.pendingCreate && !log.deletedAt) waitingWorklogs++;
          if (log.pendingCreate || log.remoteVersion === "deleted") continue;
          if (!log.deletedAt && !log.externalId) await pushIssues(actor, c, false, { issueId, worklogId: log.id });
          else if (log.deletedAt && log.externalId) await pushIssues(actor, c, false, { issueId, worklogId: log.id, remove: true });
        }
        if (link && keep === "mine") {
          // The comments Tracker added after a conflicting one still come in.
          const failures = await pull(false);
          if (failures.length) throw syncFailed(failures);
        }
        const [after] = await db.select({ key: entity.externalKey }).from(entity).where(identity(c, "issue", issueId));
        return { key: after?.key ?? link?.externalKey ?? null, created: !link && !!after, conflict: false, canKeepMine: true, waitingWorklogs };
      });
    },
  };
}
export type TrackerService = ReturnType<typeof createTrackerService>;
