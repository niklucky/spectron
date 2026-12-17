import { webhookTestEmitter } from "./webhook-test-emitter";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { createDatabase, migrateDatabase, schema } from "@spectron/db";
import { createId } from "@spectron/shared";
import { createIssueService, createSentryService, createJiraService, createFileService } from "@spectron/backend";
import { createTrackerService, sealToken } from "../../backend/src/integrations/tracker";
import { encryptToken } from "../../backend/src/integrations/jira";
import { textToAdf, type JiraIssue } from "../../backend/src/integrations/jira-client";
import { YandexTrackerClient, YTApiError, type YTIssue } from "../../backend/src/integrations/yandex-client";

const secret = "sentry-test-secret-at-least-32-characters";
const clientSecret = "c0ffee".repeat(10);

type Call = { url: string; method: string; body: unknown };
async function fixture(t: TestContext) {
  const url = new URL(process.env.TEST_DATABASE_URL || "postgresql://spectron:spectron@127.0.0.1:5442/spectron");
  const admin = createDatabase(url.toString()),
    name = `test_sentry_${randomUUID().replaceAll("-", "")}`;
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  t.after(async () => {
    await pool.end();
    await admin.pool.query(`DROP DATABASE "${name}"`);
    await admin.pool.end();
  });
  await migrateDatabase(db);
  const owner = createId(), member = createId(), projectId = createId();
  for (const id of [owner, member])
    await db.insert(schema.user).values({ id, name: id, email: `${id}@example.test`, emailVerified: true });
  await db.insert(schema.project).values({ id: projectId, name: "Shop", key: "SHOP" });
  await db.insert(schema.projectMember).values([
    { projectId, userId: owner, role: "owner" },
    { projectId, userId: member, role: "member" },
  ]);
  const states = { open: createId(), progress: createId(), done: createId(), cancelled: createId() };
  await db.insert(schema.issueState).values([
    { id: states.open, projectId, name: "Open", trigger: "opened", position: 0, isDefault: true },
    { id: states.progress, projectId, name: "In progress", trigger: "in_progress", position: 1 },
    { id: states.done, projectId, name: "Done", trigger: "finished", position: 2 },
    { id: states.cancelled, projectId, name: "Won't do", trigger: "cancelled", position: 3 },
  ]);
  const bug = createId();
  await db.insert(schema.issueType).values([
    { id: createId(), projectId, name: "Task", position: 0, isDefault: true },
    { id: bug, projectId, name: "Bug", position: 1 },
  ]);
  const calls: Call[] = [];
  /** Sentry's project IDs by slug; a rename changes the key, not the ID. */
  const projectIds: Record<string, string> = { web: "11", api: "12" };
  const replies: Array<number> = [];
  /** Runs while a request is "in flight", before Sentry answers. */
  const during: { hook: ((call: Call) => Promise<void>) | null } = { hook: null };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = String(input);
    const call = { url: target, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    if (during.hook) { const hook = during.hook; during.hook = null; await hook(call); }
    const project = /\/projects\/acme\/([a-z]+)\/$/.exec(target)?.[1];
    if (project) return projectIds[project] ? Response.json({ id: projectIds[project], slug: project }) : new Response("{}", { status: 404 });
    if (target.includes("/organizations/acme/issues/?")) return Response.json([]);
    const status = replies.shift() ?? 200;
    return status === 200 ? Response.json({ status: "ok" }) : new Response("{}", { status });
  }) as typeof fetch;
  const sentry = createSentryService(db, secret, fakeFetch, webhookTestEmitter());
  const issues = createIssueService(db);
  return { db, sentry, issues, owner, member, projectId, states, bug, calls, replies, during, projectIds };
}

function delivery(action: string, issue: Record<string, unknown>, key = clientSecret, requestId: string | null = randomUUID()) {
  const body = JSON.stringify({ action, installation: { uuid: "x" }, data: { issue }, actor: { type: "application" } });
  const headers = new Headers({
    "sentry-hook-resource": "issue",
    "sentry-hook-signature": createHmac("sha256", key).update(body).digest("hex"),
    ...(requestId ? { "request-id": requestId } : {}),
  });
  return [headers, body] as const;
}
const sentryIssue = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  shortId: `WEB-${id}`,
  title: "TypeError: Cannot read properties of undefined (reading 'total')",
  culprit: "app/cart.ts in total",
  level: "error",
  platform: "javascript",
  project: { id: "11", slug: "web", name: "Web" },
  firstSeen: "2026-12-01T10:00:00.000000Z",
  count: "42",
  userCount: 7,
  metadata: { type: "TypeError", value: "Cannot read properties of undefined (reading 'total')" },
  web_url: `https://acme.sentry.io/issues/${id}/`,
  ...extra,
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const settings = (f: Fixture, extra: Record<string, unknown> = {}) => ({ projectId: f.projectId, baseUrl: "https://sentry.io", organization: "acme", projects: [] as string[], ...extra });
async function connect(f: Fixture, projects: string[] = []) {
  const created = await f.sentry.create(f.owner, settings(f, { projects }));
  await f.sentry.save(f.owner, { ...settings(f, { projects }), id: created.id, token: "sntrys_token", clientSecret });
  return (await f.sentry.list(f.owner, f.projectId)).find(c => c.id === created.id)!;
}
const one = async (f: Fixture) => (await f.sentry.list(f.owner, f.projectId))[0]!;
async function linked(f: Awaited<ReturnType<typeof fixture>>, sentryIssueId: string) {
  const [row] = await f.db.select({ link: schema.sentryIssue, issue: schema.issue }).from(schema.sentryIssue)
    .innerJoin(schema.issue, eq(schema.issue.id, schema.sentryIssue.issueId))
    .where(eq(schema.sentryIssue.sentryIssueId, sentryIssueId));
  return row;
}
const integrationId = (path: string | null) => path!.split("/").pop()!;

