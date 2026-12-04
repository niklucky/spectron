import { sql } from "drizzle-orm";
import { schema } from "@spectron/db";
import type { WebhookTx } from "./emitter";

const { webhookMetric: metric } = schema;
export const webhookMetrics = {
  emitted: "webhook_events_emitted_total",
  attempted: "webhook_deliveries_attempted_total",
  latency: "webhook_delivery_latency_ms",
  eventToDelivery: "webhook_event_to_delivery_seconds",
  disabled: "webhook_endpoints_disabled_total",
};

const latencyBuckets = [25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const deliveryBuckets = [1, 5, 10, 30, 60, 300, 1800, 3600, 21600, 86400];
export const overflowBucket = 2147483647;
export const durationBucket = (value: number, eventToDelivery = false) =>
  (eventToDelivery ? deliveryBuckets : latencyBuckets).find(bucket => value <= bucket) ?? overflowBucket;

export async function countWebhookMetrics(tx: WebhookTx, values: (typeof metric.$inferInsert)[]) {
  if (!values.length) return;
  await tx.insert(metric).values(values).onConflictDoUpdate({
    target: [metric.name, metric.endpointId, metric.projectId, metric.label, metric.bucket],
    set: { count: sql`${metric.count} + 1` },
  });
}
