import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema as s } from "@spectron/db";
import {
  createAuth,
  createFileService,
  createIssueService,
  createJiraService,
  createProjectService,
  createSprintService,
} from "@spectron/backend";
import {
  compareSprints,
  createJiraJsonOnImport,
  jiraSprintsTarget,
  parseJiraSprints,
  sprintBurndown,
  type IssueHistoryEntry,
  type IssueSettings,
  type IssueSummary,
  type ProjectSummary,
  type Sprint,
} from "@spectron/shared";
import { createAPI } from "../src/index";
import type { JiraIssue } from "../../backend/src/integrations/jira-client";
import { importJiraSprints } from "../../backend/src/sprints";
import { textToAdf } from "../../backend/src/integrations/jira-client";
import { webhookTestEmitter } from "./webhook-test-emitter";

const connection = process.env.TEST_DATABASE_URL || "postgresql://spectron:spectron@127.0.0.1:5442/spectron";
async function testDatabase(t: { after: (fn: () => Promise<void>) => void }, prefix: string) {
  const name = `${prefix}_${randomUUID().replaceAll("-", "")}`;
  const admin = createDatabase(connection);
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(connection);
  url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  t.after(async () => {
    await pool.end();
    await admin.pool.query(`DROP DATABASE "${name}"`);
    await admin.pool.end();
  });
  await migrateDatabase(db);
  return { db, pool };
}

test("Jira's Sprint field reads as sprints, and nothing else does", () => {
  assert.deepEqual(parseJiraSprints(null), []);
  assert.deepEqual(parseJiraSprints([]), []);
  assert.deepEqual(
    parseJiraSprints([
      { id: 7, name: " Sprint 7 ", state: "closed", boardId: 4, goal: "Ship", startDate: "2026-11-02T08:00:00.000Z", endDate: "2026-11-06T16:00:00.000Z", completeDate: "2026-11-06T15:00:00.000Z" },
      { id: 8, name: "Sprint 8", state: "FUTURE", boardId: 4 },
      // The same sprint listed twice counts once, with what was listed last.
      { id: 7, name: "Sprint 7", state: "closed", boardId: 4 },
    ]),
    [
      { id: "7", name: "Sprint 7", state: "closed", goal: "", startAt: null, endAt: null, completedAt: null },
      { id: "8", name: "Sprint 8", state: "planned", goal: "", startAt: null, endAt: null, completedAt: null },
    ],
  );
  // An active sprint has no completion time even when Jira sends one.
  assert.equal(parseJiraSprints([{ id: 1, name: "Now", state: "active", completeDate: "2026-11-06T15:00:00.000Z" }])![0]!.completedAt, null);
  for (const other of ["Sprint 7", 7, { id: 7 }, [{ active: false, values: [0] }], [{ id: 7, name: "No state" }], [{ id: 7, name: "", state: "closed" }], ["Sprint 7"]])
    assert.equal(parseJiraSprints(other), null, JSON.stringify(other));

  const sprint = (name: string, state: Sprint["state"], startAt: string | null, completedAt: string | null = null): Sprint =>
    ({ id: name, projectId: "p", name, goal: "", state, startAt, endAt: null, completedAt, externalId: null, deletedAt: null });
  assert.deepEqual(
    [
      sprint("old", "closed", "2026-01-01T00:00:00Z", "2026-01-08T00:00:00Z"),
      sprint("later", "planned", "2026-03-01T00:00:00Z"),
      sprint("undated", "planned", null),
      sprint("recent", "closed", "2026-02-01T00:00:00Z", "2026-02-08T00:00:00Z"),
      sprint("next", "planned", "2026-02-10T00:00:00Z"),
      sprint("now", "active", "2026-02-09T00:00:00Z"),
    ].sort(compareSprints).map((item) => item.name),
    ["now", "next", "later", "undated", "recent", "old"],
  );
});

