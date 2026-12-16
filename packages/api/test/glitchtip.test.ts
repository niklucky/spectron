import { webhookTestEmitter } from "./webhook-test-emitter";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createDatabase, migrateDatabase, schema } from "@spectron/db";
import { createId } from "@spectron/shared";
import { createAuth, createIssueService, createPublicFetch, createSentryService, responseFrom } from "@spectron/backend";
import { createAPI } from "../src/index";

const secret = "glitchtip-test-secret-at-least-32-characters";
const base = "https://glitchtip.example.com";

type Call = { url: string; method: string; body: unknown };
type Remote = { status: "unresolved" | "resolved" | "ignored"; project: string; title?: string };

async function fixture(t: TestContext) {
  const url = new URL(process.env.TEST_DATABASE_URL || "postgresql://spectron:spectron@127.0.0.1:5442/spectron");
  const admin = createDatabase(url.toString()),
    name = `test_glitchtip_${randomUUID().replaceAll("-", "")}`;
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  t.after(async () => {
    await pool.end();
    await admin.pool.query(`DROP DATABASE "${name}"`);
    await admin.pool.end();
  });
  await migrateDatabase(db);
  const owner = createId(), projectId = createId();
  await db.insert(schema.user).values({ id: owner, name: owner, email: `${owner}@example.test`, emailVerified: true });
  await db.insert(schema.project).values({ id: projectId, name: "CSKA", key: "CSKA" });
  await db.insert(schema.projectMember).values({ projectId, userId: owner, role: "owner" });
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
  const projectIds: Record<string, string> = { backend: "1", admin: "2", psb: "3" };
  /** The GlitchTip server's issues, by ID. */
  const remote = new Map<string, Remote>();
  /** Status codes the next issue reads or writes answer with, before the fake's own answer. */
  const replies: number[] = [];
  /** Runs while a request to GlitchTip is in flight, before it answers. */
  const during: { hook: ((call: Call) => Promise<unknown>) | null } = { hook: null };
  const issueJson = (id: string, r: Remote) => ({
    id,
    shortId: `${r.project.toUpperCase()}-${id}`,
    title: r.title ?? "ZeroDivisionError: division by zero",
    culprit: "tickets/views.py in checkout",
    level: "error",
    platform: "python",
    status: r.status,
    project: { id: projectIds[r.project], slug: r.project, name: r.project },
    firstSeen: "2026-12-10T08:00:00.000000Z",
    count: "3",
    userCount: 1,
    metadata: { type: "ZeroDivisionError", value: "division by zero" },
    // GlitchTip's permalink uses the project slug where the organization belongs.
    permalink: `http://localhost:8000/${r.project}/issues/${id}`,
  });
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const call = { url: target.toString(), method, body };
    calls.push(call);
    if (during.hook) { const hook = during.hook; during.hook = null; await hook(call); }
    const path = target.pathname;
    const project = /^\/api\/0\/projects\/tickets\/([a-z]+)\/$/.exec(path)?.[1];
    if (project) return projectIds[project] ? Response.json({ id: projectIds[project], slug: project }) : new Response("{}", { status: 404 });
    if (path === "/api/0/organizations/tickets/issues/") {
      if (target.searchParams.get("limit") === "1") return Response.json([]);
      const status = replies.shift();
      if (status) return new Response("{}", { status });
      return Response.json(target.searchParams.getAll("id").filter(id => remote.has(id)).map(id => issueJson(id, remote.get(id)!)));
    }
    const id = /^\/api\/0\/organizations\/tickets\/issues\/(\d+)\/$/.exec(path)?.[1];
    if (id) {
      const status = replies.shift();
      if (status) return new Response("{}", { status });
      const r = remote.get(id);
      if (!r) return new Response("{}", { status: 404 });
      if (method === "PUT") r.status = body.status;
      return Response.json(issueJson(id, r));
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const sentry = createSentryService(db, secret, fakeFetch, webhookTestEmitter());
  const issues = createIssueService(db);
  return { db, sentry, issues, owner, projectId, states, bug, calls, remote, replies, projectIds, during };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const settings = (f: Fixture, extra: Record<string, unknown> = {}) =>
  ({ projectId: f.projectId, kind: "glitchtip" as const, baseUrl: base, organization: "tickets", projects: [] as string[], ...extra });
async function connect(f: Fixture, projects: string[] = []) {
  const created = await f.sentry.create(f.owner, settings(f, { projects }));
  await f.sentry.save(f.owner, { ...settings(f, { projects }), id: created.id, token: "glitchtip-token" });
  return (await f.sentry.list(f.owner, f.projectId)).find(c => c.id === created.id)!;
}
const one = async (f: Fixture) => (await f.sentry.list(f.owner, f.projectId))[0]!;
/** The integration ID and secret from a webhook path. */
const hook = (path: string | null) => { const [id, key] = path!.split("/").slice(-2); return [id!, key!] as const; };
/** A GlitchTip "General webhook" alert, as GlitchTip 7 sends it. */
const alert = (...ids: string[]) => JSON.stringify({
  text: ids.length > 1 ? `GlitchTip Alert (${ids.length} issues)` : "GlitchTip Alert",
  attachments: ids.map(id => ({
    title: "ZeroDivisionError: division by zero",
    title_link: `http://localhost:8000/tickets/issues/${id}`,
    text: "tickets/views.py in checkout",
    color: "#e52b50",
    mrkdown_in: ["text"],
    fields: [{ title: "Project", value: "Backend", short: true }, { title: "Environment", value: "production", short: true }],
  })),
});
async function linked(f: Fixture, sentryIssueId: string) {
  const [row] = await f.db.select({ link: schema.sentryIssue, issue: schema.issue }).from(schema.sentryIssue)
    .innerJoin(schema.issue, eq(schema.issue.id, schema.sentryIssue.issueId))
    .where(eq(schema.sentryIssue.sentryIssueId, sentryIssueId));
  return row;
}
const projectIssues = (f: Fixture) => f.db.select().from(schema.issue).where(eq(schema.issue.projectId, f.projectId));
const imports = (f: Fixture) => f.db.select().from(schema.sentryImport);
/** Makes every GlitchTip integration due for a status check. */
const due = (f: Fixture) => f.db.update(schema.sentryIntegration).set({ nextCheckAt: null });

test("each kind takes its own addresses", async (t) => {
  const f = await fixture(t);
  for (const bad of ["http://glitchtip.example.com", "https://glitchtip.example.com/glitchtip", "https://user:pw@glitchtip.example.com", "https://sentry.io", "https://de.sentry.io", "not a url"])
    await assert.rejects(f.sentry.create(f.owner, settings(f, { baseUrl: bad })), /GlitchTip address|Sentry integration instead/, bad);
  // A Sentry integration still only takes sentry.io.
  await assert.rejects(f.sentry.create(f.owner, settings(f, { kind: "sentry" })), /sentry\.io/);
  const created = await f.sentry.create(f.owner, settings(f, { baseUrl: "https://GlitchTip.example.com:8443/" }));
  assert.equal(created.kind, "glitchtip");
  assert.equal(created.baseUrl, "https://glitchtip.example.com:8443");
  // The same organization slug on Sentry is another organization.
  const sentry = await f.sentry.create(f.owner, settings(f, { kind: "sentry", baseUrl: "https://sentry.io" }));
  assert.equal(sentry.kind, "sentry");
  // And so is one on another GlitchTip server; on the same one, they overlap.
  await f.sentry.create(f.owner, settings(f, { baseUrl: "https://other.example.com" }));
  await assert.rejects(f.sentry.create(f.owner, settings(f, { baseUrl: "https://glitchtip.example.com:8443" })), /Another GlitchTip integration here already receives every project from tickets/);
});

test("a GlitchTip integration connects with a token alone and gets a secret webhook URL", async (t) => {
  const f = await fixture(t);
  const created = await f.sentry.create(f.owner, settings(f, { projects: ["backend"] }));
  assert.equal(created.connected, false);
  assert.equal(created.webhookPath, null);
  // There is no client secret to give: without a token, only the settings change.
  await f.sentry.save(f.owner, { ...settings(f, { projects: ["backend"] }), id: created.id, clientSecret: "x" });
  assert.equal((await one(f)).connected, false);
  await assert.rejects(f.sentry.save(f.owner, { ...settings(f, { projects: ["mobile"] }), id: created.id, token: "t" }), /GlitchTip has no project mobile/);
  await f.sentry.save(f.owner, { ...settings(f, { projects: ["backend"] }), id: created.id, token: "t" });
  assert.deepEqual(f.calls.slice(-2).map(c => c.url), [`${base}/api/0/organizations/tickets/issues/?limit=1`, `${base}/api/0/projects/tickets/backend/`]);
  const connection = await one(f);
  assert.equal(connection.connected, true);
  assert.match(connection.webhookPath!, new RegExp(`^/api/integrations/glitchtip/${created.id}/[A-Za-z0-9_-]{32}$`));
  // A new token, or other settings, keep the URL that GlitchTip alerts already use.
  await f.sentry.save(f.owner, { ...settings(f, { projects: ["backend", "admin"] }), id: created.id, token: "new-token" });
  assert.equal((await one(f)).webhookPath, connection.webhookPath);
  // Disconnecting retires it; reconnecting makes another.
  await f.sentry.disconnect(f.owner, f.projectId, created.id);
  assert.equal((await one(f)).webhookPath, null);
  await assert.rejects(f.sentry.glitchtipWebhook(...hook(connection.webhookPath), alert("1")), /not configured/);
  await f.sentry.save(f.owner, { ...settings(f), id: created.id, token: "t" });
  const again = (await one(f)).webhookPath!;
  assert.notEqual(again, connection.webhookPath);
  await assert.rejects(f.sentry.glitchtipWebhook(...hook(connection.webhookPath), alert("1")), /Invalid webhook secret/);
});

test("an alert imports the issues it names, once", async (t) => {
  const f = await fixture(t);
  const c = await connect(f, ["backend", "admin"]);
  f.remote.set("101", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("101"));
  // The request only queues it; nothing is read from GlitchTip yet.
  assert.equal(f.calls.filter(call => call.url.includes("/issues/101/")).length, 0);
  assert.equal((await one(f)).lastDeliveryAt !== null, true);
  await f.sentry.tick();
  const [issue] = await projectIssues(f);
  assert.ok(issue);
  assert.equal(issue.title, "ZeroDivisionError: division by zero");
  assert.equal(issue.stateId, f.states.open);
  assert.equal(issue.issueTypeId, f.bug);
  assert.match(issue.description, /\[Open BACKEND-101 in GlitchTip\]\(https:\/\/glitchtip\.example\.com\/tickets\/issues\/101\)/);
  assert.match(issue.description, /\*\*Where:\*\* `tickets\/views\.py in checkout`/);
  const [author] = await f.db.select().from(schema.externalIdentity).where(eq(schema.externalIdentity.id, issue.externalAuthorId!));
  assert.equal(author!.displayName, "GlitchTip");
  assert.deepEqual(await imports(f), []);
  // Delivered again, or named by another alert: still one issue.
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("101"));
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("101", "101"));
  await f.sentry.tick();
  assert.equal((await projectIssues(f)).length, 1);
  assert.equal((await one(f)).linkedIssues, 1);
});

