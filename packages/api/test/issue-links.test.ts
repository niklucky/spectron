import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema as s } from "@spectron/db";
import { and, eq, inArray, or } from "drizzle-orm";
import { linkHistoryText } from "@spectron/shared";
import { createActivityService, createFileService, createIssueService, createJiraService, createProjectService } from "@spectron/backend";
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
  // Link history as each end reads it: "action: text".
  const linkHistory = async (id: string, projectId = p.id, userId = "owner") =>
    (await issues.history(userId, projectId, id)).filter(e => e.entityType === "link").map(e => `${e.action}: ${linkHistoryText(e)}`);
  const keyOf = async (id: string) => (await issues.list("owner", p.id)).find(i => i.id === id)!.key;
  const preview = async (id: string, projectId = p.id, userId = "owner") =>
    (await issues.list(userId, projectId)).find(i => i.id === id)!.lastActivity?.preview;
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
    assert.deepEqual(await linkHistory(a.id), [`created: linked ${b.key} B`]);
    assert.deepEqual(await linkHistory(b.id), [`created: linked ${a.key} A`]);
    assert.equal(await preview(b.id), `Linked ${a.key} A`);
    const [entry] = (await issues.history("owner", p.id, a.id)).filter(e => e.entityType === "link");
    assert.equal(entry!.entityId, link.id);
    assert.equal(entry!.actorUserId, "member");

    await assert.rejects(issues.unlink("outsider", p.id, link.id), /not found/i);
    await assert.rejects(issues.unlink("owner", other.id, link.id), /not found/i);
    await db.update(s.issue).set({ deletedAt: new Date() }).where(eq(s.issue.id, b.id));
    await assert.rejects(issues.unlink("owner", p.id, link.id), /Restore the issue/);
    await db.update(s.issue).set({ deletedAt: null }).where(eq(s.issue.id, b.id));
    // Concurrent unlinks remove the link once.
    const results = await Promise.allSettled([issues.unlink("member", p.id, link.id), issues.unlink("member", p.id, link.id)]);
    assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
    assert.match(String((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason), /not found/i);
    assert.deepEqual(await linksOf(a.id), []);
    assert.deepEqual(await linksOf(b.id), []);
    // The entries still name the other issue after the link row is gone.
    assert.deepEqual(await linkHistory(a.id), [`created: linked ${b.key} B`, `deleted: unlinked ${b.key} B`]);
    assert.deepEqual(await linkHistory(b.id), [`created: linked ${a.key} A`, `deleted: unlinked ${a.key} A`]);
    assert.equal(await preview(a.id), `Unlinked ${b.key} B`);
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
    // Entries written in one transaction share a timestamp, so compare them unordered.
    const firstLinks = [`created: linked OPS-7 (relates to)`, `created: linked TEAM-2 Real work (blocks)`];
    assert.deepEqual((await linkHistory(first.id)).sort(), firstLinks);
    await jira.import("owner", p.id, "100");
    assert.equal((await linksOf(first.id))!.length, 2, "re-importing doesn't duplicate links");
    assert.deepEqual((await linkHistory(first.id)).sort(), firstLinks, "an unchanged re-import records nothing");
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

    const before = (await linkHistory(first.id)).sort();
    const second = await jira.import("owner", p.id, "101");
    const [firstKey, secondKey] = [await keyOf(first.id), await keyOf(second.id)];
    // The new end hears about the link; TEAM-2 becoming its imported issue changes nothing for the first.
    assert.deepEqual(await linkHistory(second.id), [`created: linked ${firstKey} Empty ticket (is blocked by)`]);
    assert.deepEqual((await linkHistory(first.id)).sort(), before);
    await jira.import("owner", p.id, "101");
    await jira.import("owner", p.id, "100");
    assert.deepEqual(await linkHistory(second.id), [`created: linked ${firstKey} Empty ticket (is blocked by)`]);
    assert.deepEqual((await linkHistory(first.id)).sort(), before, "re-importing either end records nothing");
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
    assert.equal((await linkHistory(second.id)).at(-1), `deleted: unlinked ${firstKey} Empty ticket (is blocked by)`);
    assert.equal((await linkHistory(first.id)).at(-1), `deleted: unlinked ${secondKey} Real work (blocks)`);
    assert.equal(await preview(first.id), `Unlinked ${secondKey} Real work (blocks)`);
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
    assert.equal((await linkHistory(third.id)).at(-1), `deleted: unlinked ${firstKey} Empty ticket (is blocked by)`);
    assert.equal((await linkHistory(first.id)).at(-1), `updated: updated the link to OPS-9 (blocks)`);
    assert.ok((await linksOf(first.id))!.some(l => l.label === "blocks" && JSON.stringify(l.external) === JSON.stringify({ key: "OPS-9", title: null, status: null, done: false })));

    // History records each link's net change over an import, not its intermediate steps.
    remote.set("200", issue("200", "TEAM-20", "Alpha", [
      { id: "9100", type: blocks, outwardIssue: ref("201", "TEAM-21", "Beta") },
      { id: "9101", type: relates, outwardIssue: ref("202", "TEAM-22", "Gamma") },
    ]));
    const alpha = await jira.import("owner", p.id, "200");
    const alphaKey = await keyOf(alpha.id);
    const alphaLinks = [`created: linked TEAM-21 Beta (blocks)`, `created: linked TEAM-22 Gamma (relates to)`];
    assert.deepEqual((await linkHistory(alpha.id)).sort(), alphaLinks);
    // A Jira issue's new title or status isn't a link change.
    remote.get("200")!.fields.issuelinks![0]!.outwardIssue = ref("201", "TEAM-21", "Beta renamed", true);
    await jira.import("owner", p.id, "200");
    assert.deepEqual((await linksOf(alpha.id))!.find(l => l.external?.key === "TEAM-21")!.external, { key: "TEAM-21", title: "Beta renamed", status: "Done", done: true });
    assert.deepEqual((await linkHistory(alpha.id)).sort(), alphaLinks);
    // The link was removed in Jira before its other end was imported: it never reached that end.
    remote.get("200")!.fields.issuelinks!.shift();
    remote.set("201", issue("201", "TEAM-21", "Beta renamed", []));
    const beta = await jira.import("owner", p.id, "201");
    assert.deepEqual(await linksOf(beta.id), []);
    assert.deepEqual(await linkHistory(beta.id), []);
    assert.deepEqual((await linkHistory(alpha.id)).slice(2), [`deleted: unlinked TEAM-21 Beta renamed (blocks)`]);
    // The link was retyped in Jira before its other end was imported: one entry per end.
    remote.get("200")!.fields.issuelinks![0]!.type = blocks;
    remote.set("202", issue("202", "TEAM-22", "Gamma", [{ id: "9101", type: blocks, inwardIssue: ref("200", "TEAM-20", "Alpha") }]));
    const gamma = await jira.import("owner", p.id, "202");
    const gammaKey = await keyOf(gamma.id);
    assert.deepEqual(await linkHistory(gamma.id), [`created: linked ${alphaKey} Alpha (is blocked by)`]);
    assert.deepEqual((await linkHistory(alpha.id)).slice(3), [`updated: updated the link to ${gammaKey} Gamma (blocks)`]);
    // Retyping a link between two imported issues updates both ends.
    remote.get("202")!.fields.issuelinks![0]!.type = relates;
    await jira.import("owner", p.id, "202");
    assert.deepEqual((await linkHistory(gamma.id)).slice(1), [`updated: updated the link to ${alphaKey} Alpha (relates to)`]);
    assert.deepEqual((await linkHistory(alpha.id)).slice(4), [`updated: updated the link to ${gammaKey} Gamma (relates to)`]);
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

  await t.test("cross-project link history shows only to members of both projects", async (st) => {
    const activity = createActivityService(db);
    const a = await issues.create("owner", { projectId: p.id, title: "History here" });
    const x = await issues.create("owner", { projectId: other.id, title: "Secret there" });
    const listener = await pool.connect();
    const notified: { projectId: string; issueId: string; visibleTo?: string }[] = [];
    listener.on("notification", ({ channel, payload }) => {
      if (channel === "spectron_flow" && payload) notified.push(JSON.parse(payload));
    });
    await listener.query("LISTEN spectron_flow");
    st.after(() => listener.release());
    const settle = () => listener.query("SELECT 1");
    // Everything a viewer can read about the issue: history, the chat timeline and the Flow row.
    const seen = async (id: string, projectId: string, userId: string) => {
      const row = (await issues.list(userId, projectId)).find(i => i.id === id)!;
      return JSON.stringify([
        await issues.history(userId, projectId, id),
        await activity.list(userId, { projectId, issueId: id }),
        row.lastActivity, row.links,
      ]);
    };
    const flowRow = async (id: string, projectId: string, userId: string) => {
      const row = (await issues.list(userId, projectId)).find(i => i.id === id)!;
      return { lastActivity: row.lastActivity, activityAt: row.readState!.activityAt };
    };
    const memberBefore = await flowRow(a.id, p.id, "member");
    const neighborBefore = await flowRow(x.id, other.id, "neighbor");

    notified.length = 0;
    const link = await issues.link("owner", p.id, a.id, x.id);
    await settle();
    // Each end records in its own project, naming the other end, for members of both.
    assert.deepEqual(await linkHistory(a.id), [`created: linked ${x.key} Secret there`]);
    assert.deepEqual(await linkHistory(x.id, other.id), [`created: linked ${a.key} History here`]);
    assert.equal(await preview(a.id), `Linked ${x.key} Secret there`);
    assert.equal(await preview(x.id, other.id), `Linked ${a.key} History here`);
    const [entry] = (await issues.history("owner", p.id, a.id)).filter(e => e.entityType === "link");
    assert.deepEqual(entry!.changes.link?.after, { issueId: x.id, projectId: other.id, key: x.key, title: "Secret there", label: null });
    assert.ok((await activity.list("owner", { projectId: p.id, issueId: a.id })).events.some(e => e.entry.entityType === "link"));
    // Their live updates are delivered only to members of both projects.
    const ends = notified.filter(n => [a.id, x.id].includes(n.issueId));
    assert.ok(ends.length > 0);
    for (const n of ends) assert.equal(n.visibleTo, n.projectId === p.id ? other.id : p.id);

    // Members of one project see nothing of it: no entry, no preview, no new activity.
    for (const [id, projectId, userId, before, hidden] of [
      [a.id, p.id, "member", memberBefore, ["Secret there", x.key]],
      [x.id, other.id, "neighbor", neighborBefore, ["History here", a.key]],
    ] as const) {
      assert.deepEqual(await linkHistory(id, projectId, userId), []);
      assert.deepEqual(await flowRow(id, projectId, userId), before);
      const text = await seen(id, projectId, userId);
      for (const word of hidden) assert.ok(!text.includes(word), `${userId} doesn't see ${word}`);
      assert.ok(!text.includes(link.id), `${userId} doesn't see the link`);
    }

    notified.length = 0;
    await issues.unlink("owner", other.id, link.id);
    await settle();
    assert.deepEqual(await linkHistory(a.id), [`created: linked ${x.key} Secret there`, `deleted: unlinked ${x.key} Secret there`]);
    assert.deepEqual(await linkHistory(x.id, other.id), [`created: linked ${a.key} History here`, `deleted: unlinked ${a.key} History here`]);
    for (const n of notified.filter(n => [a.id, x.id].includes(n.issueId)))
      assert.equal(n.visibleTo, n.projectId === p.id ? other.id : p.id);
    assert.deepEqual(await linkHistory(a.id, p.id, "member"), []);
    assert.deepEqual(await flowRow(a.id, p.id, "member"), memberBefore);
    assert.ok(!(await seen(a.id, p.id, "member")).includes("Secret there"));
    assert.deepEqual(await linkHistory(x.id, other.id, "neighbor"), []);

    // Membership is checked when reading: joining the other project shows the entries.
    await db.insert(s.projectMember).values({ projectId: other.id, userId: "member", role: "member" });
    try {
      assert.deepEqual(await linkHistory(a.id, p.id, "member"), [`created: linked ${x.key} Secret there`, `deleted: unlinked ${x.key} Secret there`]);
      assert.equal(await preview(a.id, p.id, "member"), `Unlinked ${x.key} Secret there`);
    } finally {
      await db.delete(s.projectMember).where(and(eq(s.projectMember.projectId, other.id), eq(s.projectMember.userId, "member")));
    }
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
    const rows = await db.select().from(s.issueLink).where(and(
      eq(s.issueLink.label, "relates to"),
      or(inArray(s.issueLink.issueId, [first.id, ops.id]), inArray(s.issueLink.targetIssueId, [first.id, ops.id])),
    ));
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
