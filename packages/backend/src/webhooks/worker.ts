import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { schema, PostgresClient, type Database } from "@spectron/db";
import { retryDelay, webhookLog, webhookSpecVersion, type WebhookConfig } from "./config";
import { limitUtf8 } from "./envelope";
import { countWebhookMetrics, durationBucket, webhookMetrics } from "./metrics";
import { postWebhook, resolveWebhookTarget, WebhookNetworkError, type WebhookResponse } from "./network";
import { openWebhookValue, sealWebhookValue, signWebhook, webhookId } from "./signature";

const { webhookAttempt: attempt, webhookDelivery: delivery, webhookEndpoint: endpoint, webhookEvent: event } = schema;
const day = 86400000;
const leaseMs = 60000;
type Claim = { id: string; attemptId: string; number: number };
type AttemptFields = Omit<typeof attempt.$inferInsert, "id" | "requestedAt" | "deliveryId" | "attemptNo">;

export function createWebhookWorker(
  db: Database,
  config: WebhookConfig,
  options: { schedule?: readonly number[]; connectionString?: string } = {},
) {
  async function claimDue(): Promise<Claim[]> {
    return db.transaction(async tx => {
      // Serialize the short lease allocator across processes. Delivery traffic
      // itself never holds a database lock.
      const lock = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(981752, 1) AS locked`,
      );
      if (!lock.rows[0]?.locked) return [];
      const active = await tx.execute<{ count: number }>(
        sql`SELECT count(*)::int AS count FROM webhook_deliveries WHERE locked_until > now()`,
      );
      const slots = Math.max(0, 4 - active.rows[0]!.count);
      const claimed: Claim[] = [];
      for (let i = 0; i < slots; i++) {
        const { rows } = await tx.execute<{ id: string; attempt_count: number; locked_by: string | null }>(sql`
          SELECT d.id, d.attempt_count, d.locked_by
          FROM webhook_deliveries d
          JOIN webhook_endpoints e ON d.endpoint_id = e.id
          JOIN webhook_events v ON v.id = d.event_id
          WHERE d.status = 'pending' AND d.next_attempt_at <= now()
            AND (d.locked_until IS NULL OR d.locked_until <= now())
            AND e.deleted_at IS NULL AND (e.enabled OR v.type = 'ping')
            AND (SELECT count(*) FROM webhook_deliveries active
                 WHERE active.endpoint_id = e.id AND active.locked_until > now()) < 2
            AND NOT EXISTS (
              SELECT 1 FROM webhook_deliveries active JOIN webhook_events other ON other.id = active.event_id
              WHERE active.endpoint_id = e.id AND active.locked_until > now()
                AND other.subject_type = v.subject_type AND other.subject_id = v.subject_id
            )
          ORDER BY d.next_attempt_at, v.sequence, d.id
          LIMIT 1 FOR UPDATE OF d SKIP LOCKED
        `);
        const row = rows[0];
        if (!row) break;
        if (row.locked_by) {
          await tx.update(attempt).set({ error: "lease_expired", durationMs: leaseMs })
            .where(and(eq(attempt.id, row.locked_by), isNull(attempt.durationMs)));
        }
        const attemptId = webhookId("dlv");
        const number = row.attempt_count + 1;
        await tx.update(delivery).set({
          lockedBy: attemptId, lockedUntil: sql`now() + interval '60 seconds'`, attemptCount: number,
          // A replay requested before this lease is satisfied by this attempt.
          redeliverRequested: false,
        }).where(eq(delivery.id, row.id));
        await tx.insert(attempt).values({ id: attemptId, deliveryId: row.id, attemptNo: number, requestedAt: new Date() });
        claimed.push({ id: row.id, attemptId, number });
      }
      return claimed;
    });
  }

  async function finish(
    claim: Claim,
    result: AttemptFields & { durationMs: number },
    targetUrl: string,
    retryAfter?: string,
    cancelled = false,
    deferred = false,
  ) {
    const now = new Date();
    const outcome = await db.transaction(async tx => {
      const [association] = await tx.select({ endpointId: delivery.endpointId }).from(delivery).where(eq(delivery.id, claim.id));
      if (!association) return;
      // Endpoint then delivery is also the lock order used by management.
      const [target] = await tx.select().from(endpoint).where(eq(endpoint.id, association.endpointId)).for("update");
      const [row] = await tx.select().from(delivery)
        .where(and(eq(delivery.id, claim.id), eq(delivery.lockedBy, claim.attemptId))).for("update");
      if (!target || !row) return;

      await tx.update(attempt).set(result).where(eq(attempt.id, claim.attemptId));
      const release = { lockedBy: null, lockedUntil: null };
      const recorded = { lastStatusCode: result.responseStatus ?? null, lastError: result.error ?? null };
      if (row.status !== "pending") {
        await tx.update(delivery).set({ ...release, redeliverRequested: false }).where(eq(delivery.id, row.id));
        return { row, target, reason: null };
      }
      if (target.deletedAt || cancelled || deferred) {
        const changes = deferred ? release : { ...release, ...recorded, status: "cancelled" as const, redeliverRequested: false };
        await tx.update(delivery).set(changes).where(eq(delivery.id, row.id));
        return { row, target, reason: null };
      }

      const status = result.responseStatus ?? 0;
      const success = !result.error && status >= 200 && status < 300;
      const currentDestination = target.url === targetUrl;
      const gone = status === 410 && currentDestination;
      const permanent = result.error === "ssrf_blocked" || result.error === "invalid_url";
      const next = retryDelay(row.retryCount + 1, status === 429 ? retryAfter : undefined, now.getTime(), Math.random(), options.schedule);
      const redeliver = row.redeliverRequested && !gone;
      const pending = redeliver || (!success && !permanent && !gone && next !== null);
      await tx.update(delivery).set({
        ...release, ...recorded, retryCount: redeliver ? 0 : row.retryCount + 1, redeliverRequested: false,
        status: pending ? "pending" : success ? "succeeded" : "failed",
        ...(success && { succeededAt: row.succeededAt ?? now }),
        ...(pending && { nextAttemptAt: redeliver ? now : new Date(now.getTime() + next!) }),
      }).where(eq(delivery.id, row.id));

      // Results from a request already in flight to a previous destination
      // must not change the new destination's health or enabled state.
      let reason: "gone_410" | "too_many_failures" | null = null;
      if (currentDestination) {
        const failures = success ? 0 : target.consecutiveFailures + 1;
        const first = success ? null : target.firstFailureAt ?? now;
        reason = gone ? "gone_410" :
          target.enabled && failures >= 50 && first && now.getTime() - first.getTime() > day
            ? "too_many_failures" : null;
        await tx.update(endpoint).set({
          consecutiveFailures: failures, firstFailureAt: first,
          ...(success ? { lastSuccessAt: now } : { lastFailureAt: now }),
          ...(reason && { enabled: false, disabledReason: reason }),
        }).where(eq(endpoint.id, target.id));
        if (gone) await tx.update(delivery).set({ status: "cancelled", lastError: "gone_410", redeliverRequested: false })
          .where(and(eq(delivery.endpointId, target.id), eq(delivery.status, "pending")));
      }
      const [source] = await tx.select({ projectId: event.projectId, createdAt: event.createdAt })
        .from(event).where(eq(event.id, row.eventId));
      const scope = { projectId: source?.projectId ?? "", endpointId: target.id };
      const label = success ? "success" : result.error === "timeout" ? "timeout" :
        permanent ? "ssrf" : status ? "http_error" : "network";
      await countWebhookMetrics(tx, [
        { ...scope, name: webhookMetrics.attempted, label },
        { ...scope, name: webhookMetrics.latency, bucket: durationBucket(result.durationMs) },
        ...(success && !row.succeededAt && source ? [{
          ...scope, name: webhookMetrics.eventToDelivery,
          bucket: durationBucket((now.getTime() - source.createdAt.getTime()) / 1000, true),
        }] : []),
        ...(reason ? [{ endpointId: target.id, name: webhookMetrics.disabled, label: reason }] : []),
      ]);
      return { row, target, reason };
    });
    if (!outcome) return;
    const { row, target, reason } = outcome;
    webhookLog("attempt", {
      event_id: row.eventId, delivery_id: row.id, endpoint_id: target.id, attempt: claim.number,
      status: result.responseStatus ?? null, duration_ms: result.durationMs, error: result.error ?? null,
    });
    if (reason) webhookLog("endpoint_disabled", { endpoint_id: target.id, reason }, "warn");
  }

  async function send(claim: Claim) {
    const started = Date.now();
    const duration = () => Date.now() - started;
    const [row] = await db.select({ target: endpoint, event, delivery })
      .from(delivery).innerJoin(endpoint, eq(endpoint.id, delivery.endpointId))
      .innerJoin(event, eq(event.id, delivery.eventId))
      .where(and(eq(delivery.id, claim.id), eq(delivery.lockedBy, claim.attemptId)));
    if (!row) return;
    const { target } = row;
    const ping = row.event.type === "ping";
    if (target.deletedAt || row.delivery.status !== "pending")
      return finish(claim, { error: "cancelled", durationMs: duration() }, target.url, undefined, true);
    if (!target.enabled && !ping)
      return finish(claim, { error: "endpoint_disabled", durationMs: duration() }, target.url, undefined, false, true);

    const signal = AbortSignal.timeout(10000);
    let response: WebhookResponse | undefined;
    let signature: string | undefined;
    let headerValue: string | undefined;
    let requestHeaders: Record<string, string> | undefined;
    let error: string | null = null;
    const sensitive: string[] = [];
    try {
      const resolved = await resolveWebhookTarget(
        target.url, target.allowPrivateNetwork, config, AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      );
      // Check authorization again after resolution, immediately before sending.
      const access = await db.execute<{ allowed: boolean; enabled: boolean }>(sql`
        SELECT (u.email_verified AND EXISTS (
          SELECT 1 FROM project_members m
          WHERE m.user_id = e.created_by AND m.role = 'owner'
            AND (CAST(${row.event.projectId} AS text) IS NULL OR m.project_id = ${row.event.projectId})
        )) AS allowed, e.enabled
        FROM webhook_endpoints e JOIN users u ON u.id = e.created_by
        JOIN webhook_deliveries d ON d.endpoint_id = e.id
        WHERE e.id = ${target.id} AND e.deleted_at IS NULL AND d.id = ${claim.id}
          AND d.locked_by = ${claim.attemptId} AND d.status = 'pending'
      `);
      if (!access.rows[0]?.allowed)
        return finish(claim, { error: "access_revoked", durationMs: duration() }, target.url, undefined, true);
      if (!access.rows[0].enabled && !ping)
        return finish(claim, { error: "endpoint_disabled", durationMs: duration() }, target.url, undefined, false, true);
      const key = config.encryptionKey;
      const current = openWebhookValue(key, target.id + ":secret", target.secretCurrent);
      sensitive.push(current);
      const now = Date.now();
      let previous: { secret: string; expiresAt: Date } | undefined;
      if (target.secretPrevious && target.secretPreviousExpiresAt && now < target.secretPreviousExpiresAt.getTime()) {
        previous = {
          secret: openWebhookValue(key, target.id + ":secret", target.secretPrevious),
          expiresAt: target.secretPreviousExpiresAt,
        };
        sensitive.push(previous.secret);
      }
      signature = signWebhook(row.event.payload, current, now, previous);
      sensitive.push(signature, ...signature.split(",").slice(1).map(part => part.slice(3)));
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(row.event.payload)),
        "User-Agent": "Spectron-Webhooks/1.0",
        "Spectron-Signature": signature,
        "Spectron-Event-Id": row.event.id,
        "Spectron-Event-Type": row.event.type,
        "Spectron-Delivery-Id": claim.attemptId,
        "Spectron-Spec-Version": webhookSpecVersion,
        "Spectron-Attempt": String(claim.number),
      };
      requestHeaders = { ...headers, "Spectron-Signature": "[redacted]" };
      if (target.extraHeaderName && target.extraHeaderValue) {
        headerValue = openWebhookValue(key, target.id + ":header", target.extraHeaderValue);
        const credential = /^(?:Bearer|Basic) +(.+)$/i.exec(headerValue)?.[1];
        sensitive.push(headerValue);
        if (credential) sensitive.push(credential);
        headers[target.extraHeaderName] = headerValue;
        requestHeaders[target.extraHeaderName] = "[redacted]";
      }
      const port = resolved.url.port || (resolved.url.protocol === "https:" ? "443" : "80");
      if (port !== "443") webhookLog("nonstandard_port", { endpoint_id: target.id, port });
      response = await postWebhook(resolved, row.event.payload, headers, signal, 5000);
    } catch (failure) {
      error = failure instanceof WebhookNetworkError ? failure.code : "configuration";
    }
    const redact = (value: string) => {
      let clean = value.replaceAll("\0", "");
      for (const secret of sensitive) if (secret) clean = clean.replaceAll(secret, "[redacted]");
      return clean;
    };
    const responseHeaders = response ? Object.fromEntries(Object.entries(response.headers).flatMap(([name, value]) => {
      if (value === undefined) return [];
      const hidden = /^(authorization|proxy-authorization|set-cookie|cookie|spectron-signature)$/i.test(name) ||
        name === target.extraHeaderName?.toLowerCase();
      return [[name, hidden ? "[redacted]" : redact(Array.isArray(value) ? value.join(", ") : value)]];
    })) : null;
    return finish(claim, {
      durationMs: duration(), requestHeaders: requestHeaders ?? null,
      responseStatus: response?.status ?? null, responseHeaders,
      responseBodySnippet: response ? limitUtf8(redact(response.body.toString("utf8")), 2048) : null,
      error,
      encryptedTestSignature: ping && claim.number === 1 && signature
        ? sealWebhookValue(config.encryptionKey, claim.attemptId + ":signature", signature)
        : null,
    }, target.url, typeof response?.headers["retry-after"] === "string" ? response.headers["retry-after"] : undefined);
  }

  async function cleanup(now = new Date()) {
    await db.transaction(async tx => {
      const lock = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(981752, 2) AS locked`);
      if (!lock.rows[0]?.locked) return;
      const cutoff = new Date(now.getTime() - 30 * day);
      await tx.delete(delivery).where(and(lt(delivery.updatedAt, cutoff), sql`${delivery.status} <> 'pending'`));
      await tx.delete(attempt).where(lt(attempt.requestedAt, new Date(now.getTime() - 14 * day)));
      await tx.delete(event).where(and(lt(event.createdAt, cutoff), sql`NOT EXISTS (
        SELECT 1 FROM webhook_deliveries d WHERE d.event_id = ${event.id}
      )`));
    });
    // Keep endpoint locks separate from delivery retention. Management and
    // attempt completion may lock an endpoint and then one of its deliveries.
    await db.transaction(async tx => {
      const lock = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(981752, 3) AS locked`);
      if (!lock.rows[0]?.locked) return;
      const expired = await tx.select({ id: endpoint.id }).from(endpoint)
        .where(lt(endpoint.secretPreviousExpiresAt, now)).for("update", { skipLocked: true });
      if (expired.length)
        await tx.update(endpoint).set({ secretPrevious: null, secretPreviousExpiresAt: null })
          .where(inArray(endpoint.id, expired.map(({ id }) => id)));
    });
  }

  const active = new Set<Promise<void>>();
  let ticking: Promise<void> | undefined;
  let closing = false;
  function tick() {
    if (closing || ticking) return ticking;
    ticking = (async () => {
      for (const claim of await claimDue()) {
        const task = send(claim).catch(() => webhookLog("worker_error", { delivery_id: claim.id }, "error"))
          .finally(() => active.delete(task));
        active.add(task);
      }
    })().catch(() => webhookLog("worker_error", {}, "error")).finally(() => { ticking = undefined; });
    return ticking;
  }

  function start() {
    const timer = setInterval(tick, 1000);
    const clean = () => cleanup().catch(() => webhookLog("cleanup_error", {}, "error"));
    let cleaning = clean();
    const retention = setInterval(() => { cleaning = clean(); }, day);
    void tick();

    // Polling continues during a listener reconnect. A notification only
    // wakes the worker once the producing transaction has committed.
    let listener: PostgresClient | undefined;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    function listen() {
      if (closing || !options.connectionString) return;
      const client = new PostgresClient({
        connectionString: options.connectionString, application_name: "spectron_webhooks",
        connectionTimeoutMillis: 5000, query_timeout: 5000,
      });
      listener = client;
      function drop() {
        if (listener !== client) return;
        listener = undefined;
        void client.end().catch(() => {});
        if (!closing) {
          webhookLog("listener_error", {}, "warn");
          reconnect = setTimeout(listen, 5000);
        }
      }
      client.on("error", drop);
      client.once("end", drop);
      client.on("notification", ({ channel, payload }) => {
        if (channel !== "spectron_webhooks") return;
        if (payload) {
          try {
            const fields = JSON.parse(payload) as { event_id: string; type: string; deliveries: number };
            if (/^evt_[0-9A-HJKMNP-TV-Z]{26}$/.test(fields.event_id) && /^[a-z_.]+$/.test(fields.type) && Number.isInteger(fields.deliveries))
              webhookLog("emitted", { event_id: fields.event_id, type: fields.type, deliveries: fields.deliveries });
          } catch { /* Ignore malformed notifications. */ }
        }
        void tick();
      });
      void client.connect().then(() => client.query("LISTEN spectron_webhooks")).catch(drop);
    }
    listen();
    return async () => {
      closing = true;
      clearInterval(timer);
      clearInterval(retention);
      clearTimeout(reconnect);
      const client = listener;
      listener = undefined;
      await client?.end().catch(() => {});
      await ticking;
      await Promise.all([...active, cleaning]);
    };
  }
  return { start, tick, claimDue, cleanup };
}