test("an alert about several issues imports the ones this integration receives", async (t) => {
  const f = await fixture(t);
  const c = await connect(f, ["backend"]);
  f.remote.set("201", { status: "unresolved", project: "backend", title: "First" });
  f.remote.set("202", { status: "unresolved", project: "backend", title: "Second" });
  f.remote.set("203", { status: "unresolved", project: "psb", title: "Not this project" });
  f.remote.set("204", { status: "resolved", project: "backend", title: "Resolved already" });
  const body = JSON.parse(alert("201", "202", "203", "204", "205")) as { attachments: unknown[] };
  body.attachments.push(
    // Another organization, and links that name no issue.
    { title: "Other org", title_link: `${base}/other/issues/206` },
    { title: "Uptime", title_link: "", text: "down" },
    { title: "Odd", title_link: `${base}/tickets/issues/abc` },
    { title: "Odd", title_link: "javascript:alert(1)//tickets/issues/207" },
    "not an attachment",
  );
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), JSON.stringify(body));
  assert.deepEqual((await imports(f)).map(i => i.sentryIssueId).sort(), ["201", "202", "203", "204", "205"]);
  await f.sentry.tick();
  // 203 is in a project this integration doesn't receive; 204 was resolved; 205 doesn't exist.
  assert.deepEqual((await projectIssues(f)).map(i => i.title).sort(), ["First", "Second"]);
  assert.deepEqual(await imports(f), []);
  assert.equal(f.calls.filter(call => call.url.includes("/206/") || call.url.includes("/207/")).length, 0);
});

