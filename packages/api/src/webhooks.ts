import { Hono, type Context } from "hono";
import { z } from "zod";
import { WebhookError, type ApiTokenService, type WebhookService } from "@spectron/backend";
import { apiErrorStatus } from "./v1";
import { ApiError } from "./operations";

export const webhookEndpointId = z.string().regex(/^whe_[0-9A-HJKMNP-TV-Z]{26}$/);
export const webhookDeliveryId = z.string().regex(/^dlv_[0-9A-HJKMNP-TV-Z]{26}$/);
const ref = z.string().trim().min(1).max(254);
const url = z.string().trim().min(1).max(2048);
export const webhookInput = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  url: url.optional(),
  event_types: z.array(z.string().trim().min(1).max(64)).min(1).max(20).optional(),
  filter_min_priority: z.enum(["none", "low", "medium", "high", "urgent"]).nullable().optional(),
  filter_projects: z.array(ref).max(100).nullable().optional(),
  filter_user: ref.nullable().optional(),
  filter_mode: z.enum(["all", "any"]).optional(),
  extra_header: z.strictObject({ name: z.string().min(1).max(100), value: z.string().max(4096) }).nullable().optional(),
  enabled: z.boolean().optional(),
  spec_version: z.literal("1").optional(),
  allow_private_network: z.boolean().optional(),
});
export const createWebhookInput = webhookInput.extend({ url });
export const webhookOverlap = z.number().int().min(0).max(168).optional();
export const webhookDeliveryStatus = z.enum(["pending", "succeeded", "failed", "cancelled"]);
export const webhookDeliveryPage = z.strictObject({
  status: webhookDeliveryStatus.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).max(200).optional(),
});

type Env = { Variables: { userId: string } };
type RouteContext = Context<Env>;

function input<T>(shape: z.ZodType<T>, value: unknown): T {
  const result = shape.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new WebhookError(422, issue.path.map(String).join(".") || "request", issue.message);
  }
  return result.data;
}

async function body<T>(c: RouteContext, shape: z.ZodType<T>, allowEmpty = false) {
  const raw = await c.req.text();
  let payload: unknown;
  try {
    payload = !raw && allowEmpty ? {} : JSON.parse(raw);
  } catch {
    throw new WebhookError(422, "request", "Send a JSON request body.");
  }
  return input(shape, payload);
}

export function createWebhookRoutes(tokens: ApiTokenService, service: WebhookService) {
  const routes = new Hono<Env>();
  routes.onError((error, c) => {
    const { status, code, message } = apiErrorStatus(error);
    if (status === 500) console.error("Webhook management request failed.");
    return c.json({ error: {
      code, message, ...(error instanceof WebhookError && { field: error.field }),
    } }, status as 422);
  });
  routes.use("*", async (c, next) => {
    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    const actor = match ? await tokens.authenticate(match[1]!) : null;
    if (!actor) {
      c.header("WWW-Authenticate", 'Bearer realm="spectron"');
      throw new ApiError(401, "unauthorized", "Send a Spectron personal access token.");
    }
    c.set("userId", actor.user.id);
    await next();
  });
  const me = (c: RouteContext) => c.get("userId");
  const endpointId = (id: string) => input(webhookEndpointId, id);
  const deliveryId = (id: string) => input(webhookDeliveryId, id);
  routes.get("/endpoints", async c => c.json(await service.list(me(c))));
  routes.post("/endpoints", async c => c.json(await service.create(me(c), await body(c, createWebhookInput)), 201));
  routes.get("/endpoints/:id", async c => c.json(await service.get(me(c), endpointId(c.req.param("id")))));
  routes.patch("/endpoints/:id", async c =>
    c.json(await service.update(me(c), endpointId(c.req.param("id")), await body(c, webhookInput))));
  routes.delete("/endpoints/:id", async c => c.json(await service.delete(me(c), endpointId(c.req.param("id")))));
  routes.get("/endpoints/:id/secret", async c => c.json(await service.secret(me(c), endpointId(c.req.param("id")))));
  routes.post("/endpoints/:id/rotate-secret", async c => {
    const { overlap_hours } = await body(c, z.strictObject({ overlap_hours: webhookOverlap }), true);
    return c.json(await service.rotateSecret(me(c), endpointId(c.req.param("id")), overlap_hours));
  });
  routes.post("/endpoints/:id/test", async c => {
    const wait = input(z.enum(["true", "false"]).optional(), c.req.query("wait")) === "true";
    const result = await service.test(me(c), endpointId(c.req.param("id")), wait);
    return c.json(result, "attempt" in result ? 200 : 202);
  });
  routes.get("/endpoints/:id/deliveries", async c =>
    c.json(await service.deliveries(me(c), endpointId(c.req.param("id")), input(webhookDeliveryPage, c.req.query()))));
  routes.get("/deliveries/:id", async c => c.json(await service.delivery(me(c), deliveryId(c.req.param("id")))));
  routes.post("/deliveries/:id/redeliver", async c => c.json(await service.redeliver(me(c), deliveryId(c.req.param("id"))), 202));
  routes.get("/event-types", async c => c.json(await service.eventTypes(me(c))));
  routes.get("/stats", async c => c.json(await service.stats(me(c))));
  return routes;
}