test("an integration is created first, then connected with a checked token", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.sentry.create(f.member, settings(f)), /not editable/);
  await assert.rejects(f.sentry.create(f.owner, settings(f, { baseUrl: "https://evil.example" })), /sentry\.io/);
  const created = await f.sentry.create(f.owner, settings(f, { projects: ["web"] }));
  assert.equal(created.connected, false);
  assert.equal(created.webhookPath, `/api/integrations/sentry/${created.id}`);
  assert.equal(f.calls.length, 0); // Nothing is sent to Sentry before the token.
  // Webhooks are rejected until the client secret is saved.
  await assert.rejects(f.sentry.webhook(created.id, ...delivery("created", sentryIssue("1"))), /not configured/);
  // Changing settings before connecting doesn't need credentials.
  await f.sentry.save(f.owner, { ...settings(f, { projects: ["web", "api"] }), id: created.id });
  assert.deepEqual((await one(f)).projects, ["api", "web"]);
  assert.equal(f.calls.length, 0);
  const ref = { ...settings(f), id: created.id };
  await assert.rejects(f.sentry.save(f.member, { ...ref, token: "t", clientSecret }), /not editable/);
  await assert.rejects(f.sentry.save(f.owner, { ...ref, token: "t" }), /client secret/);
  await assert.rejects(f.sentry.save(f.owner, { ...ref, token: "t", clientSecret, projects: ["mobile"] }), /no project mobile/);
  await f.sentry.save(f.owner, { ...ref, token: "t", clientSecret, projects: ["web"] });
  const connection = await one(f);
  assert.equal(connection.connected, true);
  assert.deepEqual(connection.projects, ["web"]);
  assert.deepEqual(f.calls.slice(-2).map(c => c.url), ["https://sentry.io/api/0/organizations/acme/issues/?limit=1", "https://sentry.io/api/0/projects/acme/web/"]);
  await assert.rejects(f.sentry.list(f.member, f.projectId), /not editable/);
  // Saving again keeps the stored token and secret.
  await f.sentry.save(f.owner, ref);
  assert.deepEqual((await one(f)).projects, []);
  assert.equal((await one(f)).connected, true);
  await f.sentry.disconnect(f.owner, f.projectId, created.id);
  assert.equal((await one(f)).connected, false);
  await assert.rejects(f.sentry.webhook(created.id, ...delivery("created", sentryIssue("1"))), /not configured/);
});

test("a project can have several integrations; only unused ones can be deleted", async (t) => {
  const f = await fixture(t);
  const web = await connect(f, ["web"]);
  const api = await f.sentry.create(f.owner, settings(f, { organization: "other" }));
  assert.deepEqual((await f.sentry.list(f.owner, f.projectId)).map(c => [c.organization, c.connected]), [["acme", true], ["other", false]]);
  await assert.rejects(f.sentry.save(f.owner, { ...settings(f), id: "missing", token: "t", clientSecret }), /no longer exists/);
  await f.sentry.webhook(web.id, ...delivery("created", sentryIssue("10")));
  await assert.rejects(f.sentry.remove(f.owner, f.projectId, web.id), /Disconnect it instead/);
  await assert.rejects(f.sentry.remove(f.member, f.projectId, api.id), /not editable/);
  await f.sentry.remove(f.owner, f.projectId, api.id);
  assert.deepEqual((await f.sentry.list(f.owner, f.projectId)).map(c => c.id), [web.id]);
});