test("wrong secrets, wrong routes and odd bodies are refused", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  const [id, key] = hook(c.webhookPath);
  await assert.rejects(f.sentry.glitchtipWebhook(id, `${key}x`, alert("1")), /Invalid webhook secret/);
  await assert.rejects(f.sentry.glitchtipWebhook(id, key.slice(0, -1), alert("1")), /Invalid webhook secret/);
  await assert.rejects(f.sentry.glitchtipWebhook(id, "", alert("1")), /Invalid webhook secret/);
  await assert.rejects(f.sentry.glitchtipWebhook("missing", key, alert("1")), /not configured/);
  await assert.rejects(f.sentry.glitchtipWebhook(id, key, "not json"), /not JSON/);
  await assert.rejects(f.sentry.glitchtipWebhook(id, key, "x".repeat(1024 * 1024 + 1)), /too large/);
  // A GlitchTip integration doesn't take Sentry's signed webhooks, and the other way round.
  await assert.rejects(f.sentry.webhook(id, new Headers({ "sentry-hook-resource": "issue" }), "{}"), /not configured/);
  const sentry = await f.sentry.create(f.owner, settings(f, { kind: "sentry", baseUrl: "https://sentry.io" }));
  await f.sentry.save(f.owner, { ...settings(f, { kind: "sentry", baseUrl: "https://sentry.io" }), id: sentry.id, token: "t", clientSecret: "c".repeat(64) });
  await assert.rejects(f.sentry.glitchtipWebhook(sentry.id, "c".repeat(64), alert("1")), /not configured/);
  // A body with no issues is fine, and changes nothing.
  await f.sentry.glitchtipWebhook(id, key, JSON.stringify({ text: "GlitchTip Alert", attachments: [] }));
  await f.sentry.glitchtipWebhook(id, key, JSON.stringify([1, 2]));
  assert.deepEqual(await imports(f), []);
});

