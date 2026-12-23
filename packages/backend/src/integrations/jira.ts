import type { WebhookEmitter } from "../webhooks/emitter";
import { ISSUE_TITLE_MAX_LENGTH, ISSUE_DESCRIPTION_MAX_LENGTH } from "@spectron/shared";
import { matchesProjectFileLabels, projectFileLinkLabels } from "./attachment-references";
import { releaseStoppedJiraRuns } from "./jira-scheduler";
import { exportWorklog } from "./export-worklogs";
import { removedLinkHash } from "./export-events";
import { NotSent } from "./not-sent";
import { historyChanges } from "../history-changes";
import { recordLinkChange } from "../link-history";
import { queueSyncedSentryStatus } from "./sentry-events";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { and, eq, inArray, isNull, or, lt, sql } from "drizzle-orm";
import { schema as s, type Database } from "@spectron/db";
import {
  builtInIssueField,
  issueTimestamp,
  validateIssueTiming,
  createId,
  matchJiraStatuses,
  applyJiraMappingChanges,
  createJiraFieldOnImport,
  createJiraJsonOnImport,
  isPendingJiraField,
  jiraProjectFieldType,
  commentText,
  isJiraListTarget,
  jiraSprintsTarget,
  parseJiraSprints,
  type JiraConfigInput,
  type JiraMappings,
  type JiraMappingChanges,
  type FieldValues,
} from "@spectron/shared";
import { importBuiltIn, exportBuiltIn } from "./jira-fields";
import { issueAccess, IssueInputError, IssueConflictError, issueTagIds, nextOptionPosition, setIssueTags } from "../issues";
import { validateFieldValues } from "../fields";
import { importJiraSprints, keepSprintResults, recordIssueSprints } from "../sprints";
import type { FileService } from "../files";
import {
  JiraClient,
  JiraApiError,
  formatJiraDate,
  adfToText,
  textToAdf,
  type JiraIssue,
  type JiraIssueLink,
  type JiraUser,
} from "./jira-client";
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Connection = typeof s.jiraIntegration.$inferSelect;
type PendingProjectField = Pick<typeof s.projectField.$inferSelect, "name" | "type"> & { externalId: string };
type RecordRow = typeof s.integrationRecord.$inferSelect;
const emptyMappings = (): JiraMappings => ({
  statuses: {},
  priorities: {},
  fields: {},
  users: {},
});
export function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
        )
      : v,
  );
}
function key(secret?: string) {
  if (!secret || secret.length < 32)
    throw new IssueInputError(
      "Configure INTEGRATION_SECRET (at least 32 characters) on the API server.",
    );
  return createHash("sha256").update(`spectron:jira:${secret}`).digest();
}
export function encryptToken(token: string, secret?: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  return Buffer.concat([
    iv,
    cipher.update(token, "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
}
export function decryptToken(value: string, secret?: string) {
  const data = Buffer.from(value, "base64");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    key(secret),
    data.subarray(0, 12),
  );
  cipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([
    cipher.update(data.subarray(12, -16)),
    cipher.final(),
  ]).toString("utf8");
}
const publicConnection = (c: Connection) => ({
  createdAt: c.createdAt.toISOString(),
  id: c.id,
  scheduleMinutes: c.scheduleMinutes,
  nextImportAt: c.nextImportAt?.toISOString() ?? null,
  lastScheduledAt: c.lastScheduledAt?.toISOString() ?? null,
  lastScheduleResult: c.lastScheduleResult,
  importRunId: c.importRunId,
  importCancelled: c.importCancelled,
  importProgress: c.importProgress,
  baseUrl: c.baseUrl,
  projectKey: c.projectKey,
  email: c.email,
  issueTypeId: c.issueTypeId,
  mappings: c.mappings,
  lastImportedAt: c.lastImportedAt?.toISOString() ?? null,
  enabled: c.enabled,
});
const turnedOff = "Jira is turned off for this project. Turn it on in the project's integration settings.";
const jiraTextOnExport = (text: string) => adfToText(textToAdf(text));
const localIssue = (row: typeof s.issue.$inferSelect, tagIds: string[] = []) => ({
  issueTypeId: row.issueTypeId ?? null,
  tagIds: [...tagIds].sort(),
  estimateTime: row.estimateTime,
  startAt: issueTimestamp(row.startAt),
  finishAt: issueTimestamp(row.finishAt),
  title: row.title,
  description: row.description,
  stateId: row.stateId,
  priorityId: row.priorityId,
  assigneeId: row.assigneeId ?? row.externalAssigneeId,
  fieldValues: row.fieldValues,
});
function remoteIssue(row: JiraIssue, mappings: JiraMappings) {
  const f = row.fields;
  return {
    ...(Object.keys(mappings.issueTypes ?? {}).length ? { issuetype: (f.issuetype as { id?: string } | undefined)?.id ?? null } : {}),
    summary: f.summary ?? "",
    description: f.description ?? null,
    status: f.status?.id ?? null,
    priority: f.priority?.id ?? null,
    assignee: f.assignee?.accountId ?? null,
    ...Object.fromEntries(
      Object.keys(mappings.fields)
        // Sprints are kept out: closing a sprint in Jira rewrites the field on every issue
        // in it, which must not read as a Jira edit that conflicts with local ones.
        .filter((id) => mappings.fields[id] && !isPendingJiraField(mappings.fields[id]) && mappings.fields[id] !== jiraSprintsTarget)
        .map((id) => [id, f[id] ?? null]),
    ),
  };
}
function reverse(
  map: Record<string, string | null>,
  value: string,
  label: string,
) {
  const matches = Object.entries(map).filter(([, v]) => v === value);
  if (matches.length !== 1)
    throw new IssueInputError(
      `Map exactly one Jira ${label} to this local value before sending.`,
    );
  return matches[0]![0];
}
async function record(
  tx: Tx | Database,
  integrationId: string,
  kind: RecordRow["kind"],
  field: "localId" | "externalId",
  id: string,
) {
  return (
    await tx
      .select()
      .from(s.integrationRecord)
      .where(
        and(
          eq(s.integrationRecord.integrationId, integrationId),
          eq(s.integrationRecord.kind, kind),
          eq(s.integrationRecord[field], id),
        ),
      )
  )[0];
}
async function remember(
  tx: Tx | Database,
  c: Connection,
  kind: RecordRow["kind"],
  localId: string,
  externalId: string,
  local: unknown,
  remote: unknown,
) {
  const values = {
    externalId,
    localHash: stable(local),
    remoteHash: stable(remote),
    pendingCreate: false,
  };
  await tx
    .insert(s.integrationRecord)
    .values({ integrationId: c.id, kind, localId, ...values })
    .onConflictDoUpdate({
      target: [
        s.integrationRecord.integrationId,
        s.integrationRecord.kind,
        s.integrationRecord.localId,
      ],
      set: values,
    });
}
export function shouldImport(
  rec: RecordRow | undefined,
  local: unknown,
  remote: unknown,
) {
  if (!rec) return true;
  if (rec.pendingCreate)
    throw new IssueConflictError(
      "A Jira create needs reconciliation in Settings before syncing.",
    );
  const baseline =
    rec.kind === "issue" && rec.localHash
      ? stable({
          issueTypeId: null,
          tagIds: [],
          estimateTime: null,
          startAt: null,
          finishAt: null,
          ...JSON.parse(rec.localHash),
        })
      : rec.localHash;
  if (baseline !== stable(local)) {
    if (rec.remoteHash !== stable(remote))
      throw new IssueConflictError(
        "Both Spectron and Jira changed. Resolve the conflicting edits before importing.",
      );
    return false;
  }
  return true;
}
export function createJiraService(
  db: Database,
  files: FileService,
  secret?: string,
  webhooks?: WebhookEmitter,
) {
  const client = (c: Connection) =>
    new JiraClient(c.baseUrl, c.email, decryptToken(c.encryptedToken, secret));
  async function connection(userId: string, projectId: string, write = false) {
    return db.transaction(async (tx) => {
      await issueAccess(tx, userId, projectId, write, true);
      const [c] = await tx
        .select()
        .from(s.jiraIntegration)
        .where(eq(s.jiraIntegration.projectId, projectId));
      if (!c)
        throw new IssueInputError("Connect Jira in project Settings first.");
      return c;
    });
  }
  // An import was not queued: say so when the reason is the off switch.
  async function refuseWhileOff(tx: Pick<Database, "select">, projectId: string) {
    const [current] = await tx.select({ enabled: s.jiraIntegration.enabled }).from(s.jiraIntegration).where(eq(s.jiraIntegration.projectId, projectId));
    if (current && !current.enabled) throw new IssueInputError(turnedOff);
  }
  // Every import and push, the scheduler's and the export worker's included.
  // `since` is the `stops` count the caller saw when it decided to sync: the
  // export worker passes it, so a job cancelled by the off switch is not sent
  // when the connection is back on by the time the job gets here.
  async function locked<T>(
    userId: string,
    projectId: string,
    fn: (c: Connection, api: JiraClient) => Promise<T>,
    runId?: string,
    since?: number,
  ) {
    return held(userId, projectId, fn, runId, true, since);
  }
  // One Jira operation per project at a time. Setting up a connection that is
  // switched off (its mapping, a reconciliation) calls this directly.
  async function held<T>(
    userId: string,
    projectId: string,
    fn: (c: Connection, api: JiraClient) => Promise<T>,
    runId?: string,
    sync = false,
    since?: number,
  ) {
    const c = await connection(userId, projectId, true);
    const stops = since ?? c.stops;
    if (sync && !(c.enabled && c.stops === stops)) throw new IssueInputError(turnedOff);
    const controller = new AbortController();
    // Runs before every request to Jira: a sync sends nothing more once its
    // import is stopped or the connection is turned off.
    const check = async () => {
      if (!runId && !sync) return;
      const [state] = await db
        .select({
          runId: s.jiraIntegration.importRunId,
          cancelled: s.jiraIntegration.importCancelled,
          enabled: s.jiraIntegration.enabled,
          stops: s.jiraIntegration.stops,
        })
        .from(s.jiraIntegration)
        .where(eq(s.jiraIntegration.id, c.id));
      if (runId && (!state || state.runId !== runId || state.cancelled)) {
        controller.abort();
        throw new IssueInputError(
          "Import stopped. Completed records are saved; you can start again.",
        );
      }
      // Thrown in place of the next request, with nothing aborted: a create
      // that was about to be sent takes its pending marker back.
      if (sync && !(state?.enabled && state.stops === stops)) throw new NotSent(turnedOff);
    };
    await check();
    const lease = createId();
    const [claimed] = await db
      .update(s.jiraIntegration)
      .set({ lease, leaseUntil: new Date(Date.now() + 15 * 60_000) })
      .where(
        and(
          eq(s.jiraIntegration.id, c.id),
          // The switch may have been flipped since the read above: a sync
          // takes the lease only while the connection is still on, and has
          // not been off since the caller looked.
          sync ? and(eq(s.jiraIntegration.enabled, true), eq(s.jiraIntegration.stops, stops)) : undefined,
          or(
            isNull(s.jiraIntegration.leaseUntil),
            lt(s.jiraIntegration.leaseUntil, new Date()),
          ),
        ),
      )
      .returning();
    if (!claimed) {
      const now = await connection(userId, projectId, true);
      if (sync && !(now.enabled && now.stops === stops)) throw new IssueInputError(turnedOff);
      throw new IssueConflictError(
        "Another Jira operation is running. Try again when it finishes.",
      );
    }
    const heartbeat = setInterval(() => {
      void db
        .update(s.jiraIntegration)
        .set({ leaseUntil: new Date(Date.now() + 15 * 60_000) })
        .where(
          and(
            eq(s.jiraIntegration.id, c.id),
            eq(s.jiraIntegration.lease, lease),
          ),
        )
        .catch(() => {});
    }, 60_000);
    heartbeat.unref();
    const cancellationPoll = runId
      ? setInterval(() => {
          void check().catch(() => controller.abort());
        }, 250)
      : null;
    cancellationPoll?.unref();
    try {
      const api = runId || sync
        ? new JiraClient(
            claimed.baseUrl,
            claimed.email,
            decryptToken(claimed.encryptedToken, secret),
            { signal: controller.signal, check },
          )
        : client(claimed);
      await api.checkpoint();
      return await fn(claimed, api);
    } catch (error) {
      if (controller.signal.aborted)
        throw new IssueInputError(
          "Import stopped. Completed records are saved; you can start again.",
        );
      throw error;
    } finally {
      if (cancellationPoll) clearInterval(cancellationPoll);
      clearInterval(heartbeat);
      await db
        .update(s.jiraIntegration)
        .set({ lease: null, leaseUntil: null })
        .where(
          and(
            eq(s.jiraIntegration.id, c.id),
            eq(s.jiraIntegration.lease, lease),
          ),
        );
    }
  }
  async function mappedUser(
    tx: Tx,
    c: Connection,
    person: JiraUser | null | undefined,
    fallback?: string,
  ) {
    if (!person)
      return {
        userId: fallback ?? null,
        identityId: null,
        reference: fallback ?? null,
      };
    const localUserId = c.mappings.users[person.accountId] ?? null;
    if (localUserId) {
      const [member] = await tx
        .select()
        .from(s.projectMember)
        .where(
          and(
            eq(s.projectMember.projectId, c.projectId),
            eq(s.projectMember.userId, localUserId),
          ),
        );
      if (!member)
        throw new IssueInputError(
          "A mapped user is no longer a project member. Remove or update their mapping.",
        );
    }
    const [identity] = await tx
      .insert(s.externalIdentity)
      .values({
        projectId: c.projectId,
        integrationId: c.id,
        externalId: person.accountId,
        displayName: person.displayName || person.accountId,
        avatarUrl: person.avatarUrls?.["48x48"] ?? null,
        localUserId,
      })
      .onConflictDoUpdate({
        target: [
          s.externalIdentity.integrationId,
          s.externalIdentity.externalId,
        ],
        set: {
          displayName: person.displayName || person.accountId,
          avatarUrl: person.avatarUrls?.["48x48"] ?? null,
          localUserId,
        },
      })
      .returning();
    return { userId: null, identityId: identity!.id, reference: identity!.id };
  }

  async function externalUser(c: Connection, id: string) {
    const [identity] = await db
      .select()
      .from(s.externalIdentity)
      .where(
        and(
          eq(s.externalIdentity.id, id),
          eq(s.externalIdentity.integrationId, c.id),
        ),
      );
    return identity?.externalId ?? reverse(c.mappings.users, id, "user");
  }
  async function option(
    tx: Tx,
    c: Connection,
    kind: "statuses" | "priorities",
    ref:
      | { id: string; name: string; statusCategory?: { key?: string } }
      | null
      | undefined,
  ) {
    if (!ref) return null;
    const table = kind === "statuses" ? s.issueState : s.issuePriority;
    const mapped = c.mappings[kind][ref.id];
    const [existing] = await tx
      .select()
      .from(table)
      .where(
        and(
          eq(table.projectId, c.projectId),
          mapped ? eq(table.id, mapped) : eq(table.externalId, ref.id),
          isNull(table.deletedAt),
        ),
      );
    if (mapped && !existing)
      throw new IssueInputError(
        `The mapped ${kind} was deleted. Update the mapping.`,
      );
    let id = existing?.id;
    if (!id) {
      if (kind === "statuses") {
        const [created] = await tx
          .insert(s.issueState)
          .values({
            projectId: c.projectId,
            externalId: ref.id,
            name: ref.name,
            position: await nextOptionPosition(tx, c.projectId, "state"),
            trigger:
              ref.statusCategory?.key === "done"
                ? "finished"
                : ref.statusCategory?.key === "indeterminate"
                  ? "in_progress"
                  : "opened",
          })
          .returning();
        id = created!.id;
      } else {
        const [created] = await tx
          .insert(s.issuePriority)
          .values({
            projectId: c.projectId,
            externalId: ref.id,
            name: ref.name,
            position: await nextOptionPosition(tx, c.projectId, "priority"),
          })
          .returning();
        id = created!.id;
      }
    }
    c.mappings[kind][ref.id] = id;
    await tx
      .update(table)
      .set({ externalId: ref.id })
      .where(and(eq(table.id, id), isNull(table.externalId)));
    await tx
      .update(s.jiraIntegration)
      .set({ mappings: c.mappings })
      .where(eq(s.jiraIntegration.id, c.id));
    return id;
  }
  async function pendingProjectFields(c: Connection, api: JiraClient): Promise<PendingProjectField[]> {
    const pending = Object.entries(c.mappings.fields).filter(([, target]) => isPendingJiraField(target));
    if (!pending.length) return [];
    const metadata = new Map((await api.getFields()).map(field => [field.id, field]));
    return pending.map(([externalId, target]) => {
      const field = metadata.get(externalId);
      const type = target === createJiraJsonOnImport ? "json" : field && jiraProjectFieldType(field);
      if (!field || !type)
        throw new IssueInputError(`Cannot create a project field for ${field?.name ?? externalId}. Update its Jira mapping.`);
      const name = field.name.trim();
      if (!name || name.length > 80)
        throw new IssueInputError(`Create a project field with a shorter name and map it to ${externalId}.`);
      return { externalId, name, type };
    });
  }

  async function createPendingFields(
    tx: Tx, c: Connection, userId: string, fields: PendingProjectField[],
  ) {
    if (!fields.length) return;
    for (const field of fields) {
      const [created] = await tx.insert(s.projectField).values({ projectId: c.projectId, ...field }).returning();
      c.mappings.fields[field.externalId] = created!.id;
      await tx.insert(s.projectHistory).values({
        projectId: c.projectId, actorUserId: userId, entityType: "field", entityId: created!.id,
        changes: { name: { before: null, after: field.name }, type: { before: null, after: field.type } },
      });
    }
    await tx.update(s.jiraIntegration).set({ mappings: c.mappings }).where(eq(s.jiraIntegration.id, c.id));
  }

  async function getProjectIssue(c: Connection, api: JiraClient, externalId: string) {
    const remote = await api.getIssue(externalId);
    // Verify caller-supplied IDs belong to the configured project.
    const remoteProject = remote.fields.project as { key?: string } | undefined;
    if (remoteProject?.key !== c.projectKey)
      throw new IssueInputError(
        "This Jira issue belongs to a different project.",
      );
    return remote;
  }

  async function importIssueFields(
    userId: string,
    c: Connection,
    api: JiraClient,
    remote: JiraIssue,
    pendingFields: PendingProjectField[],
    options: {
      overwriteLocal: boolean;
      linkedIssue?: { id: string; expectedUpdatedAt: string };
    },
  ) {
    return db.transaction(async (tx) => {
      await api.checkpoint();
      const project = await issueAccess(tx, userId, c.projectId, true, true);
      const rec = await record(tx, c.id, "issue", "externalId", remote.id);
      const existing = rec
        ? (
            await tx
              .select()
              .from(s.issue)
              .where(
                and(
                  eq(s.issue.id, rec.localId),
                  eq(s.issue.projectId, c.projectId),
                ),
              )
          )[0]
        : undefined;
      if (existing?.deletedAt)
        throw new IssueConflictError(
          "Restore the local issue before importing it.",
        );
      if (options.linkedIssue) {
        if (existing?.id !== options.linkedIssue.id)
          throw new IssueConflictError("The local issue's Jira link changed. Reload the issue and try again.");
        if (existing.updatedAt.toISOString() !== options.linkedIssue.expectedUpdatedAt)
          throw new IssueConflictError("The local issue changed. Reload the issue before re-importing.");
      }
      await createPendingFields(tx, c, userId, pendingFields);
      const author = await mappedUser(tx, c, remote.fields.reporter, userId);
      const assignee = await mappedUser(tx, c, remote.fields.assignee);
      const stateId = await option(tx, c, "statuses", remote.fields.status);
      if (!stateId) throw new IssueInputError("Jira issue has no status.");
      const priorityId = await option(
        tx,
        c,
        "priorities",
        remote.fields.priority,
      );
      const oldTagIds = existing ? await issueTagIds(tx, existing.id) : [];
      let tagIds = oldTagIds;
      let issueTypeId = existing?.issueTypeId ?? null;
      const remoteType = remote.fields.issuetype as { id?: string } | undefined;
      if (remoteType?.id && c.mappings.issueTypes?.[remoteType.id]) {
        issueTypeId = c.mappings.issueTypes[remoteType.id]!;
        const [type] = await tx.select().from(s.issueType).where(and(eq(s.issueType.id, issueTypeId), eq(s.issueType.projectId, c.projectId), isNull(s.issueType.deletedAt)));
        if (!type) throw new IssueInputError("Mapped issue type is unavailable.");
      }
      if (c.mappings.fields.labels === "issue:tags") {
        const labels = remote.fields.labels ?? [];
        if (!Array.isArray(labels) || labels.length > 100 || labels.some(label => typeof label !== "string" || !label.trim() || label.length > 80)) throw new IssueInputError("Jira labels must be up to 100 nonempty strings of at most 80 characters.");
        tagIds = [];
        for (const name of [...new Set((labels as string[]).map(label => label.trim()))]) {
          let [tag] = await tx.select().from(s.tag).where(and(eq(s.tag.projectId, c.projectId), eq(s.tag.name, name), isNull(s.tag.deletedAt)));
          if (!tag) [tag] = await tx.insert(s.tag).values({ projectId: c.projectId, name, position: await nextOptionPosition(tx, c.projectId, "tag") }).returning();
          tagIds.push(tag!.id);
        }
        tagIds.sort();
      }
      const timing = {
        estimateTime: existing?.estimateTime ?? null,
        startAt: issueTimestamp(existing?.startAt),
        finishAt: issueTimestamp(existing?.finishAt),
      };
      const fieldValues: FieldValues = { ...existing?.fieldValues };
      for (const [external, localId] of Object.entries(c.mappings.fields)) {
        if (!localId || isJiraListTarget(localId)) continue;
        const native = builtInIssueField(localId);
        if (native) {
          const converted = importBuiltIn(localId, remote.fields[external]);
          if (native.key === "estimateTime")
            timing.estimateTime = converted as number | null;
          else timing[native.key] = converted as string | null;
          continue;
        }
        const [field] = await tx
          .select()
          .from(s.projectField)
          .where(
            and(
              eq(s.projectField.id, localId),
              eq(s.projectField.projectId, c.projectId),
              isNull(s.projectField.deletedAt),
            ),
          );
        if (!field)
          throw new IssueInputError("A mapped project field no longer exists.");
        const value = remote.fields[external];
        if (value == null) fieldValues[localId] = null;
        else if (field.type === "user")
          fieldValues[localId] = (
            await mappedUser(tx, c, value as JiraUser)
          ).reference;
        else if (field.type === "text") {
          if (
            typeof value !== "string" &&
            !(
              typeof value === "object" &&
              "type" in value &&
              value.type === "doc"
            )
          )
            throw new IssueInputError(
              `Jira field ${external} cannot be imported as Text. Ignore it or change its mapping.`,
            );
          fieldValues[localId] =
            typeof value === "string" ? value : adfToText(value);
        } else fieldValues[localId] = value as FieldValues[string];
      }
      try {
        validateIssueTiming(timing);
      } catch (e) {
        throw new IssueInputError((e as Error).message);
      }
      await validateFieldValues(tx, c.projectId, fieldValues);
      const sourceDate = new Date(remote.fields.resolutiondate ?? NaN);
      const [done] = !existing?.resolvedAt && Number.isFinite(sourceDate.getTime())
        ? await tx.select({ id: s.issueState.id }).from(s.issueState)
          .where(and(eq(s.issueState.id, stateId), eq(s.issueState.trigger, "finished")))
        : [];
      const resolvedAt = done ? sourceDate : undefined;
      const importedDescription = adfToText(remote.fields.description);
      const values = {
        ...timing,
        resolvedAt,
        issueTypeId,
        title: remote.fields.summary ?? remote.key,
        description: existing && matchesProjectFileLabels(existing.description, importedDescription, jiraTextOnExport)
          ? existing.description : importedDescription,
        assigneeId: assignee.userId,
        externalAssigneeId: assignee.identityId,
        stateId,
        priorityId,
        fieldValues,
        externalId: remote.id,
        externalKey: remote.key,
      };
      if (values.title.length > ISSUE_TITLE_MAX_LENGTH)
        throw new IssueInputError(`Jira title has ${values.title.length} characters; Spectron allows ${ISSUE_TITLE_MAX_LENGTH}.`);
      if (values.description.length > ISSUE_DESCRIPTION_MAX_LENGTH)
        throw new IssueInputError(`Jira description has ${values.description.length} characters; Spectron allows ${ISSUE_DESCRIPTION_MAX_LENGTH.toLocaleString("en-US")}.`);
      const snapshot = remoteIssue(remote, c.mappings);
      // Jira owns the membership of its sprints, so they follow Jira even when
      // the rest of the issue waits on a local edit. Without the field in the
      // response, an issue in no sprint can't be told from an incomplete one.
      const sprintField = Object.keys(c.mappings.fields).find(id => c.mappings.fields[id] === jiraSprintsTarget);
      const remoteSprints = sprintField && sprintField in remote.fields ? parseJiraSprints(remote.fields[sprintField]) : undefined;
      if (remoteSprints === null)
        throw new IssueInputError(`Jira field ${sprintField} is not a sprint list. Map another field to Sprints or ignore it.`);
      const syncSprints = async (issueId: string) => remoteSprints ? importJiraSprints(tx, c.projectId, issueId, remoteSprints) : undefined;
      // A change of sprints alone is still a change of the issue: it is recorded and versions the issue,
      // so a save based on the sprints as they were is refused instead of undoing the import.
      const recordSprints = async (current: typeof s.issue.$inferSelect, change: Awaited<ReturnType<typeof syncSprints>>) =>
        change?.changed ? recordIssueSprints(tx, userId, current, change.before, change.after) : current;
      if (
        existing &&
        !options.overwriteLocal &&
        !shouldImport(rec, localIssue(existing, oldTagIds), snapshot)
      ) {
        const change = await syncSprints(existing.id);
        const current = await recordSprints(existing, change);
        if (change?.changed) await webhooks?.issueSprintsChanged(tx, { type: "system" }, current, change.before, change.after);
        return current;
      }
      let row: typeof s.issue.$inferSelect;
      if (existing) {
        const contentUnchanged =
          existing.externalKey === remote.key &&
          stable(localIssue(existing, oldTagIds)) ===
            stable({
              ...timing,
              issueTypeId,
              tagIds,
              title: values.title,
              description: values.description,
              assigneeId: assignee.reference,
              stateId,
              priorityId,
              fieldValues,
            });
        // Reopening clears the completion time that a closed sprint may be counted by. One that arrives
        // with this import goes first: it can tell that the work was done before its sprint was closed.
        if (!resolvedAt && (existing.stateId !== stateId || existing.estimateTime !== timing.estimateTime))
          await keepSprintResults(tx, c.projectId, { issueId: existing.id });
        if (contentUnchanged && !resolvedAt)
          row = existing;
        else
          [row] = (await tx
            .update(s.issue)
            .set(contentUnchanged ? { resolvedAt, updatedAt: sql`${s.issue.updatedAt}` } : values)
            .where(eq(s.issue.id, existing.id))
            .returning()) as [typeof s.issue.$inferSelect];
      } else {
        await tx
          .update(s.project)
          .set({ issueCounter: project.issueCounter + 1 })
          .where(eq(s.project.id, c.projectId));
        [row] = (await tx
          .insert(s.issue)
          .values({
            ...values,
            projectId: c.projectId,
            number: project.issueCounter + 1,
            authorId: author.userId,
            externalAuthorId: author.identityId,
            createdAt: new Date(remote.fields.created ?? Date.now()),
            updatedAt: new Date(
              remote.fields.updated ?? remote.fields.created ?? Date.now(),
            ),
          })
          .returning()) as [typeof s.issue.$inferSelect];
      }
      // Jira moved an issue that came from Sentry: tell Sentry too.
      if (existing) await queueSyncedSentryStatus(tx, row.id, existing.stateId, row.stateId);
      await setIssueTags(tx, c.projectId, row.id, tagIds);
      const sprints = await syncSprints(row.id);
      if (!existing || stable(localIssue(existing, oldTagIds)) !== stable(localIssue(row, tagIds)))
        await tx.insert(s.issueHistory).values({
          issueId: row.id,
          actorUserId: userId,
          action: existing ? "updated" : "created",
          changes: {
            ...historyChanges(
              existing ? localIssue(existing, oldTagIds) : {},
              localIssue(row, tagIds),
            ),
            ...(sprints?.changed ? { sprintIds: { before: existing ? sprints.before : null, after: sprints.after } } : {}),
          },
        });
      else row = await recordSprints(row, sprints);
      // After its history is written: what the import changed is not how a sprint closed earlier left it.
      if (remoteSprints) await keepSprintResults(tx, c.projectId, { issueId: row.id });
      await remember(
        tx,
        c,
        "issue",
        row.id,
        remote.id,
        localIssue(row, tagIds),
        snapshot,
      );
      await webhooks?.issueChanged(tx, { type: "system" }, row, existing);
      // A new issue's sprints are in its issue.created snapshot.
      if (existing && sprints?.changed) await webhooks?.issueSprintsChanged(tx, { type: "system" }, row, sprints.before, sprints.after);
      return row;
    });
  }

  /** Deletes a removed link's Jira copy, then its record. A failure keeps the record for a retry. */
  async function dropRemovedLink(api: JiraClient, rec: RecordRow) {
    if (rec.externalId) {
      try {
        await api.deleteIssueLink(rec.externalId);
      } catch (error) {
        // Already removed in Jira.
        if (!(error instanceof JiraApiError && error.status === 404)) throw error;
      }
    }
    await db.delete(s.integrationRecord).where(and(eq(s.integrationRecord.id, rec.id), eq(s.integrationRecord.localHash, removedLinkHash)));
  }

  /**
   * Mirrors the issue's Jira links. Jira's link type stays as a read-only label
   * from each side. A link to an issue that isn't imported keeps its Jira key
   * and becomes a local link when that issue is imported. Links removed in
   * Jira are removed here, including Spectron links that were sent to Jira.
   * Spectron links that were never sent are not touched. Jira links stay
   * within the project: an issue imported by another project, even from the
   * same Jira site, keeps just its key, so each connection alone owns its rows.
   */
  async function importLinks(userId: string, c: Connection, api: JiraClient, localId: string, remote: JiraIssue) {
    await db.transaction(async (tx) => {
      await api.checkpoint();
      await issueAccess(tx, userId, c.projectId, true, true);
      // History compares each link before and after the whole import, so a link
      // that is resolved and then retyped or removed here records only its net change.
      const before = new Map<string, typeof s.issueLink.$inferSelect | null>();
      for (const row of await tx.select().from(s.issueLink).where(and(
        eq(s.issueLink.projectId, c.projectId),
        or(eq(s.issueLink.issueId, localId), eq(s.issueLink.targetIssueId, localId)),
      )))
        before.set(row.id, row);
      const reconcile = async () => {
        // Links that reached this issue before it was imported now point at it.
        const resolved = await tx.select().from(s.issueLink).where(and(
          eq(s.issueLink.projectId, c.projectId),
          sql`${s.issueLink.externalTarget}->>'id' = ${remote.id}`,
          sql`${s.issueLink.issueId} <> ${localId}`,
        ));
        for (const row of resolved) before.set(row.id, row);
        if (resolved.length)
          await tx.update(s.issueLink)
            .set({ targetProjectId: c.projectId, targetIssueId: localId, externalTarget: null })
            .where(inArray(s.issueLink.id, resolved.map(row => row.id)));
        // Without the field we can't tell removed links from an incomplete response.
        if (!Array.isArray(remote.fields.issuelinks)) return;
        const remoteLinks = remote.fields.issuelinks
          .filter((l): l is JiraIssueLink => !!l?.id && !!(l.outwardIssue ?? l.inwardIssue)?.id);
        const kept = new Set<string>();
        for (const remoteLink of remoteLinks) {
          // This issue reads `outward` ("blocks") when Jira lists the other issue as outward.
          const outward = !!remoteLink.outwardIssue;
          const other = (remoteLink.outwardIssue ?? remoteLink.inwardIssue)!;
          const name = remoteLink.type?.name || "Related";
          const label = (outward ? remoteLink.type?.outward : remoteLink.type?.inward) || name;
          const otherLabel = (outward ? remoteLink.type?.inward : remoteLink.type?.outward) || name;
          // The connection only authorizes sharing its own project. Issues elsewhere in
          // Jira keep just their key: opening it in Jira applies Jira's permissions.
          // An issue moved out of the project is no longer its old local copy.
          const inProject = other.key.startsWith(`${c.projectKey}-`);
          const otherRecord = inProject ? await record(tx, c.id, "issue", "externalId", other.id) : undefined;
          const [otherLocal] = otherRecord
            ? await tx.select({ id: s.issue.id }).from(s.issue)
                .where(and(eq(s.issue.id, otherRecord.localId), eq(s.issue.projectId, c.projectId)))
            : [];
          if (otherLocal?.id === localId) continue;
          const external = otherLocal ? null : {
            id: other.id,
            key: other.key,
            title: inProject ? (other.fields?.summary ?? null) : null,
            status: inProject ? (other.fields?.status?.name ?? null) : null,
            done: inProject && other.fields?.status?.statusCategory?.key === "done",
          };
          const rec = await record(tx, c.id, "link", "externalId", remoteLink.id);
          // Removed in Spectron; the export deletes it in Jira.
          if (rec?.localHash === removedLinkHash) continue;
          const [existing] = rec
            ? await tx.select().from(s.issueLink).where(and(eq(s.issueLink.id, rec.localId), eq(s.issueLink.projectId, c.projectId)))
            : [];
          // The row can be gone while its record stays, e.g. after its issue was purged.
          if (rec && !existing) await tx.delete(s.integrationRecord).where(eq(s.integrationRecord.id, rec.id));
          // Keep the stored orientation when this issue is already one end of the row.
          const values = existing?.targetIssueId === localId && otherLocal
            ? { issueId: otherLocal.id, targetProjectId: c.projectId, targetIssueId: localId, externalTarget: null, label: otherLabel, targetLabel: label }
            : { issueId: localId, targetProjectId: otherLocal ? c.projectId : null, targetIssueId: otherLocal?.id ?? null, externalTarget: external, label, targetLabel: otherLabel };
          let id = existing?.id;
          if (existing && !before.has(existing.id)) before.set(existing.id, existing);
          if (!existing) {
            [{ id }] = (await tx.insert(s.issueLink).values({ projectId: c.projectId, source: "jira", createdBy: userId, ...values }).returning({ id: s.issueLink.id })) as [{ id: string }];
            before.set(id!, null);
          } else if (stable({ ...values }) !== stable({ issueId: existing.issueId, targetProjectId: existing.targetProjectId, targetIssueId: existing.targetIssueId, externalTarget: existing.externalTarget, label: existing.label, targetLabel: existing.targetLabel }))
            await tx.update(s.issueLink).set(values).where(eq(s.issueLink.id, existing.id));
          await remember(tx, c, "link", id!, remoteLink.id, values, remoteLink.type?.name ?? null);
          kept.add(id!);
        }
        // Jira lists every link of an issue, so a Jira link of ours that is missing was removed there.
        const stale = await tx.select({ id: s.issueLink.id }).from(s.issueLink)
          .innerJoin(s.integrationRecord, and(
            eq(s.integrationRecord.integrationId, c.id),
            eq(s.integrationRecord.kind, "link"),
            eq(s.integrationRecord.localId, s.issueLink.id),
          ))
          .where(and(
            eq(s.issueLink.projectId, c.projectId),
            or(eq(s.issueLink.issueId, localId), eq(s.issueLink.targetIssueId, localId)),
          ));
        const removed = stale.map(row => row.id).filter(id => !kept.has(id));
        if (removed.length) {
          await tx.delete(s.integrationRecord).where(and(
            eq(s.integrationRecord.integrationId, c.id),
            eq(s.integrationRecord.kind, "link"),
            inArray(s.integrationRecord.localId, removed),
          ));
          await tx.delete(s.issueLink).where(inArray(s.issueLink.id, removed));
        }
      };
      await reconcile();
      const after = new Map((before.size ? await tx.select().from(s.issueLink).where(inArray(s.issueLink.id, [...before.keys()])) : [])
        .map(link => [link.id, link]));
      // Most links come through a re-import untouched; only look up ends of those that changed.
      const shape = (link: typeof s.issueLink.$inferSelect | null | undefined) => link
        ? JSON.stringify([link.issueId, link.targetIssueId, link.label, link.targetLabel, link.externalTarget?.key ?? null])
        : null;
      for (const [id, row] of before) {
        const now = after.get(id);
        if (shape(row) !== shape(now)) await recordLinkChange(tx, userId, id, row, now ?? null);
      }
    });
  }

  async function importIssue(
    userId: string,
    c: Connection,
    api: JiraClient,
    externalId: string,
    overwriteLocal = false,
  ) {
    const remote = await getProjectIssue(c, api, externalId);
    const [comments, worklogs, pendingFields] = await Promise.all([
      api.getComments(remote.id),
      api.getWorklogs(remote.id),
      pendingProjectFields(c, api),
    ]);
    const local = await importIssueFields(userId, c, api, remote, pendingFields, { overwriteLocal });
    await importLinks(userId, c, api, local.id, remote);
    for (const remoteComment of comments)
      await db.transaction(async (tx) => {
        await api.checkpoint();
        await issueAccess(tx, userId, c.projectId, true, true);
        const rec = await record(
          tx,
          c.id,
          "comment",
          "externalId",
          remoteComment.id,
        );
        const existing = rec
          ? (
              await tx
                .select()
                .from(s.issueComment)
                .where(eq(s.issueComment.id, rec.localId))
            )[0]
          : undefined;
        if (existing?.deletedAt) return;
        const importedText = adfToText(remoteComment.body);
        const body = existing && matchesProjectFileLabels(commentText(existing.body), importedText, jiraTextOnExport)
          ? existing.body : [{ type: "text" as const, text: importedText }];
        if (
          existing &&
          !overwriteLocal &&
          !shouldImport(rec, existing.body, remoteComment.body)
        )
          return;
        const author = (await mappedUser(tx, c, remoteComment.author, userId))!;
        let row = existing;
        if (!existing)
          [row] = await tx
            .insert(s.issueComment)
            .values({
              projectId: c.projectId,
              issueId: local.id,
              externalId: remoteComment.id,
              authorId: author.userId,
              externalAuthorId: author.identityId,
              body,
              createdAt: new Date(remoteComment.created ?? Date.now()),
              updatedAt: new Date(
                remoteComment.updated ?? remoteComment.created ?? Date.now(),
              ),
            })
            .returning();
        else if (stable(existing.body) !== stable(body))
          [row] = await tx
            .update(s.issueComment)
            .set({ body })
            .where(eq(s.issueComment.id, existing.id))
            .returning();
        if (!existing || stable(existing.body) !== stable(body))
          await tx.insert(s.issueHistory).values({
            issueId: local.id,
            entityType: "comment",
            entityId: row!.id,
            actorUserId: userId,
            action: existing ? "updated" : "created",
            changes: {
              body: { before: existing?.body ?? null, after: body },
            },
          });
        await remember(
          tx,
          c,
          "comment",
          row!.id,
          remoteComment.id,
          row!.body,
          remoteComment.body,
        );
        await webhooks?.commentChanged(tx, { type: "system" }, row!, existing);
      });
    for (const remoteLog of worklogs)
      await db.transaction(async (tx) => {
        await api.checkpoint();
        await issueAccess(tx, userId, c.projectId, true, true);
        const rec = await record(
          tx,
          c.id,
          "worklog",
          "externalId",
          remoteLog.id,
        );
        const existing = rec
          ? (
              await tx
                .select()
                .from(s.issueWorklog)
                .where(eq(s.issueWorklog.id, rec.localId))
            )[0]
          : undefined;
        if (existing?.deletedAt) return;
        const projectLog = (r: typeof s.issueWorklog.$inferSelect) => ({
          workerUserId: r.workerUserId ?? r.externalWorkerId,
          startedAt: r.startedAt.toISOString(),
          durationSeconds: r.durationSeconds,
          description: r.description,
        });
        if (
          existing &&
          !overwriteLocal &&
          !shouldImport(rec, projectLog(existing), remoteLog)
        )
          return;
        const worker = await mappedUser(tx, c, remoteLog.author, userId);
        const values = {
          workerUserId: worker.userId,
          externalWorkerId: worker.identityId,
          startedAt: new Date(remoteLog.started),
          durationSeconds: remoteLog.timeSpentSeconds ?? 0,
          description: adfToText(remoteLog.comment),
        };
        if (
          !Number.isInteger(values.durationSeconds) ||
          values.durationSeconds <= 0 ||
          values.durationSeconds > 2147483647 ||
          !Number.isFinite(values.startedAt.getTime())
        )
          throw new IssueInputError(`Invalid Jira worklog ${remoteLog.id}.`);
        let row = existing;
        if (!existing)
          [row] = await tx
            .insert(s.issueWorklog)
            .values({
              ...values,
              projectId: c.projectId,
              issueId: local.id,
              externalId: remoteLog.id,
              recordedBy: userId,
              createdAt: new Date(remoteLog.created ?? Date.now()),
              updatedAt: new Date(
                remoteLog.updated ?? remoteLog.created ?? Date.now(),
              ),
            })
            .returning();
        else if (
          stable(projectLog(existing)) !==
          stable({
            workerUserId: worker.reference,
            startedAt: values.startedAt.toISOString(),
            durationSeconds: values.durationSeconds,
            description: values.description,
          })
        )
          [row] = await tx
            .update(s.issueWorklog)
            .set(values)
            .where(eq(s.issueWorklog.id, existing.id))
            .returning();
        if (
          !existing ||
          stable(projectLog(existing)) !== stable(projectLog(row!))
        )
          await tx.insert(s.issueHistory).values({
            issueId: local.id,
            entityType: "worklog",
            entityId: row!.id,
            actorUserId: userId,
            action: existing ? "updated" : "created",
            changes: historyChanges(
              existing ? projectLog(existing) : {},
              projectLog(row!),
            ),
          });
        await remember(
          tx,
          c,
          "worklog",
          row!.id,
          remoteLog.id,
          projectLog(row!),
          remoteLog,
        );
      });
    for (const attachment of remote.fields.attachment ?? []) {
      await api.checkpoint();
      const rec = await record(
        db,
        c.id,
        "attachment",
        "externalId",
        attachment.id,
      );
      if (rec) continue;
      // Persist the file association before linking, so a failed link can be retried without another download.
      const [saved] = await db
        .select()
        .from(s.projectFile)
        .where(
          and(
            eq(s.projectFile.projectId, c.projectId),
            eq(s.projectFile.externalId, attachment.id),
          ),
        );
      let projectFileId = saved?.id;
      if (!projectFileId) {
        const uploader = await db.transaction(async (tx) => {
          await api.checkpoint();
          await issueAccess(tx, userId, c.projectId, true, true);
          return mappedUser(tx, c, attachment.author, userId);
        });
        const body = await api.downloadAttachment(attachment);
        const uploaded = await files.upload(
          userId,
          c.projectId,
          attachment.filename,
          body,
          attachment.size,
        );
        projectFileId = uploaded.projectFileId;
        await db
          .update(s.projectFile)
          .set({ externalId: attachment.id })
          .where(eq(s.projectFile.id, projectFileId));
        await db
          .update(s.storedFile)
          .set({
            externalId: attachment.id,
            uploadedBy: uploader.userId,
            externalUploaderId: uploader.identityId,
            ...(attachment.created
              ? { createdAt: new Date(attachment.created) }
              : {}),
          })
          .where(eq(s.storedFile.id, uploaded.id));
      }
      await api.checkpoint();
      const linked = await files.link(userId, {
        projectId: c.projectId,
        issueId: local.id,
        sourceProjectId: c.projectId,
        projectFileId,
      });
      await db
        .update(s.issueAttachment)
        .set({ externalId: attachment.id })
        .where(eq(s.issueAttachment.id, linked.id));
      await remember(
        db,
        c,
        "attachment",
        linked.id,
        attachment.id,
        attachment.id,
        attachment.id,
      );
    }
    return { id: local.id, key: remote.key };
  }
  return {
    async get(userId: string, projectId: string) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId, false, true);
        const [c] = await tx
          .select()
          .from(s.jiraIntegration)
          .where(eq(s.jiraIntegration.projectId, projectId));
        return c ? publicConnection(c) : null;
      });
    },
    async save(userId: string, projectId: string, input: JiraConfigInput) {
      await db.transaction((tx) =>
        issueAccess(tx, userId, projectId, true, true),
      );
      const [existing] = await db
        .select()
        .from(s.jiraIntegration)
        .where(eq(s.jiraIntegration.projectId, projectId));
      const baseUrl = new URL(input.baseUrl).origin;
      if (
        existing &&
        (existing.baseUrl !== baseUrl ||
          existing.projectKey !== input.projectKey)
      )
        throw new IssueInputError(
          "The connected Jira site and project cannot be changed. Create a separate Spectron project.",
        );
      const token =
        input.apiToken ||
        (existing ? decryptToken(existing.encryptedToken, secret) : "");
      if (!token) throw new IssueInputError("Enter a Jira API token.");
      const api = new JiraClient(input.baseUrl, input.email, token);
      const test = await api.testConnection(input.projectKey);
      if (!test.success) throw new IssueInputError(test.message);
      const jiraProject = await api.getProject(input.projectKey);
      const issueTypes = await api.getIssueTypes(input.projectKey);
      // Credentials can be saved before choosing a mapping. Preserve the saved
      // type, or provision a valid default for a new connection.
      const issueTypeId = input.issueTypeId || existing?.issueTypeId || issueTypes[0]?.id;
      if (!issueTypeId || !issueTypes.some((t) => t.id === issueTypeId))
        throw new IssueInputError(
          "Enter an issue type ID from this Jira project.",
        );
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId, true, true);
        const [current] = await tx
          .select()
          .from(s.jiraIntegration)
          .where(eq(s.jiraIntegration.projectId, projectId));
        if (current?.leaseUntil && current.leaseUntil > new Date())
          throw new IssueConflictError(
            "Wait for the Jira operation to finish.",
          );
        const values = {
          baseUrl,
          projectKey: input.projectKey,
          email: input.email,
          encryptedToken: encryptToken(token, secret),
          issueTypeId,
        };
        if (
          current &&
          (current.baseUrl !== baseUrl ||
            current.projectKey !== input.projectKey)
        )
          throw new IssueConflictError(
            "The connection changed. Reload Settings.",
          );
        const [c] = await tx
          .insert(s.jiraIntegration)
          .values({ projectId, ...values, mappings: emptyMappings() })
          .onConflictDoUpdate({
            target: s.jiraIntegration.projectId,
            set: values,
          })
          .returning();
        await tx
          .update(s.project)
          .set({ externalId: jiraProject.id })
          .where(eq(s.project.id, projectId));
        return publicConnection(c!);
      });
    },
    async test(userId: string, projectId: string, input: JiraConfigInput) {
      await db.transaction((tx) => issueAccess(tx, userId, projectId, false, true));
      const [saved] = await db.select().from(s.jiraIntegration).where(eq(s.jiraIntegration.projectId, projectId));
      const token = input.apiToken || (saved ? decryptToken(saved.encryptedToken, secret) : "");
      if (!token) throw new IssueInputError("Enter a Jira API token.");
      if (saved && new URL(input.baseUrl).origin !== saved.baseUrl && !input.apiToken)
        throw new IssueInputError("Enter a token for the new Jira site.");
      const api = new JiraClient(input.baseUrl, input.email, token);
      const result = await api.testConnection(input.projectKey);
      if (!result.success) throw new IssueInputError(result.message);
      return { issueTypes: await api.getIssueTypes(input.projectKey) };
    },
    async discover(userId: string, projectId: string, input?: JiraConfigInput) {
      await db.transaction((tx) =>
        issueAccess(tx, userId, projectId, false, true),
      );
      const c = input ? null : await connection(userId, projectId);
      const api = c
        ? client(c)
        : new JiraClient(input!.baseUrl, input!.email, input!.apiToken ?? "");
      const projectKey = c?.projectKey ?? input!.projectKey;
      const [groups, priorities, fields, users] = await Promise.all([
        api.getProjectStatuses(projectKey),
        api.getPriorities(),
        api.getFields(),
        api.getAssignableUsers(projectKey),
      ]);
      const imported = c
        ? await db
            .select()
            .from(s.externalIdentity)
            .where(eq(s.externalIdentity.integrationId, c.id))
        : [];
      const allUsers = [
        ...new Map(
          [
            ...users,
            ...imported.map((i) => ({
              accountId: i.externalId,
              displayName: i.displayName,
            })),
          ].map((u) => [u.accountId, u]),
        ).values(),
      ];
      return {
        statuses: [
          ...new Map(
            groups.flatMap((g) => g.statuses).map((st) => [st.id, st]),
          ).values(),
        ],
        priorities,
        fields,
        users: allUsers,
        issueTypes: groups.map((g) => ({ id: g.id, name: g.name })),
      };
    },
    // Either the whole mapping, or rows to change in the one that is saved by
    // the time the lease is held: an import may have added rows since the
    // caller last read it, and those must survive.
    async mappings(userId: string, projectId: string, input: JiraMappings | { changes: JiraMappingChanges }) {
      return held(userId, projectId, async (c, api) => {
        let mappings = "changes" in input ? applyJiraMappingChanges(c.mappings, input.changes) : input;
        // A repeated creation request can reuse the mapped field only if its type matches.
        const checkTypes = Object.entries(mappings.fields).some(([remote, target]) =>
          target === createJiraFieldOnImport && c.mappings.fields[remote] && !isPendingJiraField(c.mappings.fields[remote]));
        const nativeTypes = new Map(checkTypes
          ? (await api.getFields()).map(field => [field.id, jiraProjectFieldType(field)])
          : []);
        return db.transaction(async (tx) => {
          await issueAccess(tx, userId, projectId, true, true);
          // An import may have fulfilled a creation request while this draft was open.
          // Re-saving the draft must keep that field instead of creating a duplicate.
          const fields = { ...mappings.fields };
          for (const [remote, target] of Object.entries(fields)) {
            const saved = c.mappings.fields[remote];
            if (!isPendingJiraField(target) || !saved || isPendingJiraField(saved)) continue;
            const [existing] = await tx.select({ id: s.projectField.id, type: s.projectField.type }).from(s.projectField).where(and(
              eq(s.projectField.id, saved), eq(s.projectField.projectId, projectId),
              eq(s.projectField.externalId, remote), isNull(s.projectField.deletedAt),
            ));
            const requestedType = target === createJiraJsonOnImport ? "json" : nativeTypes.get(remote);
            if (existing && existing.type === requestedType) fields[remote] = existing.id;
          }
          mappings = { ...mappings, fields };
          for (const [kind, map] of Object.entries(mappings)) {
            for (const id of Object.values(map ?? {})) {
              if (kind === "fields" && (id === null || isPendingJiraField(id))) continue;
              if (typeof id !== "string" || !id)
                throw new IssueInputError("Invalid mapping.");
              if (kind === "fields" && (builtInIssueField(id) || isJiraListTarget(id))) continue;
              if (kind === "users") {
                const [m] = await tx
                  .select()
                  .from(s.projectMember)
                  .where(
                    and(
                      eq(s.projectMember.projectId, projectId),
                      eq(s.projectMember.userId, id),
                    ),
                  );
                if (!m)
                  throw new IssueInputError(
                    "Mapped users must belong to this project.",
                  );
              } else {
                const table =
                  kind === "statuses"
                    ? s.issueState
                    : kind === "priorities"
                      ? s.issuePriority
                      : kind === "issueTypes" ? s.issueType : s.projectField;
                const [f] = await tx
                  .select()
                  .from(table)
                  .where(
                    and(
                      eq(table.id, id),
                      eq(table.projectId, projectId),
                      isNull(table.deletedAt),
                    ),
                  );
                if (!f)
                  throw new IssueInputError(
                    "Mapped values must belong to this project.",
                  );
              }
            }
            if (kind !== "users") {
              const values = Object.values(map ?? {}).filter((v) => v !== null && !(kind === "fields" && isPendingJiraField(v)));
              if (new Set(values).size !== values.length)
                throw new IssueInputError(
                  `Use one-to-one ${kind} mappings so export is unambiguous.`,
                );
            }
          }
          if (Object.entries(mappings.fields).some(([remote, local]) => (local === "issue:tags" && remote !== "labels") || (remote === "labels" && local && local !== "issue:tags"))) throw new IssueInputError("Map Jira labels only to Tags.");
          const reserved = [
            "summary",
            "description",
            "status",
            "priority",
            "assignee",
            "reporter",
            "project",
            "issuetype",
            "comment",
            "worklog",
            "attachment",
            "created",
            "updated",
          ];
          if (Object.keys(mappings.fields).some((k) => reserved.includes(k)))
            throw new IssueInputError(
              "Core Jira fields are mapped automatically.",
            );
          if (
            mappings.fields.timeoriginalestimate &&
            mappings.fields.timetracking
          )
            throw new IssueInputError(
              "Map either Original estimate or Time tracking, not both.",
            );
          for (const [externalId, id] of Object.entries(mappings.fields))
            if (id && !isPendingJiraField(id) && !isJiraListTarget(id) && !builtInIssueField(id))
              await tx
                .update(s.projectField)
                .set({ externalId })
                .where(eq(s.projectField.id, id));
          const identities = await tx
            .select()
            .from(s.externalIdentity)
            .where(eq(s.externalIdentity.integrationId, c.id));
          for (const identity of identities)
            await tx
              .update(s.externalIdentity)
              .set({ localUserId: mappings.users[identity.externalId] ?? null })
              .where(eq(s.externalIdentity.id, identity.id));
          await tx
            .update(s.jiraIntegration)
            .set({ mappings })
            .where(eq(s.jiraIntegration.id, c.id));
        });
      });
    },
    async schedule(userId: string, projectId: string, minutes: number | null) {
      if (minutes !== null && ![15, 60, 1440].includes(minutes))
        throw new IssueInputError(
          "Choose every 15 minutes, hourly, daily, or disabled.",
        );
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId, true, true);
        const [c] = await tx
          .update(s.jiraIntegration)
          .set({
            scheduleMinutes: minutes,
            scheduleUserId: minutes === null ? null : userId,
            nextImportAt:
              minutes === null ? null : new Date(Date.now() + minutes * 60_000),
          })
          .where(eq(s.jiraIntegration.projectId, projectId))
          .returning();
        if (!c) throw new IssueInputError("Connect Jira first.");
        return publicConnection(c);
      });
    },
    /**
     * The owner's off switch. Off stops the import that is running and keeps
     * scheduled ones from starting; imports and pushes are refused until it is
     * back on. The schedule and everything else stay as they are.
     */
    async setEnabled(userId: string, projectId: string, enabled: boolean, clearQueue?: (tx: Tx) => Promise<void>) {
      const t = s.jiraIntegration;
      return db.transaction(async tx => {
        await issueAccess(tx, userId, projectId, true, true);
        // The row stays locked to the end, so two flips cannot cross and the
        // export queue is emptied together with the flip.
        const [was] = await tx.select({ id: t.id, enabled: t.enabled }).from(t).where(eq(t.projectId, projectId)).for("update");
        if (!was) throw new IssueInputError("Connect Jira first.");
        // Going off, or coming back on: nothing queued before this moment is sent.
        if (!(was.enabled && enabled)) await clearQueue?.(tx);
        const [c] = await tx.update(t).set({ enabled, ...(!enabled && { stops: sql`${t.stops} + 1` }) }).where(eq(t.id, was.id)).returning();
        if (!c) throw new IssueInputError("Connect Jira first.");
        if (!enabled && c.importRunId) {
          const scope = and(eq(t.id, c.id), eq(t.importRunId, c.importRunId));
          await tx.update(t).set({ importCancelled: true }).where(scope);
          await releaseStoppedJiraRuns(tx, scope);
        }
        return { enabled };
      });
    },
    async startFullImport(userId: string, projectId: string) {
      return db.transaction(async tx => {
        await issueAccess(tx, userId, projectId, true, true);
        const id = createId();
        const [queued] = await tx.update(s.jiraIntegration).set({
          importRunId: id, fullImportUserId: userId, importCancelled: false,
          importProgress: { id, kind: "full", status: "queued", imported: 0, failed: 0, currentKey: null, errors: [] },
        }).where(and(
          eq(s.jiraIntegration.projectId, projectId),
          eq(s.jiraIntegration.enabled, true),
          isNull(s.jiraIntegration.importRunId),
          or(isNull(s.jiraIntegration.leaseUntil), lt(s.jiraIntegration.leaseUntil, new Date())),
        )).returning();
        if (!queued) {
          await refuseWhileOff(tx, projectId);
          throw new IssueConflictError("Wait for the current Jira operation to finish.");
        }
        return publicConnection(queued);
      });
    },
    async startImport(userId: string, projectId: string) {
      return db.transaction(async (tx) => {
        await issueAccess(tx, userId, projectId, true, true);
        const runId = createId();
        const [c] = await tx
          .update(s.jiraIntegration)
          .set({ importRunId: runId, importCancelled: false, scheduleLeaseUntil: null })
          .where(
            and(
              eq(s.jiraIntegration.projectId, projectId),
              eq(s.jiraIntegration.enabled, true),
              isNull(s.jiraIntegration.fullImportUserId),
              or(
                isNull(s.jiraIntegration.scheduleLeaseUntil),
                lt(s.jiraIntegration.scheduleLeaseUntil, new Date()),
              ),
              or(
                isNull(s.jiraIntegration.leaseUntil),
                lt(s.jiraIntegration.leaseUntil, new Date()),
              ),
            ),
          )
          .returning();
        if (!c) {
          await refuseWhileOff(tx, projectId);
          throw new IssueConflictError(
            "Wait for the current Jira request to stop before starting another import.",
          );
        }
        return { runId };
      });
    },
    async stopImport(userId: string, projectId: string, runId: string) {
      await connection(userId, projectId);
      const t = s.jiraIntegration;
      const scope = and(eq(t.projectId, projectId), eq(t.importRunId, runId));
      await db.transaction(async tx => {
        await tx.update(t).set({ importCancelled: true }).where(scope);
        await releaseStoppedJiraRuns(tx, scope);
      });
    },
    async finishImport(userId: string, projectId: string, runId: string) {
      await connection(userId, projectId);
      await db
        .update(s.jiraIntegration)
        .set({ importRunId: null })
        .where(
          and(
            eq(s.jiraIntegration.projectId, projectId),
            eq(s.jiraIntegration.importRunId, runId),
            isNull(s.jiraIntegration.fullImportUserId),
            isNull(s.jiraIntegration.scheduleLeaseUntil),
          ),
        );
    },
    async prepare(userId: string, projectId: string, runId?: string) {
      return locked(
        userId,
        projectId,
        async (c, api) => {
          const [groups, priorities, pendingFields] = await Promise.all([
            api.getProjectStatuses(c.projectKey),
            api.getPriorities(),
            pendingProjectFields(c, api),
          ]);
          await db.transaction(async (tx) => {
            await api.checkpoint();
            await issueAccess(tx, userId, projectId, true, true);
            await createPendingFields(tx, c, userId, pendingFields);
            const localStatuses = await tx
              .select()
              .from(s.issueState)
              .where(eq(s.issueState.projectId, projectId));
            c.mappings.statuses = matchJiraStatuses(
              groups.flatMap((g) => g.statuses),
              localStatuses,
              c.mappings.statuses,
            );
            for (const status of new Map(
              groups
                .flatMap((g) => g.statuses)
                .map((value) => [value.id, value]),
            ).values())
              await option(tx, c, "statuses", status);
            for (const priority of priorities)
              await option(tx, c, "priorities", priority);
          });
          return publicConnection(c);
        },
        runId,
      );
    },
    async search(
      userId: string,
      projectId: string,
      nextPageToken?: string,
      runId?: string,
      updatedAfter?: Date,
    ) {
      return locked(
        userId,
        projectId,
        async (c, api) => {
          const page = await api.searchIssues({
            projectKey: c.projectKey,
            ...(updatedAfter ? { updatedAfter } : {}),
            ...(nextPageToken ? { nextPageToken } : {}),
            maxResults: 25,
          });
          if (
            !page.isLast &&
            (!page.nextPageToken || page.nextPageToken === nextPageToken)
          )
            throw new IssueInputError(
              "Jira search pagination stalled. Retry the import.",
            );
          // A one-page result already gives the worker an exact total.
          // A missing estimate must never prevent importing the issues.
          const estimatedTotal = runId && !nextPageToken && !page.isLast
            ? await api.getIssueCount(c.projectKey, updatedAfter).catch(() => undefined)
            : undefined;
          return {
            ...(estimatedTotal !== undefined && { estimatedTotal }),
            issues: page.issues.map((i) => ({ id: i.id, key: i.key })),
            nextPageToken: page.isLast ? null : page.nextPageToken!,
          };
        },
        runId,
      );
    },
    async import(
      userId: string,
      projectId: string,
      externalId: string,
      overwriteLocal = false,
      runId?: string,
    ) {
      return locked(
        userId,
        projectId,
        async (c, api) => {
          const result = await importIssue(
            userId,
            c,
            api,
            externalId,
            overwriteLocal,
          );
          await db
            .update(s.jiraIntegration)
            .set({
              lastImportedAt: new Date(),
              ...(c.importProgress?.errors.some(error => error.id === externalId) &&
                c.importProgress.id !== runId && {
                  importProgress: { ...c.importProgress, errors: c.importProgress.errors.filter(error => error.id !== externalId) },
                }),
            })
            .where(eq(s.jiraIntegration.id, c.id));
          return result;
        },
        runId,
      );
    },
    async reimportIssue(userId: string, projectId: string, id: string, expectedUpdatedAt: string) {
      return locked(userId, projectId, async (c, api) => {
        const rec = await record(db, c.id, "issue", "localId", id);
        if (rec?.pendingCreate)
          throw new IssueConflictError("Reconcile the Jira issue in Settings before re-importing.");
        if (!rec?.externalId)
          throw new IssueInputError("This issue is not linked to Jira.");
        const remote = await getProjectIssue(c, api, rec.externalId);
        const pendingFields = await pendingProjectFields(c, api);
        const local = await importIssueFields(userId, c, api, remote, pendingFields, {
          overwriteLocal: true,
          linkedIssue: { id, expectedUpdatedAt },
        });
        await importLinks(userId, c, api, local.id, remote);
        return { id: local.id, key: remote.key };
      });
    },
    async pushIssue(
      userId: string,
      projectId: string,
      id: string,
      overwriteRemote = false,
      since?: number,
    ) {
      return locked(userId, projectId, async (c, api) => {
        const [row] = await db
          .select()
          .from(s.issue)
          .where(
            and(
              eq(s.issue.id, id),
              eq(s.issue.projectId, projectId),
              isNull(s.issue.deletedAt),
            ),
          );
        if (!row) throw new IssueInputError("Issue not found.");
        const rec = await record(db, c.id, "issue", "localId", id);
        if (rec?.pendingCreate)
          throw new IssueConflictError(
            "A previous create has an unknown outcome. Reconcile its Jira ID in Settings before retrying.",
          );
        const before = rec?.localHash
          ? (JSON.parse(rec.localHash) as Record<string, unknown>)
          : {};
        const tagIds = await issueTagIds(db, row.id);
        const local = localIssue(row, tagIds);
        const changed = (k: keyof typeof local) =>
          overwriteRemote || stable(before[k]) !== stable(local[k]);
        let remote = rec?.externalId
          ? await api.getIssue(rec.externalId)
          : null;
        if (
          !overwriteRemote &&
          remote &&
          rec!.remoteHash !== stable(remoteIssue(remote, c.mappings))
        )
          throw new IssueConflictError(
            "Jira changed since the last sync. Import and resolve edits before sending.",
          );
        const fields: Record<string, unknown> = {};
        if (changed("title")) fields.summary = row.title;
        if (changed("description"))
          fields.description = textToAdf(projectFileLinkLabels(row.description));
        if (c.mappings.fields.labels === "issue:tags" && changed("tagIds")) {
          const tags = await db.select().from(s.tag).where(eq(s.tag.projectId, projectId));
          const labels = tagIds.map(id => tags.find(tag => tag.id === id)?.name);
          if (labels.some(name => !name || /\s/.test(name))) throw new IssueInputError("Jira labels cannot contain whitespace. Rename the affected tags before sending.");
          fields.labels = labels;
        }
        if (local.issueTypeId && Object.keys(c.mappings.issueTypes ?? {}).length && changed("issueTypeId")) fields.issuetype = { id: reverse(c.mappings.issueTypes ?? {}, local.issueTypeId, "issue type") };
        if (changed("priorityId"))
          fields.priority = row.priorityId
            ? { id: reverse(c.mappings.priorities, row.priorityId, "priority") }
            : null;
        if (changed("assigneeId"))
          fields.assignee = local.assigneeId
            ? { accountId: await externalUser(c, local.assigneeId) }
            : null;
        const definitions = await db
          .select()
          .from(s.projectField)
          .where(
            and(
              eq(s.projectField.projectId, projectId),
              isNull(s.projectField.deletedAt),
            ),
          );
        const remoteFields = await api.getFields();
        const createType = !remote && local.issueTypeId && Object.keys(c.mappings.issueTypes ?? {}).length
          ? reverse(c.mappings.issueTypes ?? {}, local.issueTypeId, "issue type") : c.issueTypeId;
        let writableFields: Set<string> | undefined;
        const previousValues = (before.fieldValues ?? {}) as FieldValues;
        for (const [external, localId] of Object.entries(c.mappings.fields)) {
          if (isJiraListTarget(localId) || isPendingJiraField(localId)) continue;
          const native = localId ? builtInIssueField(localId) : undefined;
          if (native) {
            const value = local[native.key];
            if (
              overwriteRemote ||
              stable(before[native.key] ?? null) !== stable(value)
            )
              Object.assign(
                fields,
                exportBuiltIn(
                  external,
                  localId!,
                  value,
                  remoteFields.find((f) => f.id === external),
                ),
              );
            continue;
          }
          if (!localId) continue;
          const value = row.fieldValues[localId] ?? null;
          const locallyChanged = stable(previousValues[localId] ?? null) !== stable(value);
          if (!locallyChanged && !overwriteRemote) continue;
          const field = definitions.find((f) => f.id === localId);
          if (!field)
            throw new IssueInputError("A mapped field no longer exists.");
          writableFields ??= remote
            ? await api.getEditableFields(remote.id)
            : await api.getCreatableFields(c.projectKey, createType);
          if (!writableFields.has(external)) {
            if (locallyChanged) throw new IssueInputError(
              `Jira does not allow setting “${field.name}” (${external}) on this issue. Your local edit is still pending.`,
            );
            continue;
          }
          const remoteField = remoteFields.find((f) => f.id === external);
          if (field.type === "datetime" && value !== null) {
            fields[external] = formatJiraDate(new Date(String(value)));
            continue;
          }
          fields[external] =
            field.type === "user" && value !== null
              ? { accountId: await externalUser(c, String(value)) }
              : field.type === "text" && value !== null &&
                  remoteField?.schema?.custom?.endsWith(":textarea")
                ? textToAdf(String(value))
                : value;
        }
        const desired = changed("stateId")
          ? reverse(c.mappings.statuses, row.stateId, "status")
          : null;
        if (!remote) {
          fields.project = { key: c.projectKey };
          fields.issuetype = { id: createType };
          // Persist intent before non-idempotent POST. A timeout/crash cannot lead to blind retries.
          await db
            .insert(s.integrationRecord)
            .values({
              integrationId: c.id,
              kind: "issue",
              localId: id,
              pendingCreate: true,
            })
            .onConflictDoUpdate({
              target: [
                s.integrationRecord.integrationId,
                s.integrationRecord.kind,
                s.integrationRecord.localId,
              ],
              set: { pendingCreate: true },
            });
          let created: { id: string; key: string };
          try {
            created = await api.createIssue(fields);
          } catch (error) {
            if (
              error instanceof NotSent ||
              (error instanceof JiraApiError &&
                [400, 401, 403, 404, 422, 429].includes(error.status))
            )
              await db
                .delete(s.integrationRecord)
                .where(
                  and(
                    eq(s.integrationRecord.integrationId, c.id),
                    eq(s.integrationRecord.kind, "issue"),
                    eq(s.integrationRecord.localId, id),
                    isNull(s.integrationRecord.externalId),
                  ),
                );
            throw error;
          }
          await db
            .update(s.issue)
            .set({ externalId: created.id, externalKey: created.key, updatedAt: sql`${s.issue.updatedAt}` })
            .where(eq(s.issue.id, id));
          remote = await api.getIssue(created.id);
          await remember(
            db,
            c,
            "issue",
            id,
            created.id,
            {},
            remoteIssue(remote, c.mappings),
          );
        } else if (Object.keys(fields).length) {
          await api.updateIssue(remote.id, { fields });
          remote = await api.getIssue(remote.id);
          // Keep a checkpoint if a later transition fails.
          await remember(
            db,
            c,
            "issue",
            id,
            remote.id,
            { ...local, stateId: before.stateId ?? "" },
            remoteIssue(remote, c.mappings),
          );
        }
        if (desired && remote.fields.status?.id !== desired) {
          const transition = (await api.getTransitions(remote.id)).find(
            (t) => t.to?.id === desired,
          );
          if (!transition)
            throw new IssueInputError(
              `Jira has no available transition to the mapped status. Other field changes may already be saved.`,
            );
          await api.transitionIssue(remote.id, transition.id);
          remote = await api.getIssue(remote.id);
        }
        await remember(
          db,
          c,
          "issue",
          id,
          remote.id,
          local,
          remoteIssue(remote, c.mappings),
        );
        return { key: remote.key };
      }, undefined, since);
    },
    async pushWorklog(userId: string, projectId: string, id: string, remove: boolean, reconcileId?: string, since?: number) {
      return locked(userId, projectId, async (c, api) => {
        const [row] = await db.select().from(s.issueWorklog).where(and(eq(s.issueWorklog.id, id), eq(s.issueWorklog.projectId, projectId)));
        if (!row) throw new IssueInputError("Worklog not found.");
        const parent = await record(db, c.id, "issue", "localId", row.issueId);
        if (!parent?.externalId) throw new IssueInputError("Export the issue before its worklogs.");
        const imported = await record(db, c.id, "worklog", "localId", id);
        await exportWorklog(db, {
          provider: "jira", projectId, row, remove, reconcileId, imported,
          list: () => api.getWorklogs(parent.externalId!),
          create: () => api.addWorklog(parent.externalId!, { start: row.startedAt, durationMinutes: row.durationSeconds / 60, comment: row.description }),
          delete: remoteId => api.deleteWorklog(parent.externalId!, remoteId),
          fingerprint: stable,
          linked: async remote => {
            await remember(db, c, "worklog", row.id, remote.id, { workerUserId: row.workerUserId ?? row.externalWorkerId, startedAt: row.startedAt.toISOString(), durationSeconds: row.durationSeconds, description: row.description }, remote);
          },
        });
      }, undefined, since);
    },
    async pushComment(
      userId: string,
      projectId: string,
      id: string,
      overwriteRemote = false,
      since?: number,
    ) {
      return locked(userId, projectId, async (c, api) => {
        const [row] = await db
          .select()
          .from(s.issueComment)
          .where(
            and(
              eq(s.issueComment.id, id),
              eq(s.issueComment.projectId, projectId),
              isNull(s.issueComment.deletedAt),
            ),
          );
        if (!row) throw new IssueInputError("Comment not found.");
        const issueRec = await record(
          db,
          c.id,
          "issue",
          "localId",
          row.issueId,
        );
        if (!issueRec?.externalId)
          throw new IssueInputError("Send the issue to Jira first.");
        const rec = await record(db, c.id, "comment", "localId", id);
        if (rec?.pendingCreate)
          throw new IssueConflictError(
            "The previous comment create needs reconciliation in Settings.",
          );
        if (!overwriteRemote && rec?.localHash === stable(row.body))
          return { sent: false };
        const [parent] = await db
          .select()
          .from(s.issue)
          .where(eq(s.issue.id, row.issueId));
        if (parent?.deletedAt)
          throw new IssueInputError("Restore the issue first.");
        if (rec?.externalId) {
          const remote = (await api.getComments(issueRec.externalId)).find(
            (r) => r.id === rec.externalId,
          );
          if (
            !remote ||
            (!overwriteRemote && rec.remoteHash !== stable(remote.body))
          )
            throw new IssueConflictError(
              "This Jira comment changed. Import before sending edits.",
            );
        } else
          await db
            .insert(s.integrationRecord)
            .values({
              integrationId: c.id,
              kind: "comment",
              localId: id,
              pendingCreate: true,
            })
            .onConflictDoUpdate({
              target: [
                s.integrationRecord.integrationId,
                s.integrationRecord.kind,
                s.integrationRecord.localId,
              ],
              set: { pendingCreate: true },
            });
        let remote;
        try {
          remote = await api.saveComment(
            issueRec.externalId,
            textToAdf(projectFileLinkLabels(commentText(row.body))),
            rec?.externalId ?? undefined,
          );
        } catch (error) {
          if (
            !rec?.externalId &&
            (error instanceof NotSent ||
              (error instanceof JiraApiError &&
                [400, 401, 403, 404, 422, 429].includes(error.status)))
          )
            await db
              .delete(s.integrationRecord)
              .where(
                and(
                  eq(s.integrationRecord.integrationId, c.id),
                  eq(s.integrationRecord.kind, "comment"),
                  eq(s.integrationRecord.localId, id),
                  isNull(s.integrationRecord.externalId),
                ),
              );
          throw error;
        }
        await db
          .update(s.issueComment)
          .set({ externalId: remote.id, updatedAt: sql`${s.issueComment.updatedAt}` })
          .where(eq(s.issueComment.id, id));
        await remember(db, c, "comment", id, remote.id, row.body, remote.body);
        return { sent: true };
      }, undefined, since);
    },
    /**
     * Sends a Spectron link to Jira as "Relates" when both issues are in Jira, or
     * adopts a "Relates" link Jira already has between them, also one imported
     * earlier as a Jira link. Jira returns no id for a new link, so it is read
     * back from the issue; a retry after a lost response finds and adopts it
     * instead of creating a duplicate.
     */
    async pushLink(userId: string, projectId: string, id: string, since?: number) {
      return locked(userId, projectId, async (c, api) => {
        const rec = await record(db, c.id, "link", "localId", id);
        // Unlinked while an earlier attempt was sending it: finish taking it back.
        if (rec?.localHash === removedLinkHash) {
          await dropRemovedLink(api, rec);
          return { sent: false };
        }
        const [link] = await db.select().from(s.issueLink).where(and(eq(s.issueLink.id, id), eq(s.issueLink.projectId, projectId)));
        // Removed before the queue reached it, or already in Jira. A link to another
        // project's issue stays in Spectron: each project's connection owns only its own links.
        if (!link?.targetIssueId || link.targetProjectId !== projectId || link.source !== "spectron" || rec) return { sent: false };
        const ends: string[] = [];
        for (const issueId of [link.issueId, link.targetIssueId]) {
          const end = await record(db, c.id, "issue", "localId", issueId);
          if (end?.pendingCreate) throw new IssueConflictError("A linked issue's Jira create needs reconciliation in Settings. Retry the link after that.");
          // An issue that isn't in Jira keeps the link in Spectron only.
          if (!end?.externalId) return { sent: false };
          ends.push(end.externalId);
        }
        const deleted = await db.select({ id: s.issue.id }).from(s.issue)
          .where(and(inArray(s.issue.id, [link.issueId, link.targetIssueId]), sql`${s.issue.deletedAt} is not null`));
        if (deleted.length) throw new IssueInputError("Restore the issue first.");
        const [from, to] = ends as [string, string];
        // Never another type: a Spectron link has no direction or dependency.
        const type = (await api.getIssueLinkTypes()).find(t => t.name.toLowerCase() === "relates");
        if (!type) throw new IssueInputError("Jira has no \"Relates\" link type. Add it in Jira's issue linking settings, then retry.");
        const find = async () => (await api.getIssueLinks(from)).find(l =>
          !!l?.id && (l.type?.id ? l.type.id === type.id : l.type?.name === type.name) && (l.outwardIssue ?? l.inwardIssue)?.id === to);
        let remote = await find();
        const created = !remote;
        if (!remote) {
          await api.createIssueLink(type.id, from, to);
          remote = await find();
          if (!remote) throw new IssueConflictError("Jira accepted the link but doesn't list it yet. Retry the export.");
        }
        // Read from `from`, as the import does: it reads the outward wording when Jira lists `to` as outward.
        const outward = !!remote.outwardIssue;
        const name = remote.type?.name || type.name;
        const label = (outward ? remote.type?.outward : remote.type?.inward) || name;
        const targetLabel = (outward ? remote.type?.inward : remote.type?.outward) || name;
        const remoteId = remote.id;
        const outcome = await db.transaction(async (tx) => {
          await issueAccess(tx, userId, projectId, true, true);
          const [current] = await tx.select({ id: s.issueLink.id }).from(s.issueLink).where(eq(s.issueLink.id, id)).for("update");
          const owner = await record(tx, c.id, "link", "externalId", remoteId);
          if (!current) {
            if (!created || owner) return "kept";
            // Unlinked while it was being sent: record the Jira link this export created, so a retry takes it back.
            await tx.insert(s.integrationRecord).values({ integrationId: c.id, kind: "link", localId: id, externalId: remoteId, localHash: removedLinkHash });
            return "orphaned";
          }
          if (owner && owner.localId !== id) {
            // The Jira link is tracked by a Spectron link removed meanwhile (its deletion waits),
            // or by the same link imported from Jira. This link takes it over either way.
            const [row] = owner.localHash === removedLinkHash ? []
              : await tx.select({ source: s.issueLink.source }).from(s.issueLink).where(eq(s.issueLink.id, owner.localId));
            if (row?.source === "spectron") return "kept";
            await tx.delete(s.integrationRecord).where(eq(s.integrationRecord.id, owner.id));
            if (row) await tx.delete(s.issueLink).where(eq(s.issueLink.id, owner.localId));
          }
          // Same shape as the import's values, so a re-import finds the record unchanged.
          const values = { issueId: link.issueId, targetProjectId: projectId, targetIssueId: link.targetIssueId, externalTarget: null, label, targetLabel };
          // No history: the issues stay linked. Jira's wording replaces "Related", and an
          // imported copy of the same Jira link merges into this one.
          await tx.update(s.issueLink).set({ label, targetLabel }).where(eq(s.issueLink.id, id));
          await remember(tx, c, "link", id, remoteId, values, name);
          return "sent";
        });
        if (outcome === "orphaned") await dropRemovedLink(api, (await record(db, c.id, "link", "localId", id))!);
        return { sent: outcome === "sent" };
      }, undefined, since);
    },
    /** Deletes the Jira link of a Spectron link that was sent to Jira and then removed here. */
    async deleteLink(userId: string, projectId: string, id: string, since?: number) {
      return locked(userId, projectId, async (c, api) => {
        const rec = await record(db, c.id, "link", "localId", id);
        if (rec?.localHash === removedLinkHash) await dropRemovedLink(api, rec);
      }, undefined, since);
    },
    async pending(userId: string, projectId: string) {
      const c = await connection(userId, projectId);
      return db
        .select({
          id: s.integrationRecord.localId,
          kind: s.integrationRecord.kind,
        })
        .from(s.integrationRecord)
        .where(
          and(
            eq(s.integrationRecord.integrationId, c.id),
            eq(s.integrationRecord.pendingCreate, true),
          ),
        );
    },
    async reconcile(
      userId: string,
      projectId: string,
      kind: "issue" | "comment",
      id: string,
      externalId: string,
    ) {
      return held(userId, projectId, async (c, api) => {
        const rec = await record(db, c.id, kind, "localId", id);
        if (!rec?.pendingCreate)
          throw new IssueInputError(
            "No pending create exists for this entity.",
          );
        if (kind === "issue") {
          const remote = await api.getIssue(externalId);
          if ((remote.fields.project as { key?: string })?.key !== c.projectKey)
            throw new IssueInputError(
              "Choose an issue in the connected Jira project.",
            );
          await db.transaction(async (tx) => {
            await issueAccess(tx, userId, projectId, true, true);
            const linked = await record(
              tx,
              c.id,
              kind,
              "externalId",
              remote.id,
            );
            if (linked && linked.localId !== id)
              throw new IssueConflictError(
                "That Jira entity is already linked to another local entity.",
              );
            await tx
              .update(s.issue)
              .set({ externalId: remote.id, externalKey: remote.key, updatedAt: sql`${s.issue.updatedAt}` })
              .where(and(eq(s.issue.id, id), eq(s.issue.projectId, projectId)));
            await remember(
              tx,
              c,
              kind,
              id,
              remote.id,
              {},
              remoteIssue(remote, c.mappings),
            );
          });
        } else {
          const [row] = await db
            .select()
            .from(s.issueComment)
            .where(
              and(
                eq(s.issueComment.id, id),
                eq(s.issueComment.projectId, projectId),
              ),
            );
          if (!row) throw new IssueInputError("Comment not found.");
          const parent = await record(
            db,
            c.id,
            "issue",
            "localId",
            row.issueId,
          );
          if (!parent?.externalId)
            throw new IssueInputError("Reconcile the issue first.");
          const remote = (await api.getComments(parent.externalId)).find(
            (r) => r.id === externalId,
          );
          if (!remote)
            throw new IssueInputError(
              "Comment not found on the linked Jira issue.",
            );
          await db.transaction(async (tx) => {
            await issueAccess(tx, userId, projectId, true, true);
            const linked = await record(
              tx,
              c.id,
              kind,
              "externalId",
              remote.id,
            );
            if (linked && linked.localId !== id)
              throw new IssueConflictError(
                "That Jira entity is already linked to another local entity.",
              );
            await tx
              .update(s.issueComment)
              .set({ externalId: remote.id, updatedAt: sql`${s.issueComment.updatedAt}` })
              .where(eq(s.issueComment.id, id));
            await remember(tx, c, kind, id, remote.id, [], remote.body);
          });
        }
      });
    },
  };
}
export type JiraService = ReturnType<typeof createJiraService>;