test("new Sentry issues become Spectron issues once", async (t) => {
  const f = await fixture(t);
  const id = integrationId((await connect(f, ["web"])).webhookPath);
  await assert.rejects(f.sentry.webhook(id, ...delivery("created", sentryIssue("100"), "wrong-secret")), /signature/);
  const [headers, body] = delivery("created", sentryIssue("100"));
  await f.sentry.webhook(id, headers, body);
  await f.sentry.webhook(id, headers, body); // Sentry retried the same delivery.
  await f.sentry.webhook(id, ...delivery("created", sentryIssue("100"))); // A second delivery about it.
  await f.sentry.webhook(id, ...delivery("created", sentryIssue("101", { project: { id: "12", slug: "api" } }))); // Filtered out.
  await f.sentry.webhook(id, ...delivery("resolved", sentryIssue("102"))); // Never seen while open.
  const issues = await f.db.select().from(schema.issue).where(eq(schema.issue.projectId, f.projectId));
  assert.equal(issues.length, 1);
  const issue = issues[0]!;
  const events = await f.db.select().from(schema.webhookEvent);
  assert.deepEqual(events.map(event => [event.type, event.subjectId]), [["issue.created", issue.id]]);
  assert.deepEqual(JSON.parse(events[0]!.payload).actor, { type: "system", id: null });
  assert.equal(issue.title, "TypeError: Cannot read properties of undefined (reading 'total')");
  assert.equal(issue.stateId, f.states.open);
  assert.equal(issue.issueTypeId, f.bug);
  assert.equal(issue.authorId, null);
  assert.match(issue.description, /\[Open WEB-100 in Sentry\]\(https:\/\/acme\.sentry\.io\/issues\/100\/\)/);
  assert.match(issue.description, /\*\*Events:\*\* 42/);
  const [author] = await f.db.select().from(schema.externalIdentity).where(eq(schema.externalIdentity.id, issue.externalAuthorId!));
  assert.equal(author!.displayName, "Sentry");
  const settings = await f.issues.settings(f.owner, f.projectId);
  assert.equal(settings.externalIdentities!.find(i => i.id === author!.id)!.source, "sentry");
  const list = await f.issues.list(f.owner, f.projectId);
  assert.equal(list[0]!.key, "SHOP-1");
  assert.equal((await one(f)).linkedIssues, 1);
});

test("Sentry status changes move the Spectron issue", async (t) => {
  const f = await fixture(t);
  const id = integrationId((await connect(f)).webhookPath);
  await f.sentry.webhook(id, ...delivery("created", sentryIssue("200")));
  await f.sentry.webhook(id, ...delivery("resolved", sentryIssue("200")));
  assert.equal((await linked(f, "200"))!.issue.stateId, f.states.done);
  await f.sentry.webhook(id, ...delivery("unresolved", sentryIssue("200")));
  const reopened = (await linked(f, "200"))!;
  assert.equal(reopened.issue.stateId, f.states.open);
  const comments = await f.db.select().from(schema.issueComment).where(eq(schema.issueComment.issueId, reopened.issue.id));
  assert.equal(comments.length, 1);
  assert.match(JSON.stringify(comments[0]!.body), /happening again/);
  const events = await f.db.select().from(schema.webhookEvent).where(eq(schema.webhookEvent.subjectId, comments[0]!.id));
  assert.deepEqual(events.map(event => event.type), ["comment.created"]);
  assert.deepEqual(JSON.parse(events[0]!.payload).actor, { type: "system", id: null });
  await f.sentry.webhook(id, ...delivery("archived", sentryIssue("200")));
  assert.equal((await linked(f, "200"))!.issue.stateId, f.states.cancelled);
  // Nothing went back to Sentry: these changes came from it.
  await f.sentry.tick();
  assert.equal(f.calls.filter(c => c.method === "PUT").length, 0);
});

test("Spectron status changes reach Sentry without echoing back", async (t) => {
  const f = await fixture(t);
  const id = integrationId((await connect(f)).webhookPath);
  await f.sentry.webhook(id, ...delivery("created", sentryIssue("300")));
  const { issue } = (await linked(f, "300"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.progress });
  assert.equal((await linked(f, "300"))!.link.pendingStatus, null); // Still unresolved in Sentry.
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  assert.equal((await linked(f, "300"))!.link.pendingStatus, "resolved");
  // Sentry reports the old status before our change reaches it: Spectron keeps the local change.
  await f.sentry.webhook(id, ...delivery("unresolved", sentryIssue("300")));
  assert.equal((await linked(f, "300"))!.issue.stateId, f.states.done);
  await f.sentry.tick();
  const put = f.calls.find(c => c.method === "PUT")!;
  assert.equal(put.url, "https://sentry.io/api/0/organizations/acme/issues/300/");
  assert.deepEqual(put.body, { status: "resolved" });
  const after = (await linked(f, "300"))!.link;
  assert.equal(after.pendingStatus, null);
  assert.equal(after.remoteStatus, "resolved");
  // Sentry's webhook for our own change changes nothing.
  await f.sentry.webhook(id, ...delivery("resolved", sentryIssue("300")));
  assert.equal((await linked(f, "300"))!.issue.stateId, f.states.done);
  const history = await f.db.select().from(schema.issueHistory).where(and(eq(schema.issueHistory.issueId, issue.id), eq(schema.issueHistory.action, "updated")));
  assert.equal(history.length, 2);
});