test("an issue GlitchTip can't serve is retried, then shown, and a new alert tries again", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("301", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("301"));
  f.replies.push(503);
  await f.sentry.tick();
  let [item] = await imports(f);
  assert.equal(item!.attempts, 1);
  assert.ok(item!.nextAttemptAt! > new Date());
  assert.match(item!.error!, /GlitchTip answered 503/);
  assert.equal((await projectIssues(f)).length, 0);
  await f.db.update(schema.sentryImport).set({ nextAttemptAt: new Date(0) });
  f.replies.push(401);
  await f.sentry.tick();
  [item] = await imports(f);
  assert.equal(item!.nextAttemptAt, null);
  assert.deepEqual((await one(f)).failed.map(x => [x.key, x.error]), [["#301", "GlitchTip rejected the token."]]);
  assert.match((await one(f)).failed[0]!.title, /^Not imported: ZeroDivisionError/);
  // Another alert about it tries again.
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("301"));
  await f.sentry.tick();
  assert.equal((await projectIssues(f)).length, 1);
  assert.deepEqual((await one(f)).failed, []);
  // An ID GlitchTip doesn't know is dropped at once.
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("399"));
  await f.sentry.tick();
  assert.deepEqual(await imports(f), []);
});

test("saving a token retries imports that gave up", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("351", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("351"));
  f.replies.push(403);
  await f.sentry.tick();
  assert.match((await one(f)).failed[0]!.error, /project:read, event:read and event:write/);
  await f.sentry.save(f.owner, { ...settings(f), id: c.id, token: "better-token" });
  await f.sentry.tick();
  assert.equal((await projectIssues(f)).length, 1);
});

