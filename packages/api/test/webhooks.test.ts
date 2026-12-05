import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { eq } from "drizzle-orm";
import { createDatabase, migrateDatabase, schema, type Database } from "@spectron/db";
import {
  createApiTokenService, createAuth, createIssueService, createWebhookEmitter, createWebhookService,
  createWebhookWorker, verifySpectronSignature, type WebhookConfig,
} from "@spectron/backend";
import type { WebhookEnvelope } from "../../backend/src/webhooks/envelope";
import { run } from "../../../apps/cli/src/cli";
import { createAPI } from "../src/index";

const schemaFile = new URL("../../../schemas/webhook-envelope-1.0.json", import.meta.url);
const validate = addFormats(new Ajv2020()).compile(JSON.parse(readFileSync(schemaFile, "utf8")));
const origin = "http://localhost:5173";
const webhookBase = "/api/webhooks";
type Endpoint = {
  id: string; url: string; secret: string; enabled: boolean; disabled_reason: string; name: string;
  consecutive_failures: number; extra_header: { name: string; value: string } | null;
  filter_min_priority_rank: number | null; filter_project_ids: string[] | null; filter_user_id: string | null;
  filter_mode: "all" | "any";
};
type Delivery = {
  id: string; event_id: string; status: string; attempt_count: number;
  last_error: string | null; last_status_code: number | null;
  attempts: {
    id: string; attempt_no: number; duration_ms: number; error: string | null;
    response_status: number | null;
    request_headers: Record<string, string>; response_body_snippet: string;
  }[];
};
type Ping = {
  delivery_id: string; event_id: string; signature?: string; attempt?: { response_status: number; duration_ms: number };
};
type Received = {
  path: string; headers: IncomingHttpHeaders; raw: Buffer; body: WebhookEnvelope;
};
type Issue = { id: string; key: string };
type Person = { id: string; cookie: string; token: string };
type ReceiverReply = { status: number; body?: string; headers?: Record<string, string>; delay?: number };

function holdResponse(status: number) {
  let release!: () => void;
  const reply = new Promise<ReceiverReply>(resolve => { release = () => resolve({ status }); });
  return { reply, release };
}