test("failed status updates retry, then show in settings", async (t) => {
  const f = await fixture(t);
  const id = integrationId((await connect(f)).webhookPath);
  await f.sentry.webhook(id, ...delivery("created", sentryIssue("400")));
  const { issue } = (await linked(f, "400"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.cancelled });
  f.replies.push(503);
  await f.sentry.tick();
  let link = (await linked(f, "400"))!.link;
  assert.equal(link.pendingStatus, "ignored");
  assert.equal(link.attempts, 1);
  assert.ok(link.nextAttemptAt! > new Date());
  await f.db.update(schema.sentryIssue).set({ nextAttemptAt: new Date(0) }).where(eq(schema.sentryIssue.sentryIssueId, "400"));
  f.replies.push(403);
  await f.sentry.tick();
  link = (await linked(f, "400"))!.link;
  assert.equal(link.nextAttemptAt, null);
  const failed = (await one(f)).failed;
  assert.deepEqual(failed.map(x => x.key), ["SHOP-1"]);
  assert.match(failed[0]!.error, /permission/);
  // Moving the issue again queues a fresh attempt.
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  await f.sentry.tick();
  assert.equal((await linked(f, "400"))!.link.remoteStatus, "resolved");
  assert.deepEqual((await one(f)).failed, []);
});

test("a change made while another is being sent still reaches Sentry", async (t) => {
  const f = await fixture(t);
  const id = (await connect(f)).id;
  await f.sentry.webhook(id, ...delivery("created", sentryIssue("500")));
  const { issue } = (await linked(f, "500"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  f.during.hook = async () => {
    // While "resolved" is on its way: the user reopens, and Sentry reports its old status.
    await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.open });
    await f.sentry.webhook(id, ...delivery("unresolved", sentryIssue("500")));
    assert.equal((await linked(f, "500"))!.link.pendingStatus, "unresolved");
  };
  await f.sentry.tick();
  assert.deepEqual(f.calls.filter(c => c.method === "PUT").map(c => (c.body as { status: string }).status), ["resolved", "unresolved"]);
  const after = (await linked(f, "500"))!;
  assert.equal(after.link.pendingStatus, null);
  assert.equal(after.link.remoteStatus, "unresolved");
  assert.equal(after.link.lockedUntil, null);
  assert.equal(after.issue.stateId, f.states.open);
});

test("webhooks follow the issue's status, and archiving a resolved issue cancels it", async (t) => {
  const f = await fixture(t);
  const id = (await connect(f)).id;
  await f.sentry.webhook(id, ...delivery("created", sentryIssue("600")));
  // A late retry of "resolved", rebuilt after the issue was reopened.
  await f.sentry.webhook(id, ...delivery("resolved", sentryIssue("600", { status: "unresolved" })));
  assert.equal((await linked(f, "600"))!.issue.stateId, f.states.open);
  await f.sentry.webhook(id, ...delivery("resolved", sentryIssue("600", { status: "resolved" })));
  assert.equal((await linked(f, "600"))!.issue.stateId, f.states.done);
  await f.sentry.webhook(id, ...delivery("archived", sentryIssue("600", { status: "ignored" })));
  assert.equal((await linked(f, "600"))!.issue.stateId, f.states.cancelled);
});

test("saving guards against stale credentials, moved organizations and overlaps", async (t) => {
  const f = await fixture(t);
  const web = await connect(f, ["web"]);
  await f.sentry.webhook(web.id, ...delivery("created", sentryIssue("700")));
  const ref = { ...settings(f, { projects: ["web"] }), id: web.id };
  await assert.rejects(f.sentry.save(f.owner, { ...ref, organization: "other", token: "t", clientSecret }), /organization and region stay/);
  // Another owner disconnects while this save waits for Sentry.
  f.during.hook = () => f.sentry.disconnect(f.owner, f.projectId, web.id);
  await assert.rejects(f.sentry.save(f.owner, ref), /changed this Sentry integration meanwhile/);
  assert.equal((await one(f)).connected, false);
  // Overlapping Sentry projects in the same organization are refused.
  await assert.rejects(f.sentry.create(f.owner, settings(f)), /already receives web from acme/);
  await assert.rejects(f.sentry.create(f.owner, settings(f, { projects: ["web", "api"] })), /already receives web/);
  await f.sentry.create(f.owner, settings(f, { projects: ["api"] }));
  await f.sentry.create(f.owner, settings(f, { organization: "other" }));
});