test("Spectron status changes reach GlitchTip", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("401", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("401"));
  await f.sentry.tick();
  const { issue } = (await linked(f, "401"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  await f.sentry.tick();
  const put = f.calls.find(call => call.method === "PUT")!;
  assert.equal(put.url, `${base}/api/0/organizations/tickets/issues/401/`);
  assert.deepEqual(put.body, { status: "resolved" });
  assert.equal(f.remote.get("401")!.status, "resolved");
  assert.equal((await linked(f, "401"))!.link.remoteStatus, "resolved");
  // Reading GlitchTip afterwards finds what was sent: nothing changes, nothing echoes.
  await due(f);
  await f.sentry.check();
  assert.equal((await linked(f, "401"))!.issue.stateId, f.states.done);
  assert.equal(f.calls.filter(call => call.method === "PUT").length, 1);
});

test("status changes in GlitchTip are read and applied", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  for (const id of ["501", "502", "503"]) f.remote.set(id, { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("501", "502", "503"));
  await f.sentry.tick();
  assert.equal((await projectIssues(f)).length, 3);
  f.remote.get("501")!.status = "resolved";
  f.remote.get("502")!.status = "ignored";
  f.remote.delete("503"); // Deleted in GlitchTip: stays as it is.
  await f.sentry.check();
  const list = f.calls.filter(call => call.url.includes("/organizations/tickets/issues/?limit=50"));
  assert.equal(list.length, 1);
  assert.deepEqual(new URL(list[0]!.url).searchParams.getAll("id"), ["501", "502", "503"]);
  assert.equal((await linked(f, "501"))!.issue.stateId, f.states.done);
  assert.equal((await linked(f, "502"))!.issue.stateId, f.states.cancelled);
  assert.equal((await linked(f, "503"))!.issue.stateId, f.states.open);
  const checked = await one(f);
  assert.ok(checked.checkedAt);
  assert.equal(checked.checkError, null);
  // Not due again for a while.
  await f.sentry.check();
  assert.equal(f.calls.filter(call => call.url.includes("?limit=50")).length, 1);
  // The error comes back: reopened here, with a comment by GlitchTip.
  f.remote.get("501")!.status = "unresolved";
  await due(f);
  await f.sentry.check();
  const reopened = (await linked(f, "501"))!;
  assert.equal(reopened.issue.stateId, f.states.open);
  const comments = await f.db.select().from(schema.issueComment).where(eq(schema.issueComment.issueId, reopened.issue.id));
  assert.match(JSON.stringify(comments.map(comment => comment.body)), /happening again in GlitchTip/);
  // Nothing went back to GlitchTip: these changes came from it.
  await f.sentry.tick();
  assert.equal(f.calls.filter(call => call.method === "PUT").length, 0);
});

test("a local change still on its way wins over what GlitchTip reports, and failed reads show", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("601", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("601"));
  await f.sentry.tick();
  const { issue } = (await linked(f, "601"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  // GlitchTip is resolved by someone else meanwhile, then reopened, before our change is sent.
  f.remote.get("601")!.status = "ignored";
  await due(f);
  await f.sentry.check();
  const link = (await linked(f, "601"))!;
  assert.equal(link.issue.stateId, f.states.done);
  assert.equal(link.link.pendingStatus, "resolved");
  await f.sentry.tick();
  assert.equal(f.remote.get("601")!.status, "resolved");
  // A failed read is kept for the settings page, and cleared by the next good one.
  f.replies.push(500);
  await due(f);
  await f.sentry.check();
  assert.equal((await one(f)).checkError, "GlitchTip answered 500.");
  await due(f);
  await f.sentry.check();
  assert.equal((await one(f)).checkError, null);
});

test("archived projects wait", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("701", { status: "unresolved", project: "backend" });
  await f.db.update(schema.project).set({ state: "archived" }).where(eq(schema.project.id, f.projectId));
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("701"));
  await f.sentry.tick();
  await f.sentry.check();
  assert.equal(f.calls.filter(call => call.url.includes("/issues/701/") || call.url.includes("?limit=50")).length, 0);
  await f.db.update(schema.project).set({ state: "active" }).where(eq(schema.project.id, f.projectId));
  await f.sentry.tick();
  assert.equal((await projectIssues(f)).length, 1);
});

