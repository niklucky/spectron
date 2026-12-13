import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { schema, type Database } from "@spectron/db";
import { compareSprints, issueWebURL, type Sprint } from "@spectron/shared";
import {
  buildWebhookEnvelope, extractWebhookMentions, matchesWebhook, serializeWebhook, statusCategory,
  webhookCommentBody, webhookExcerpt, webhookPeople, webhookPriority, webhookRelevance,
  type WebhookActor, type WebhookDraft, type WebhookMention, type WebhookPerson,
} from "./envelope";
import { webhookId } from "./signature";
import { countWebhookMetrics, webhookMetrics } from "./metrics";
import type { WebhookConfig } from "./config";

const {
  webhookEndpoint: endpoint, webhookSequence: sequence, webhookEvent: event, webhookDelivery: delivery,
  project, projectMember, issue, issueComment, issueState, issuePriority, issueTag, tag, user, externalIdentity,
  sprint, issueSprint,
} = schema;
export type WebhookTx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type WebhookEndpoint = typeof endpoint.$inferSelect;
type Issue = typeof issue.$inferSelect;
type Comment = typeof issueComment.$inferSelect;
type SprintRow = typeof sprint.$inferSelect;
const iso = (value: Date | null) => value?.toISOString() ?? null;
/** A sprint as issue snapshots list it. */
const sprintRef = (row: Pick<SprintRow, "id" | "name" | "state">) => ({ id: row.id, name: row.name, state: row.state });
const sprintOrder = (row: SprintRow): Sprint => ({
  id: row.id, projectId: row.projectId, name: row.name, goal: row.goal, state: row.state, externalId: row.externalId,
  startAt: iso(row.startAt), endAt: iso(row.endAt), completedAt: iso(row.completedAt), deletedAt: iso(row.deletedAt),
});
const bySprintOrder = (a: SprintRow, b: SprintRow) => compareSprints(sprintOrder(a), sprintOrder(b));
type Actor = { type: "user" | "bot"; id: string } | { type: "system" };
export type WebhookActorType = "user" | "bot" | "system";
export const domainWebhookActor = (id: string, type: WebhookActorType): Actor => type === "system" ? { type } : { type, id };

const correlations = new WeakMap<WebhookTx, string>();
function correlation(tx: WebhookTx) {
  const existing = correlations.get(tx);
  if (existing) return existing;
  const id = webhookId("req");
  correlations.set(tx, id);
  return id;
}

export async function notifyWebhookWorker(tx: WebhookTx, payload = "") {
  await tx.execute(sql`SELECT pg_notify('spectron_webhooks', ${payload})`);
}

export async function writeWebhookEvent(
  tx: WebhookTx,
  config: WebhookConfig,
  draft: WebhookDraft,
  endpointIds: string[],
  created: Date,
) {
  if (!endpointIds.length && !config.storeAllEvents) return;
  const [next] = await tx.insert(sequence).values({
    subjectType: draft.subject.type, subjectId: draft.subject.id, sequence: 1,
  }).onConflictDoUpdate({
    target: [sequence.subjectType, sequence.subjectId],
    set: { sequence: sql`${sequence.sequence} + 1` },
  }).returning({ number: sequence.sequence });

  const envelope = buildWebhookEnvelope(draft, config.appURL, created, correlation(tx), next!.number);
  await tx.insert(event).values({
    id: envelope.id, type: envelope.type, subjectType: envelope.subject.type, subjectId: envelope.subject.id,
    sequence: envelope.sequence, projectId: draft.context?.project.id, payload: serializeWebhook(envelope), createdAt: created,
  });
  const queued = endpointIds.map(endpointId => ({ id: webhookId("dlv"), eventId: envelope.id, endpointId, createdAt: created }));
  if (queued.length) await tx.insert(delivery).values(queued);
  await countWebhookMetrics(tx, [{
    name: webhookMetrics.emitted, label: draft.type, projectId: draft.context?.project.id,
    endpointId: draft.type === "ping" ? endpointIds[0] : undefined,
  }]);
  await notifyWebhookWorker(tx, JSON.stringify({
    event_id: envelope.id, type: envelope.type, deliveries: queued.length,
  }));
  return queued[0];
}

export async function webhookActor(tx: WebhookTx, actor: Actor, people?: ReturnType<typeof webhookPeople>): Promise<WebhookActor> {
  if (actor.type === "system") return { type: "system", id: null };
  const [person] = await tx.select({ name: user.name }).from(user).where(eq(user.id, actor.id));
  const displayName = person?.name.includes("@") ? null : person?.name ?? null;
  return { ...actor, display_name: displayName, handle: people?.byId.get(actor.id)?.handle ?? null };
}