async function fixture(t: TestContext) {
  const connection = new URL(process.env.TEST_DATABASE_URL || "postgresql://spectron:spectron@127.0.0.1:5442/spectron");
  const admin = createDatabase(connection.toString());
  const name = "test_webhooks_" + randomUUID().replaceAll("-", "");
  await admin.pool.query('CREATE DATABASE "' + name + '"');
  connection.pathname = "/" + name;
  const { db, pool } = createDatabase(connection.toString());

  const received: Received[] = [];
  const handlers = new Map<string, (received: Received) => ReceiverReply | Promise<ReceiverReply>>();
  const receiver = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks);
      const message = { path: req.url!, headers: req.headers, raw, body: JSON.parse(raw.toString("utf8")) as WebhookEnvelope };
      received.push(message);
      const behavior = await handlers.get(message.path)?.(message) ?? { status: 200 };
      if (behavior.delay) await delay(behavior.delay, undefined, { ref: false });
      if (!res.destroyed) res.writeHead(behavior.status, behavior.headers).end(behavior.body ?? "ok");
    } catch { res.destroy(); }
  });
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
  const address = receiver.address();
  assert.ok(address && typeof address === "object");
  const receiverURL = "http://127.0.0.1:" + address.port;
  let stopWorker: (() => Promise<void>) | undefined;
  t.after(async () => {
    await stopWorker?.();
    const closed = new Promise<void>(resolve => receiver.close(() => resolve()));
    receiver.closeAllConnections();
    await closed;
    await pool.end();
    await admin.pool.query('DROP DATABASE "' + name + '"');
    await admin.pool.end();
  });
  await migrateDatabase(db);

  const config: WebhookConfig = {
    appURL: origin, encryptionKey: randomBytes(32), allowHttpLocalhost: true, allowPrivate: true, storeAllEvents: false,
  };
  const makeWorker = () => createWebhookWorker(db, config, {
    schedule: new Array<number>(11).fill(20), connectionString: connection.toString(),
  });
  const start = () => {
    const worker = makeWorker();
    const stop = worker.start();
    const timer = setInterval(worker.tick, 35);
    stopWorker = async () => { clearInterval(timer); await stop(); stopWorker = undefined; };
    return worker;
  };
  const auth = createAuth(db, {
    appURL: origin, secret: "spectron-webhooks-test-secret-over-32-characters",
    sendResetEmail: async () => {}, sendMagicLinkEmail: async () => {}, sendVerificationEmail: async () => {},
  });
  const api = createAPI(auth, { db, appURL: origin, webhookOptions: config });
  const apiWithoutWebhooks = createAPI(auth, { db, appURL: origin });
  const tokenService = createApiTokenService(db);
  async function person(name: string): Promise<Person> {
    const response = await api.request(origin + "/api/auth/sign-up/email", {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name, email: name.toLowerCase() + "@example.test", password: "A webhooks password for integration tests" }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const { user } = await response.json() as { user: { id: string } };
    await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, user.id));
    const { token } = await tokenService.create(user.id, { name: "test", expiresInDays: null });
    return { id: user.id, cookie: response.headers.getSetCookie().map(value => value.split(";")[0]).join("; "), token };
  }
  const owner = await person("Anna");
  const nik = await person("Nik");
  const ellie = await person("Ellie");
  const outsider = await person("Outside");
  async function trpc<T>(procedure: string, actor: Person, payload: unknown) {
    const response = await api.request(origin + "/api/trpc/" + procedure, {
      method: "POST", headers: { origin, cookie: actor.cookie, "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as { result: { data: T } }).result.data;
  }
  const project = await trpc<{ id: string }>("projects.create", owner, { name: "Launch", key: "LA" });
  const outsideProject = await trpc<{ id: string }>("projects.create", outsider, { name: "Private", key: "PR" });
  await db.insert(schema.projectMember).values([
    { projectId: project.id, userId: nik.id, role: "member" },
    { projectId: project.id, userId: ellie.id, role: "member" },
    { projectId: outsideProject.id, userId: owner.id, role: "member" },
  ]);

  function request(method: string, path: string, payload?: unknown, actor = owner) {
    return api.request(origin + path, {
      method, headers: { authorization: "Bearer " + actor.token, "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  }
  async function call<T>(method: string, path: string, payload?: unknown, status = 200, actor = owner) {
    const response = await request(method, path, payload, actor);
    assert.equal(response.status, status, await response.clone().text());
    return response.json() as Promise<T>;
  }
  async function createEndpoint(path: string, input: Record<string, unknown> = {}) {
    return call<Endpoint>("POST", webhookBase + "/endpoints", { url: receiverURL + path, ...input }, 201);
  }
  const endpointPath = (id: string) => webhookBase + "/endpoints/" + id;
  const deliveryPath = (id: string) => webhookBase + "/deliveries/" + id;
  const queued = (id: string) => call<Ping>("POST", endpointPath(id) + "/test", undefined, 202);
  const got = (path: string) => received.filter(message => message.path === path);
  const endpoint = (id: string) => call<Endpoint>("GET", endpointPath(id));
  const delivery = (id: string) => call<Delivery>("GET", deliveryPath(id));
  const postIssue = (title: string, fields: Record<string, unknown> = {}, actor = owner) =>
    call<Issue>("POST", "/api/v1/issues", { project: "LA", title, ...fields }, 201, actor);
  const patchIssue = (key: string, fields: Record<string, unknown>) => call<Issue>("PATCH", "/api/v1/issues/" + key, fields);
  const postComment = (key: string, body: string) => call<{ id: string }>("POST", "/api/v1/issues/" + key + "/comments", { body }, 201);
  const cursorPage = (id: string, query = "") =>
    call<{ deliveries: Delivery[]; next_cursor: string | null }>("GET", endpointPath(id) + "/deliveries" + query);

  let messageId = 0;
  async function mcp<T>(name: string, args: Record<string, unknown> = {}, actor = owner, failure = false): Promise<T> {
    const response = await api.request(origin + "/api/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + actor.token, "content-type": "application/json",
        accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++messageId, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const message = JSON.parse(text.startsWith("{") ? text : /^data: (.*)$/m.exec(text)![1]!);
    const result = message.result as { isError?: boolean; content: { text: string }[]; structuredContent?: T };
    assert.equal(Boolean(result?.isError), failure, text);
    return failure ? result.content[0]!.text as T : result.structuredContent!;
  }
  async function cli<T>(args: string[], expected = 0, token = owner.token) {
    let output = "";
    let error = "";
    const code = await run([...args, "--json"], {
      cwd: process.cwd(), env: { SPECTRON_URL: origin, SPECTRON_TOKEN: token },
      stdin: Readable.from([]),
      stdout: new Writable({ write(chunk, _, done) { output += chunk.toString(); done(); } }),
      stderr: new Writable({ write(chunk, _, done) { error += chunk.toString(); done(); } }),
      fetch: async (url, init) => api.request(url, init),
    });
    assert.equal(code, expected, args.join(" ") + "\n" + error);
    return JSON.parse(expected ? error : output) as T;
  }
  return {
    apiWithoutWebhooks, db, pool, config, owner, nik, ellie, outsider, project, outsideProject, trpc,
    received, receiverURL, handlers, got, endpoint, endpointPath, delivery, deliveryPath, queued, createEndpoint,
    call, request, postIssue, patchIssue, postComment, cursorPage, mcp, cli, start, makeWorker,
    stop: () => stopWorker?.(),
  };
}

async function until<T>(check: () => T | Promise<T>, message: string, timeout = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < end);
  assert.fail(message);
}

function checkSigned(message: Received, secret: string) {
  assert.ok(validate(message.body), JSON.stringify(validate.errors));
  assert.equal(message.headers["spectron-event-id"], message.body.id);
  assert.equal(message.headers["spectron-event-type"], message.body.type);
  assert.equal(message.headers["spectron-spec-version"], "1.0");
  assert.match(String(message.headers["spectron-delivery-id"]), /^dlv_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(message.headers["user-agent"], "Spectron-Webhooks/1.0");
  assert.ok(verifySpectronSignature(message.raw, String(message.headers["spectron-signature"]), secret));
}

function stablePayload(body: WebhookEnvelope, ids: Record<string, string>) {
  let text = JSON.stringify(body)
    .replace(/"(?:evt|req)_[0-9A-HJKMNP-TV-Z]{26}"/g, '"<generated>"')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<timestamp>");
  for (const [actual, alias] of Object.entries(ids)) text = text.replaceAll(actual, alias);
  return JSON.parse(text);
}

test("webhook envelopes, outbox, security and delivery lifecycle on Postgres", { timeout: 50000 }, async t => {
  const f = await fixture(t);
  const main = await f.createEndpoint("/main", { event_types: ["*"], filter_projects: ["LA"] });
  const filtered = await f.createEndpoint("/filtered", {
    event_types: ["issue.*", "comment.created", "mention.created"], filter_min_priority: "high", filter_user: "nik", filter_mode: "any",
  });
  const mainMessages = () => f.got("/main");
  f.start();
  let firstIssue: Issue;
  let lowIssue: Issue;
  let commentId: string;
  let ping: Ping;
  const snapshots = new Map<string, WebhookEnvelope>();
  const findMain = (type: WebhookEnvelope["type"], vote: (value: WebhookEnvelope) => boolean = () => true) =>
    until(() => mainMessages().find(({ body }) => body.type === type && vote(body)), "Missing main " + type);

  await t.test("REST creates a high-priority issue and mention with one correlation", async () => {
    firstIssue = await f.postIssue("A high priority issue", { priority: "High", description: "Please investigate, @nik." });
    const created = await findMain("issue.created", body => body.subject.id === firstIssue.id);
    const mentioned = await findMain("mention.created", body => body.subject.id === firstIssue.id);
    for (const { body } of [created, mentioned]) snapshots.set(body.type, body);
    for (const message of [created, mentioned]) checkSigned(message, main.secret);
    assert.equal(created.body.actor.type, "bot");
    assert.equal((created.body.data.issue as { resolved_at: string | null }).resolved_at, null);
    assert.equal(created.body.relevance.priority_rank, 3);
    assert.deepEqual(created.body.relevance.reasons[f.nik.id], ["mentioned"]);
    assert.deepEqual(created.body.relevance.reasons[f.owner.id], ["reporter"]);
    assert.deepEqual(mentioned.body.mentions, [{ type: "user", id: f.nik.id, handle: "Nik" }]);
    assert.deepEqual(mentioned.body.relevance.user_ids, [f.nik.id]);
    assert.equal(mentioned.body.correlation_id, created.body.correlation_id);
    assert.equal(mentioned.body.sequence, created.body.sequence + 1);
    assert.notEqual(mentioned.body.id, created.body.id);
    await until(() => f.got("/filtered").length === 2, "High priority issue should reach OR filter");
  });

  await t.test("REST raises priority, emits comments and assignments, and skips unchanged mentions", async () => {
    const medium = await f.postIssue("Priority goes up", { priority: "Normal" });
    await f.patchIssue(medium.key, { priority: "High", status: "Done" });
    const raised = await findMain("issue.priority_changed", body => body.subject.id === medium.id);
    checkSigned(raised, main.secret);
    assert.deepEqual(raised.body.data.priority, { from: "medium", to: "high", from_rank: 2, to_rank: 3 });
    assert.equal(raised.body.data.direction, "raised");
    assert.ok((raised.body.data.issue as { resolved_at: string | null }).resolved_at);
    snapshots.set(raised.body.type, raised.body);

    commentId = (await f.postComment(firstIssue.key, "Can <@nik@example.test> take a look?")).id;
    const comment = await findMain("comment.created", body => body.subject.id === commentId);
    const mention = await findMain("mention.created", body => (body.data.in as { id: string }).id === commentId);
    checkSigned(comment, main.secret);
    checkSigned(mention, main.secret);
    assert.equal((mention.body.data.in as { type: string }).type, "comment");
    assert.equal(mention.body.correlation_id, comment.body.correlation_id);
    assert.equal(comment.body.context!.issue!.id, firstIssue.id);
    assert.match(JSON.stringify(comment.body.data.comment), /<@/);
    assert.doesNotMatch(comment.raw.toString(), /example\.test/);
    snapshots.set(comment.body.type, comment.body);
    await f.patchIssue(firstIssue.key, { assignee: f.nik.id, description: "Now assigned to @nik." });
    const assigned = await findMain("issue.assigned", body => body.subject.id === firstIssue.id);
    checkSigned(assigned, main.secret);
    assert.deepEqual(assigned.body.relevance.reasons[f.nik.id], ["mentioned", "assigned"]);
    assert.deepEqual(assigned.body.data.added, [{ id: f.nik.id, handle: "Nik" }]);
    snapshots.set(assigned.body.type, assigned.body);

    const data = await f.db.select().from(schema.webhookEvent).where(eq(schema.webhookEvent.subjectId, firstIssue.id));
    assert.deepEqual(data.map(row => row.type).sort(), ["issue.assigned", "issue.created", "mention.created", "mention.created"].sort());
  });

  await t.test("OR filter delivers a low-priority mention and excludes an unrelated low-priority issue", async () => {
    lowIssue = await f.postIssue("Low priority", { priority: "Low" });
    await findMain("issue.created", body => body.subject.id === lowIssue.id);
    const { id } = await f.postComment(lowIssue.key, "@nik can you take a look?");
    const deliver = await until(() => f.got("/filtered").find(message => message.body.subject.id === id), "Low comment should match by user");
    checkSigned(deliver, filtered.secret);
    assert.equal(deliver.body.relevance.priority_rank, 1);
    assert.equal(f.got("/filtered").some(({ body }) => body.type === "issue.created" && body.subject.id === lowIssue.id), false);
  });

  await t.test("browser writes preserve actor type and comment edits emit only new mentions", async () => {
    const issue = await f.trpc<Issue>("issues.create", f.owner, { projectId: f.project.id, title: "@nik in a title", description: "@nik in a description" });
    const created = await findMain("issue.created", body => body.subject.id === issue.id);
    const mention = await findMain("mention.created", body => body.subject.id === issue.id);
    assert.equal(created.body.actor.type, "user");
    assert.equal((mention.body.data.in as { type: string }).type, "issue_title");
    const writes = [
      { type: "mention", userId: f.nik.id, label: "Nik" },
      { type: "text", text: " want to take a look?" },
    ];
    const comment = await f.trpc<{ id: string }>("comments.create", f.owner, {
      projectId: f.project.id, issueId: issue.id, body: writes, files: [], parentId: null,
    });
    await findMain("comment.created", body => body.subject.id === comment.id);
    const [persisted] = await f.db.select().from(schema.issueComment).where(eq(schema.issueComment.id, comment.id));
    await f.trpc("comments.update", f.owner, {
      id: comment.id, projectId: f.project.id, issueId: issue.id, files: [],
      expectedUpdatedAt: persisted!.updatedAt.toISOString(),
      body: [...writes, { type: "text", text: " Also @ellie." }],
    });
    const edit = await findMain("mention.created", body => body.mentions[0]?.id === f.ellie.id &&
      (body.data.in as { id: string }).id === comment.id);
    assert.deepEqual(edit.body.mentions.map(value => value.id), [f.ellie.id]);
    const events = await f.db.select().from(schema.webhookEvent).where(eq(schema.webhookEvent.subjectId, issue.id));
    assert.equal(events.filter(row => row.type === "mention.created").length, 3);
  });

  await t.test("project ownership, feature gate and validation apply to every adapter", async () => {
    assert.equal((await f.apiWithoutWebhooks.request(origin + webhookBase + "/endpoints")).status, 404);
    assert.equal((await f.request("GET", webhookBase + "/endpoints", undefined, f.nik)).status, 403);
    assert.match(await f.mcp<string>("webhooks_list", {}, f.nik, true), /forbidden/);
    assert.equal((await f.request("GET", f.endpointPath(main.id), undefined, f.outsider)).status, 404);
    assert.equal((await f.request("POST", webhookBase + "/endpoints", { url: f.receiverURL + "/x", filter_projects: ["PR"] })).status, 422);
    const privateIssue = await f.call<Issue>("POST", "/api/v1/issues", { project: "PR", title: "Not shared" }, 201, f.outsider);
    assert.equal((await f.db.select().from(schema.webhookEvent).where(eq(schema.webhookEvent.subjectId, privateIssue.id))).length, 0);
    for (const [input, field] of [
      [{ event_types: ["issue.updated"] }, "event_types"],
      [{ extra_header: { name: "Spectron-Event-Id", value: "invalid" } }, "extra_header"],
      [{ url: "https://169.254.169.254/latest" }, "url"],
      [{ url: "http://example.test" }, "url"],
    ] as const) {
      const error = await f.call<{ error: { field: string } }>("POST", webhookBase + "/endpoints", { url: f.receiverURL + "/x", ...input }, 422);
      assert.equal(error.error.field, field);
    }
  });

  await t.test("domain transaction rollback discards its issue, outbox rows and deliveries", async () => {
    const before = await f.pool.query("SELECT count(*)::int AS n FROM webhook_events");
    let rolledBackId: string | undefined;
    await assert.rejects(f.db.transaction(async tx => {
      const issues = createIssueService(tx as unknown as Database, createWebhookEmitter(f.config));
      const issue = await issues.create(f.owner.id, { projectId: f.project.id, title: "Never delivered @nik" });
      rolledBackId = issue.id;
      const outbox = await tx.select().from(schema.webhookEvent).where(eq(schema.webhookEvent.subjectId, issue.id));
      assert.equal(outbox.length, 2);
      throw new Error("force outer rollback");
    }), /force outer rollback/);
    assert.deepEqual((await f.pool.query("SELECT count(*)::int AS n FROM webhook_events")).rows, before.rows);
    assert.equal((await f.db.select().from(schema.issue).where(eq(schema.issue.id, rolledBackId!))).length, 0);
    await delay(75);
    assert.ok(!f.received.some(value => value.body.subject.id === rolledBackId));
  });

  await t.test("editing a destination does not block issue writes or overwrite concurrent transport changes", async () => {
    const sub = await f.createEndpoint("/transport");
    let startDns!: () => void;
    let finishDns!: () => void;
    const dnsStarted = new Promise<void>(resolve => { startDns = resolve; });
    const dnsFinished = new Promise<void>(resolve => { finishDns = resolve; });
    const service = createWebhookService(f.db, f.config, async (url) => {
      startDns();
      await dnsFinished;
      return { url: new URL(url), hostname: "hooks.example.test", pinned: { address: "203.0.113.1", family: 4 } };
    });
    const edited = service.update(f.owner.id, sub.id, { url: "https://hooks.example.test/receive" });
    const conflict = assert.rejects(edited, /destination changed/);
    await dnsStarted;
    try {
      const issue = f.postIssue("Issue saved while destination DNS is pending");
      const saved = await until(async () => {
        const { rows } = await f.pool.query("SELECT id FROM issues WHERE title=$1", ["Issue saved while destination DNS is pending"]);
        return rows[0]?.id;
      }, "DNS lookup held an endpoint lock during an issue save");
      assert.equal((await issue).id, saved);
      await f.call("PATCH", f.endpointPath(sub.id), { allow_private_network: true });
    } finally {
      finishDns();
      await conflict;
    }
    assert.equal((await f.endpoint(sub.id)).url, f.receiverURL + "/transport");
    await f.call("DELETE", f.endpointPath(sub.id));
  });

  await t.test("two 500s then success resend identical bytes with unique attempt IDs", async () => {
    let calls = 0;
    f.handlers.set("/retry", () => ({ status: ++calls < 3 ? 500 : 200 }));
    const sub = await f.createEndpoint("/retry", { enabled: false });
    ping = await f.queued(sub.id);
    const succeeded = await until(async () => {
      const current = await f.delivery(ping.delivery_id);
      return current.status === "succeeded" ? current : undefined;
    }, "Retry delivery never succeeded");
    assert.equal(succeeded.attempt_count, 3);
    assert.equal(succeeded.attempts.length, 3);
    const seen = f.got("/retry");
    for (const [index, message] of seen.entries()) {
      checkSigned(message, sub.secret);
      assert.equal(message.headers["spectron-attempt"], String(index + 1));
      assert.equal(message.body.id, ping.event_id);
      assert.deepEqual(message.raw, seen[0]!.raw);
    }
    assert.equal(new Set(seen.map(message => message.headers["spectron-delivery-id"])).size, 3);
    assert.equal((await f.endpoint(sub.id)).enabled, false);
    assert.equal((await f.endpoint(sub.id)).consecutive_failures, 0);
    snapshots.set("ping", seen[0]!.body);
    t.assert.snapshot(Object.fromEntries([...snapshots].map(([type, body]) => [type, stablePayload(body, {
      [f.project.id]: "<project>", [f.owner.id]: "<anna>", [f.nik.id]: "<nik>",
      [firstIssue.id]: "<issue-1>", [snapshots.get("issue.priority_changed")!.subject.id]: "<issue-2>",
      [commentId]: "<comment>", [sub.id]: "<endpoint>",
    })])));
  });

  await t.test("410 cancels the backlog and two-condition failure streaks pause delivery", async () => {
    f.handlers.set("/gone", () => ({ status: 410 }));
    const gone = await f.createEndpoint("/gone", { enabled: false });
    await f.stop();
    const first = await f.queued(gone.id);
    const second = await f.queued(gone.id);
    f.start();
    await until(async () => (await f.endpoint(gone.id)).disabled_reason === "gone_410", "Gone endpoint not disabled");
    assert.equal((await f.delivery(first.delivery_id)).status, "failed");
    assert.equal((await f.delivery(second.delivery_id)).status, "cancelled");
    assert.equal(f.got("/gone").length, 1);

    const failing = await f.createEndpoint("/failing", { event_types: ["issue.created"] });
    await f.stop();
    await f.postIssue("Failing receiver");
    await f.pool.query("UPDATE webhook_endpoints SET consecutive_failures=49, first_failure_at=now() WHERE id=$1", [failing.id]);
    f.handlers.set("/failing", () => ({ status: 500 }));
    f.start();
    const recent = await until(async () => {
      const current = await f.endpoint(failing.id);
      return current.consecutive_failures >= 50 ? current : undefined;
    }, "Recent failure streak did not hit 50");
    assert.equal(recent.enabled, true);
    await f.pool.query("UPDATE webhook_endpoints SET first_failure_at=now()-interval '25 hours' WHERE id=$1", [failing.id]);
    await until(async () => (await f.endpoint(failing.id)).disabled_reason === "too_many_failures", "Old failure streak should disable");
    const pending = (await f.cursorPage(failing.id)).deliveries[0]!;
    assert.equal(pending.status, "pending");
    await f.pool.query("UPDATE webhook_deliveries SET created_at=now()-interval '4 days' WHERE id=$1", [pending.id]);
    await f.call("PATCH", f.endpointPath(failing.id), { enabled: true });
    assert.equal((await f.endpoint(failing.id)).consecutive_failures, 0);
    assert.equal((await f.delivery(pending.id)).status, "cancelled");
    await f.call("DELETE", f.endpointPath(failing.id));
  });

  await t.test("slow responses time out after ten seconds and redirects are not followed", async () => {
    let calls = 0;
    f.handlers.set("/slow", () => ++calls === 1 ? { status: 200, delay: 15000 } : { status: 200 });
    const slow = await f.createEndpoint("/slow", { enabled: false });
    const result = await f.call<Ping>("POST", f.endpointPath(slow.id) + "/test?wait=true");
    assert.ok(result.signature);
    const row = await f.delivery(result.delivery_id);
    assert.equal(row.attempts[0]!.error, "timeout");
    assert.ok(row.attempts[0]!.duration_ms >= 9700 && row.attempts[0]!.duration_ms < 12000);

    f.handlers.set("/redirect", () => ({ status: 302, headers: { Location: f.receiverURL + "/overshoot" } }));
    const redirect = await f.createEndpoint("/redirect", { enabled: false });
    const redirected = await f.queued(redirect.id);
    const failed = await until(async () => {
      const current = await f.delivery(redirected.delivery_id);
      return current.status === "failed" ? current : undefined;
    }, "Redirect should exhaust retry schedule");
    assert.equal(failed.attempt_count, 12);
    assert.equal(f.got("/overshoot").length, 0);

    const changed = await f.createEndpoint("/changed", { enabled: false });
    await f.pool.query("UPDATE webhook_endpoints SET url=$2 WHERE id=$1", [changed.id, "https://169.254.169.254"]);
    const blocked = await f.queued(changed.id);
    const denied = await until(async () => {
      const current = await f.delivery(blocked.delivery_id);
      return current.status === "failed" ? current : undefined;
    }, "Send-time SSRF check should fail");
    assert.equal(denied.attempts.length, 1);
    assert.equal(denied.attempts[0]!.error, "ssrf_blocked");
    assert.equal(f.got("/changed").length, 0);
  });

  await t.test("lease recovery consumes an in-flight replay and fences the expired attempt", async () => {
    const late = holdResponse(410);
    f.handlers.set("/lease", message => message.headers["spectron-attempt"] === "1" ? late.reply : { status: 200 });
    const sub = await f.createEndpoint("/lease", { enabled: false });
    const test = await f.queued(sub.id);
    try {
      await until(() => f.got("/lease")[0], "First attempt never reached the receiver");
      await f.call("POST", f.deliveryPath(test.delivery_id) + "/redeliver", undefined, 202);
      await f.pool.query("UPDATE webhook_deliveries SET locked_until=now()-interval '1 second' WHERE id=$1", [test.delivery_id]);
      await until(async () => (await f.delivery(test.delivery_id)).status === "succeeded", "Expired lease was not recovered");
    } finally {
      late.release();
    }
    await f.stop();
    const recovered = await f.delivery(test.delivery_id);
    assert.equal(recovered.attempt_count, 2);
    assert.equal(recovered.attempts[0]!.error, "lease_expired");
    assert.equal(recovered.attempts[0]!.response_status, null);
    assert.equal(recovered.attempts[1]!.attempt_no, 2);
    assert.equal(recovered.status, "succeeded");
    const original = f.got("/lease")[0]!;
    assert.deepEqual(f.got("/lease")[1]!.raw, original.raw);
    f.start();
    await f.call("POST", f.deliveryPath(test.delivery_id) + "/redeliver", undefined, 202);
    const replay = await until(() => f.got("/lease")[2], "No manual redelivery");
    assert.deepEqual(replay.raw, original.raw);
    assert.equal(replay.body.id, original.body.id);
    assert.notEqual(replay.headers["spectron-delivery-id"], original.headers["spectron-delivery-id"]);
  });

  await t.test("an old destination's 410 preserves the replay and a late success preserves cancellation", async () => {
    const gone = holdResponse(410);
    f.handlers.set("/old-url", () => gone.reply);
    const moved = await f.createEndpoint("/old-url", { event_types: ["ping"] });
    const ping = await f.queued(moved.id);
    let original: Received;
    try {
      original = await until(() => f.got("/old-url")[0], "Old destination received nothing");
      await f.call("PATCH", f.endpointPath(moved.id), { url: f.receiverURL + "/new-url" });
      await f.call("POST", f.deliveryPath(ping.delivery_id) + "/redeliver", undefined, 202);
    } finally {
      gone.release();
    }
    const replay = await until(() => f.got("/new-url")[0], "The old destination's 410 discarded the replay");
    assert.deepEqual(replay.raw, original.raw);
    assert.equal((await f.endpoint(moved.id)).enabled, true);

    const success = holdResponse(200);
    f.handlers.set("/deleted-in-flight", () => success.reply);
    const removed = await f.createEndpoint("/deleted-in-flight", { event_types: ["ping"] });
    const inFlight = await f.queued(removed.id);
    try {
      await until(() => f.got("/deleted-in-flight")[0], "Receiver never got the request before deletion");
      await f.call("DELETE", f.endpointPath(removed.id));
    } finally {
      success.release();
    }
    const cancelled = await until(async () => {
      const row = await f.delivery(inFlight.delivery_id);
      return row.attempts[0]?.response_status === 200 ? row : undefined;
    }, "The late response did not reach the attempt log");
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.last_error, "endpoint_deleted");
    assert.equal(cancelled.last_status_code, null);
  });

  await t.test("the worker honors Retry-After on HTTP 429", async () => {
    let firstAt = 0;
    let secondAt = 0;
    f.handlers.set("/rate-limit", () => {
      if (!firstAt) {
        firstAt = Date.now();
        return { status: 429, headers: { "Retry-After": "1" } };
      }
      secondAt = Date.now();
      return { status: 200 };
    });
    const sub = await f.createEndpoint("/rate-limit", { event_types: ["ping"] });
    const ping = await f.queued(sub.id);
    const sent = await until(async () => {
      const row = await f.delivery(ping.delivery_id);
      return row.status === "succeeded" ? row : undefined;
    }, "Receiver never got its rate-limit retry");
    assert.deepEqual(sent.attempts.map(row => row.response_status), [429, 200]);
    assert.ok(secondAt - firstAt >= 1000, "Retry-After must take precedence over the test retry schedule");
  });

  await t.test("re-enabling a paused endpoint preserves a fresh replay of an old delivery", async () => {
    const sub = await f.createEndpoint("/replay-after-pause", { event_types: ["issue.created"] });
    await f.postIssue("Issue to replay after the endpoint is paused");
    const original = await until(() => f.got("/replay-after-pause")[0], "No original delivery");
    const sent = await until(async () => (await f.cursorPage(sub.id)).deliveries.find(row => row.status === "succeeded"), "No successful delivery");
    await f.call("PATCH", f.endpointPath(sub.id), { enabled: false });
    await f.pool.query("UPDATE webhook_deliveries SET created_at=now()-interval '5 days' WHERE id=$1", [sent.id]);
    await f.call("POST", f.deliveryPath(sent.id) + "/redeliver", undefined, 202);
    await f.call("PATCH", f.endpointPath(sub.id), { enabled: true });
    const replay = await until(() => f.got("/replay-after-pause")[1], "Re-enabling cancelled the replay");
    assert.deepEqual(replay.raw, original.raw);
    await f.call("DELETE", f.endpointPath(sub.id));
  });

  await t.test("rotation and extra header encryption, masked logs, and paginated deliveries", async () => {
    const extra = "Bearer receiver-extra-private-value";
    f.handlers.set("/headers", message => ({
      status: 200, headers: { "X-Echo": extra, "Set-Cookie": "receiver=private" },
      body: extra + " " + message.headers["spectron-signature"] + " " + "x".repeat(3000),
    }));
    const sub = await f.createEndpoint("/headers", { enabled: false, extra_header: { name: "Authorization", value: extra } });
    assert.equal(sub.extra_header?.value, "[redacted]");
    const [stored] = await f.db.select().from(schema.webhookEndpoint).where(eq(schema.webhookEndpoint.id, sub.id));
    assert.ok(stored!.secretCurrent && !stored!.secretCurrent.includes(sub.secret));
    assert.ok(stored!.extraHeaderValue && !stored!.extraHeaderValue.includes(extra));
    const { secret } = await f.call<Endpoint>("POST", f.endpointPath(sub.id) + "/rotate-secret", { overlap_hours: 24 });
    const revealed = await f.call<{ secret: string; previous_secret: string }>("GET", f.endpointPath(sub.id) + "/secret");
    assert.deepEqual([revealed.secret, revealed.previous_secret], [secret, sub.secret]);
    const ping = await f.call<Ping>("POST", f.endpointPath(sub.id) + "/test?wait=true");
    const request = f.got("/headers")[0]!;
    checkSigned(request, secret);
    checkSigned(request, sub.secret);
    assert.equal(request.headers.authorization, extra);
    assert.equal(request.headers["spectron-signature"], ping.signature);
    assert.equal((ping.signature!.match(/v1=/g) ?? []).length, 2);
    const detail = await f.delivery(ping.delivery_id);
    const attempt = detail.attempts[0]!;
    assert.equal(attempt.request_headers.Authorization, "[redacted]");
    assert.equal(attempt.request_headers["Spectron-Signature"], "[redacted]");
    assert.equal(Buffer.byteLength(attempt.response_body_snippet), 2048);
    assert.ok(!JSON.stringify(detail).includes(ping.signature!));
    assert.ok(!JSON.stringify(detail).includes(extra));
    assert.ok(!JSON.stringify(detail).includes("receiver=private"));
    await f.pool.query("UPDATE webhook_endpoints SET secret_previous_expires_at=now()-interval '1 second' WHERE id=$1", [sub.id]);
    const after = await f.call<Ping>("POST", f.endpointPath(sub.id) + "/test?wait=true");
    checkSigned(f.got("/headers")[1]!, secret);
    assert.ok(!verifySpectronSignature(f.got("/headers")[1]!.raw, after.signature!, sub.secret));
    assert.equal((after.signature!.match(/v1=/g) ?? []).length, 1);
    const page = await f.cursorPage(sub.id, "?limit=1&status=succeeded");
    assert.equal(page.deliveries[0]!.id, after.delivery_id);
    assert.ok(page.next_cursor);
    const next = await f.cursorPage(sub.id, "?limit=1&cursor=" + page.next_cursor);
    assert.equal(next.deliveries[0]!.id, ping.delivery_id);
    assert.equal(next.next_cursor, null);
  });

  await t.test("CLI and MCP manage endpoints and emit issue events through their normal entry points", async () => {
    const rejected = await f.cli<{ error: { status: number } }>(["webhooks", "list"], 4, "spk_rejected");
    assert.equal(rejected.error.status, 401);
    const created = await f.cli<Endpoint>(["webhooks", "create", "--url", f.receiverURL + "/cli", "--events", "ping", "--header", "Authorization: Bearer cli-only", "--disabled"]);
    assert.match(created.secret, /^whsec_/);
    const list = await f.cli<{ endpoints: Endpoint[] }>(["webhooks", "list"]);
    assert.equal(list.endpoints.find(endpoint => endpoint.id === created.id)?.extra_header?.value, "[redacted]");
    assert.ok(!JSON.stringify(list).includes("cli-only"));
    assert.deepEqual(await f.cli(["webhooks", "update", created.id, "--name", "CLI receiver", "--clear-header"]).then(result => (result as Endpoint).extra_header), null);
    assert.equal((await f.cli<Endpoint>(["webhooks", "get", created.id])).name, "CLI receiver");
    await f.cli(["webhooks", "enable", created.id]);
    assert.equal((await f.cli<Endpoint>(["webhooks", "get", created.id])).enabled, true);
    await f.cli(["webhooks", "disable", created.id]);
    assert.equal((await f.cli<Endpoint>(["webhooks", "get", created.id])).enabled, false);
    const rotated = await f.cli<Endpoint>(["webhooks", "rotate-secret", created.id, "--overlap", "0h"]);
    assert.notEqual(rotated.secret, created.secret);
    assert.equal((await f.cli<Endpoint>(["webhooks", "secret", created.id])).secret, rotated.secret);
    const ping = await f.cli<Ping>(["webhooks", "test", created.id, "--wait"]);
    assert.equal(ping.attempt?.response_status, 200);
    const log = await f.cli<{ deliveries: Delivery[] }>(["webhooks", "deliveries", created.id]);
    assert.equal(log.deliveries[0]?.id, ping.delivery_id);
    assert.equal((await f.cli<Delivery>(["webhooks", "delivery", ping.delivery_id])).status, "succeeded");
    await f.cli(["webhooks", "redeliver", ping.delivery_id]);
    await f.cli(["webhooks", "delete", created.id, "--yes"]);
    await f.cli(["webhooks", "create", "--url", "http://example.test"], 2);

    const hook = await f.mcp<Endpoint>("webhooks_create", {
      url: f.receiverURL + "/mcp", enabled: false, event_types: ["ping"], min_priority: "high",
      projects: ["LA"], user: "nik", match: "any", extra_header: { name: "X-Test", value: "from-mcp" },
    });
    assert.ok((await f.mcp<{ endpoints: Endpoint[] }>("webhooks_list")).endpoints.some(row => row.id === hook.id));
    const settings = await f.mcp<Endpoint>("webhooks_get", { id: hook.id });
    assert.equal(settings.filter_min_priority_rank, 3);
    assert.deepEqual(settings.filter_project_ids, [f.project.id]);
    assert.equal(settings.filter_user_id, f.nik.id);
    assert.equal(settings.filter_mode, "any");
    assert.deepEqual(settings.extra_header, { name: "X-Test", value: "[redacted]" });
    const updated = await f.mcp<Endpoint>("webhooks_update", {
      id: hook.id, name: "MCP receiver", min_priority: "low", projects: null, user: null, match: "all",
    });
    assert.equal(updated.name, "MCP receiver");
    assert.equal(updated.filter_min_priority_rank, 1);
    assert.equal(updated.filter_project_ids, null);
    assert.equal(updated.filter_user_id, null);
    assert.equal(updated.filter_mode, "all");
    const fresh = await f.mcp<Endpoint>("webhooks_rotate_secret", { id: hook.id, overlap_hours: 0 });
    assert.equal((await f.mcp<Endpoint>("webhooks_get_secret", { id: hook.id })).secret, fresh.secret);
    const mcpPing = await f.mcp<Ping>("webhooks_test", { id: hook.id });
    assert.equal(mcpPing.attempt?.response_status, 200);
    assert.equal(f.got("/mcp")[0]?.headers["x-test"], "from-mcp");
    assert.equal((await f.mcp<{ deliveries: Delivery[] }>("webhooks_deliveries", { endpoint_id: hook.id })).deliveries.length, 1);
    assert.equal((await f.mcp<Delivery>("webhooks_delivery", { delivery_id: mcpPing.delivery_id })).status, "succeeded");
    await f.mcp("webhooks_redeliver", { delivery_id: mcpPing.delivery_id });
    await f.mcp("webhooks_delete", { id: hook.id });
    const eventTypes = await f.mcp<{ event_types: string[] }>("webhooks_event_types");
    assert.ok(eventTypes.event_types.includes("mention.created"));
    assert.deepEqual(await f.cli(["webhooks", "event-types"]), eventTypes);

    const cliIssue = await f.cli<Issue>(["issue", "create", "--project", "LA", "--title", "From CLI"]);
    assert.equal((await findMain("issue.created", body => body.subject.id === cliIssue.id)).body.actor.type, "bot");
    const mcpIssue = await f.mcp<Issue>("create_issue", { project: "LA", title: "From MCP" });
    assert.equal((await findMain("issue.created", body => body.subject.id === mcpIssue.id)).body.actor.type, "bot");
  });

  await t.test("concurrent allocators honor global, endpoint and subject lease limits", async () => {
    await f.stop();
    const project = await f.trpc<{ id: string }>("projects.create", f.owner, { name: "Concurrency", key: "CON" });
    const endpoints = await Promise.all(["/lease-a", "/lease-b"].map(path => f.createEndpoint(path, { filter_projects: ["CON"] })));
    for (let i = 0; i < 3; i++)
      await f.call("POST", "/api/v1/issues", { project: "CON", title: "Concurrent " + i + " @anna", priority: "Low" }, 201);
    const claims = (await Promise.all([f.makeWorker().claimDue(), f.makeWorker().claimDue()])).flat();
    assert.equal(claims.length, 4);
    assert.deepEqual(await f.makeWorker().claimDue(), []);
    const { rows } = await f.pool.query<{ endpoint_id: string; subject_id: string }>(
      "SELECT d.endpoint_id, e.subject_id FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE d.locked_until>now() AND e.project_id=$1",
      [project.id],
    );
    for (const endpoint of endpoints) {
      const active = rows.filter(row => row.endpoint_id === endpoint.id);
      assert.equal(active.length, 2);
      assert.equal(new Set(active.map(row => row.subject_id)).size, 2);
      await f.call("DELETE", f.endpointPath(endpoint.id));
    }
    await f.pool.query("UPDATE webhook_deliveries SET locked_until=now()-interval '1 second' WHERE id=ANY($1::text[])", [claims.map(claim => claim.id)]);
    f.start();
  });

  await t.test("retention prunes attempts and expired secrets before deliveries and keeps pending events", async () => {
    const sub = await f.createEndpoint("/retention", { enabled: false });
    await f.call("POST", f.endpointPath(sub.id) + "/rotate-secret", { overlap_hours: 1 });
    const delivered = await f.call<Ping>("POST", f.endpointPath(sub.id) + "/test?wait=true");
    assert.equal(delivered.attempt?.response_status, 200);
    await f.stop();
    const pending = await f.queued(sub.id);
    const now = Date.now();
    const cleanupAt = (days: number) => f.makeWorker().cleanup(new Date(now + days * 86_400_000));
    await cleanupAt(15);
    assert.deepEqual((await f.delivery(delivered.delivery_id)).attempts, []);
    assert.equal((await f.delivery(delivered.delivery_id)).event_id, delivered.event_id);
    const [secrets] = await f.db.select({
      previous: schema.webhookEndpoint.secretPrevious, expires: schema.webhookEndpoint.secretPreviousExpiresAt,
    }).from(schema.webhookEndpoint).where(eq(schema.webhookEndpoint.id, sub.id));
    assert.deepEqual(secrets, { previous: null, expires: null });
    await cleanupAt(31);
    assert.equal((await f.request("GET", f.deliveryPath(delivered.delivery_id))).status, 404);
    assert.equal((await f.delivery(pending.delivery_id)).event_id, pending.event_id);
    assert.equal((await f.db.select().from(schema.webhookEvent).where(eq(schema.webhookEvent.id, delivered.event_id))).length, 0);
    await f.call("DELETE", f.endpointPath(sub.id));
    f.start();
  });

  await t.test("ownership is checked at send time, ping is rate limited, and metrics survive cleanup", async () => {
    const scope = await f.createEndpoint("/scope", { filter_projects: ["LA"], event_types: ["issue.created"] });
    const secondOwnerProject = await f.trpc<{ id: string }>("projects.create", f.owner, { name: "Second", key: "SEC" });
    assert.ok(secondOwnerProject.id);
    await f.stop();
    const restricted = await f.postIssue("Queued before ownership changes");
    const queued = (await f.cursorPage(scope.id)).deliveries[0]!;
    await f.pool.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2", [f.project.id, f.owner.id]);
    f.start();
    await until(async () => {
      const { rows } = await f.pool.query("SELECT status FROM webhook_deliveries WHERE id=$1", [queued.id]);
      return rows[0]?.status === "cancelled";
    }, "Revoked owner delivery was not cancelled");
    assert.equal(f.got("/scope").length, 0);
    assert.equal((await f.request("GET", f.deliveryPath(queued.id))).status, 404);
    assert.ok(!f.got("/main").some(value => value.body.subject.id === restricted.id));

    await f.stop();
    const rate = await f.createEndpoint("/rate", { enabled: false });
    for (let i = 0; i < 10; i++) await f.queued(rate.id);
    assert.equal((await f.request("POST", f.endpointPath(rate.id) + "/test")).status, 429);
    await f.call("DELETE", f.endpointPath(rate.id));
    assert.ok((await f.cursorPage(rate.id)).deliveries.every(delivery => delivery.status === "cancelled"));

    const stats = await f.call<{ counters: { name: string; label: string }[]; histograms: unknown[] }>("GET", webhookBase + "/stats");
    assert.ok(stats.counters.some(counter => counter.name === "webhook_endpoints_disabled_total" && counter.label === "gone_410"));
    assert.ok(stats.histograms.length);
    await f.makeWorker().cleanup(new Date(Date.now() + 31 * 86400000));
    assert.equal((await f.db.select().from(schema.webhookDelivery).where(eq(schema.webhookDelivery.id, queued.id))).length, 0);
    const after = await f.call<typeof stats>("GET", webhookBase + "/stats");
    assert.equal(after.counters.length, stats.counters.length);
    assert.equal(after.histograms.length, stats.histograms.length);
  });
});
