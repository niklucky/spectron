import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema as s } from "@spectron/db";
import { eq } from "drizzle-orm";
import { createFileService, createIssueService, createJiraService, createProjectService } from "@spectron/backend";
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
    { id: "neighbor", name: "Neighbor", email: "neighbor@test.invalid" },
  ]);
  const projects = createProjectService(db);
  const issues = createIssueService(db);
  const jira = createJiraService(db, createFileService(db, { root }), secret);
  const p = await projects.create("owner", { name: "Links", key: "SP" });
  const other = await projects.create("owner", { name: "Other", key: "OT" });
  await db.insert(s.projectMember).values([
    { projectId: p.id, userId: "member", role: "member" },
    { projectId: other.id, userId: "neighbor", role: "member" },
  ]);
  const linksOf = async (id: string, projectId = p.id, userId = "owner") =>
    (await issues.list(userId, projectId)).find(i => i.id === id)!.links;
  // How a link shows the other issue: enough to open it without its project loaded.
  const shown = async (row: { projectId: string; key: string; title: string; stateId: string }) => {
    const state = (await issues.settings("owner", row.projectId)).states.find(st => st.id === row.stateId)!;
    return { projectId: row.projectId, key: row.key, title: row.title, state: { name: state.name, trigger: state.trigger, color: state.color } };
  };

  await t.test("local links read as Related from both ends and can be removed", async () => {
    const a = await issues.create("owner", { projectId: p.id, title: "A" });
    const b = await issues.create("owner", { projectId: p.id, title: "B" });
    await assert.rejects(issues.link("owner", p.id, a.id, a.id), /itself/);
    await assert.rejects(issues.link("outsider", p.id, a.id, b.id), /not found/i);
    await assert.rejects(issues.link("owner", p.id, a.id, "missing-issue"), /not found/i);

    const link = await issues.link("member", p.id, a.id, b.id);
    assert.deepEqual(link, { id: link.id, issueId: b.id, issue: await shown(b), external: null, label: null, fromJira: false });
    assert.deepEqual(await linksOf(a.id), [{ id: link.id, issueId: b.id, issue: await shown(b), external: null, label: null, fromJira: false }]);
    assert.deepEqual(await linksOf(b.id), [{ id: link.id, issueId: a.id, issue: await shown(a), external: null, label: null, fromJira: false }]);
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
      { issueId: null, issue: null, external: { key: "TEAM-2", title: "Real work", status: "Open", done: false }, label: "blocks", fromJira: true },
      { issueId: null, issue: null, external: { key: "OPS-7", title: null, status: null, done: false }, label: "relates to", fromJira: true },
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
    const [firstRow, secondRow] = await Promise.all([first.id, second.id].map(async id => (await issues.list("owner", p.id)).find(i => i.id === id)!));
    assert.deepEqual(fromFirst.find(l => l.label === "blocks"), { id: fromFirst[0]!.id, issueId: second.id, issue: await shown(secondRow!), external: null, label: "blocks", fromJira: true });
    assert.deepEqual(fromSecond, [{ id: fromFirst[0]!.id, issueId: first.id, issue: await shown(firstRow!), external: null, label: "is blocked by", fromJira: true }]);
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

  await t.test("issues link across projects, visible only to members of both", async (st) => {
    const a = await issues.create("owner", { projectId: p.id, title: "Here" });
    const x = await issues.create("owner", { projectId: other.id, title: "There" });
    const listener = await pool.connect();
    const notified: { projectId: string; issueId: string }[] = [];
    listener.on("notification", ({ channel, payload }) => {
      if (channel === "spectron_flow" && payload) notified.push(JSON.parse(payload));
    });
    await listener.query("LISTEN spectron_flow");
    st.after(() => listener.release());
    const settle = () => listener.query("SELECT 1");

    // Linking needs write access here and read access there; strangers read as missing.
    await assert.rejects(issues.link("member", p.id, a.id, x.id), /Issue not found/);
    // A stranger is turned away without waiting on the other project's lock,
    // so response times don't reveal writes there.
    const writer = await pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("SELECT 1 FROM projects WHERE id = $1 FOR UPDATE", [other.id]);
      const blocked = new Promise((_, reject) => setTimeout(() => reject(new Error("waited on the lock")), 2000));
      await assert.rejects(Promise.race([issues.link("member", p.id, a.id, x.id), blocked]), /Issue not found/);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
    await assert.rejects(issues.link("neighbor", p.id, a.id, x.id), /not found/i);
    await assert.rejects(issues.link("outsider", p.id, a.id, x.id), /not found/i);
    assert.equal((await db.select().from(s.issueLink).where(eq(s.issueLink.issueId, a.id))).length, 0);

    notified.length = 0;
    const link = await issues.link("owner", p.id, a.id, x.id);
    await settle();
    assert.deepEqual(link, { id: link.id, issueId: x.id, issue: await shown(x), external: null, label: null, fromJira: false });
    assert.deepEqual(await linksOf(a.id), [link]);
    assert.deepEqual(await linksOf(x.id, other.id), [{ id: link.id, issueId: a.id, issue: await shown(a), external: null, label: null, fromJira: false }]);
    assert.deepEqual(notified.filter(n => [a.id, x.id].includes(n.issueId)).map(n => [n.projectId, n.issueId]).sort(),
      [[p.id, a.id], [other.id, x.id]].sort(), "each end is notified in its own project");
    await assert.rejects(issues.link("owner", other.id, x.id, a.id), /already linked/);

    // Members of one project don't see the other project's issue at all.
    assert.deepEqual(await linksOf(a.id, p.id, "member"), []);
    assert.deepEqual(await linksOf(x.id, other.id, "neighbor"), []);
    await assert.rejects(issues.unlink("member", p.id, link.id), /not found/i);
    await assert.rejects(issues.unlink("neighbor", other.id, link.id), /not found/i);

    // Deleted ends hide the link and freeze it; archived projects are read-only.
    await db.update(s.issue).set({ deletedAt: new Date() }).where(eq(s.issue.id, x.id));
    assert.deepEqual(await linksOf(a.id), []);
    await assert.rejects(issues.unlink("owner", p.id, link.id), /Restore the issue/);
    await db.update(s.issue).set({ deletedAt: null }).where(eq(s.issue.id, x.id));
    const archived = await projects.create("owner", { name: "Archived", key: "AR" });
    const old = await issues.create("owner", { projectId: archived.id, title: "Old" });
    await db.update(s.project).set({ state: "archived" }).where(eq(s.project.id, archived.id));
    await assert.rejects(issues.link("owner", p.id, a.id, old.id), /Archived projects are read-only/);
    // The caller's own project is checked first, whichever project id sorts first,
    // so errors don't reveal issues of projects the caller can't read.
    await db.insert(s.projectMember).values({ projectId: archived.id, userId: "neighbor", role: "member" });
    for (const target of [a.id, x.id, "missing-issue"]) {
      await assert.rejects(issues.link("neighbor", archived.id, old.id, target), /Archived projects are read-only/);
      for (const fake of ["000000000000", "zzzzzzzzzzzz"])
        await assert.rejects(issues.link("neighbor", fake, old.id, target), /Project not found/);
    }

    // Either end can remove it.
    notified.length = 0;
    await issues.unlink("owner", other.id, link.id);
    await settle();
    assert.deepEqual(await linksOf(a.id), []);
    assert.deepEqual(await linksOf(x.id, other.id), []);
    assert.deepEqual(notified.filter(n => [a.id, x.id].includes(n.issueId)).map(n => [n.projectId, n.issueId]).sort(),
      [[p.id, a.id], [other.id, x.id]].sort());
  });

  await t.test("Jira links to issues imported by another project stay key-only", async () => {
    const relates = { id: "2", name: "Relates", inward: "relates to", outward: "relates to" };
    const ref = (id: string, key: string, summary: string) => ({ id, key, fields: { summary, status: { id: "1", name: "Open" } } });
    const issue = (id: string, key: string, summary: string, issuelinks: JiraIssueLink[]): JiraIssue => ({
      id, key,
      fields: { project: { key: key.split("-")[0] }, summary, status: { id: "1", name: "Open" }, issuelinks, created: "2026-01-01T10:00:00Z" },
    });
    const remote = new Map<string, JiraIssue>([
      ["100", issue("100", "TEAM-1", "Empty ticket", [{ id: "9002", type: relates, inwardIssue: ref("555", "OPS-7", "Secret ops") }])],
      ["555", issue("555", "OPS-7", "Secret ops", [{ id: "9002", type: relates, outwardIssue: ref("100", "TEAM-1", "Empty ticket") }])],
    ]);
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const json = (v: unknown) => Response.json(v);
      const project = path.match(/\/project\/([A-Z]+)(\/statuses)?$/);
      if (project?.[2]) return json([{ id: "10001", name: "Task", statuses: [{ id: "1", name: "Open" }] }]);
      if (project) return json({ id: project[1] === "TEAM" ? "10" : "20", key: project[1], name: project[1] });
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
    // TEAM-1 keeps a Spectron link from the earlier test.
    const fromJira = async (id: string, projectId = p.id, userId = "owner") => (await linksOf(id, projectId, userId))!.filter(l => l.fromJira);
    const keyOnly = (key: string) => ({ issueId: null, issue: null, external: { key, title: null, status: null, done: false }, label: "relates to", fromJira: true });
    const first = await jira.import("owner", p.id, "100");
    assert.deepEqual((await fromJira(first.id))!.map(({ id: _, ...l }) => l), [keyOnly("OPS-7")]);

    await jira.save("owner", other.id, {
      baseUrl: "https://team.atlassian.net", projectKey: "OPS", email: "jira@example.test", apiToken: "token", issueTypeId: "10001",
    });
    // Each project keeps its own key-only row: the other project's copy is never linked or revealed.
    const ops = await jira.import("owner", other.id, "555");
    await jira.import("owner", p.id, "100");
    await jira.import("owner", other.id, "555");
    const rows = await db.select().from(s.issueLink).where(eq(s.issueLink.label, "relates to"));
    assert.deepEqual(rows.map(r => [r.projectId, r.targetIssueId, r.externalTarget?.key]).sort(), [[p.id, null, "OPS-7"], [other.id, null, "TEAM-1"]].sort());
    for (const userId of ["owner", "member"])
      assert.deepEqual((await fromJira(first.id, p.id, userId))!.map(({ id: _, ...l }) => l), [keyOnly("OPS-7")]);
    for (const userId of ["owner", "neighbor"])
      assert.deepEqual((await fromJira(ops.id, other.id, userId))!.map(({ id: _, ...l }) => l), [keyOnly("TEAM-1")]);
    // The other project's soft deletes don't show either.
    await db.update(s.issue).set({ deletedAt: new Date() }).where(eq(s.issue.id, ops.id));
    assert.deepEqual((await fromJira(first.id, p.id, "member"))!.map(({ id: _, ...l }) => l), [keyOnly("OPS-7")]);
    await db.update(s.issue).set({ deletedAt: null }).where(eq(s.issue.id, ops.id));

    // Removing the link in Jira removes each project's row when that project re-imports.
    remote.get("100")!.fields.issuelinks = [];
    await jira.import("owner", p.id, "100");
    assert.deepEqual(await fromJira(first.id), []);
    assert.equal((await fromJira(ops.id, other.id)).length, 1);
    remote.get("555")!.fields.issuelinks = [];
    await jira.import("owner", other.id, "555");
    assert.deepEqual(await fromJira(ops.id, other.id), []);
  });
});
