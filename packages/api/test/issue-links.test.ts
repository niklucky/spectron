import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema as s } from "@spectron/db";
import { and, eq } from "drizzle-orm";
import { createExportService, createFileService, createIssueService, createJiraService, createProjectService, createTrackerService } from "@spectron/backend";
import { exportActions } from "@spectron/shared";
import type { JiraIssue, JiraIssueLink } from "../../backend/src/integrations/jira-client";

const secret = "test-integration-secret-at-least-32-characters";
const databaseUrl = process.env.TEST_DATABASE_URL || "postgresql://spectron:spectron@127.0.0.1:5442/spectron";

test("Issue links: local linking and Jira link import", async (t) => {
  const admin = createDatabase(databaseUrl);
  const name = `test_links_${randomUUID().replaceAll("-", "")}`;
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  const root = await mkdtemp(join(tmpdir(), "spectron-links-"));
  const fetchBefore = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = fetchBefore;
    await pool.end();
    await admin.pool.query(`DROP DATABASE "${name}"`);
    await admin.pool.end();
    await rm(root, { recursive: true, force: true });
  });
  await migrateDatabase(db);
  await db.insert(s.user).values([
    { id: "owner", name: "Owner", email: "owner@test.invalid" },
    { id: "member", name: "Member", email: "member@test.invalid" },
    { id: "outsider", name: "Outsider", email: "outside@test.invalid" },
  ]);
  const projects = createProjectService(db);
  const issues = createIssueService(db);
  const jira = createJiraService(db, createFileService(db, { root }), secret);
  const p = await projects.create("owner", { name: "Links", key: "SP" });
  const other = await projects.create("owner", { name: "Other", key: "OT" });
  await db.insert(s.projectMember).values({ projectId: p.id, userId: "member", role: "member" });
  const linksOf = async (id: string, projectId = p.id) =>
    (await issues.list("owner", projectId)).find(i => i.id === id)!.links;

  await t.test("local links read as Related from both ends and can be removed", async () => {
    const a = await issues.create("owner", { projectId: p.id, title: "A" });
    const b = await issues.create("owner", { projectId: p.id, title: "B" });
    const foreign = await issues.create("owner", { projectId: other.id, title: "Elsewhere" });
    await assert.rejects(issues.link("owner", p.id, a.id, a.id), /itself/);
    await assert.rejects(issues.link("outsider", p.id, a.id, b.id), /not found/i);
    await assert.rejects(issues.link("owner", p.id, a.id, foreign.id), /not found/i);

    const link = await issues.link("member", p.id, a.id, b.id);
    assert.deepEqual(await linksOf(a.id), [{ id: link.id, issueId: b.id, external: null, label: null, fromJira: false }]);
    assert.deepEqual(await linksOf(b.id), [{ id: link.id, issueId: a.id, external: null, label: null, fromJira: false }]);
    await assert.rejects(issues.link("owner", p.id, b.id, a.id), /already linked/);

    await assert.rejects(issues.unlink("outsider", p.id, link.id), /not found/i);
    await assert.rejects(issues.unlink("owner", other.id, link.id), /not found/i);
    await db.update(s.issue).set({ deletedAt: new Date() }).where(eq(s.issue.id, b.id));
    await assert.rejects(issues.unlink("owner", p.id, link.id), /Restore the issue/);
    await db.update(s.issue).set({ deletedAt: null }).where(eq(s.issue.id, b.id));
    await issues.unlink("member", p.id, link.id);
    assert.deepEqual(await linksOf(a.id), []);
    assert.deepEqual(await linksOf(b.id), []);
  });

  await t.test("Jira links import with their wording and resolve when both ends arrive", async () => {
    const blocks = { id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" };
    const relates = { id: "2", name: "Relates", inward: "relates to", outward: "relates to" };
    const ref = (id: string, key: string, summary: string, done = false) => ({
      id, key, fields: { summary, status: { id: done ? "3" : "1", name: done ? "Done" : "Open", statusCategory: { key: done ? "done" : "new" } } },
    });
    const issue = (id: string, key: string, summary: string, issuelinks: JiraIssueLink[]): JiraIssue => ({
      id, key,
      fields: { project: { key: "TEAM" }, summary, status: { id: "1", name: "Open" }, issuelinks, created: "2026-01-01T10:00:00Z" },
    });
    const remote = new Map<string, JiraIssue>([
      ["100", issue("100", "TEAM-1", "Empty ticket", [
        { id: "9001", type: blocks, outwardIssue: ref("101", "TEAM-2", "Real work") },
        { id: "9002", type: relates, inwardIssue: ref("555", "OPS-7", "Elsewhere", true) },
      ])],
      ["101", issue("101", "TEAM-2", "Real work", [
        { id: "9001", type: blocks, inwardIssue: ref("100", "TEAM-1", "Empty ticket") },
      ])],
    ]);
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const json = (v: unknown) => Response.json(v);
      if (path.endsWith("/project/TEAM")) return json({ id: "10", key: "TEAM", name: "Team" });
      if (path.endsWith("/project/TEAM/statuses")) return json([{ id: "10001", name: "Task", statuses: [{ id: "1", name: "Open" }] }]);
      if (path.endsWith("/priority")) return json([]);
      if (path.endsWith("/field")) return json([]);
      if (path.endsWith("/user/assignable/search")) return json([]);
      const match = path.match(/\/issue\/([^/]+)(.*)/);
      if (match && (init?.method ?? "GET") === "GET") {
        if (match[2] === "/comment") return json({ comments: [], total: 0, startAt: 0, maxResults: 50 });
        if (match[2] === "/worklog") return json({ worklogs: [], total: 0, startAt: 0, maxResults: 50 });
        if (!match[2]) return json(remote.get(match[1]!));
      }
      throw new Error(`Unexpected Jira request ${init?.method ?? "GET"} ${path}`);
    };
    await jira.save("owner", p.id, {
      baseUrl: "https://team.atlassian.net", projectKey: "TEAM", email: "jira@example.test", apiToken: "token", issueTypeId: "10001",
    });

    const first = await jira.import("owner", p.id, "100");
    assert.deepEqual((await linksOf(first.id))!.map(({ id: _, ...l }) => l), [
      { issueId: null, external: { key: "TEAM-2", title: "Real work", status: "Open", done: false }, label: "blocks", fromJira: true },
      { issueId: null, external: { key: "OPS-7", title: null, status: null, done: false }, label: "relates to", fromJira: true },
    ]);
    assert.ok(!JSON.stringify(await db.select().from(s.issueLink)).includes("Elsewhere"), "other Jira projects keep only the key");
    await jira.import("owner", p.id, "100");
    assert.equal((await linksOf(first.id))!.length, 2, "re-importing doesn't duplicate links");
    // A link row removed behind the sync's back (its record left over) is recreated.
    await db.delete(s.issueLink).where(eq(s.issueLink.id, (await linksOf(first.id))![0]!.id));
    await jira.import("owner", p.id, "100");
    assert.equal((await linksOf(first.id))!.length, 2);

    // A Spectron link and a Jira link between the same issues coexist, in either order,
    // and removing the Jira link keeps the Spectron one.
    const premade = await issues.create("owner", { projectId: p.id, title: "Premade" });
    await db.insert(s.integrationRecord).values({ integrationId: (await jira.get("owner", p.id))!.id, kind: "issue", localId: premade.id, externalId: "101" });
    await issues.link("owner", p.id, first.id, premade.id);
    await jira.import("owner", p.id, "100");
    assert.deepEqual((await linksOf(first.id))!.filter(l => l.issueId === premade.id).map(l => [l.label, l.fromJira]), [["blocks", true], [null, false]]);
    await assert.rejects(issues.link("owner", p.id, premade.id, first.id), /already linked/);
    const jiraOnly = remote.get("100")!.fields.issuelinks!;
    remote.get("100")!.fields.issuelinks = jiraOnly.filter(l => l.id !== "9001");
    await jira.import("owner", p.id, "100");
    assert.deepEqual((await linksOf(first.id))!.filter(l => l.issueId === premade.id).map(l => [l.label, l.fromJira]), [[null, false]]);
    remote.get("100")!.fields.issuelinks = jiraOnly;
    await db.delete(s.integrationRecord).where(eq(s.integrationRecord.localId, premade.id));
    await db.delete(s.issueLink);
    await db.delete(s.integrationRecord).where(eq(s.integrationRecord.kind, "link"));
    await jira.import("owner", p.id, "100");

    const second = await jira.import("owner", p.id, "101");
    const fromFirst = (await linksOf(first.id))!;
    const fromSecond = (await linksOf(second.id))!;
    assert.deepEqual(fromFirst.find(l => l.label === "blocks"), { id: fromFirst[0]!.id, issueId: second.id, external: null, label: "blocks", fromJira: true });
    assert.deepEqual(fromSecond, [{ id: fromFirst[0]!.id, issueId: first.id, external: null, label: "is blocked by", fromJira: true }]);
    assert.equal((await db.select().from(s.issueLink)).length, 2, "the external end became the local issue");

    await assert.rejects(issues.unlink("owner", p.id, fromSecond[0]!.id), /comes from Jira/);

    // A response without the field says nothing about removals.
    const withLinks = remote.get("101")!.fields.issuelinks!;
    delete remote.get("101")!.fields.issuelinks;
    await jira.import("owner", p.id, "101");
    assert.equal((await linksOf(second.id))!.length, 1);
    remote.get("101")!.fields.issuelinks = withLinks;
    const local = await issues.create("owner", { projectId: p.id, title: "Local" });
    await issues.link("owner", p.id, local.id, first.id);

    // Removing the link in Jira removes it from both ends here; local links stay.
    remote.get("101")!.fields.issuelinks = [];
    await jira.import("owner", p.id, "101");
    assert.deepEqual(await linksOf(second.id), []);
    assert.deepEqual((await linksOf(first.id))!.map(l => l.external?.key ?? l.issueId), ["OPS-7", local.id]);
    // An issue imported without its links still picks up links that point at it.
    remote.get("100")!.fields.issuelinks!.push({ id: "9003", type: blocks, outwardIssue: ref("102", "TEAM-3", "Later") });
    remote.set("102", issue("102", "TEAM-3", "Later", []));
    delete remote.get("102")!.fields.issuelinks;
    await jira.import("owner", p.id, "100");
    const third = await jira.import("owner", p.id, "102");
    assert.deepEqual((await linksOf(third.id))!.map(l => [l.issueId, l.label]), [[first.id, "is blocked by"]]);

    // A linked issue moved to another Jira project is no longer its old local copy.
    remote.get("100")!.fields.issuelinks!.find(l => l.id === "9003")!.outwardIssue = ref("102", "OPS-9", "Moved");
    await jira.import("owner", p.id, "100");
    assert.deepEqual(await linksOf(third.id), []);
    assert.ok((await linksOf(first.id))!.some(l => l.label === "blocks" && JSON.stringify(l.external) === JSON.stringify({ key: "OPS-9", title: null, status: null, done: false })));
  });
});