test("Sprints: plan, start, close with carry-over, and issues in several sprints", async (t) => {
  const { db, pool } = await testDatabase(t, "test_sprints");
  const origin = "http://localhost:5173";
  const auth = createAuth(db, {
    appURL: origin,
    secret: "sprint-integration-test-secret-with-32-characters",
    sendResetEmail: async () => {},
    sendMagicLinkEmail: async () => {},
    sendVerificationEmail: async () => {},
  });
  const api = createAPI(auth, { db, appURL: origin });
  const register = async (email: string) => {
    const r = await api.request(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name: email.split("@")[0], email, password: "a long sprint test password" }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { user: { id: string } };
    return { id: body.user.id, cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
  };
  type Actor = Awaited<ReturnType<typeof register>>;
  const request = (procedure: string, actor: Actor, input: unknown, mutation: boolean) =>
    api.request(`${origin}/api/trpc/${procedure}${mutation ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`, {
      method: mutation ? "POST" : "GET",
      headers: { origin, cookie: actor.cookie, "content-type": "application/json" },
      ...(mutation ? { body: JSON.stringify(input) } : {}),
    });
  const call = async <T>(procedure: string, actor: Actor, input: unknown, mutation = true) => {
    const r = await request(procedure, actor, input, mutation);
    assert.equal(r.status, 200, await r.clone().text());
    return ((await r.json()) as { result: { data: T } }).result.data;
  };
  const refused = async (procedure: string, actor: Actor, input: unknown, message?: RegExp) => {
    const r = await request(procedure, actor, input, true);
    const text = await r.text();
    assert.notEqual(r.status, 200, text);
    if (message) assert.match(text, message);
  };
  const owner = await register("owner@example.test");
  const member = await register("member@example.test");
  const outsider = await register("outsider@example.test");
  await pool.query("UPDATE users SET email_verified = true");
  const p = await call<ProjectSummary>("projects.create", owner, { name: "Spectron", key: "SP" });
  const other = await call<ProjectSummary>("projects.create", owner, { name: "Other", key: "OT" });
  await pool.query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'member')", [p.id, member.id]);
  const settings = () => call<IssueSettings>("issues.settings", owner, { projectId: p.id }, false);
  const list = () => call<IssueSummary[]>("issues.list", owner, { projectId: p.id }, false);
  const states = (await settings()).states;
  const state = (trigger: string) => states.find((item) => item.trigger === trigger)!.id;
  assert.deepEqual((await settings()).sprints, []);

  // Any member plans sprints; people outside the project cannot.
  const first = await call<Sprint>("sprints.save", member, {
    projectId: p.id, name: "  Week 50 ", goal: "Ship sprints", startAt: "2026-12-07T00:00:00.000Z", endAt: "2026-12-11T23:59:59.000Z",
  });
  assert.equal(first.name, "Week 50");
  assert.equal(first.state, "planned");
  assert.equal(first.externalId, null);
  await refused("sprints.save", outsider, { projectId: p.id, name: "Intruder" });
  await refused("sprints.save", owner, { projectId: p.id, name: " " });
  await refused("sprints.save", owner, { projectId: p.id, name: "Backwards", startAt: "2026-12-11T00:00:00.000Z", endAt: "2026-12-07T00:00:00.000Z" }, /end on or after its start/);
  await refused("sprints.save", owner, { projectId: other.id, id: first.id, name: "Elsewhere" }, /Sprint not found/);
  const second = await call<Sprint>("sprints.save", owner, { projectId: p.id, name: "Week 51" });
  const foreign = await call<Sprint>("sprints.save", owner, { projectId: other.id, name: "Other week" });
  // Editing the name keeps the dates and the goal that were not sent.
  const renamed = await call<Sprint>("sprints.save", owner, { projectId: p.id, id: first.id, name: "Week 50 (Dec)" });
  assert.equal(renamed.goal, "Ship sprints");
  assert.equal(renamed.startAt, "2026-12-07T00:00:00.000Z");
  assert.deepEqual((await settings()).sprints!.map((sprint) => sprint.name), ["Week 50 (Dec)", "Week 51"]);

  // An issue can be planned into several sprints at once.
  const done = await call<IssueSummary>("issues.create", owner, { projectId: p.id, title: "Done in time", stateId: state("opened"), sprintIds: [first.id] });
  const late = await call<IssueSummary>("issues.create", owner, { projectId: p.id, title: "Runs late", stateId: state("opened") });
  const dropped = await call<IssueSummary>("issues.create", owner, { projectId: p.id, title: "Dropped", stateId: state("opened"), sprintIds: [first.id] });
  assert.deepEqual(done.sprintIds, [first.id]);
  const both = await call<IssueSummary>("issues.update", member, { projectId: p.id, id: late.id, expectedUpdatedAt: late.updatedAt, sprintIds: [first.id, second.id] });
  assert.deepEqual(both.sprintIds, [first.id, second.id].sort());
  assert.deepEqual((await list()).find((issue) => issue.id === late.id)!.sprintIds, [first.id, second.id].sort());
  const history = await call<IssueHistoryEntry[]>("issues.history", owner, { projectId: p.id, id: late.id }, false);
  assert.ok(history.some((entry) => JSON.stringify(entry).includes(second.id)), "the sprint change is in the issue's history");
  for (const sprintIds of [[foreign.id], ["missing"], [first.id, first.id]])
    await refused("issues.update", owner, { projectId: p.id, id: late.id, expectedUpdatedAt: both.updatedAt, sprintIds });
  // Only the fields that were sent change: a title edit keeps the sprints.
  const retitled = await call<IssueSummary>("issues.update", owner, { projectId: p.id, id: late.id, expectedUpdatedAt: both.updatedAt, title: "Runs late, still" });
  assert.deepEqual(retitled.sprintIds, both.sprintIds);
  const lateOnlyFirst = await call<IssueSummary>("issues.update", owner, { projectId: p.id, id: late.id, expectedUpdatedAt: retitled.updatedAt, sprintIds: [first.id] });
  assert.deepEqual(lateOnlyFirst.sprintIds, [first.id]);

  // One sprint runs at a time.
  await refused("sprints.close", owner, { projectId: p.id, id: first.id }, /Start the sprint before closing it/);
  const started = await call<Sprint>("sprints.start", member, { projectId: p.id, id: first.id });
  assert.equal(started.state, "active");
  assert.equal(started.startAt, "2026-12-07T00:00:00.000Z", "a start that has passed is kept");
  assert.equal((await call<Sprint>("sprints.start", owner, { projectId: p.id, id: first.id })).state, "active");
  await refused("sprints.start", owner, { projectId: p.id, id: second.id }, /Close “Week 50 \(Dec\)” before starting another sprint/);
  assert.equal((await call<Sprint>("sprints.start", owner, { projectId: other.id, id: foreign.id })).state, "active", "other projects run their own sprint");

  // The public API reads and filters by sprint.
  const { token } = await call<{ token: string }>("apiTokens.create", owner, { name: "Agent", expiresInDays: 30 });
  const v1 = async <T>(method: string, path: string, body?: unknown, status = 200) => {
    const r = await api.request(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(r.status, status, await r.clone().text());
    return (await r.json()) as T;
  };
  type PublicIssue = { key: string; title: string; sprints: { id: string; name: string; state: string }[] };
  const search = async (query: string) =>
    (await v1<{ issues: PublicIssue[] }>("GET", `/issues?project=SP&sort=created&${query}`)).issues.map((issue) => issue.title);
  const detail = await v1<{ sprints: { id: string; name: string; state: string; goal: string; startAt: string | null }[] }>("GET", "/projects/SP");
  assert.deepEqual(detail.sprints.map((sprint) => [sprint.name, sprint.state]), [["Week 50 (Dec)", "active"], ["Week 51", "planned"]]);
  assert.equal(detail.sprints[0]!.goal, "Ship sprints");
  const backlog = await v1<PublicIssue>("POST", "/issues", { project: "SP", title: "Not planned" }, 201);
  assert.deepEqual(backlog.sprints, []);
  const next = await v1<PublicIssue>("POST", "/issues", { project: "SP", title: "For next week", sprints: ["week 51"] }, 201);
  assert.deepEqual(next.sprints, [{ id: second.id, name: "Week 51", state: "planned" }]);
  assert.deepEqual(await search("sprint=active"), ["Done in time", "Runs late, still", "Dropped"]);
  assert.deepEqual(await search("sprint=none"), ["Not planned"]);
  assert.deepEqual(await search("sprint=Week%2051"), ["For next week"]);
  assert.deepEqual(await search(`sprint=${first.id}`), ["Done in time", "Runs late, still", "Dropped"]);
  assert.deepEqual(await search("sprint=No%20such%20sprint"), []);
  // Names repeat over the years: a name means the open sprint, as it does everywhere else, not also an
  // old closed one of the same name. Its id still names the old one.
  const old = await call<Sprint>("sprints.save", owner, { projectId: p.id, name: "Week 51" });
  await v1<PublicIssue>("POST", "/issues", { project: "SP", title: "Last year's work", sprints: [old.id] }, 201);
  await pool.query("UPDATE sprints SET state = 'closed', completed_at = '2025-12-19T15:00:00Z' WHERE id = $1", [old.id]);
  assert.deepEqual(await search("sprint=week%2051"), ["For next week"]);
  assert.deepEqual(await search(`sprint=${old.id}`), ["Last year's work"]);
  await call("sprints.remove", owner, { projectId: p.id, id: old.id });
  await pool.query("UPDATE issues SET deleted_at = now() WHERE project_id = $1 AND title = 'Last year''s work'", [p.id]);
  const planned = await v1<PublicIssue>("PATCH", `/issues/${backlog.key}`, { sprints: ["active", second.id] });
  assert.deepEqual(planned.sprints.map((sprint) => sprint.name), ["Week 50 (Dec)", "Week 51"]);
  assert.deepEqual((await v1<PublicIssue>("GET", `/issues/${backlog.key}`)).sprints.map((sprint) => sprint.state), ["active", "planned"]);
  const unknown = await v1<{ error: { message: string } }>("PATCH", `/issues/${backlog.key}`, { sprints: ["Week 99"] }, 422);
  assert.match(unknown.error.message, /Unknown sprint "Week 99"\. Open sprints: Week 50 \(Dec\), Week 51/);
  assert.deepEqual((await v1<PublicIssue>("PATCH", `/issues/${backlog.key}`, { sprints: [] })).sprints, []);
  // A change that leaves the sprints out keeps them.
  assert.deepEqual((await v1<PublicIssue>("PATCH", `/issues/${next.key}`, { title: "For next week!" })).sprints.map((sprint) => sprint.name), ["Week 51"]);

  // Closing carries unfinished work over; the closed sprint keeps everything it had.
  const rows = await list();
  const row = (id: string) => rows.find((issue) => issue.id === id)!;
  await call("issues.update", owner, { projectId: p.id, id: done.id, expectedUpdatedAt: row(done.id).updatedAt, stateId: state("finished") });
  await call("issues.update", owner, { projectId: p.id, id: dropped.id, expectedUpdatedAt: row(dropped.id).updatedAt, stateId: state("cancelled") });
  await refused("sprints.close", owner, { projectId: p.id, id: first.id, moveOpenTo: first.id }, /planned sprint/);
  await refused("sprints.close", owner, { projectId: p.id, id: first.id, moveOpenTo: foreign.id }, /planned sprint/);
  const lateBefore = (await list()).find((issue) => issue.id === late.id)!;
  const closed = await call<{ sprint: Sprint; moved: number }>("sprints.close", member, { projectId: p.id, id: first.id, moveOpenTo: second.id });
  assert.equal(closed.sprint.state, "closed");
  assert.ok(closed.sprint.completedAt);
  assert.equal(closed.moved, 1);
  const after = await list();
  const sprintsOf = (id: string) => after.find((issue) => issue.id === id)!.sprintIds;
  assert.deepEqual(sprintsOf(late.id), [first.id, second.id].sort());
  assert.deepEqual(sprintsOf(done.id), [first.id]);
  assert.deepEqual(sprintsOf(dropped.id), [first.id]);
  // The carried issue records the change and is a new version: a save based on its sprints as they
  // were (an issue left open, a script that read it earlier) is refused instead of undoing the carry-over.
  assert.notEqual(after.find((issue) => issue.id === late.id)!.updatedAt, lateBefore.updatedAt);
  await refused("issues.update", owner, { projectId: p.id, id: late.id, expectedUpdatedAt: lateBefore.updatedAt, sprintIds: [first.id] }, /changed/);
  const carriedHistory = (await pool.query("SELECT changes FROM issue_history WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 1", [late.id])).rows[0].changes;
  assert.deepEqual(carriedHistory, { sprintIds: { before: [first.id], after: [first.id, second.id].sort() } });
  assert.deepEqual(await call("sprints.close", owner, { projectId: p.id, id: first.id }), { sprint: closed.sprint, moved: 0 });
  await refused("sprints.start", owner, { projectId: p.id, id: first.id }, /This sprint is closed/);
  // Work left only in a closed sprint is no longer planned anywhere.
  assert.deepEqual(await search("sprint=none"), ["Done in time", "Dropped", "Not planned"]);
  assert.deepEqual(await search("sprint=active"), []);
  const unplanned = await v1<{ error: { message: string } }>("PATCH", `/issues/${backlog.key}`, { sprints: ["active"] }, 422);
  assert.match(unplanned.error.message, /no active sprint/);
  assert.equal((await call<Sprint>("sprints.start", owner, { projectId: p.id, id: second.id })).state, "active");
  assert.deepEqual(await search("sprint=active"), ["Runs late, still", "For next week!"]);

  // Deleting a sprint takes its issues out of it and leaves them alone otherwise.
  await call("sprints.remove", owner, { projectId: p.id, id: second.id });
  await refused("sprints.remove", owner, { projectId: p.id, id: second.id }, /Sprint not found/);
  const removed = (await settings()).sprints!.find((sprint) => sprint.id === second.id)!;
  assert.ok(removed.deletedAt, "a deleted sprint stays readable so history can name it");
  assert.deepEqual((await list()).find((issue) => issue.id === late.id)!.sprintIds, [first.id]);
  assert.deepEqual((await v1<{ sprints: { name: string }[] }>("GET", "/projects/SP")).sprints.map((sprint) => sprint.name), ["Week 50 (Dec)"]);
  // The issue recorded that it left the sprint, and a deleted sprint can't be given to an issue again.
  const lateNow = (await list()).find((issue) => issue.id === late.id)!;
  assert.notEqual(lateNow.updatedAt, after.find((issue) => issue.id === late.id)!.updatedAt);
  await refused("issues.update", owner, { projectId: p.id, id: late.id, expectedUpdatedAt: lateNow.updatedAt, sprintIds: [second.id] });
  const changes = (await pool.query("SELECT changes FROM project_history WHERE entity_type = 'sprint' AND entity_id = $1 ORDER BY created_at", [first.id])).rows;
  assert.ok(changes.length >= 4, "creating, renaming, starting and closing a sprint are in the project's history");
  assert.equal(JSON.stringify(changes.at(-1)).includes("carriedOver"), true);
});

test("Sprints from Jira: the stored JSON becomes sprints, and imports keep them current", async (t) => {
  const { db, pool } = await testDatabase(t, "test_sprints_jira");
  const root = await mkdtemp(join(tmpdir(), "spectron-sprints-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  await db.insert(s.user).values({ id: "owner", name: "Owner", email: "owner@test.invalid" });
  const projects = createProjectService(db),
    issues = createIssueService(db),
    sprints = createSprintService(db),
    jira = createJiraService(db, createFileService(db, { root }), "test-integration-secret-at-least-32-characters", webhookTestEmitter());
  const p = await projects.create("owner", { name: "Jira sprints", key: "SP" });

  const jiraSprint = (id: number, name: string, state: string, extra: Record<string, unknown> = {}) => ({ id, name, state, boardId: 4, ...extra });
  const week1 = jiraSprint(1, "Week 1", "closed", { goal: "Start", startDate: "2026-11-02T08:00:00.000Z", endDate: "2026-11-06T16:00:00.000Z", completeDate: "2026-11-06T15:30:00.000Z" });
  const actor = { accountId: "jira-owner", displayName: "Jira Owner" };
  const remoteIssue = (id: string, key: string, summary: string, sprintField: unknown): JiraIssue => ({
    id,
    key,
    fields: {
      project: { key: "TEAM" },
      summary,
      labels: [],
      issuetype: { id: "10001", name: "Task" },
      description: textToAdf("Text"),
      status: { id: "1", name: "Open" },
      priority: { id: "2", name: "Medium" },
      reporter: actor,
      assignee: actor,
      created: "2026-01-01T10:00:00Z",
      customfield_10010: sprintField,
      customfield_6: [{ active: false, values: [0, null, "x"] }],
    },
  });
  // The first issue was imported while sprint 2 was running; the second after it closed.
  const stale = remoteIssue("100", "TEAM-1", "Stale", [week1, jiraSprint(2, "Week 2", "active", { startDate: "2026-11-09T08:00:00.000Z", endDate: "2026-11-13T16:00:00.000Z" })]);
  const fresh = remoteIssue("101", "TEAM-2", "Fresh", [jiraSprint(2, "Week 2", "closed", { startDate: "2026-11-09T08:00:00.000Z", endDate: "2026-11-13T16:00:00.000Z", completeDate: "2026-11-13T15:00:00.000Z" }), jiraSprint(3, "Week 3", "active")]);
  const noSprint = remoteIssue("102", "TEAM-3", "Never planned", null);
  const remotes = new Map([stale, fresh, noSprint].map((issue) => [issue.id, issue]));
  const writes: unknown[] = [];
  const fetchBefore = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetchBefore; });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname, method = init?.method ?? "GET";
    const json = (value: unknown) => Response.json(value);
    if (path.endsWith("/project/TEAM")) return json({ id: "10", key: "TEAM", name: "Team" });
    if (path.endsWith("/project/TEAM/statuses")) return json([{ id: "10001", name: "Task", statuses: [{ id: "1", name: "Open" }] }]);
    if (path.endsWith("/editmeta")) return json({ fields: {} });
    if (path.includes("/issue/createmeta/")) return json({ fields: [], total: 0 });
    if (path.endsWith("/priority")) return json([{ id: "2", name: "Medium" }]);
    if (path.endsWith("/field"))
      return json([
        { id: "customfield_10010", name: "Sprint", schema: { type: "array", custom: "com.pyxis.greenhopper.jira:gh-sprint" } },
        { id: "customfield_6", name: "Details", schema: { type: "array" } },
      ]);
    if (path.endsWith("/user/assignable/search")) return json([actor]);
    const match = path.match(/\/issue\/([^/]+)(.*)/);
    if (match) {
      const item = remotes.get(match[1]!) ?? [...remotes.values()].find((issue) => issue.key === match[1]);
      assert.ok(item, `Unknown Jira issue ${path}`);
      if (match[2] === "/comment") return json({ comments: [], total: 0, startAt: 0, maxResults: 50 });
      if (match[2] === "/worklog") return json({ worklogs: [], total: 0, startAt: 0, maxResults: 50 });
      if (method !== "GET") {
        writes.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 204 });
      }
      return json(item);
    }
    throw new Error(`Unexpected Jira request ${method} ${path}`);
  };
  const saved = await jira.save("owner", p.id, {
    baseUrl: "https://team.atlassian.net", projectKey: "TEAM", email: "jira@example.test", apiToken: "token", issueTypeId: "10001",
  });

  // How the data got there before sprints existed: the Sprint field imported as plain JSON.
  await jira.mappings("owner", p.id, { ...saved.mappings, fields: { customfield_10010: createJiraJsonOnImport, customfield_6: createJiraJsonOnImport } });
  for (const id of ["100", "101", "102"]) await jira.import("owner", p.id, id);
  const jsonMappings = (await jira.get("owner", p.id))!.mappings.fields;
  const sprintFieldId = jsonMappings.customfield_10010!;
  const detailsFieldId = jsonMappings.customfield_6!;
  const byTitle = async () => new Map((await issues.list("owner", p.id)).map((issue) => [issue.title, issue]));
  assert.deepEqual((await byTitle()).get("Stale")!.fieldValues![sprintFieldId], stale.fields.customfield_10010);
  assert.deepEqual((await issues.settings("owner", p.id)).sprints, []);

  // A project without Jira, whose JSON field only looks a little like sprints, is left alone.
  const plain = await projects.create("owner", { name: "Plain", key: "PL" });
  const lookalike = (await db.insert(s.projectField).values({ projectId: plain.id, name: "Rounds", type: "json", externalId: "customfield_77" }).returning())[0]!;
  await issues.create("owner", { projectId: plain.id, title: "Lookalike", fieldValues: { [lookalike.id]: [{ id: 1, name: "Round 1", state: "open", boardId: 1 }] } });

  const migration = await readFile(new URL("../../db/migrations/0058_sprints_from_jira.sql", import.meta.url), "utf8");
  const counts = async () => (await pool.query("SELECT (SELECT count(*)::int FROM sprints) AS sprints, (SELECT count(*)::int FROM issue_sprints) AS links")).rows[0];
  await pool.query(migration);
  assert.deepEqual(await counts(), { sprints: 3, links: 4 });
  const imported = (await issues.settings("owner", p.id)).sprints!;
  assert.deepEqual(imported.map((sprint) => [sprint.name, sprint.state, sprint.externalId]), [
    ["Week 3", "active", "3"],
    // Sprint 2 was listed as running by the stale issue; the state Jira reached last wins.
    ["Week 2", "closed", "2"],
    ["Week 1", "closed", "1"],
  ]);
  const week = (name: string, from: Sprint[] = imported) => from.find((sprint) => sprint.name === name)!;
  assert.equal(week("Week 1").goal, "Start");
  assert.equal(week("Week 1").startAt, "2026-11-02T08:00:00.000Z");
  assert.equal(week("Week 1").completedAt, "2026-11-06T15:30:00.000Z");
  assert.equal(week("Week 2").completedAt, "2026-11-13T15:00:00.000Z");
  let rows = await byTitle();
  assert.deepEqual(rows.get("Stale")!.sprintIds, [week("Week 1").id, week("Week 2").id].sort());
  assert.deepEqual(rows.get("Fresh")!.sprintIds, [week("Week 2").id, week("Week 3").id].sort());
  assert.deepEqual(rows.get("Never planned")!.sprintIds, []);
  assert.deepEqual(rows.get("Stale")!.fieldValues![sprintFieldId], stale.fields.customfield_10010, "the JSON stays where it was");
  assert.deepEqual((await issues.settings("owner", plain.id)).sprints, []);
  // Later imports go to sprints; other JSON fields keep their mapping.
  const mapped = (await jira.get("owner", p.id))!.mappings.fields;
  assert.equal(mapped.customfield_10010, jiraSprintsTarget);
  assert.equal(mapped.customfield_6, detailsFieldId);
  // Running it again changes nothing.
  await pool.query(migration);
  assert.deepEqual(await counts(), { sprints: 3, links: 4 });
  assert.deepEqual((await jira.get("owner", p.id))!.mappings.fields, mapped);

  // An import with nothing new in Jira leaves the issue as it is.
  const before = rows.get("Stale")!;
  await jira.import("owner", p.id, "100");
  rows = await byTitle();
  // This payload still lists sprint 2 as running. A sprint never moves backwards on an import, so one
  // closed here (or by a fresher payload) stays closed and keeps when it was closed.
  const kept = week("Week 2", (await issues.settings("owner", p.id)).sprints!);
  assert.deepEqual([kept.state, kept.completedAt], ["closed", "2026-11-13T15:00:00.000Z"]);
  assert.deepEqual(rows.get("Stale")!.sprintIds, before.sprintIds);

  // Sprints made here live next to Jira's: an import replaces only what Jira owns.
  const local = await sprints.save("owner", { projectId: p.id, name: "Local hardening" });
  // With export on save, an edit is queued for Jira; a change of sprints alone is not.
  await db.insert(s.exportSetting).values({ projectId: p.id, provider: "jira", actorId: "owner", config: { mode: "on_save", intervalMinutes: 15, actions: ["issue.update"] } });
  const queued = async () => (await db.select().from(s.exportJob)).length;
  const withLocal = await issues.update("owner", { projectId: p.id, id: before.id, expectedUpdatedAt: rows.get("Stale")!.updatedAt, sprintIds: [...before.sprintIds!, local.id] });
  assert.equal(await queued(), 0, "a sprint change is not sent to Jira");
  stale.fields.customfield_10010 = [
    jiraSprint(2, "Week 2 (renamed)", "closed", { completeDate: "2026-11-13T15:00:00.000Z" }),
    jiraSprint(4, "Week 4", "future", { goal: "Next" }),
  ];
  await jira.import("owner", p.id, "100");
  let current = (await issues.settings("owner", p.id)).sprints!;
  assert.deepEqual(current.filter((sprint) => !sprint.deletedAt).map((sprint) => [sprint.name, sprint.state]), [
    ["Week 3", "active"], ["Local hardening", "planned"], ["Week 4", "planned"], ["Week 2 (renamed)", "closed"], ["Week 1", "closed"],
  ]);
  assert.deepEqual(
    (await byTitle()).get("Stale")!.sprintIds,
    [local.id, week("Week 2 (renamed)", current).id, week("Week 4", current).id].sort(),
    "left Week 1 in Jira, joined Week 4, and stayed in the local sprint",
  );
  assert.equal((await byTitle()).get("Stale")!.title, withLocal.title);
  const history = await issues.history("owner", p.id, before.id);
  assert.ok(history.some((entry) => JSON.stringify(entry.changes).includes(week("Week 4", current).id)), "the import records the sprint change");
  assert.deepEqual((await byTitle()).get("Fresh")!.sprintIds, [week("Week 2 (renamed)", current).id, week("Week 3", current).id].sort());

  // A Jira sprint deleted here stays deleted: imports don't bring it back.
  await sprints.remove("owner", { projectId: p.id, id: week("Week 4", current).id });
  stale.fields.summary = "Stale, edited in Jira";
  await jira.import("owner", p.id, "100");
  current = (await issues.settings("owner", p.id)).sprints!;
  rows = await byTitle();
  assert.equal(current.filter((sprint) => sprint.externalId === "4").length, 1);
  assert.ok(week("Week 4", current).deletedAt);
  assert.deepEqual(rows.get("Stale, edited in Jira")!.sprintIds, [local.id, week("Week 2 (renamed)", current).id].sort());

  // An issue taken out of every sprint in Jira keeps only its local ones.
  stale.fields.customfield_10010 = null;
  await jira.import("owner", p.id, "100");
  assert.deepEqual((await byTitle()).get("Stale, edited in Jira")!.sprintIds, [local.id]);
  // A response without the field says nothing about sprints.
  fresh.fields.customfield_10010 = undefined;
  delete fresh.fields.customfield_10010;
  await jira.import("owner", p.id, "101");
  assert.equal((await byTitle()).get("Fresh")!.sprintIds!.length, 2);
  // A field that isn't a sprint list is refused instead of wiping sprints.
  fresh.fields.customfield_10010 = [{ active: false }];
  await assert.rejects(jira.import("owner", p.id, "101"), /customfield_10010 is not a sprint list/);
  assert.equal((await byTitle()).get("Fresh")!.sprintIds!.length, 2);
  // One Jira field feeds sprints.
  await assert.rejects(
    jira.mappings("owner", p.id, { ...(await jira.get("owner", p.id))!.mappings, fields: { ...mapped, customfield_6: jiraSprintsTarget } }),
    /one-to-one/,
  );
  // Any other edit of the same issue is queued for Jira as before.
  const last = (await byTitle()).get("Stale, edited in Jira")!;
  await issues.update("owner", { projectId: p.id, id: last.id, expectedUpdatedAt: last.updatedAt, title: "Stale, edited here", sprintIds: [] });
  assert.equal(await queued(), 1);
  assert.equal(writes.length, 0, "nothing was written to Jira by the imports");

  // What a closed sprint did, through imports.
  const { states } = await issues.settings("owner", p.id);
  const doneState = states.find((state) => state.trigger === "finished")!.id, openState = states.find((state) => state.trigger === "opened")!.id;
  const { mappings } = (await jira.get("owner", p.id))!;
  await jira.mappings("owner", p.id, { ...mappings, statuses: { ...mappings.statuses, "1": openState, "2": doneState } });
  const isDone = { id: "2", name: "Done" }, isOpen = { id: "1", name: "Open" };
  const add = (id: string, title: string, field: unknown, extra: Record<string, unknown> = {}) => {
    const issue = remoteIssue(id, `TEAM-${id}`, title, field);
    Object.assign(issue.fields, { status: isDone }, extra);
    remotes.set(id, issue);
    return issue;
  };
  const week3 = jiraSprint(3, "Week 3", "active");
  const results = async (title: string) => {
    const issue = (await byTitle()).get(title)!;
    const { sprints: all } = await issues.settings("owner", p.id);
    return Object.fromEntries(Object.entries(issue.sprintResults!).map(([id, result]) => [all!.find((item) => item.id === id)!.name, result.outcome]));
  };
  // Closed without any date, by the same import: the close is before what the import writes.
  add("201", "Carried, undated", [jiraSprint(5, "Week 5", "closed"), week3]);
  await jira.import("owner", p.id, "201");
  assert.deepEqual(await results("Carried, undated"), { "Week 5": "open" });
  // Reopened in Jira, for one whose result wasn't saved yet: its completion time is used before it is cleared.
  const reopened = add("202", "Done in time, then reopened", [jiraSprint(6, "Week 6", "closed", { completeDate: "2026-11-20T15:00:00.000Z" }), week3], { resolutiondate: "2026-11-18T10:00:00.000Z" });
  await jira.import("owner", p.id, "202");
  assert.deepEqual(await results("Done in time, then reopened"), { "Week 6": "done" });
  await pool.query("UPDATE issue_sprints SET result = NULL, result_estimate = NULL, result_at = NULL");
  Object.assign(reopened.fields, { status: isOpen, resolutiondate: null });
  await jira.import("owner", p.id, "202");
  assert.equal((await byTitle()).get("Done in time, then reopened")!.stateId, openState);
  assert.deepEqual(await results("Done in time, then reopened"), { "Week 6": "done" });
  // A closed sprint that has only its end keeps it as the close when Jira sends a later one.
  await pool.query("UPDATE sprints SET completed_at = NULL, end_at = '2026-11-19T00:00:00Z' WHERE external_id = '6'");
  await jira.import("owner", p.id, "202");
  assert.equal(week("Week 6", (await issues.settings("owner", p.id)).sprints!).completedAt, "2026-11-19T00:00:00.000Z");
});

