import { setTimeout as delay } from "node:timers/promises";
import { and, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { schema, type Database } from "@spectron/db";
import {
  WebhookError, webhookEventTypes, webhookLog, webhookSpecVersion, type WebhookConfig,
} from "./config";
import { priorityRanks, webhookPeople, webhookRelevance, type WebhookPriority } from "./envelope";
import { notifyWebhookWorker, webhookActor, writeWebhookEvent, type WebhookEndpoint, type WebhookTx } from "./emitter";
import { resolveWebhookTarget, validateWebhookHeader, WebhookNetworkError } from "./network";
import { generateWebhookSecret, openWebhookValue, sealWebhookValue, webhookId } from "./signature";
import { overflowBucket, webhookMetrics } from "./metrics";

const {
  webhookEndpoint: endpoint, webhookDelivery: delivery, webhookEvent: event, webhookAttempt: attempt,
  webhookMetric: metric, projectMember, project, user,
} = schema;
const deliveryIdPattern = /^dlv_[0-9A-HJKMNP-TV-Z]{26}$/;
const day = 86400000;
export type WebhookDeliveryStatus = (typeof delivery.$inferSelect)["status"];
export type WebhookEndpointInput = {
  name?: string | undefined;
  url?: string | undefined;
  enabled?: boolean | undefined;
  event_types?: string[] | undefined;
  filter_min_priority?: WebhookPriority | null | undefined;
  filter_projects?: string[] | null | undefined;
  filter_user?: string | null | undefined;
  filter_mode?: "all" | "any" | undefined;
  extra_header?: { name: string; value: string } | null | undefined;
  allow_private_network?: boolean | undefined;
  spec_version?: "1" | undefined;
};

const notFound = () => new WebhookError(404, "id", "Webhook endpoint or delivery not found.");

function presentEndpoint(row: WebhookEndpoint, pending: number) {
  return {
    id: row.id, name: row.name, url: row.url, enabled: row.enabled, disabled_reason: row.disabledReason,
    event_types: row.eventTypes, filter_min_priority_rank: row.filterMinPriorityRank,
    filter_project_ids: row.filterProjectIds, filter_user_id: row.filterUserId, filter_mode: row.filterMode,
    extra_header: row.extraHeaderName ? { name: row.extraHeaderName, value: "[redacted]" } : null,
    spec_version: row.specVersion, allow_private_network: row.allowPrivateNetwork,
    consecutive_failures: row.consecutiveFailures, pending_count: pending,
    last_success_at: row.lastSuccessAt, last_failure_at: row.lastFailureAt,
    created_at: row.createdAt, updated_at: row.updatedAt, created_by: row.createdBy,
  };
}

function presentDelivery(row: typeof delivery.$inferSelect, source: typeof event.$inferSelect) {
  return {
    id: row.id, event_id: source.id, event_type: source.type, endpoint_id: row.endpointId,
    subject_type: source.subjectType, subject_id: source.subjectId, sequence: source.sequence,
    status: row.status, attempt_count: row.attemptCount, next_attempt_at: row.nextAttemptAt,
    last_status_code: row.lastStatusCode, last_error: row.lastError,
    created_at: row.createdAt, updated_at: row.updatedAt, succeeded_at: row.succeededAt,
  };
}

function presentAttempt(row: typeof attempt.$inferSelect) {
  return {
    id: row.id, attempt_no: row.attemptNo, requested_at: row.requestedAt, duration_ms: row.durationMs,
    request_headers: row.requestHeaders, response_status: row.responseStatus, response_headers: row.responseHeaders,
    response_body_snippet: row.responseBodySnippet, error: row.error,
  };
}

type Connection = WebhookTx | Database;
export function createWebhookService(db: Database, config: WebhookConfig, resolveTarget = resolveWebhookTarget) {
  async function ownedProjects(conn: Connection, userId: string) {
    const rows = await conn.select({ id: project.id, key: project.key }).from(projectMember)
      .innerJoin(project, eq(project.id, projectMember.projectId))
      .innerJoin(user, eq(user.id, projectMember.userId))
      .where(and(eq(projectMember.userId, userId), eq(projectMember.role, "owner"), eq(user.emailVerified, true)));
    if (!rows.length) throw new WebhookError(403, "owner", "Webhook management requires a verified project owner.");
    return rows;
  }

  function projectScope(owners: { id: string }[]) {
    return or(isNull(event.projectId), inArray(event.projectId, owners.map(row => row.id)));
  }

  async function endpointFor(conn: Connection, userId: string, id: string, lock = false, includeDeleted = false) {
    const query = conn.select().from(endpoint)
      .where(and(eq(endpoint.id, id), eq(endpoint.createdBy, userId), includeDeleted ? undefined : isNull(endpoint.deletedAt)));
    const [row] = await (lock ? query.for("update") : query);
    if (!row) throw notFound();
    return row;
  }

  async function deliveryFor(conn: Connection, userId: string, id: string, owners: { id: string }[], lock = false) {
    const query = conn.select({ row: delivery, source: event }).from(delivery)
      .innerJoin(event, eq(event.id, delivery.eventId))
      .innerJoin(endpoint, eq(endpoint.id, delivery.endpointId))
      .where(and(eq(delivery.id, id), eq(endpoint.createdBy, userId), projectScope(owners)));
    const [record] = await (lock ? query.for("update", { of: delivery }) : query);
    if (!record) throw notFound();
    return record;
  }

  async function pendingCounts(conn: Connection, ids: string[], owners: { id: string }[]) {
    if (!ids.length) return new Map<string, number>();
    const rows = await conn.select({ id: delivery.endpointId, pending: sql<number>`count(*)::int` }).from(delivery)
      .innerJoin(event, eq(event.id, delivery.eventId))
      .where(and(inArray(delivery.endpointId, ids), eq(delivery.status, "pending"), projectScope(owners)))
      .groupBy(delivery.endpointId);
    return new Map(rows.map(row => [row.id, row.pending]));
  }

  const allowedTypes = new Set<string>(["*", ...webhookEventTypes, ...webhookEventTypes.flatMap(type => {
    const [prefix, action] = type.split(".");
    return action ? [prefix + ".*"] : [];
  })]);
  async function normalized(
    conn: Connection, userId: string, id: string,
    owners: Awaited<ReturnType<typeof ownedProjects>>,
    input: WebhookEndpointInput,
  ) {
    const result: Partial<typeof endpoint.$inferInsert> = {};
    if (input.name !== undefined) result.name = input.name;
    if (input.enabled !== undefined) result.enabled = input.enabled;
    if (input.spec_version !== undefined) result.specVersion = input.spec_version;
    if (input.event_types !== undefined) {
      if (input.event_types.some(type => !allowedTypes.has(type)))
        throw new WebhookError(422, "event_types", "Select supported event types or a supported wildcard.");
      result.eventTypes = [...new Set(input.event_types)];
    }
    if (input.filter_mode !== undefined) result.filterMode = input.filter_mode;
    if (input.filter_min_priority !== undefined)
      result.filterMinPriorityRank = input.filter_min_priority === null ? null : priorityRanks[input.filter_min_priority];
    if (input.filter_projects !== undefined) {
      result.filterProjectIds = input.filter_projects === null ? null : [...new Set(input.filter_projects.map(ref => {
        const matches = owners.filter(row => row.id === ref || row.key.toLowerCase() === ref.toLowerCase());
        if (matches.length !== 1) throw new WebhookError(422, "filter_projects", "Use an unambiguous key or ID of a project you own.");
        return matches[0]!.id;
      }))];
    }
    if (input.filter_user !== undefined) {
      if (input.filter_user === null || input.filter_user === "me") result.filterUserId = input.filter_user === "me" ? userId : null;
      else {
        const ref = input.filter_user;
        const people = await conn.selectDistinct({ id: user.id, name: user.name, email: user.email }).from(user)
          .innerJoin(projectMember, eq(projectMember.userId, user.id))
          .where(inArray(projectMember.projectId, owners.map(row => row.id)));
        const member = people.find(person => person.id === ref) ??
          people.find(person => person.email.toLowerCase() === ref.toLowerCase()) ??
          webhookPeople(people).byName.get(ref.replace(/^@/, "").toLowerCase());
        if (!member) throw new WebhookError(422, "filter_user", "Use an unambiguous project member name, email or ID.");
        result.filterUserId = member.id;
      }
    }
    if (input.extra_header !== undefined) {
      if (input.extra_header) validateWebhookHeader(input.extra_header.name, input.extra_header.value);
      result.extraHeaderName = input.extra_header?.name ?? null;
      result.extraHeaderValue = input.extra_header
        ? sealWebhookValue(config.encryptionKey, id + ":header", input.extra_header.value)
        : null;
    }
    return result;
  }

  async function checkedDestination(url: string, allowPrivateNetwork: boolean) {
    if (allowPrivateNetwork && !config.allowPrivate)
      throw new WebhookError(422, "allow_private_network", "Private-network webhooks are disabled on this server.");
    try {
      const { url: resolved } = await resolveTarget(url, allowPrivateNetwork, config);
      return { url: resolved.toString(), allowPrivateNetwork };
    } catch (error) {
      const code = error instanceof WebhookNetworkError ? error.code : "";
      const message = code === "ssrf_blocked" ? "The endpoint resolves to a blocked network." :
        code === "dns" || code === "timeout" ? "The endpoint hostname could not be resolved." : "Enter an HTTPS endpoint URL without credentials or a fragment.";
      throw new WebhookError(422, "url", message);
    }
  }

  return {
    async list(userId: string) {
      const owners = await ownedProjects(db, userId);
      const rows = await db.select().from(endpoint)
        .where(and(eq(endpoint.createdBy, userId), isNull(endpoint.deletedAt))).orderBy(desc(endpoint.createdAt), desc(endpoint.id));
      const pending = await pendingCounts(db, rows.map(row => row.id), owners);
      return { endpoints: rows.map(row => presentEndpoint(row, pending.get(row.id) ?? 0)) };
    },
    async get(userId: string, id: string) {
      const owners = await ownedProjects(db, userId);
      const row = await endpointFor(db, userId, id);
      return presentEndpoint(row, (await pendingCounts(db, [id], owners)).get(id) ?? 0);
    },
    async create(userId: string, input: WebhookEndpointInput & { url: string }) {
      const owners = await ownedProjects(db, userId);
      const id = webhookId("whe");
      const values = await normalized(db, userId, id, owners, input);
      const destination = await checkedDestination(input.url, input.allow_private_network ?? false);
      const secret = generateWebhookSecret();
      const [row] = await db.insert(endpoint).values({
        ...values, ...destination, id, name: values.name ?? new URL(destination.url).hostname,
        createdBy: userId, eventTypes: values.eventTypes ?? ["*"],
        secretCurrent: sealWebhookValue(config.encryptionKey, id + ":secret", secret),
        disabledReason: input.enabled === false ? "manual" : null,
      }).returning();
      return { ...presentEndpoint(row!, 0), secret };
    },
    async update(userId: string, id: string, input: WebhookEndpointInput) {
      let destination: Awaited<ReturnType<typeof checkedDestination>> | undefined;
      let previous: WebhookEndpoint | undefined;
      if (input.url !== undefined || input.allow_private_network !== undefined) {
        await ownedProjects(db, userId);
        previous = await endpointFor(db, userId, id);
        destination = await checkedDestination(input.url ?? previous.url, input.allow_private_network ?? previous.allowPrivateNetwork);
      }
      return db.transaction(async tx => {
        const owners = await ownedProjects(tx, userId);
        const row = await endpointFor(tx, userId, id, true);
        // A concurrent edit can change the part of the destination the caller
        // left out. Apply only the URL and network policy validated together.
        if (previous && ((input.url === undefined && row.url !== previous.url) ||
          (input.allow_private_network === undefined && row.allowPrivateNetwork !== previous.allowPrivateNetwork)))
          throw new WebhookError(409, "url", "The endpoint destination changed. Reload it and retry.");
        const values = { ...await normalized(tx, userId, id, owners, input), ...destination };
        if (input.enabled === true) {
          values.consecutiveFailures = 0;
          values.firstFailureAt = null;
          values.disabledReason = null;
          await tx.update(delivery).set({ status: "cancelled", lastError: "expired", redeliverRequested: false })
            .where(and(
              eq(delivery.endpointId, id), eq(delivery.status, "pending"),
              sql`coalesce(${delivery.requeuedAt}, ${delivery.createdAt}) < ${new Date(Date.now() - 3 * day)}`,
            ));
          await notifyWebhookWorker(tx);
        } else if (input.enabled === false) values.disabledReason = "manual";
        const [updated] = Object.keys(values).length
          ? await tx.update(endpoint).set(values).where(eq(endpoint.id, id)).returning()
          : [row];
        return presentEndpoint(updated!, (await pendingCounts(tx, [id], owners)).get(id) ?? 0);
      });
    },
    async delete(userId: string, id: string) {
      return db.transaction(async tx => {
        await ownedProjects(tx, userId);
        await endpointFor(tx, userId, id, true);
        await tx.update(endpoint).set({
          deletedAt: new Date(), enabled: false, secretCurrent: "",
          secretPrevious: null, secretPreviousExpiresAt: null, extraHeaderName: null, extraHeaderValue: null,
        }).where(eq(endpoint.id, id));
        await tx.update(delivery).set({ status: "cancelled", lastError: "endpoint_deleted", redeliverRequested: false })
          .where(and(eq(delivery.endpointId, id), eq(delivery.status, "pending")));
        return { ok: true };
      });
    },
    async secret(userId: string, id: string) {
      await ownedProjects(db, userId);
      const row = await endpointFor(db, userId, id);
      const expires = row.secretPreviousExpiresAt;
      const secret = openWebhookValue(config.encryptionKey, id + ":secret", row.secretCurrent);
      const previous = row.secretPrevious && expires && expires.getTime() > Date.now()
        ? {
          previous_secret: openWebhookValue(config.encryptionKey, id + ":secret", row.secretPrevious),
          previous_secret_expires_at: expires,
        } : {};
      webhookLog("secret_revealed", { endpoint_id: id, actor_id: userId });
      return { secret, ...previous };
    },
    async rotateSecret(userId: string, id: string, overlapHours = 24) {
      const rotation = await db.transaction(async tx => {
        await ownedProjects(tx, userId);
        const row = await endpointFor(tx, userId, id, true);
        const secret = generateWebhookSecret();
        const expires = overlapHours ? new Date(Date.now() + overlapHours * 3600000) : null;
        await tx.update(endpoint).set({
          secretCurrent: sealWebhookValue(config.encryptionKey, id + ":secret", secret),
          secretPrevious: expires ? row.secretCurrent : null,
          secretPreviousExpiresAt: expires,
        }).where(eq(endpoint.id, id));
        return { secret, previous_secret_expires_at: expires };
      });
      webhookLog("secret_rotated", { endpoint_id: id, actor_id: userId });
      return rotation;
    },
    async test(userId: string, id: string, wait = false) {
      const deadline = Date.now() + 15000;
      const queued = await db.transaction(async tx => {
        await ownedProjects(tx, userId);
        await endpointFor(tx, userId, id, true);
        const [count] = await tx.select({ count: sql<number>`count(*)::int` }).from(delivery)
          .innerJoin(event, eq(event.id, delivery.eventId))
          .where(and(eq(delivery.endpointId, id), eq(event.type, "ping"), gte(delivery.createdAt, new Date(Date.now() - 60000))));
        if (count!.count >= 10) throw new WebhookError(429, "endpoint_id", "Each endpoint can be tested 10 times a minute.");
        return (await writeWebhookEvent(tx, config, {
          type: "ping", actor: await webhookActor(tx, { type: "user", id: userId }),
          subject: { type: "webhook_endpoint", id }, mentions: [], relevance: webhookRelevance([], null),
          data: { message: "Test event from Spectron", endpoint_id: id }, links: { html: config.appURL },
        }, [id], new Date()))!;
      });
      if (wait) {
        while (Date.now() < deadline) {
          const [first] = await db.select().from(attempt).where(and(eq(attempt.deliveryId, queued.id), eq(attempt.attemptNo, 1)));
          if (first?.durationMs != null) {
            const signature = first.encryptedTestSignature
              ? openWebhookValue(config.encryptionKey, first.id + ":signature", first.encryptedTestSignature) : null;
            return { delivery_id: queued.id, event_id: queued.eventId, attempt: presentAttempt(first), signature };
          }
          await delay(100);
        }
      }
      return { delivery_id: queued.id, event_id: queued.eventId, status: "pending" as const };
    },
    async deliveries(userId: string, id: string, filters: { status?: WebhookDeliveryStatus | undefined; limit?: number | undefined; cursor?: string | undefined } = {}) {
      const owners = await ownedProjects(db, userId);
      await endpointFor(db, userId, id, false, true);
      const limit = filters.limit ?? 50;
      let after: ReturnType<typeof or>;
      if (filters.cursor) {
        const [time, cursorId, extra] = Buffer.from(filters.cursor, "base64url").toString("utf8").split("|");
        const date = new Date(time ?? "");
        if (extra !== undefined || !cursorId || !deliveryIdPattern.test(cursorId) || !Number.isFinite(date.getTime()) || date.toISOString() !== time)
          throw new WebhookError(422, "cursor", "Use the next_cursor from a previous delivery page.");
        after = or(lt(delivery.createdAt, date), and(eq(delivery.createdAt, date), lt(delivery.id, cursorId)));
      }
      const rows = await db.select({ row: delivery, source: event }).from(delivery)
        .innerJoin(event, eq(event.id, delivery.eventId))
        .where(and(eq(delivery.endpointId, id), projectScope(owners), filters.status ? eq(delivery.status, filters.status) : undefined, after))
        .orderBy(desc(delivery.createdAt), desc(delivery.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1)?.row;
      return {
        deliveries: page.map(({ row, source }) => presentDelivery(row, source)),
        next_cursor: rows.length > limit && last
          ? Buffer.from(last.createdAt.toISOString() + "|" + last.id).toString("base64url") : null,
      };
    },
    async delivery(userId: string, id: string) {
      const owners = await ownedProjects(db, userId);
      const { row, source } = await deliveryFor(db, userId, id, owners);
      const attempts = await db.select().from(attempt).where(eq(attempt.deliveryId, id)).orderBy(attempt.attemptNo);
      return { ...presentDelivery(row, source), attempts: attempts.map(presentAttempt) };
    },
    async redeliver(userId: string, id: string) {
      return db.transaction(async tx => {
        const owners = await ownedProjects(tx, userId);
        const existing = await deliveryFor(tx, userId, id, owners);
        await endpointFor(tx, userId, existing.row.endpointId, true);
        const { row, source } = await deliveryFor(tx, userId, id, owners, true);
        const now = new Date();
        const [updated] = await tx.update(delivery).set(
          row.lockedUntil && row.lockedUntil > now
            ? { redeliverRequested: true, status: "pending", retryCount: 0, requeuedAt: now }
            : { status: "pending", retryCount: 0, redeliverRequested: false, requeuedAt: now, nextAttemptAt: now },
        ).where(eq(delivery.id, id)).returning();
        await notifyWebhookWorker(tx);
        return presentDelivery(updated!, source);
      });
    },
    async eventTypes(userId: string) {
      await ownedProjects(db, userId);
      return { spec_version: webhookSpecVersion, event_types: webhookEventTypes };
    },
    async stats(userId: string) {
      const owners = await ownedProjects(db, userId);
      const endpoints = await db.select({ id: endpoint.id }).from(endpoint).where(eq(endpoint.createdBy, userId));
      const ids = endpoints.map(row => row.id);
      const projects = owners.map(row => row.id);
      const rows = await db.select().from(metric).where(and(
        inArray(metric.endpointId, ["", ...ids]), inArray(metric.projectId, ["", ...projects]),
      ));
      const [pending] = await db.select({
        count: sql<number>`count(*)::int`,
        age: sql<number>`coalesce(extract(epoch from (now() - min(${event.createdAt}))), 0)::float8`,
      }).from(delivery).innerJoin(event, eq(event.id, delivery.eventId))
        .where(and(inArray(delivery.endpointId, ids), eq(delivery.status, "pending"), projectScope(owners)));
      const counters = new Map<string, { name: string; endpoint_id?: string; label?: string; count: number }>();
      const histogram = new Map<string, { name: string; upper_bound: number | null; count: number }>();
      for (const row of rows) {
        if (row.bucket >= 0) {
          const key = row.name + ":" + row.bucket;
          histogram.set(key, {
            name: row.name, upper_bound: row.bucket === overflowBucket ? null : row.bucket,
            count: (histogram.get(key)?.count ?? 0) + row.count,
          });
        } else {
          const endpointId = row.name === webhookMetrics.attempted ? row.endpointId : undefined;
          const key = [row.name, endpointId, row.label].join(":");
          counters.set(key, {
            name: row.name, ...(endpointId && { endpoint_id: endpointId }), label: row.label,
            count: (counters.get(key)?.count ?? 0) + row.count,
          });
        }
      }
      return {
        counters: [...counters.values()], histograms: [...histogram.values()],
        webhook_deliveries_pending: pending?.count ?? 0,
        webhook_deliveries_oldest_pending_seconds: Math.max(0, pending?.age ?? 0),
      };
    },
  };
}

export type WebhookService = ReturnType<typeof createWebhookService>;