test("Issue links: Spectron links are sent to Jira through export", async (t) => {
  const admin = createDatabase(databaseUrl);
  const name = `test_link_push_${randomUUID().replaceAll("-", "")}`;
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  const root = await mkdtemp(join(tmpdir(), "spectron-link-push-"));
  const fetchBefore = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = fetchBefore;
    await pool.end();
    await admin.pool.query(`DROP DATABASE "${name}"`);
    await admin.pool.end();
    await rm(root, { recursive: true, force: true });
  });
  await migrateDatabase(db);
  await db.insert(s.user).values([
    { id: "owner", name: "Owner", email: "owner@test.invalid" },
    { id: "member", name: "Member", email: "member@test.invalid" },
  ]);
  const projects = createProjectService(db);
  const issues = createIssueService(db);
  const jira = createJiraService(db, createFileService(db, { root }), secret);
  const exports = createExportService(db, jira, createTrackerService(db, secret));
  const p = await projects.create("owner", { name: "Push", key: "SP" });
  await db.insert(s.projectMember).values({ projectId: p.id, userId: "member", role: "member" });
  const linksOf = async (id: string) => (await issues.list("owner", p.id)).find(i => i.id === id)!.links!;
  const jobs = async (action: string) => (await exports.get("owner", p.id, "jira")).entries.filter(e => e.action === action);

  // Jira keeps links as { from, to }: `from` reads the outward wording.
  const types = [
    { id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" },
    { id: "2", name: "Relates", inward: "relates to", outward: "relates to" },
  ];
  const keys: Record<string, string> = { "100": "TEAM-1", "101": "TEAM-2", "102": "TEAM-3" };
  let remoteLinks: { id: string; type: typeof types[number]; from: string; to: string }[] = [];
  let sequence = 9000, creates = 0, deletes = 0;
  let failCreate: "" | "forbidden" | "lost" = "";
  let linkTypes = types, failDelete = 0;
  // Runs while Jira is creating a link, before it answers.
  let duringCreate: (() => Promise<unknown>) | null = null;
  const ref = (id: string) => ({ id, key: keys[id]!, fields: { summary: keys[id]!, status: { id: "1", name: "Open" } } });
  const issuelinks = (id: string): JiraIssueLink[] => remoteLinks.flatMap((l): JiraIssueLink[] =>
    l.from === id ? [{ id: l.id, type: l.type, outwardIssue: ref(l.to) }] : l.to === id ? [{ id: l.id, type: l.type, inwardIssue: ref(l.from) }] : []);
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const json = (v: unknown, status = 200) => Response.json(v, { status });
    if (path.endsWith("/project/TEAM")) return json({ id: "10", key: "TEAM", name: "Team" });
    if (path.endsWith("/project/TEAM/statuses")) return json([{ id: "10001", name: "Task", statuses: [{ id: "1", name: "Open" }] }]);
    if (path.endsWith("/priority") || path.endsWith("/field") || path.endsWith("/user/assignable/search")) return json([]);
    if (path.endsWith("/issueLinkType")) return json({ issueLinkTypes: linkTypes });
    if (path.endsWith("/issueLink") && method === "POST") {
      creates++;
      if (failCreate === "forbidden") { failCreate = ""; return json({ errorMessages: ["No permission"] }, 403); }
      const body = JSON.parse(String(init!.body));
      remoteLinks.push({ id: String(++sequence), type: types.find(x => x.id === body.type.id)!, from: body.inwardIssue.id, to: body.outwardIssue.id });
      if (failCreate === "lost") { failCreate = ""; throw new Error("socket hang up"); }
      const hook = duringCreate;
      duringCreate = null;
      await hook?.();
      return new Response(null, { status: 201 });
    }
    const removed = path.match(/\/issueLink\/([^/]+)$/);
    if (removed && method === "DELETE") {
      if (failDelete) { const status = failDelete; failDelete = 0; return json({ errorMessages: ["Delete failed"] }, status); }
      deletes++;
      remoteLinks = remoteLinks.filter(l => l.id !== removed[1]);
      return new Response(null, { status: 204 });
    }
    const match = path.match(/\/issue\/([^/]+)(.*)/);
    if (match && method === "GET") {
      if (match[2] === "/comment") return json({ comments: [], total: 0, startAt: 0, maxResults: 50 });
      if (match[2] === "/worklog") return json({ worklogs: [], total: 0, startAt: 0, maxResults: 50 });
      const id = match[1]!;
      if (!match[2] && keys[id]) return json({
        id, key: keys[id], fields: { project: { key: "TEAM" }, summary: keys[id], status: { id: "1", name: "Open" }, issuelinks: issuelinks(id), created: "2026-01-01T10:00:00Z" },
      } satisfies JiraIssue);
    }
    throw new Error(`Unexpected Jira request ${method} ${path}`);
  };
  await jira.save("owner", p.id, {
    baseUrl: "https://team.atlassian.net", projectKey: "TEAM", email: "jira@example.test", apiToken: "token", issueTypeId: "10001",
  });
  const first = await jira.import("owner", p.id, "100");
  const second = await jira.import("owner", p.id, "101");
  const third = await jira.import("owner", p.id, "102");
  const localOnly = await issues.create("owner", { projectId: p.id, title: "Not in Jira" });
  const config = { mode: "on_save" as const, intervalMinutes: 15 as const, actions: [...exportActions] };
  await exports.save("owner", p.id, "jira", config);

  await t.test("a link between two Jira issues is created there as Relates and imports as the same link", async () => {
    const link = await issues.link("member", p.id, first.id, second.id);
    await exports.tick();
    assert.equal(creates, 1);
    assert.deepEqual(remoteLinks.map(l => [l.type.name, l.from, l.to]), [["Relates", "100", "101"]]);
    assert.deepEqual(await linksOf(first.id), [{ id: link.id, issueId: second.id, external: null, label: "relates to", fromJira: false }]);
    assert.deepEqual(await linksOf(second.id), [{ id: link.id, issueId: first.id, external: null, label: "relates to", fromJira: false }]);
    await jira.import("owner", p.id, "100");
    await jira.import("owner", p.id, "101");
    assert.deepEqual((await db.select().from(s.issueLink)).map(l => [l.id, l.source]), [[link.id, "spectron"]], "re-import keeps one row");
    // Still one Spectron link per pair after it got Jira's wording.
    await assert.rejects(issues.link("owner", p.id, second.id, first.id), /already linked/);
  });

  await t.test("removing a sent link deletes it in Jira, and imports don't bring it back meanwhile", async () => {
    const [link] = await linksOf(first.id);
    await exports.save("owner", p.id, "jira", { ...config, mode: "off" });
    await assert.rejects(issues.unlink("member", p.id, link!.id), /Turn on link deletion/);
    await exports.save("owner", p.id, "jira", { ...config, mode: "scheduled" });
    await issues.unlink("member", p.id, link!.id);
    assert.deepEqual(await linksOf(first.id), []);
    await jira.import("owner", p.id, "100");
    assert.deepEqual(await linksOf(first.id), [], "the pending deletion isn't re-imported");
    await db.update(s.exportSetting).set({ nextRunAt: new Date(0) });
    await exports.tick();
    assert.equal(deletes, 1);
    assert.deepEqual(remoteLinks, []);
    assert.deepEqual(await db.select().from(s.integrationRecord).where(eq(s.integrationRecord.kind, "link")), []);
    await exports.save("owner", p.id, "jira", config);
  });

  await t.test("a link to an issue that isn't in Jira stays in Spectron", async () => {
    const link = await issues.link("owner", p.id, first.id, localOnly.id);
    await exports.tick();
    assert.equal(creates, 1);
    assert.equal((await jobs("link.create")).find(j => j.entityId === link.id)?.status, "succeeded");
    assert.deepEqual((await linksOf(localOnly.id)).map(l => [l.label, l.fromJira]), [[null, false]]);
    await issues.unlink("owner", p.id, link.id);
    assert.equal((await jobs("link.delete")).length, 1, "nothing to delete in Jira");
  });

  await t.test("an existing Relates link in Jira is adopted instead of duplicated", async () => {
    remoteLinks.push({ id: "8000", type: types[1]!, from: "102", to: "100" });
    const link = await issues.link("owner", p.id, first.id, third.id);
    await exports.tick();
    assert.equal(creates, 1);
    const [rec] = await db.select().from(s.integrationRecord).where(and(eq(s.integrationRecord.kind, "link"), eq(s.integrationRecord.localId, link.id)));
    assert.equal(rec?.externalId, "8000");
    await jira.import("owner", p.id, "102");
    assert.deepEqual((await linksOf(third.id)).map(l => [l.id, l.label, l.fromJira]), [[link.id, "relates to", false]]);
  });

  await t.test("Jira failures fail the export; a lost response is adopted on retry", async () => {
    remoteLinks = [];
    await db.delete(s.integrationRecord).where(eq(s.integrationRecord.kind, "link"));
    await db.delete(s.issueLink);
    failCreate = "forbidden";
    const link = await issues.link("owner", p.id, second.id, third.id);
    await exports.tick();
    let [job] = (await jobs("link.create")).filter(j => j.entityId === link.id);
    assert.equal(job?.status, "failed");
    assert.match(job!.error!, /Jira request failed \(403\)/);
    assert.deepEqual((await linksOf(second.id)).map(l => l.label), [null], "the link stays in Spectron until it is sent");

    failCreate = "lost";
    await exports.retry("owner", p.id, "jira", job!.id);
    await exports.tick();
    [job] = (await jobs("link.create")).filter(j => j.entityId === link.id);
    assert.equal(job?.status, "failed");
    await exports.retry("owner", p.id, "jira", job!.id);
    await exports.tick();
    assert.equal(creates, 3, "the retry finds the link Jira already made");
    assert.equal(remoteLinks.length, 1);
    assert.deepEqual((await linksOf(second.id)).map(l => l.label), ["relates to"]);
  });

  await t.test("links imported from Jira stay read-only", async () => {
    remoteLinks.push({ id: "8100", type: types[0]!, from: "100", to: "101" });
    await jira.import("owner", p.id, "100");
    const imported = (await linksOf(first.id)).find(l => l.label === "blocks")!;
    assert.equal(imported.fromJira, true);
    await assert.rejects(issues.unlink("owner", p.id, imported.id), /comes from Jira/);
    assert.equal(deletes, 1);
  });

  const reset = async () => {
    remoteLinks = [];
    await db.delete(s.integrationRecord).where(eq(s.integrationRecord.kind, "link"));
    await db.delete(s.issueLink);
  };
  const jobOf = async (action: string, entityId: string) => (await jobs(action)).find(j => j.entityId === entityId)!;
  const linkRecords = async () => (await db.select().from(s.integrationRecord).where(eq(s.integrationRecord.kind, "link"))).map(r => [r.localId, r.externalId, r.localHash === "removed"]);

  await t.test("without a Relates type in Jira the export fails instead of using another type", async () => {
    await reset();
    linkTypes = [types[0]!];
    const link = await issues.link("owner", p.id, first.id, second.id);
    await exports.tick();
    const job = await jobOf("link.create", link.id);
    assert.equal(job.status, "failed");
    assert.match(job.error!, /no "Relates" link type/);
    assert.equal(remoteLinks.length, 0);
    linkTypes = types;
    await exports.retry("owner", p.id, "jira", job.id);
    await exports.tick();
    assert.deepEqual(remoteLinks.map(l => l.type.name), ["Relates"]);
  });

  await t.test("a Relates link imported from Jira first is taken over by the Spectron link of the pair", async () => {
    await reset();
    remoteLinks.push({ id: "8200", type: types[1]!, from: "100", to: "101" });
    await jira.import("owner", p.id, "100");
    assert.deepEqual((await linksOf(first.id)).map(l => [l.label, l.fromJira]), [["relates to", true]]);
    const before = creates;
    const link = await issues.link("owner", p.id, first.id, second.id);
    await exports.tick();
    assert.equal(creates, before, "adopted, not duplicated");
    assert.deepEqual((await db.select().from(s.issueLink)).map(l => [l.id, l.source]), [[link.id, "spectron"]]);
    assert.deepEqual(await linkRecords(), [[link.id, "8200", false]]);
    assert.deepEqual(await linksOf(first.id), [{ id: link.id, issueId: second.id, external: null, label: "relates to", fromJira: false }]);
    await issues.unlink("owner", p.id, link.id);
    await exports.tick();
    assert.deepEqual(remoteLinks, [], "unlinking deletes it in Jira, as in the other order");
    assert.deepEqual(await linkRecords(), []);
  });

  await t.test("re-linking while the Jira deletion waits takes the Jira link over", async () => {
    await reset();
    const old = await issues.link("owner", p.id, first.id, second.id);
    await exports.tick();
    const [remote] = remoteLinks;
    failDelete = 403;
    await issues.unlink("owner", p.id, old.id);
    await exports.tick();
    const deletion = await jobOf("link.delete", old.id);
    assert.equal(deletion.status, "failed");
    await jira.import("owner", p.id, "100");
    assert.deepEqual(await linksOf(first.id), [], "the waiting deletion still hides the Jira link");

    const before = creates;
    const link = await issues.link("owner", p.id, first.id, second.id);
    await exports.tick();
    assert.equal((await jobOf("link.create", link.id)).status, "succeeded");
    assert.equal(creates, before);
    assert.deepEqual(await linkRecords(), [[link.id, remote!.id, false]]);
    await exports.retry("owner", p.id, "jira", deletion.id);
    await exports.tick();
    assert.equal((await jobOf("link.delete", old.id)).status, "succeeded");
    assert.deepEqual(remoteLinks.map(l => l.id), [remote!.id], "the old deletion leaves the new link alone");
    assert.deepEqual((await linksOf(first.id)).map(l => [l.id, l.label]), [[link.id, "relates to"]]);
  });

  await t.test("cancelling a waiting deletion shows the Jira link again", async () => {
    const [link] = await linksOf(first.id);
    failDelete = 403;
    await issues.unlink("owner", p.id, link!.id);
    await exports.tick();
    assert.equal((await jobOf("link.delete", link!.id)).status, "failed");
    await exports.save("owner", p.id, "jira", { ...config, mode: "off" });
    assert.equal((await jobOf("link.delete", link!.id)).status, "cancelled");
    assert.deepEqual(await linkRecords(), []);
    await jira.import("owner", p.id, "100");
    assert.deepEqual((await linksOf(first.id)).map(l => [l.label, l.fromJira]), [["relates to", true]], "it is still in Jira");
    await exports.save("owner", p.id, "jira", config);
  });

  await t.test("a link removed while it is being sent is taken back in Jira, also after a failed attempt", async () => {
    await reset();
    const link = await issues.link("owner", p.id, first.id, second.id);
    duringCreate = () => issues.unlink("owner", p.id, link.id);
    failDelete = 500;
    await exports.tick();
    const job = await jobOf("link.create", link.id);
    assert.equal(job.status, "pending", "a failed take-back retries");
    assert.equal(remoteLinks.length, 1);
    assert.deepEqual(await linkRecords(), [[link.id, remoteLinks[0]!.id, true]]);
    await jira.import("owner", p.id, "100");
    assert.deepEqual(await linksOf(first.id), [], "imports don't bring it back meanwhile");
    await db.update(s.exportJob).set({ availableAt: new Date(0) }).where(eq(s.exportJob.id, job.id));
    await exports.tick();
    assert.equal((await jobOf("link.create", link.id)).status, "succeeded");
    assert.deepEqual(remoteLinks, []);
    assert.deepEqual(await linkRecords(), []);
  });

  await t.test("a link waits for an issue that is still being sent to Jira", async () => {
    await reset();
    const [setting] = await db.select().from(s.exportSetting);
    const [issueJob] = await db.insert(s.exportJob).values({
      settingId: setting!.id, issueId: localOnly.id, entityId: localOnly.id, action: "issue.create", availableAt: new Date(Date.now() + 60_000),
    }).returning();
    const link = await issues.link("owner", p.id, first.id, localOnly.id);
    await exports.tick();
    const job = await jobOf("link.create", link.id);
    assert.equal(job.status, "pending");
    assert.match(job.error!, /still being sent to Jira/);

    // The issue arrives in Jira.
    keys["103"] = "TEAM-4";
    const [integration] = await db.select().from(s.jiraIntegration);
    await db.insert(s.integrationRecord).values({ integrationId: integration!.id, kind: "issue", localId: localOnly.id, externalId: "103" });
    await db.update(s.exportJob).set({ status: "succeeded" }).where(eq(s.exportJob.id, issueJob!.id));
    await db.update(s.exportJob).set({ availableAt: new Date(0) }).where(eq(s.exportJob.id, job.id));
    await exports.tick();
    assert.equal((await jobOf("link.create", link.id)).status, "succeeded");
    assert.deepEqual(remoteLinks.map(l => [l.type.name, l.from, l.to]), [["Relates", "100", "103"]]);
  });
});