test("reconnecting retries changes that gave up, and pending ones are counted", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  await f.sentry.webhook(c.id, ...delivery("created", sentryIssue("800")));
  const { issue } = (await linked(f, "800"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  assert.equal((await one(f)).pending, 1);
  f.replies.push(401);
  await f.sentry.tick();
  assert.equal((await one(f)).failed.length, 1);
  assert.equal((await one(f)).pending, 0);
  await f.sentry.save(f.owner, { ...settings(f), id: c.id, token: "new", clientSecret });
  await f.sentry.tick();
  const after = (await linked(f, "800"))!.link;
  assert.equal(after.remoteStatus, "resolved");
  assert.equal(after.pendingStatus, null);
  assert.deepEqual((await one(f)).failed, []);
});

test("Sentry is never an assignee, odd signatures are rejected, archived projects wait", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  await f.sentry.webhook(c.id, ...delivery("created", sentryIssue("900")));
  const { issue } = (await linked(f, "900"))!;
  await assert.rejects(f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, assigneeId: issue.externalAuthorId! }), /Assignee must belong/);
  // 64 characters, more bytes: a mismatch, not a crash.
  const [headers, body] = delivery("created", sentryIssue("901"));
  headers.set("sentry-hook-signature", "é".repeat(32) + "0".repeat(32));
  await assert.rejects(f.sentry.webhook(c.id, headers, body), /signature/);
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  await f.db.update(schema.project).set({ state: "archived" }).where(eq(schema.project.id, f.projectId));
  await f.sentry.tick();
  assert.equal(f.calls.filter(call => call.method === "PUT").length, 0);
  await f.db.update(schema.project).set({ state: "active" }).where(eq(schema.project.id, f.projectId));
  await f.sentry.tick();
  assert.equal(f.calls.filter(call => call.method === "PUT").length, 1);
});

test("a new organization or region needs a new client secret", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  await assert.rejects(f.sentry.save(f.owner, { ...settings(f, { organization: "other" }), id: c.id, token: "t" }), /client secret/);
});

test("a worker that outlived its lease changes nothing", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  await f.sentry.webhook(c.id, ...delivery("created", sentryIssue("1000")));
  const { issue } = (await linked(f, "1000"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  const other = new Date(Date.now() + 120_000);
  // Another worker took the row over while this one was stuck.
  f.during.hook = async () => { await f.db.update(schema.sentryIssue).set({ lockedUntil: other }).where(eq(schema.sentryIssue.sentryIssueId, "1000")); };
  await f.sentry.tick();
  const link = (await linked(f, "1000"))!.link;
  assert.equal(link.lockedUntil?.getTime(), other.getTime());
  assert.equal(link.pendingStatus, "resolved");
});

test("credentials replaced during a send, and edits while disconnected, are what reach Sentry", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  await f.sentry.webhook(c.id, ...delivery("created", sentryIssue("1100")));
  const { issue } = (await linked(f, "1100"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  // The old token is revoked; a new one is saved while the send with the old one is on its way.
  f.replies.push(401);
  f.during.hook = () => f.sentry.save(f.owner, { ...settings(f), id: c.id, token: "new", clientSecret });
  await f.sentry.tick();
  assert.equal((await linked(f, "1100"))!.link.remoteStatus, "resolved");
  // Gives up on a revoked token, then the integration is disconnected and the issue reopened here.
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.progress });
  f.replies.push(401);
  await f.sentry.tick();
  assert.equal((await one(f)).failed.length, 1);
  await f.sentry.disconnect(f.owner, f.projectId, c.id);
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.cancelled });
  await f.sentry.tick();
  const puts = () => f.calls.filter(call => call.method === "PUT").map(call => (call.body as { status: string }).status);
  assert.deepEqual(puts(), ["resolved", "resolved", "unresolved"]);
  await f.sentry.save(f.owner, { ...settings(f), id: c.id, token: "newer", clientSecret });
  await f.sentry.tick();
  assert.deepEqual(puts().at(-1), "ignored");
  assert.equal((await linked(f, "1100"))!.link.pendingStatus, null);
});

test("moving a Sentry project between integrations keeps its issues, and late creations still import", async (t) => {
  const f = await fixture(t);
  const a = await connect(f, ["web"]);
  await f.sentry.webhook(a.id, ...delivery("created", sentryIssue("1200")));
  await f.sentry.save(f.owner, { ...settings(f, { projects: ["api"] }), id: a.id });
  const b = await connect(f, ["web"]);
  await f.sentry.webhook(b.id, ...delivery("resolved", sentryIssue("1200", { status: "resolved" })));
  const moved = (await linked(f, "1200"))!;
  assert.equal(moved.link.integrationId, b.id);
  assert.equal(moved.issue.stateId, f.states.done);
  assert.equal((await f.db.select().from(schema.issue).where(eq(schema.issue.projectId, f.projectId))).length, 1);
  // A has no links now, but its "Sentry" still wrote that issue.
  await assert.rejects(f.sentry.remove(f.owner, f.projectId, a.id), /Disconnect it instead/);
  // "created" delivered after the issue was already resolved in Sentry.
  await f.sentry.webhook(b.id, ...delivery("created", sentryIssue("1201", { status: "resolved" })));
  const late = (await linked(f, "1201"))!;
  assert.equal(late.issue.stateId, f.states.done);
  assert.equal(late.link.remoteStatus, "resolved");
});

