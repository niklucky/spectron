import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema as s } from "@spectron/db";
import { eq } from "drizzle-orm";
import { linkHistoryText } from "@spectron/shared";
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
  ]);
  const projects = createProjectService(db);
  const issues = createIssueService(db);
  const jira = createJiraService(db, createFileService(db, { root }), secret);
  const p = await projects.create("owner", { name: "Links", key: "SP" });
  const other = await projects.create("owner", { name: "Other", key: "OT" });
  await db.insert(s.projectMember).values({ projectId: p.id, userId: "member", role: "member" });
  const linksOf = async (id: string, projectId = p.id) =>
    (await issues.list("owner", projectId)).find(i => i.id === id)!.links;
  // Link history as each end reads it: "action: text".
  const linkHistory = async (id: string) =>
    (await issues.history("owner", p.id, id)).filter(e => e.entityType === "link").map(e => `${e.action}: ${linkHistoryText(e)}`);
  const keyOf = async (id: string) => (await issues.list("owner", p.id)).find(i => i.id === id)!.key;
  const preview = async (id: string) =>
    (await issues.list("owner", p.id)).find(i => i.id === id)!.lastActivity?.preview;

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
      { issueId: null, external: { key: "TEAM-2", title: "Real work", status: "Open", done: false }, label: "blocks", fromJira: true },
      { issueId: null, external: { key: "OPS-7", title: null, status: null, done: false }, label: "relates to", fromJira: true },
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
});