export function createWebhookEmitter(config?: WebhookConfig) {
  async function subscriptions(tx: WebhookTx, projectId: string) {
    return tx.select({
      id: endpoint.id, eventTypes: endpoint.eventTypes, filterProjectIds: endpoint.filterProjectIds,
      filterMinPriorityRank: endpoint.filterMinPriorityRank, filterUserId: endpoint.filterUserId, filterMode: endpoint.filterMode,
    }).from(endpoint).innerJoin(projectMember, and(
      eq(projectMember.projectId, projectId), eq(projectMember.userId, endpoint.createdBy), eq(projectMember.role, "owner"),
    )).innerJoin(user, eq(user.id, endpoint.createdBy))
      .where(and(eq(endpoint.enabled, true), isNull(endpoint.deletedAt), eq(user.emailVerified, true)))
      .orderBy(endpoint.id).for("share", { of: endpoint });
  }

  async function context(tx: WebhookTx, row: Issue, actor: Actor, additionalExternalId?: string | null) {
    const [projectRow] = await tx.select({ id: project.id, key: project.key, name: project.name })
      .from(project).where(eq(project.id, row.projectId));
    const members = await tx.select({ id: user.id, name: user.name }).from(projectMember)
      .innerJoin(user, eq(user.id, projectMember.userId)).where(eq(projectMember.projectId, row.projectId));
    const people = webhookPeople(members);
    const externalIds = [row.externalAuthorId, row.externalAssigneeId, additionalExternalId].filter((id): id is string => !!id);
    const identities = new Map((externalIds.length ? await tx.select({ id: externalIdentity.id, localUserId: externalIdentity.localUserId })
      .from(externalIdentity).where(inArray(externalIdentity.id, externalIds)) : []).map(identity => [identity.id, identity.localUserId]));
    const person = (id: string | null, externalId: string | null): WebhookPerson | null => {
      const resolved = id ?? (externalId && (identities.get(externalId) ?? externalId));
      return resolved ? people.byId.get(resolved) ?? { id: resolved, handle: null } : null;
    };
    const [state] = await tx.select({ name: issueState.name, trigger: issueState.trigger }).from(issueState).where(eq(issueState.id, row.stateId));
    // The active sprint first, then planned ones, then closed ones from the latest.
    const sprints = (await tx.select({ sprint }).from(issueSprint).innerJoin(sprint, eq(sprint.id, issueSprint.sprintId))
      .where(and(eq(issueSprint.issueId, row.id), isNull(sprint.deletedAt)))).map(item => item.sprint).sort(bySprintOrder).map(sprintRef);
    const key = `${projectRow!.key}-${row.number}`;
    const html = issueWebURL(config!.appURL, row.projectId, row.id);
    const api = `${config!.appURL}/api/v1/issues/${encodeURIComponent(key)}`;
    return {
      actor: await webhookActor(tx, actor, people),
      people,
      person,
      project: projectRow!,
      links: { html, api },
      subject: { type: "issue" as const, id: row.id, key, title: row.title, url: html },
      assignee: person(row.assigneeId, row.externalAssigneeId),
      reporter: person(row.authorId, row.externalAuthorId),
      short: { id: row.id, key, title: row.title, status: state!.name, resolved_at: row.resolvedAt?.toISOString() ?? null, sprints },
      statusCategory: statusCategory[state!.trigger],
    };
  }

  async function priorities(tx: WebhookTx, ...ids: (string | null | undefined)[]) {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    const rows = unique.length ? await tx.select().from(issuePriority).where(inArray(issuePriority.id, unique)) : [];
    return new Map(rows.map(row => [row.id, row]));
  }

  type Context = Awaited<ReturnType<typeof context>>;
  type Priority = ReturnType<typeof webhookPriority>;
  type MentionMatch = ReturnType<typeof extractWebhookMentions> extends Map<string, infer T> ? T : never;
  function mentionDraft(
    ctx: Context,
    priority: Priority,
    source: "issue_title" | "issue_description" | "comment",
    match: MentionMatch,
    text: string,
    comment: Comment | null,
  ): WebhookDraft {
    return {
      type: "mention.created",
      actor: ctx.actor,
      subject: ctx.subject,
      context: { project: ctx.project },
      mentions: [match.person],
      relevance: webhookRelevance([match.person], priority),
      data: {
        mentioned: match.person,
        in: { type: source, id: comment?.id ?? ctx.subject.id },
        excerpt: webhookExcerpt(text, match),
        issue: { ...ctx.short, ...priority },
        comment: comment ? { id: comment.id, author: ctx.person(comment.authorId, comment.externalAuthorId) } : null,
      },
      links: ctx.links,
    };
  }

  /** The full issue snapshot that issue events carry in `data.issue`. */
  async function issueSnapshot(tx: WebhookTx, ctx: Context, row: Issue, priority: Priority) {
    const labels = await tx.select({ name: tag.name }).from(issueTag).innerJoin(tag, eq(tag.id, issueTag.tagId))
      .where(eq(issueTag.issueId, row.id)).orderBy(tag.name);
    return {
      ...ctx.short, description: row.description, status_category: ctx.statusCategory, ...priority,
      assignees: ctx.assignee ? [ctx.assignee] : [], labels: labels.map(label => label.name), reporter: ctx.reporter,
      due_date: row.finishAt ? new Date(row.finishAt).toISOString() : null,
      created_at: row.createdAt.toISOString(), updated_at: row.updatedAt.toISOString(),
    };
  }

  async function emit(tx: WebhookTx, targets: Awaited<ReturnType<typeof subscriptions>>, drafts: WebhookDraft[], at: Date) {
    for (const draft of drafts) {
      const ids = targets.filter(target => matchesWebhook(target, draft)).map(target => target.id);
      await writeWebhookEvent(tx, config!, draft, ids, at);
    }
  }

  return {
    async issueChanged(tx: WebhookTx, actor: Actor, next: Issue, before?: Issue) {
      if (!config || (before && next.title === before.title && next.description === before.description &&
        next.priorityId === before.priorityId && next.assigneeId === before.assigneeId &&
        next.externalAssigneeId === before.externalAssigneeId)) return;
      const targets = await subscriptions(tx, next.projectId);
      if (!targets.length && !config.storeAllEvents) return;
      const ctx = await context(tx, next, actor, before?.externalAssigneeId);
      const options = await priorities(tx, next.priorityId, before?.priorityId);
      const current = next.priorityId ? options.get(next.priorityId) : undefined;
      const priority = webhookPriority(current);
      const fromTitle = extractWebhookMentions(next.title, ctx.people);
      const fromDescription = extractWebhookMentions(next.description, ctx.people);
      const mentions = new Map([...fromDescription, ...fromTitle]);
      const mentionList = [...mentions.values()].map(({ person }) => person);
      const removed = before ? ctx.person(before.assigneeId, before.externalAssigneeId) : null;
      const snapshot = await issueSnapshot(tx, ctx, next, priority);
      const assignees = snapshot.assignees;
      const draft = (type: WebhookDraft["type"], data: WebhookDraft["data"], unassigned?: WebhookPerson | null): WebhookDraft => ({
        type, actor: ctx.actor, subject: ctx.subject, context: { project: ctx.project }, mentions: mentionList,
        relevance: webhookRelevance(mentionList, priority, ctx.assignee, ctx.reporter, unassigned),
        data: { issue: snapshot, ...data }, links: ctx.links,
      });
      const drafts: WebhookDraft[] = [];
      if (!before) drafts.push(draft("issue.created", {}));
      if (before && before.priorityId !== next.priorityId) {
        const old = before.priorityId ? options.get(before.priorityId) : undefined;
        const prior = webhookPriority(old);
        const direction = priority.priority_rank - prior.priority_rank ||
          (old?.position ?? Infinity) - (current?.position ?? Infinity) ||
          (old?.name ?? "").localeCompare(current?.name ?? "") ||
          (old?.id ?? "").localeCompare(current?.id ?? "");
        drafts.push(draft("issue.priority_changed", {
          priority: { from: prior.priority, to: priority.priority, from_rank: prior.priority_rank, to_rank: priority.priority_rank },
          direction: direction > 0 ? "raised" : "lowered",
        }));
      }
      if (ctx.assignee && ctx.assignee.id !== removed?.id) drafts.push(draft("issue.assigned", {
        added: assignees, removed: removed ? [removed] : [], assignees,
      }, removed));

      const already = before ? new Set([
        ...(before.title === next.title ? fromTitle : extractWebhookMentions(before.title, ctx.people)).keys(),
        ...(before.description === next.description ? fromDescription : extractWebhookMentions(before.description, ctx.people)).keys(),
      ]) : new Set<string>();
      for (const [id, match] of mentions) {
        if (already.has(id)) continue;
        const title = fromTitle.has(id);
        drafts.push(mentionDraft(ctx, priority, title ? "issue_title" : "issue_description", match, title ? next.title : next.description, null));
      }
      await emit(tx, targets, drafts, new Date());
    },

    /**
     * An issue was added to or taken out of sprints: `before` and `after` are
     * its sprint ids around the change. Sprints deleted since are left out.
     */
    async issueSprintsChanged(tx: WebhookTx, actor: Actor, row: Issue, before: string[], after: string[]) {
      if (!config) return;
      const addedIds = after.filter(id => !before.includes(id));
      const removedIds = before.filter(id => !after.includes(id));
      if (!addedIds.length && !removedIds.length) return;
      const targets = await subscriptions(tx, row.projectId);
      if (!targets.length && !config.storeAllEvents) return;
      const ctx = await context(tx, row, actor);
      const options = await priorities(tx, row.priorityId);
      const priority = webhookPriority(row.priorityId ? options.get(row.priorityId) : undefined);
      const rows = await tx.select().from(sprint).where(and(inArray(sprint.id, [...addedIds, ...removedIds]), isNull(sprint.deletedAt)));
      const refs = (ids: string[]) => rows.filter(item => ids.includes(item.id)).sort(bySprintOrder).map(sprintRef);
      const snapshot = await issueSnapshot(tx, ctx, row, priority);
      await emit(tx, targets, [{
        type: "issue.sprint_changed", actor: ctx.actor, subject: ctx.subject, context: { project: ctx.project }, mentions: [],
        relevance: webhookRelevance([], priority, ctx.assignee, ctx.reporter),
        data: { issue: snapshot, added: refs(addedIds), removed: refs(removedIds), sprints: snapshot.sprints },
        links: ctx.links,
      }], new Date());
    },

    /**
     * A sprint started or closed. `issues` counts what is in it at that moment;
     * `carriedOver` is the unfinished work a closing sprint handed to another.
     */
    async sprintChanged(
      tx: WebhookTx,
      actor: Actor,
      type: "sprint.started" | "sprint.closed",
      row: SprintRow,
      issues: { total: number; done: number; open: number; cancelled: number },
      carriedOver?: { count: number; to: SprintRow } | undefined,
    ) {
      if (!config) return;
      const targets = await subscriptions(tx, row.projectId);
      if (!targets.length && !config.storeAllEvents) return;
      const [projectRow] = await tx.select({ id: project.id, key: project.key, name: project.name })
        .from(project).where(eq(project.id, row.projectId));
      const html = `${config.appURL}/#project/${row.projectId}/sprints`;
      await emit(tx, targets, [{
        type, actor: await webhookActor(tx, actor),
        subject: { type: "sprint", id: row.id, title: row.name, url: html },
        context: { project: projectRow! }, mentions: [], relevance: webhookRelevance([], null),
        data: {
          sprint: {
            ...sprintRef(row), goal: row.goal, start_at: iso(row.startAt), end_at: iso(row.endAt), completed_at: iso(row.completedAt),
          },
          issues,
          ...(type === "sprint.closed" && {
            carried_over: carriedOver ? { count: carriedOver.count, to: sprintRef(carriedOver.to) } : { count: 0, to: null },
          }),
        },
        links: { html, api: `${config.appURL}/api/v1/projects/${encodeURIComponent(projectRow!.key)}/sprints/${row.id}` },
      }], new Date());
    },

    async commentChanged(tx: WebhookTx, actor: Actor, next: Comment, before?: Comment) {
      if (!config) return;
      const text = webhookCommentBody(next.body);
      const previous = before ? webhookCommentBody(before.body) : "";
      if (before && text === previous) return;
      const targets = await subscriptions(tx, next.projectId);
      if (!targets.length && !config.storeAllEvents) return;
      const [row] = await tx.select().from(issue).where(eq(issue.id, next.issueId));
      const ctx = await context(tx, row!, actor, next.externalAuthorId);
      const options = await priorities(tx, row!.priorityId);
      const priority = webhookPriority(row!.priorityId ? options.get(row!.priorityId) : undefined);
      const mentions = extractWebhookMentions(text, ctx.people);
      const mentioned: WebhookMention[] = [...mentions.values()].map(({ person }) => person);
      const drafts: WebhookDraft[] = [];
      if (!before) drafts.push({
        type: "comment.created", actor: ctx.actor,
        subject: { type: "comment", id: next.id, url: ctx.links.html },
        context: { project: ctx.project, issue: { id: ctx.short.id, key: ctx.short.key, title: ctx.short.title } },
        mentions: mentioned,
        relevance: webhookRelevance(mentioned, priority, ctx.assignee, ctx.reporter, null, true),
        data: {
          comment: {
            id: next.id, body: text, body_format: "markdown", author: ctx.person(next.authorId, next.externalAuthorId),
            created_at: next.createdAt.toISOString(), url: ctx.links.html,
          },
          issue: { ...ctx.short, ...priority },
        },
        links: { html: ctx.links.html, api: ctx.links.api + "/comments" },
      });
      const already = extractWebhookMentions(previous, ctx.people);
      for (const [id, match] of mentions) {
        if (!already.has(id)) drafts.push(mentionDraft(ctx, priority, "comment", match, text, next));
      }
      await emit(tx, targets, drafts, new Date());
    },
  };
}

export type WebhookEmitter = ReturnType<typeof createWebhookEmitter>;