test("moving an issue within the same Sentry status retries a change that gave up", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  await f.sentry.webhook(c.id, ...delivery("created", sentryIssue("1300")));
  const { issue } = (await linked(f, "1300"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.progress });
  f.replies.push(403);
  await f.sentry.tick();
  assert.equal((await linked(f, "1300"))!.link.nextAttemptAt, null);
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.open });
  await f.sentry.tick();
  const link = (await linked(f, "1300"))!.link;
  assert.equal(link.pendingStatus, null);
  assert.equal(link.remoteStatus, "unresolved");
});

test("an integration that takes over a Sentry project takes over its quiet issues", async (t) => {
  const f = await fixture(t);
  const a = await connect(f, ["web"]);
  await f.sentry.webhook(a.id, ...delivery("created", sentryIssue("1400")));
  await f.sentry.disconnect(f.owner, f.projectId, a.id);
  await f.sentry.save(f.owner, { ...settings(f, { projects: ["api"] }), id: a.id });
  // Created but not connected yet: the issue stays where it is.
  const b = await f.sentry.create(f.owner, settings(f, { projects: ["web"] }));
  assert.equal((await linked(f, "1400"))!.link.integrationId, a.id);
  assert.equal((await f.sentry.list(f.owner, f.projectId)).find(c => c.id === b.id)!.linkedIssues, 0);
  await f.sentry.save(f.owner, { ...settings(f, { projects: ["web"] }), id: b.id, token: "t", clientSecret });
  assert.equal((await linked(f, "1400"))!.link.integrationId, b.id);
  const { issue } = (await linked(f, "1400"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  await f.sentry.tick();
  assert.equal((await linked(f, "1400"))!.link.remoteStatus, "resolved");
});

test("a renamed Sentry project still hands its issues over, by ID", async (t) => {
  const f = await fixture(t);
  const a = await connect(f, ["web"]);
  await f.sentry.webhook(a.id, ...delivery("created", sentryIssue("1500")));
  // Renamed in Sentry: same ID, new slug. Webhooks still match A's filter.
  f.projectIds.frontend = "11";
  delete f.projectIds.web;
  await f.sentry.webhook(a.id, ...delivery("resolved", sentryIssue("1500", { status: "resolved", project: { id: "11", slug: "frontend" } })));
  assert.equal((await linked(f, "1500"))!.issue.stateId, f.states.done);
  await f.sentry.disconnect(f.owner, f.projectId, a.id);
  await f.sentry.save(f.owner, { ...settings(f, { projects: ["api"] }), id: a.id });
  const b = await connect(f, ["frontend"]);
  assert.equal((await linked(f, "1500"))!.link.integrationId, b.id);
  // A third one for the same project under its old ID: caught by ID, named as a rename.
  const c = await f.sentry.create(f.owner, settings(f, { projects: ["mobile"] }));
  f.projectIds.mobile = "11";
  await assert.rejects(f.sentry.save(f.owner, { ...settings(f, { projects: ["mobile"] }), id: c.id, token: "t", clientSecret }), /\(frontend\) already receives one of these projects .* former name/);
});

test("a retried creation doesn't reopen an issue resolved since", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  const created = delivery("created", sentryIssue("1600", { status: "unresolved" }));
  await f.sentry.webhook(c.id, ...created);
  await f.sentry.webhook(c.id, ...delivery("resolved", sentryIssue("1600", { status: "resolved" })));
  // Sentry timed out on the first delivery and retries it with a new Request-ID.
  await f.sentry.webhook(c.id, ...delivery("created", sentryIssue("1600", { status: "unresolved" })));
  const { issue } = (await linked(f, "1600"))!;
  assert.equal(issue.stateId, f.states.done);
  assert.equal((await f.db.select().from(schema.issueComment).where(eq(schema.issueComment.issueId, issue.id))).length, 0);
});

const puts = (f: Fixture) => f.calls.filter(c => c.method === "PUT").map(c => (c.body as { status: string }).status);

test("a Sentry issue closed or cancelled in Yandex Tracker is closed in Sentry, and nothing echoes", async (t) => {
  const f = await fixture(t);
  const id = integrationId((await connect(f)).webhookPath);
  // A second finished state that Tracker's "released" maps to.
  const released = createId();
  await f.db.insert(schema.issueState).values({ id: released, projectId: f.projectId, name: "Released", trigger: "finished", position: 4 });
  const secret = Buffer.alloc(32, 5).toString("base64");
  await f.db.insert(schema.projectIntegration).values({
    projectId: f.projectId, token: sealToken("token", secret), organizationId: "org", organizationType: "cloud", queue: "TEAM",
    mappings: { statuses: { open: f.states.open, closed: f.states.done, released, cancelled: f.states.cancelled }, priorities: {}, fields: {}, users: {} },
  });
  let version = 0;
  const stamp = () => `2026-01-01T10:${String(Math.floor(++version / 60)).padStart(2, "0")}:${String(version % 60).padStart(2, "0")}.000+0300`;
  const remote = new Map<string, YTIssue>();
  const status = (key: string) => ({ id: key, key, display: key });
  class Fake extends YandexTrackerClient {
    override async getIssue(key: string) {
      const found = [...remote.values()].find(r => r.key === key || r.id === key);
      if (!found) throw new YTApiError(404, "Not found", `/issues/${key}`);
      return { ...found };
    }
    override async findByUnique(unique: string) { return [...remote.values()].find(r => r.unique === unique); }
    override async createIssue(input: Parameters<YandexTrackerClient["createIssue"]>[0]) {
      const created = { id: "r1", key: "TEAM-1", version: 1, summary: input.summary, unique: input.unique, queue: { key: "TEAM" },
        status: status("open"), createdAt: stamp(), updatedAt: stamp() } as unknown as YTIssue;
      remote.set(created.key, created);
      return { ...created };
    }
    override async updateIssue(key: string) {
      const found = remote.get(key)!;
      found.updatedAt = stamp();
      return { ...found };
    }
    override async getTransitions() { return ["open", "closed", "cancelled"].map(key => ({ id: `to-${key}`, to: status(key) })) as never; }
    override async executeTransition(key: string, transitionId: string) {
      Object.assign(remote.get(key)!, { status: status(transitionId.slice(3)), updatedAt: stamp() });
    }
    override async getComments() { return []; }
    // Sentry's "happening again" comment goes to Tracker too.
    override async createComment(_key: string, text: string) { return { id: "c1", text, createdAt: stamp(), updatedAt: stamp() } as never; }
    override async getWorklogs() { return []; }
    override async getAttachments() { return []; }
  }
  const tracker = createTrackerService(f.db, secret, () => new Fake("unused"), undefined, webhookTestEmitter());
  const inTracker = (key: string) => Object.assign(remote.get("TEAM-1")!, { status: status(key), updatedAt: stamp() });

  await f.sentry.webhook(id, ...delivery("created", sentryIssue("1600")));
  const { issue } = (await linked(f, "1600"))!;
  await tracker.syncIssue(f.owner, f.projectId, issue.id); // Exported to Tracker.
  assert.equal(remote.get("TEAM-1")!.status!.key, "open");

  // Closed in Tracker: the sync moves it to Done, and Sentry hears about it.
  inTracker("closed");
  await tracker.syncIssue(f.owner, f.projectId, issue.id);
  assert.equal((await linked(f, "1600"))!.issue.stateId, f.states.done);
  assert.equal((await linked(f, "1600"))!.link.pendingStatus, "resolved");
  await f.sentry.tick();
  assert.deepEqual(puts(f), ["resolved"]);
  // Sentry's webhook for that change moves nothing, so nothing goes back to Tracker.
  await f.sentry.webhook(id, ...delivery("resolved", sentryIssue("1600", { status: "resolved" })));
  assert.equal((await linked(f, "1600"))!.issue.stateId, f.states.done);
  assert.equal((await tracker.syncIssue(f.owner, f.projectId, issue.id)).conflict, false);

  // Cancelled in Tracker: ignored in Sentry.
  inTracker("cancelled");
  await tracker.syncIssue(f.owner, f.projectId, issue.id);
  assert.equal((await linked(f, "1600"))!.issue.stateId, f.states.cancelled);
  await f.sentry.tick();
  assert.deepEqual(puts(f), ["resolved", "ignored"]);

  // Reopened in Sentry: Spectron follows, and Tracker gets it on the next sync.
  await f.sentry.webhook(id, ...delivery("unresolved", sentryIssue("1600", { status: "unresolved" })));
  assert.equal((await linked(f, "1600"))!.issue.stateId, f.states.open);
  await tracker.syncIssue(f.owner, f.projectId, issue.id);
  assert.equal(remote.get("TEAM-1")!.status!.key, "open");
  // Resolved in Sentry: Done in Spectron, closed in Tracker, then Tracker's workflow
  // moves it on to Released. The import changes the state but Sentry already agrees.
  await f.sentry.webhook(id, ...delivery("resolved", sentryIssue("1600", { status: "resolved" })));
  assert.equal((await linked(f, "1600"))!.issue.stateId, f.states.done);
  await tracker.syncIssue(f.owner, f.projectId, issue.id);
  assert.equal(remote.get("TEAM-1")!.status!.key, "closed");
  inTracker("released");
  await tracker.syncIssue(f.owner, f.projectId, issue.id);
  assert.equal((await linked(f, "1600"))!.issue.stateId, released);
  assert.equal((await linked(f, "1600"))!.link.pendingStatus, null);
  await f.sentry.tick();
  assert.deepEqual(puts(f), ["resolved", "ignored"], "Nothing Sentry sent comes back to it");

  // Without a Cancelled state, an archive in Sentry can only show as Finished here.
  // Tracker moving the issue between Finished states must not turn it into resolved.
  await f.db.update(schema.issueState).set({ deletedAt: new Date() }).where(eq(schema.issueState.id, f.states.cancelled));
  await f.db.update(schema.projectIntegration).set({ mappings: { statuses: { open: f.states.open, closed: f.states.done, released }, priorities: {}, fields: {}, users: {} } })
    .where(eq(schema.projectIntegration.projectId, f.projectId));
  await f.sentry.webhook(id, ...delivery("archived", sentryIssue("1600", { status: "ignored" })));
  assert.equal((await linked(f, "1600"))!.link.remoteStatus, "ignored");
  inTracker("closed");
  await tracker.syncIssue(f.owner, f.projectId, issue.id);
  assert.equal((await linked(f, "1600"))!.issue.stateId, f.states.done);
  assert.equal((await linked(f, "1600"))!.link.pendingStatus, null);
  await f.sentry.tick();
  assert.deepEqual(puts(f), ["resolved", "ignored"], "The archive stays");
});

test("a Sentry issue closed in Jira is resolved in Sentry", async (t) => {
  const f = await fixture(t);
  const id = integrationId((await connect(f)).webhookPath);
  const root = await mkdtemp(join(tmpdir(), "spectron-sentry-jira-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const secret = "test-integration-secret-at-least-32-characters";
  const released = createId();
  await f.db.insert(schema.issueState).values({ id: released, projectId: f.projectId, name: "Released", trigger: "finished", position: 4 });
  const [jiraConnection] = await f.db.insert(schema.jiraIntegration).values({
    projectId: f.projectId, baseUrl: "https://team.atlassian.net", projectKey: "TEAM", email: "jira@example.test",
    encryptedToken: encryptToken("token", secret), issueTypeId: "10001",
    mappings: { statuses: { "1": f.states.open, "3": f.states.done, "4": f.states.cancelled, "5": released }, priorities: {}, fields: {}, users: {} },
  }).returning();
  await f.sentry.webhook(id, ...delivery("created", sentryIssue("1700")));
  const { issue } = (await linked(f, "1700"))!;
  const remote: JiraIssue = {
    id: "100", key: "TEAM-1",
    fields: { project: { key: "TEAM" }, summary: issue.title, description: textToAdf(issue.description), status: { id: "1", name: "Open" }, created: "2026-12-01T10:00:00Z" },
  };
  await f.db.insert(schema.integrationRecord).values({ integrationId: jiraConnection!.id, kind: "issue", localId: issue.id, externalId: remote.id });
  await f.db.update(schema.issue).set({ externalId: remote.id, externalKey: remote.key }).where(eq(schema.issue.id, issue.id));
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/rest/api/3/issue/100") return Response.json(remote);
    throw new Error(`Unexpected Jira request ${path}`);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = fetchBefore; });
  const jira = createJiraService(f.db, createFileService(f.db, { root }), secret, webhookTestEmitter());
  const reimport = async () => {
    const row = (await linked(f, "1700"))!.issue;
    await jira.reimportIssue(f.owner, f.projectId, row.id, row.updatedAt.toISOString());
    return (await linked(f, "1700"))!;
  };

  remote.fields.status = { id: "3", name: "Done" };
  assert.equal((await reimport()).issue.stateId, f.states.done);
  await f.sentry.tick();
  assert.deepEqual(puts(f), ["resolved"]);
  remote.fields.status = { id: "4", name: "Won't do" };
  assert.equal((await reimport()).issue.stateId, f.states.cancelled);
  await f.sentry.tick();
  assert.deepEqual(puts(f), ["resolved", "ignored"]);
  // A status change made here that Sentry refused stays given up: re-importing the
  // same status, or another state with the same Sentry status, doesn't try again.
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  f.replies.push(403);
  await f.sentry.tick();
  assert.deepEqual(puts(f), ["resolved", "ignored", "resolved"]);
  assert.equal((await linked(f, "1700"))!.link.nextAttemptAt, null);
  remote.fields.status = { id: "3", name: "Done" };
  assert.equal((await reimport()).link.nextAttemptAt, null);
  remote.fields.status = { id: "5", name: "Released" };
  const after = await reimport();
  assert.equal(after.issue.stateId, released);
  assert.equal(after.link.nextAttemptAt, null);
  assert.equal(after.link.pendingStatus, "resolved");
  await f.sentry.tick();
  assert.deepEqual(puts(f), ["resolved", "ignored", "resolved"]);
  // A status still queued that the issue no longer has is replaced, even by a move
  // within one Sentry status. Here an import from before this change moved it from
  // Cancelled to Done without queueing anything.
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.cancelled });
  assert.equal((await linked(f, "1700"))!.link.pendingStatus, "ignored");
  await f.db.update(schema.issue).set({ stateId: f.states.done }).where(eq(schema.issue.id, issue.id));
  remote.fields.status = { id: "5", name: "Released" };
  assert.equal((await reimport()).link.pendingStatus, "resolved");
  await f.sentry.tick();
  assert.deepEqual(puts(f), ["resolved", "ignored", "resolved", "resolved"]);
});