test("Burndown: what was left at the end of each day, against a straight line to the planned end", () => {
  const sprint = (extra: Partial<Sprint> = {}): Sprint => ({
    id: "s", projectId: "p", name: "Week 50", goal: "", state: "active", externalId: null, deletedAt: null,
    startAt: "2026-12-07T09:00:00.000Z", endAt: "2026-12-11T23:59:59.000Z", completedAt: null, ...extra,
  });
  const at = (day: number, hour = 12) => new Date(Date.UTC(2026, 11, day, hour)).toISOString();
  const issues = [
    { addedAt: null, closedAt: at(8) },
    { addedAt: at(1), closedAt: null },
    // Planned in the minute the sprint started: still the starting scope.
    { addedAt: "2026-12-07T09:00:30.000Z", closedAt: at(9) },
    { addedAt: at(8, 15), closedAt: null },
    // Finished before the sprint began: never work of this sprint.
    { addedAt: null, closedAt: at(5) },
  ];
  const now = new Date(at(9, 18));
  assert.deepEqual(sprintBurndown(sprint(), issues, now), {
    startScope: 3,
    added: 1,
    days: [
      { date: "2026-12-07", remaining: 3, ideal: 2.6 },
      { date: "2026-12-08", remaining: 3, ideal: 1.9 },
      { date: "2026-12-09", remaining: 2, ideal: 1.3 },
      { date: "2026-12-10", remaining: null, ideal: 0.6 },
      { date: "2026-12-11", remaining: null, ideal: 0 },
    ],
  });
  // Without a planned end there is no line to compare with, and the chart ends today.
  assert.deepEqual(sprintBurndown(sprint({ endAt: null }), issues, now)!.days.map((day) => [day.date, day.remaining, day.ideal]), [
    ["2026-12-07", 3, null], ["2026-12-08", 3, null], ["2026-12-09", 2, null],
  ]);
  // A closed sprint stops on the day it was closed, also when that was after the plan.
  const late = sprintBurndown(sprint({ state: "closed", completedAt: at(13, 10) }), issues, new Date(at(20)))!;
  assert.deepEqual(late.days.map((day) => day.date), ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"]);
  assert.deepEqual(late.days.map((day) => day.remaining), [3, 3, 2, 2, 2, 2, 2]);
  assert.deepEqual(late.days.slice(-3).map((day) => day.ideal), [0, 0, 0]);
  // A sprint planned by Moscow days (UTC+3) is drawn by Moscow days when the reader's offset is given: Monday to
  // Friday, with Tuesday's finish at 01:00 local counted on Tuesday. By UTC days it would start on Sunday.
  const moscow = sprint({ startAt: "2026-12-06T21:00:00.000Z", endAt: "2026-12-11T20:59:59.000Z" });
  const local = [{ addedAt: null, closedAt: "2026-12-07T22:00:00.000Z" }, { addedAt: null, closedAt: null }];
  const evening = new Date("2026-12-08T15:00:00.000Z");
  assert.deepEqual(
    sprintBurndown(moscow, local, evening, 180)!.days.map((day) => [day.date, day.remaining]),
    [["2026-12-07", 2], ["2026-12-08", 1], ["2026-12-09", null], ["2026-12-10", null], ["2026-12-11", null]],
  );
  assert.equal(sprintBurndown(moscow, local, evening)!.days[0]!.date, "2026-12-06");
  // A sprint that has not started has nothing to draw.
  assert.equal(sprintBurndown(sprint({ state: "planned" }), issues, now), null);
  assert.equal(sprintBurndown(sprint({ startAt: null }), issues, now), null);
});

test("Sprints for agents: managed over the API, reported in webhooks, with a burndown", async (t) => {
  const { db, pool } = await testDatabase(t, "test_sprints_api");
  const origin = "http://localhost:5173";
  const auth = createAuth(db, {
    appURL: origin,
    secret: "sprint-integration-test-secret-with-32-characters",
    sendResetEmail: async () => {},
    sendMagicLinkEmail: async () => {},
    sendVerificationEmail: async () => {},
  });
  const api = createAPI(auth, {
    db, appURL: origin,
    webhookOptions: { appURL: origin, encryptionKey: randomBytes(32), allowHttpLocalhost: true, allowPrivate: true, storeAllEvents: true },
  });
  const signUp = await api.request(`${origin}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ name: "Owner", email: "owner@example.test", password: "a long sprint test password" }),
  });
  assert.equal(signUp.status, 200);
  const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  await pool.query("UPDATE users SET email_verified = true");
  const trpc = async <T>(procedure: string, input: unknown, mutation = true) => {
    const r = await api.request(`${origin}/api/trpc/${procedure}${mutation ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`, {
      method: mutation ? "POST" : "GET",
      headers: { origin, cookie, "content-type": "application/json" },
      ...(mutation ? { body: JSON.stringify(input) } : {}),
    });
    assert.equal(r.status, 200, await r.clone().text());
    return ((await r.json()) as { result: { data: T } }).result.data;
  };
  const p = await trpc<ProjectSummary>("projects.create", { name: "Spectron", key: "SP" });
  await trpc<ProjectSummary>("projects.create", { name: "Other", key: "OT" });
  const states = (await trpc<IssueSettings>("issues.settings", { projectId: p.id }, false)).states;
  const { token } = await trpc<{ token: string }>("apiTokens.create", { name: "Agent", expiresInDays: 30 });
  const v1 = async <T>(method: string, path: string, body?: unknown, status = 200) => {
    const r = await api.request(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(r.status, status, await r.clone().text());
    return (await r.json()) as T;
  };
  type Progress = { total: number; done: number; open: number; cancelled: number };
  type PublicSprint = { id: string; name: string; state: string; goal: string; startAt: string | null; endAt: string | null; completedAt: string | null; issues: Progress };
  type Estimated = { estimateSeconds: { total: number; done: number; open: number } };
  type Detail = PublicSprint & { burndown: { startScope: number; added: number; approximate: boolean; days: { date: string; remaining: number | null; ideal: number | null }[] } | null };
  type Failure = { error: { code: string; message: string } };
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const events = async () =>
    (await pool.query("SELECT type, payload FROM webhook_events WHERE project_id = $1 ORDER BY created_at, id", [p.id])).rows
      .map((row: { type: string; payload: string }) => ({ type: row.type, ...(JSON.parse(row.payload) as { actor: { type: string }; subject: { type: string; id: string; title: string }; data: any; links: { api: string } }) }));
  const newEvents = async (seen: number) => (await events()).slice(seen);

  // Plan: a date alone means the whole day.
  const week50 = await v1<PublicSprint>("POST", "/projects/SP/sprints", { name: " Week 50 ", goal: "Ship sprints", startAt: day(-2), endAt: day(2) }, 201);
  assert.deepEqual(
    { name: week50.name, state: week50.state, goal: week50.goal, startAt: week50.startAt, endAt: week50.endAt, issues: week50.issues },
    { name: "Week 50", state: "planned", goal: "Ship sprints", startAt: `${day(-2)}T00:00:00.000Z`, endAt: `${day(2)}T23:59:59.000Z`, issues: { total: 0, done: 0, open: 0, cancelled: 0 } },
  );
  const week51 = await v1<PublicSprint>("POST", "/projects/SP/sprints", { name: "Week 51" }, 201);
  assert.equal(week51.startAt, null);
  for (const body of [{}, { name: " " }, { name: "Week 52", extra: true }, { name: "Backwards", startAt: day(2), endAt: day(-2) }, { name: "Not a date", startAt: "tomorrow" }])
    assert.ok([400, 422].includes((await api.request(`${origin}/api/v1/projects/SP/sprints`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    })).status), JSON.stringify(body));
  const edited = await v1<PublicSprint>("PATCH", "/projects/SP/sprints/week%2051", { goal: "Reports", endAt: `${day(9)}T16:00:00.000Z` });
  assert.deepEqual([edited.name, edited.goal, edited.startAt, edited.endAt], ["Week 51", "Reports", null, `${day(9)}T16:00:00.000Z`]);
  assert.equal((await v1<PublicSprint>("PATCH", `/projects/SP/sprints/${week51.id}`, { endAt: null })).endAt, null);
  assert.equal((await v1<PublicSprint>("PATCH", `/projects/SP/sprints/${week51.id}`, { name: "Week 51" })).goal, "Reports", "what is not sent stays");
  await v1<Failure>("PATCH", `/projects/SP/sprints/${week51.id}`, {}, 400);
  assert.match((await v1<Failure>("GET", "/projects/SP/sprints/Week%2099", undefined, 404)).error.message, /Week 99/);
  await v1<Failure>("GET", `/projects/OT/sprints/${week50.id}`, undefined, 404);
  await v1<Failure>("GET", "/projects/SP/sprints/active", undefined, 404);

  // Issues created into a sprint say so in their webhook; a later change of sprints is an event of its own.
  type PublicIssue = { id: string; key: string; sprints: { id: string; name: string; state: string }[] };
  const done = await v1<PublicIssue>("POST", "/issues", { project: "SP", title: "Done in time", sprints: ["Week 50"], estimateSeconds: 3600 }, 201);
  const late = await v1<PublicIssue>("POST", "/issues", { project: "SP", title: "Runs late", sprints: ["Week 50"], estimateSeconds: 7200 }, 201);
  const dropped = await v1<PublicIssue>("POST", "/issues", { project: "SP", title: "Dropped" }, 201);
  let seen = (await events()).length;
  const created = (await events()).filter((event) => event.type === "issue.created");
  assert.deepEqual(created.map((event) => event.data.issue.sprints), [
    [{ id: week50.id, name: "Week 50", state: "planned" }], [{ id: week50.id, name: "Week 50", state: "planned" }], [],
  ]);
  await v1<PublicIssue>("PATCH", `/issues/${dropped.key}`, { sprints: ["Week 50", "Week 51"] });
  await v1<PublicIssue>("PATCH", `/issues/${dropped.key}`, { sprints: ["Week 50"] });
  await v1<PublicIssue>("PATCH", `/issues/${dropped.key}`, { title: "Dropped later" });
  let fresh = await newEvents(seen);
  assert.deepEqual(fresh.map((event) => event.type), ["issue.sprint_changed", "issue.sprint_changed"], "an edit that keeps the sprints reports no sprint change");
  assert.deepEqual(
    fresh.map((event) => [event.subject.id, event.data.added.map((item: { name: string }) => item.name), event.data.removed.map((item: { name: string }) => item.name), event.data.sprints.map((item: { name: string }) => item.name)]),
    [[dropped.id, ["Week 50", "Week 51"], [], ["Week 50", "Week 51"]], [dropped.id, [], ["Week 51"], ["Week 50"]]],
  );
  assert.deepEqual(fresh[1]!.data.issue.sprints, [{ id: week50.id, name: "Week 50", state: "planned" }]);
  assert.equal(fresh[1]!.actor.type, "bot");
  seen += fresh.length;

  // Run: one sprint at a time; `active` then names it.
  await v1<Failure>("POST", "/projects/SP/sprints/Week%2050/close", undefined, 422);
  const started = await v1<PublicSprint>("POST", "/projects/SP/sprints/Week%2050/start");
  assert.deepEqual([started.state, started.startAt, started.issues], ["active", week50.startAt, { total: 3, done: 0, open: 3, cancelled: 0 }]);
  assert.match((await v1<Failure>("POST", `/projects/SP/sprints/${week51.id}/start`, undefined, 422)).error.message, /Close “Week 50” before starting another sprint/);
  fresh = await newEvents(seen);
  assert.deepEqual(fresh.map((event) => event.type), ["sprint.started"]);
  assert.deepEqual(fresh[0]!.subject, { type: "sprint", id: week50.id, title: "Week 50", url: `${origin}/#project/${p.id}/sprints` });
  assert.deepEqual({ ...fresh[0]!.data }, {
    sprint: { id: week50.id, name: "Week 50", state: "active", goal: "Ship sprints", start_at: week50.startAt, end_at: week50.endAt, completed_at: null },
    issues: { total: 3, done: 0, open: 3, cancelled: 0 },
  });
  assert.equal(fresh[0]!.links.api, `${origin}/api/v1/projects/SP/sprints/${week50.id}`);
  seen += fresh.length;

  const state = (trigger: string) => states.find((item) => item.trigger === trigger)!.name;
  await v1("PATCH", `/issues/${done.key}`, { status: state("finished") });
  await v1("PATCH", `/issues/${dropped.key}`, { status: state("cancelled") });
  const listed = await v1<{ sprints: PublicSprint[]; total: number }>("GET", "/projects/SP/sprints");
  assert.deepEqual(listed.sprints.map((sprint) => [sprint.name, sprint.state, sprint.issues]), [
    ["Week 50", "active", { total: 3, done: 1, open: 1, cancelled: 1 }],
    ["Week 51", "planned", { total: 0, done: 0, open: 0, cancelled: 0 }],
  ]);
  assert.equal(listed.total, 2);
  assert.deepEqual((await v1<{ sprints: PublicSprint[] }>("GET", "/projects/SP/sprints?state=planned")).sprints.map((sprint) => sprint.name), ["Week 51"]);
  assert.deepEqual((await v1<{ sprints: PublicSprint[]; total: number }>("GET", "/projects/SP/sprints?state=open&limit=1")).total, 2);
  await v1<Failure>("GET", "/projects/SP/sprints?state=running", undefined, 400);

  // The burndown: five planned days, three of them behind us; what joined after the start is counted apart.
  const running = await v1<Detail>("GET", "/projects/SP/sprints/active");
  assert.equal(running.id, week50.id);
  assert.deepEqual(running.issues, { total: 3, done: 1, open: 1, cancelled: 1 });
  const burndown = running.burndown!;
  assert.deepEqual(burndown.days.map((item) => item.date), [day(-2), day(-1), day(0), day(1), day(2)]);
  assert.deepEqual(burndown.days.map((item) => item.remaining), [0, 0, 1, null, null]);
  assert.deepEqual([burndown.startScope, burndown.added, burndown.days.at(-1)!.ideal], [0, 3, 0]);
  // A cancelled issue has no completion time of its own: its last change stands in, and the answer says so.
  assert.equal(burndown.approximate, true);
  assert.deepEqual(await trpc("sprints.burndown", { projectId: p.id, id: week50.id }, false), burndown);
  assert.equal((await v1<Detail>("GET", `/projects/SP/sprints/${week51.id}`)).burndown, null);

  // Close: unfinished work is also added to the next sprint, and each carried issue reports it.
  await v1<Failure>("POST", "/projects/SP/sprints/active/close", { moveUnfinishedTo: "Week 99" }, 422);
  await v1<Failure>("POST", "/projects/SP/sprints/active/close", { moveUnfinishedTo: "Week 50" }, 422);
  const closed = await v1<PublicSprint & { carriedOver: { count: number; to: { id: string; name: string } | null } }>(
    "POST", "/projects/SP/sprints/active/close", { moveUnfinishedTo: "week 51" });
  assert.deepEqual([closed.state, closed.issues, closed.carriedOver], ["closed", { total: 3, done: 1, open: 1, cancelled: 1 }, { count: 1, to: { id: week51.id, name: "Week 51" } }]);
  assert.ok(closed.completedAt);
  // Finished in the next sprint: not in this one, which keeps its numbers.
  assert.deepEqual((closed as unknown as Estimated).estimateSeconds, { total: 10800, done: 3600, open: 7200 });
  fresh = await newEvents(seen);
  assert.deepEqual(fresh.map((event) => event.type), ["issue.sprint_changed", "sprint.closed"]);
  assert.deepEqual(
    [fresh[0]!.subject.id, fresh[0]!.data.added, fresh[0]!.data.removed, fresh[0]!.data.sprints.map((item: { name: string; state: string }) => [item.name, item.state])],
    [late.id, [{ id: week51.id, name: "Week 51", state: "planned" }], [], [["Week 51", "planned"], ["Week 50", "closed"]]],
  );
  assert.deepEqual({ ...fresh[1]!.data }, {
    sprint: { id: week50.id, name: "Week 50", state: "closed", goal: "Ship sprints", start_at: week50.startAt, end_at: week50.endAt, completed_at: closed.completedAt },
    issues: { total: 3, done: 1, open: 1, cancelled: 1 },
    carried_over: { count: 1, to: { id: week51.id, name: "Week 51", state: "planned" } },
  });
  seen += fresh.length;
  await v1("PATCH", `/issues/${late.key}`, { status: state("finished") });
  const kept = await v1<Detail & Estimated>("GET", `/projects/SP/sprints/${week50.id}`);
  assert.deepEqual([kept.issues, kept.estimateSeconds, kept.burndown!.days.find((item) => item.date === day(0))!.remaining], [closed.issues, { total: 10800, done: 3600, open: 7200 }, 1]);
  await v1("PATCH", `/issues/${late.key}`, { status: state("opened") });
  seen = (await events()).length;
  // Closing without a body moves nothing.
  await v1<PublicSprint>("POST", `/projects/SP/sprints/${week51.id}/start`);
  const second = await v1<PublicSprint & { carriedOver: unknown }>("POST", "/projects/SP/sprints/active/close");
  assert.deepEqual([second.name, second.state, second.carriedOver], ["Week 51", "closed", { count: 0, to: null }]);
  fresh = await newEvents(seen);
  assert.deepEqual(fresh.map((event) => event.type), ["sprint.started", "sprint.closed"]);
  assert.deepEqual(fresh[1]!.data.carried_over, { count: 0, to: null });
  seen += fresh.length;
  assert.deepEqual((await v1<{ sprints: PublicSprint[] }>("GET", "/projects/SP/sprints?state=closed")).sprints.map((sprint) => sprint.name), ["Week 51", "Week 50"]);

  // Delete: the issues stay and report that they left the sprint.
  assert.deepEqual(await v1("DELETE", `/projects/SP/sprints/${week51.id}`), { deleted: { id: week51.id, name: "Week 51" } });
  await v1<Failure>("DELETE", `/projects/SP/sprints/${week51.id}`, undefined, 404);
  fresh = await newEvents(seen);
  assert.deepEqual(fresh.map((event) => [event.type, event.subject.id, event.data.removed.map((item: { name: string }) => item.name), event.data.sprints.map((item: { name: string }) => item.name)]), [
    ["issue.sprint_changed", late.id, ["Week 51"], ["Week 50"]],
  ]);
  assert.deepEqual((await v1<PublicIssue>("GET", `/issues/${late.key}`)).sprints.map((sprint) => sprint.name), ["Week 50"]);
});

test("A closed sprint keeps how its issues stood when it was closed", async (t) => {
  const { db, pool } = await testDatabase(t, "test_sprint_results");
  await db.insert(s.user).values({ id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true });
  const p = await createProjectService(db).create("owner", { name: "Spectron", key: "SP" });
  const issues = createIssueService(db), sprints = createSprintService(db);
  const { states } = await issues.settings("owner", p.id);
  const state = (trigger: string) => states.find((item) => item.trigger === trigger)!.id;
  const scope = (id: string) => ({ projectId: p.id, id });
  const first = await sprints.save("owner", { projectId: p.id, name: "Week 50" });
  const second = await sprints.save("owner", { projectId: p.id, name: "Week 51" });
  await sprints.start("owner", scope(first.id));
  const hour = 3600;
  const create = (title: string, hours: number | null, sprintIds = [first.id]) =>
    issues.create("owner", { projectId: p.id, title, sprintIds, estimateTime: hours && hours * hour });
  const listed = async (id: string) => (await issues.list("owner", p.id)).find((item) => item.id === id)!;
  const update = async (id: string, fields: { stateId?: string; estimateTime?: number | null }) =>
    issues.update("owner", { projectId: p.id, id, expectedUpdatedAt: (await listed(id)).updatedAt, ...fields });

  const done = await create("Done in time", 1), late = await create("Finished in the next sprint", 3);
  const reopened = await create("Reopened later", 2), dropped = await create("Dropped later", null), cancelled = await create("Cancelled", 8);
  for (const item of [done, reopened]) await update(item.id, { stateId: state("finished") });
  await update(cancelled.id, { stateId: state("cancelled") });
  const running = await sprints.get("owner", scope(first.id));
  assert.deepEqual([running.issues, running.estimate], [{ total: 5, done: 2, open: 2, cancelled: 1 }, { total: 6 * hour, done: 3 * hour, open: 3 * hour }]);
  assert.deepEqual((await listed(done.id)).sprintResults, {}, "a running sprint has no results yet");
  await sprints.close("owner", { ...scope(first.id), moveOpenTo: second.id });

  // Life goes on: none of this changes what the closed sprint did.
  await update(late.id, { estimateTime: 9 * hour });
  await update(late.id, { estimateTime: 5 * hour, stateId: state("finished") });
  await update(reopened.id, { stateId: state("in_progress") });
  await update(dropped.id, { stateId: state("cancelled"), estimateTime: hour });
  const closed = await sprints.get("owner", scope(first.id));
  assert.deepEqual([closed.issues, closed.estimate], [running.issues, running.estimate]);
  const totals = await sprints.totals("owner", p.id);
  assert.deepEqual(totals.get(first.id), { issues: running.issues, estimate: running.estimate });
  assert.deepEqual(totals.get(second.id), { issues: { total: 2, done: 1, open: 0, cancelled: 1 }, estimate: { total: 5 * hour, done: 5 * hour, open: 0 } });
  const results = async (id: string) => (await listed(id)).sprintResults;
  assert.deepEqual(await results(done.id), { [first.id]: { outcome: "done", estimate: hour } });
  assert.deepEqual(await results(late.id), { [first.id]: { outcome: "open", estimate: 3 * hour } });
  assert.deepEqual(await results(reopened.id), { [first.id]: { outcome: "done", estimate: 2 * hour } });
  assert.deepEqual(await results(dropped.id), { [first.id]: { outcome: "open", estimate: null } });
  assert.deepEqual(await results(cancelled.id), { [first.id]: { outcome: "cancelled", estimate: 8 * hour } });
  // The chart ends with what was not done, and every time in it is a recorded one.
  const burndown = (await sprints.burndown("owner", scope(first.id)))!;
  assert.deepEqual([burndown.days.at(-1)!.remaining, burndown.approximate], [2, false]);
  // All of it was saved by the close, so no later time can move it.
  const saved = (await pool.query("SELECT result, count(*)::int AS n, count(result_at)::int AS dated FROM issue_sprints WHERE sprint_id = $1 GROUP BY result ORDER BY result", [first.id])).rows;
  assert.deepEqual(saved, [{ result: "cancelled", n: 1, dated: 1 }, { result: "done", n: 2, dated: 2 }, { result: "open", n: 2, dated: 0 }]);

  // A sprint closed before results were saved reads the same from history.
  const forget = () => pool.query("UPDATE issue_sprints SET result = NULL, result_estimate = NULL, result_at = NULL WHERE sprint_id = $1", [first.id]);
  await forget();
  assert.deepEqual([(await sprints.get("owner", scope(first.id))).issues, (await sprints.get("owner", scope(first.id))).estimate], [running.issues, running.estimate]);
  assert.deepEqual(await sprints.burndown("owner", scope(first.id)), burndown);
  // The next change of an issue saves how it stood.
  await update(late.id, { estimateTime: 7 * hour });
  assert.deepEqual((await pool.query("SELECT result, result_estimate FROM issue_sprints WHERE sprint_id = $1 AND issue_id = $2", [first.id, late.id])).rows, [{ result: "open", result_estimate: 3 * hour }]);
  await forget();
  // A date that arrives later doesn't outweigh what was recorded: it was still open when this sprint was closed.
  await pool.query("ALTER TABLE issues DISABLE TRIGGER issue_resolved_at");
  await pool.query("UPDATE issues SET resolved_at = (SELECT completed_at FROM sprints WHERE id = $2) - interval '1 second' WHERE id = $1", [late.id, first.id]);
  assert.equal((await results(late.id))![first.id]!.outcome, "open");
  // In a sprint from Jira it does: Jira had it done in time, and only the import came after.
  await pool.query("UPDATE sprints SET external_id = '50' WHERE id = $1", [first.id]);
  assert.equal((await results(late.id))![first.id]!.outcome, "done");
  // Jira closing it again later, or without a date, doesn't move the close.
  const closedAt = async () => (await pool.query("SELECT completed_at FROM sprints WHERE id = $1", [first.id])).rows[0].completed_at.toISOString();
  const closeWas = await closedAt();
  for (const completedAt of [new Date(Date.now() + 86_400_000).toISOString(), null])
    await db.transaction((tx) => importJiraSprints(tx, p.id, late.id, [{ id: "50", name: "Week 50", goal: "", state: "closed", startAt: null, endAt: null, completedAt }]));
  assert.equal(await closedAt(), closeWas);
  await pool.query("UPDATE sprints SET external_id = NULL WHERE id = $1", [first.id]);

  // Edits next to the close count on their side of it, whatever the clocks say.
  const third = await sprints.save("owner", { projectId: p.id, name: "Week 52" });
  await sprints.start("owner", scope(third.id));
  const quick = await create("Finished just before the close", 1, [third.id]), after = await create("Finished just after it", 1, [third.id]);
  await issues.create("owner", { projectId: p.id, title: "Created cancelled", sprintIds: [third.id], stateId: state("cancelled") });
  await update(quick.id, { stateId: state("finished") });
  await sprints.close("owner", scope(third.id));
  await update(after.id, { stateId: state("finished") });
  await pool.query("UPDATE sprints SET completed_at = completed_at + interval '1 hour' WHERE id = $1", [third.id]);
  assert.deepEqual((await sprints.get("owner", scope(third.id))).issues, { total: 3, done: 1, open: 1, cancelled: 1 });
  // An issue made in its final status was never open: its creation is the time.
  assert.equal((await sprints.burndown("owner", scope(third.id)))!.approximate, false);
  await pool.query("ALTER TABLE issue_history DISABLE TRIGGER USER");

  // Issues imported after their sprint was closed have no history from then.
  const old = async (name: string, closedAt: string) => {
    const row = await sprints.save("owner", { projectId: p.id, name, startAt: "2026-01-01T00:00:00.000Z" });
    await pool.query("UPDATE sprints SET state = 'closed', completed_at = $2 WHERE id = $1", [row.id, closedAt]);
    return row.id;
  };
  const january = await old("January", "2026-01-31T00:00:00.000Z"), february = await old("February", "2026-02-28T00:00:00.000Z");
  // The completion time is kept by a trigger once it is set (switched off above); an import brings its own.
  const imported = async (title: string, trigger: string, resolvedAt: string | null, sprintIds: string[]) => {
    const row = await issues.create("owner", { projectId: p.id, title, sprintIds, stateId: state(trigger) });
    await pool.query("UPDATE issues SET resolved_at = $2 WHERE id = $1", [row.id, resolvedAt]);
    return Object.fromEntries(Object.entries((await results(row.id))!).map(([id, result]) => [id === january ? "january" : "february", result.outcome]));
  };
  assert.deepEqual(await imported("Dated", "finished", "2026-02-10T00:00:00.000Z", [january, february]), { january: "open", february: "done" });
  assert.deepEqual(await imported("Undated", "finished", null, [january, february]), { january: "open", february: "done" });
  assert.deepEqual(await imported("Dated in the first", "finished", "2026-01-10T00:00:00.000Z", [january, february]), { january: "done", february: "done" });
  assert.deepEqual(await imported("Only in one", "finished", null, [january]), { january: "done" });
  assert.deepEqual(await imported("Never finished", "opened", null, [january]), { january: "open" });
  const chart = (await sprints.burndown("owner", scope(january)))!;
  assert.deepEqual([chart.days.at(-1)!.remaining, (await sprints.get("owner", scope(january))).issues.open, chart.approximate], [3, 3, true]);

  // Edits after the import don't change what was imported.
  const outcomes = async (id: string) => {
    const found = (await results(id))!;
    return [found[january]?.outcome, found[february]?.outcome];
  };
  const importedAs = async (trigger: string, resolvedAt: string | null, sprintIds: string[]) => {
    await pool.query("ALTER TABLE issues DISABLE TRIGGER issue_resolved_at");
    const row = await issues.create("owner", { projectId: p.id, title: "Imported", sprintIds, stateId: state(trigger) });
    await pool.query("UPDATE issues SET resolved_at = $2 WHERE id = $1", [row.id, resolvedAt]);
    // Made here a creation records the number; an import's doesn't.
    await pool.query("UPDATE issue_history SET changes = changes - 'number' WHERE issue_id = $1", [row.id]);
    await pool.query("ALTER TABLE issues ENABLE TRIGGER issue_resolved_at");
    return row;
  };
  for (const [trigger, resolvedAt, sprintIds, to, expected] of [
    ["finished", null, [january], "in_progress", ["done", undefined]],
    ["finished", "2026-01-10T00:00:00.000Z", [january, february], "in_progress", ["done", "done"]],
    ["finished", "2026-02-10T00:00:00.000Z", [january], "in_progress", ["open", undefined]],
    ["opened", null, [january], "cancelled", ["open", undefined]],
  ] as const) {
    const row = await importedAs(trigger, resolvedAt, [...sprintIds]);
    assert.deepEqual(await outcomes(row.id), expected);
    await update(row.id, { stateId: state(to) });
    assert.deepEqual(await outcomes(row.id), expected, `${trigger}, ${resolvedAt}, then ${to}`);
  }
  // Moved between two done statuses before results were saved: the completion time is still the import's.
  const moved = await importedAs("finished", "2026-02-10T00:00:00.000Z", [january]);
  await pool.query("INSERT INTO issue_history (id, issue_id, actor_user_id, action, changes) VALUES ('moved', $1, 'owner', 'updated', $2)",
    [moved.id, { stateId: { before: state("finished"), after: state("finished") } }]);
  assert.deepEqual(await outcomes(moved.id), ["open", undefined]);
  // Tracker dates an issue's creation to where it came from. Put in a closed sprint later, it has no history from then.
  const tracker = await importedAs("finished", null, [january, february]);
  await pool.query("UPDATE issue_history SET created_at = '2025-12-01' WHERE issue_id = $1", [tracker.id]);
  assert.deepEqual(await outcomes(tracker.id), ["open", "done"]);
  // One made here keeps its history, also once it was sent to Jira or Tracker.
  const sent = await issues.create("owner", { projectId: p.id, title: "Sent to Tracker", sprintIds: [january, february], stateId: state("finished") });
  await pool.query("UPDATE issues SET external_id = 'T-1' WHERE id = $1", [sent.id]);
  await pool.query("UPDATE issue_history SET created_at = '2025-12-01' WHERE issue_id = $1", [sent.id]);
  assert.deepEqual(await outcomes(sent.id), ["done", "done"]);

  // A close that was never dated: its end stands in, and stays the close when the end is taken away.
  await pool.query("UPDATE sprints SET completed_at = NULL, end_at = '2026-01-31' WHERE id = $1", [january]);
  const before = (await sprints.get("owner", scope(january))).issues;
  const chartEnds = async () => (await sprints.burndown("owner", scope(january)))!.days.at(-1)!.date;
  assert.equal(await chartEnds(), "2026-01-31");
  const undated = await sprints.save("owner", { projectId: p.id, id: january, name: "January", endAt: null });
  assert.equal(undated.completedAt, "2026-01-31T00:00:00.000Z");
  assert.deepEqual((await sprints.get("owner", scope(january))).issues, before);
  assert.equal(await chartEnds(), "2026-01-31");
});