test("GlitchTip on a private network address is refused", async () => {
  const resolve = (async () => [{ address: "10.0.0.5", family: 4 }]) as never;
  const guarded = createPublicFetch({ resolve });
  await assert.rejects(guarded(`${base}/api/0/organizations/tickets/issues/?limit=1`), /non-public address/);
  await assert.rejects(guarded("http://glitchtip.example.com/"), /Only HTTPS/);
});

test("the service names a private address when connecting", async (t) => {
  const f = await fixture(t);
  const resolve = (async () => [{ address: "127.0.0.1", family: 4 }]) as never;
  const service = createSentryService(f.db, secret, fetch, undefined, { glitchtipFetch: createPublicFetch({ resolve }) });
  const created = await service.create(f.owner, settings(f));
  await assert.rejects(service.save(f.owner, { ...settings(f), id: created.id, token: "t" }), /resolves to a private network address/);
});

test("the webhook route accepts the URL Spectron shows and nothing else", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  const origin = "http://localhost:5173";
  const auth = createAuth(f.db, {
    appURL: origin,
    secret: "glitchtip-route-test-secret-at-least-32-chars",
    sendResetEmail: async () => {},
    sendMagicLinkEmail: async () => {},
    sendVerificationEmail: async () => {},
  });
  const api = createAPI(auth, { db: f.db, appURL: origin, integrationSecret: secret });
  const post = (path: string, body: string) =>
    api.request(`${origin}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
  const ok = await post(c.webhookPath!, alert("801"));
  assert.equal(ok.status, 200);
  assert.deepEqual((await imports(f)).map(i => i.sentryIssueId), ["801"]);
  assert.equal((await post(`${c.webhookPath!}x`, alert("802"))).status, 403);
  assert.equal((await post(`/api/integrations/glitchtip/${c.id}`, alert("802"))).status, 404);
  assert.equal((await post(c.webhookPath!, "{")).status, 400);
  assert.equal((await post(`/api/integrations/sentry/${c.id}`, alert("802"))).status, 403);
  assert.deepEqual((await imports(f)).map(i => i.sentryIssueId), ["801"]);
});

test("responses that can't carry a body don't break the fetch", () => {
  for (const status of [204, 205, 304]) assert.equal(responseFrom(status, "application/json", Buffer.from("{}")).status, status);
  assert.equal(responseFrom(101, undefined, Buffer.alloc(0)).status, 502);
  assert.equal(responseFrom(undefined, undefined, Buffer.alloc(0)).status, 502);
});

test("alerts queued for one server are dropped when the integration moves to another", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  const other = { baseUrl: "https://other.example.com" };
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("71"));
  // Moved before a worker reads it: the queue empties with the move.
  await f.sentry.save(f.owner, { ...settings(f, other), id: c.id, token: "t2" });
  assert.deepEqual(await imports(f), []);
  // Moved while a worker reads it: what it read is not imported.
  await f.sentry.save(f.owner, { ...settings(f), id: c.id, token: "t" });
  await f.sentry.glitchtipWebhook(...hook((await one(f)).webhookPath), alert("72"));
  f.remote.set("72", { status: "unresolved", project: "backend" });
  f.during.hook = () => f.sentry.save(f.owner, { ...settings(f, other), id: c.id, token: "t3" });
  await f.sentry.tick();
  assert.equal((await projectIssues(f)).length, 0);
  assert.deepEqual(await imports(f), []);
});

test("a status check that lost its claim changes nothing", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("901", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("901"));
  await f.sentry.tick();
  f.remote.get("901")!.status = "resolved";
  // A new token is saved while this check waits for GlitchTip, and another worker claims the next check.
  const theirs = new Date(Date.now() + 60_000);
  f.during.hook = async () => {
    await f.sentry.save(f.owner, { ...settings(f), id: c.id, token: "new-token" });
    await f.db.update(schema.sentryIntegration).set({ nextCheckAt: theirs });
  };
  await due(f);
  await f.sentry.check();
  assert.equal((await linked(f, "901"))!.issue.stateId, f.states.open);
  assert.equal((await one(f)).checkedAt, null);
  // Its own check applies it.
  await due(f);
  await f.sentry.check();
  assert.equal((await linked(f, "901"))!.issue.stateId, f.states.done);
  const good = (await one(f)).checkedAt;
  // An old check that fails after losing its claim doesn't overwrite the newer result.
  f.replies.push(401);
  f.during.hook = async () => { await f.db.update(schema.sentryIntegration).set({ nextCheckAt: theirs }); };
  await due(f);
  await f.sentry.check();
  const after = await one(f);
  assert.equal(after.checkError, null);
  assert.equal(after.checkedAt, good);
});

test("a status read before a local change landed doesn't undo it", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("951", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("951"));
  await f.sentry.tick();
  const { issue } = (await linked(f, "951"))!;
  await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
  await f.sentry.tick();
  assert.equal(f.remote.get("951")!.status, "resolved");
  // GlitchTip says "ignored", but while that answer is on its way someone here reopens the issue and it is sent.
  f.remote.get("951")!.status = "ignored";
  f.during.hook = async () => {
    await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.open });
    await f.sentry.tick();
  };
  await due(f);
  await f.sentry.check();
  const after = (await linked(f, "951"))!;
  assert.equal(after.issue.stateId, f.states.open);
  assert.equal(after.link.remoteStatus, "unresolved");
});

test("a slow GlitchTip read doesn't hold up status sends", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("961", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("961"));
  await f.sentry.tick();
  const { issue } = (await linked(f, "961"))!;
  f.remote.set("962", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("962"));
  // While the import of 962 waits for GlitchTip, 961 is resolved here and another tick sends it.
  let sentMeanwhile = false;
  f.during.hook = async (call) => {
    assert.match(call.url, /\/issues\/962\/$/);
    await f.issues.update(f.owner, { projectId: f.projectId, id: issue.id, stateId: f.states.done });
    await f.sentry.tick();
    sentMeanwhile = f.remote.get("961")!.status === "resolved";
  };
  await f.sentry.tick();
  assert.equal(sentMeanwhile, true);
  assert.equal((await projectIssues(f)).length, 2);
});

test("the fetch settles on protocol switches and bodyless answers from a real server", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "glitchtip-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=127.0.0.1", "-days", "1",
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  } catch { t.skip("openssl is not available"); return; }
  const server = createServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) }, (req, res) => {
    if (req.url === "/switch") { res.socket!.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: other\r\nConnection: Upgrade\r\n\r\n"); return; }
    res.writeHead(205).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  t.after(() => { if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous; });
  const guarded = createPublicFetch({ allowedPrivateOrigins: [origin] });
  const started = Date.now();
  await assert.rejects(guarded(`${origin}/switch`, { signal: AbortSignal.timeout(5000) }), /switch protocols/);
  assert.ok(Date.now() - started < 4000);
  assert.equal((await guarded(`${origin}/reset`)).status, 205);
});

test("a 404 read with a token replaced meanwhile is tried again with the new one", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("1001", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("1001"));
  // The old token lost access to the organization; a working one is saved while that read is on its way.
  f.during.hook = async () => { await f.sentry.save(f.owner, { ...settings(f), id: c.id, token: "working-token" }); f.replies.unshift(404); };
  await f.sentry.tick();
  // Read twice: the 404 with the old token kept it queued, and the new token imported it.
  assert.equal(f.calls.filter(call => call.url.endsWith("/issues/1001/")).length, 2);
  assert.equal((await projectIssues(f)).length, 1);
  assert.deepEqual(await imports(f), []);
});

test("disconnecting stops a status check between batches", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  const ids = Array.from({ length: 51 }, (_, i) => String(2000 + i));
  for (const id of ids) f.remote.set(id, { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert(...ids));
  for (let i = 0; i < 3; i++) await f.sentry.tick();
  assert.equal((await projectIssues(f)).length, 51);
  const before = f.calls.length;
  f.during.hook = async () => { await f.sentry.disconnect(f.owner, f.projectId, c.id); };
  await due(f);
  await f.sentry.check();
  // One list request, then it stopped: no second batch with the removed token, and no "checked" recorded.
  assert.equal(f.calls.slice(before).filter(call => call.url.includes("?limit=50")).length, 1);
  assert.equal((await one(f)).checkedAt, null);
});

test("a slow GlitchTip doesn't hold up Sentry status sends", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("3001", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("3001"));
  await f.sentry.tick();
  // A Sentry integration in the same project, with an issue of its own.
  const clientSecret = "c0ffee".repeat(10);
  const sentrySettings = { ...settings(f, { kind: "sentry", baseUrl: "https://sentry.io", organization: "tickets" }) };
  const sentry = await f.sentry.create(f.owner, sentrySettings);
  await f.sentry.save(f.owner, { ...sentrySettings, id: sentry.id, token: "sntrys", clientSecret });
  f.remote.set("5001", { status: "unresolved", project: "backend" });
  const body = JSON.stringify({ action: "created", data: { issue: { id: "5001", title: "Sentry error", status: "unresolved", project: { id: "1", slug: "backend" } } } });
  await f.sentry.webhook(sentry.id, new Headers({ "sentry-hook-resource": "issue", "sentry-hook-signature": createHmac("sha256", clientSecret).update(body).digest("hex") }), body);
  const glitch = (await linked(f, "3001"))!.issue;
  const fromSentry = (await linked(f, "5001"))!.issue;
  await f.issues.update(f.owner, { projectId: f.projectId, id: glitch.id, stateId: f.states.done });
  // While the GlitchTip send waits, the Sentry issue is resolved and another tick sends it.
  let sentMeanwhile = false;
  f.during.hook = async (call) => {
    assert.match(call.url, /^https:\/\/glitchtip\.example\.com\/.*\/3001\/$/);
    await f.issues.update(f.owner, { projectId: f.projectId, id: fromSentry.id, stateId: f.states.done });
    await f.sentry.tick();
    sentMeanwhile = f.calls.some(call => call.method === "PUT" && call.url === "https://sentry.io/api/0/organizations/tickets/issues/5001/");
  };
  await f.sentry.tick();
  assert.equal(sentMeanwhile, true);
});

test("an alert read while disconnecting waits for the next connection", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  f.remote.set("1101", { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert("1101"));
  // The old token lost access to the organization, and the integration is disconnected while that read is on its way.
  f.during.hook = async () => { await f.sentry.disconnect(f.owner, f.projectId, c.id); f.replies.unshift(404); };
  await f.sentry.tick();
  assert.equal((await imports(f)).length, 1);
  // Connecting again imports it.
  await f.sentry.save(f.owner, { ...settings(f), id: c.id, token: "working-token" });
  await f.sentry.tick();
  assert.equal((await projectIssues(f)).length, 1);
  assert.deepEqual(await imports(f), []);
});

test("a batch GlitchTip can't list doesn't hold up the batches after it", async (t) => {
  const f = await fixture(t);
  const c = await connect(f);
  const ids = Array.from({ length: 51 }, (_, i) => String(4000 + i));
  for (const id of ids) f.remote.set(id, { status: "unresolved", project: "backend" });
  await f.sentry.glitchtipWebhook(...hook(c.webhookPath), alert(...ids));
  for (let i = 0; i < 3; i++) await f.sentry.tick();
  assert.equal((await projectIssues(f)).length, 51);
  // The first batch fails; the last issue, alone in the second, was resolved in GlitchTip.
  f.remote.get("4050")!.status = "resolved";
  f.replies.push(502);
  await due(f);
  await f.sentry.check();
  assert.equal((await linked(f, "4050"))!.issue.stateId, f.states.done);
  assert.match((await one(f)).checkError ?? "", /502|GlitchTip/);
});
