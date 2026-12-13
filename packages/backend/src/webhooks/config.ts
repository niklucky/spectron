export const webhookEventTypes = [
  "ping", "issue.created", "issue.priority_changed", "issue.assigned", "issue.sprint_changed", "comment.created", "mention.created",
  "sprint.started", "sprint.closed",
] as const;
export type WebhookEventType = (typeof webhookEventTypes)[number];
export const webhookSpecVersion = "1.0";
export const webhookRetryDelays = [10, 30, 120, 300, 900, 1800, 3600, 7200, 14400, 21600, 36000].map(seconds => seconds * 1000);

export type WebhookConfig = {
  appURL: string;
  encryptionKey: Buffer;
  storeAllEvents: boolean;
  allowPrivate: boolean;
  allowHttpLocalhost: boolean;
};

export function webhookConfig(appURL: string, env = process.env): WebhookConfig | undefined {
  if (env.SPECTRON_WEBHOOKS_ENABLED !== "true") return;
  const encoded = env.SPECTRON_WEBHOOK_ENCRYPTION_KEY ?? "";
  const encryptionKey = Buffer.from(encoded, "base64");
  if (!/^[\w+/\-]+={0,2}$/.test(encoded) || encryptionKey.length !== 32)
    throw new Error("SPECTRON_WEBHOOK_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  return {
    appURL,
    encryptionKey,
    storeAllEvents: env.WEBHOOKS_STORE_ALL_EVENTS === "true",
    allowPrivate: env.SPECTRON_WEBHOOKS_ALLOW_PRIVATE === "true",
    allowHttpLocalhost: env.SPECTRON_WEBHOOKS_ALLOW_HTTP_LOCALHOST === undefined
      ? env.NODE_ENV !== "production"
      : env.SPECTRON_WEBHOOKS_ALLOW_HTTP_LOCALHOST === "true",
  };
}

export class WebhookError extends Error {
  constructor(readonly status: 403 | 404 | 409 | 422 | 429, readonly field: string, message: string) {
    super(message);
  }
}

export function webhookLog(name: string, fields: Record<string, unknown>, level: "info" | "warn" | "error" = "info") {
  console[level](JSON.stringify({ event: `webhook.${name}`, ...fields }));
}

export function retryDelay(
  completed: number,
  retryAfter?: string,
  now = Date.now(),
  random = Math.random(),
  schedule: readonly number[] = webhookRetryDelays,
) {
  const base = schedule[completed - 1];
  if (base === undefined) return null;
  const serverDelay = retryAfter && /^\d+$/.test(retryAfter)
    ? Number(retryAfter) * 1000
    : retryAfter && /^[A-Z][a-z]{2}, /.test(retryAfter) ? Date.parse(retryAfter) - now : NaN;
  return Math.round(Math.max(
    base * (0.8 + random * 0.4),
    serverDelay >= 0 && serverDelay <= 3600000 ? serverDelay : 0,
  ));
}
