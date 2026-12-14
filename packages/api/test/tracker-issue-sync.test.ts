import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema } from "@spectron/db";
import { createIssueService, createProjectService } from "@spectron/backend";
import { createTrackerService, sealToken } from "../../backend/src/integrations/tracker";
import { YandexTrackerClient, YTApiError, type YTComment, type YTIssue } from "../../backend/src/integrations/yandex-client";
import { webhookTestEmitter } from "./webhook-test-emitter";

test("Sync with Yandex Tracker from the issue brings Tracker's changes in, then sends local ones", async (t) => {
  const connection = process.env.TEST_DATABASE_URL || "postgresql://spectron:spectron@127.0.0.1:5442/spectron";
  const name = `test_tracker_sync_${randomUUID().replaceAll("-", "")}`;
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
  await db.insert(schema.user).values([
    { id: "owner", name: "Owner", email: "owner@test.local" },
    { id: "outsider", name: "Outsider", email: "outsider@test.local" },
  ]);
  const p = await createProjectService(db).create("owner", { name: "Tracker", key: "YT" });
  const issues = createIssueService(db);
  const state = (await issues.settings("owner", p.id)).states.find((s) => s.isDefault)!;
  const secret = Buffer.alloc(32, 3).toString("base64");
  await db.insert(schema.projectIntegration).values({
    projectId: p.id,
    token: sealToken("token", secret),
    organizationId: "org",
    organizationType: "cloud",
    queue: "TEAM",
    mappings: { statuses: { open: state.id }, priorities: {}, fields: {}, users: {} },
  });

  let version = 0;
  const stamp = () => `2026-01-0${1 + (version % 9)}T10:00:${String(++version).padStart(2, "0")}.000+0300`;
  const remote = new Map<string, YTIssue>();
  const comments = new Map<string, YTComment[]>();
  const updates: { key: string; summary: string | undefined }[] = [];
  class Fake extends YandexTrackerClient {
    override async getIssue(key: string) {
      const found = [...remote.values()].find((r) => r.key === key || r.id === key);
      if (!found) throw new YTApiError(404, "Not found", `/issues/${key}`);
      return { ...found };
    }
    override async findByUnique(unique: string) {
      return [...remote.values()].find((r) => r.unique === unique);
    }
    override async createIssue(input: Parameters<YandexTrackerClient["createIssue"]>[0]) {
      const key = `TEAM-${remote.size + 1}`;
      const created = {
        id: `r${remote.size + 1}`, key, version: 1, summary: input.summary, unique: input.unique,
        queue: { key: "TEAM" }, status: { id: "open", key: "open", display: "Open" },
        createdAt: stamp(), updatedAt: stamp(),
      } as unknown as YTIssue;
      remote.set(key, created);
      return { ...created };
    }
    override async updateIssue(key: string, data: Parameters<YandexTrackerClient["updateIssue"]>[1]) {
      const found = remote.get(key)!;
      updates.push({ key, summary: data.summary as string | undefined });
      Object.assign(found, { ...(data.summary && { summary: data.summary }), updatedAt: stamp() });
      return { ...found };
    }
    override async getTransitions() {
      return [];
    }
    override async getComments(key: string) {
      return (comments.get(key) ?? []).map((c) => ({ ...c }));
    }
    override async createComment(key: string, text: string) {
      const list = comments.get(key) ?? [];
      const comment = { id: String(list.length + 100), text, createdAt: stamp(), updatedAt: stamp() } as YTComment;
      comments.set(key, [...list, comment]);
      return { ...comment };
    }
    override async getWorklogs() {
      return [];
    }
    override async getAttachments() {
      return [];
    }
    override async getIssuesPaginated(): Promise<never> {
      throw new Error("Syncing one issue must not read the whole queue.");
    }
  }
  const tracker = createTrackerService(db, secret, () => new Fake("unused"), undefined, webhookTestEmitter());
  const title = async (id: string) => (await pool.query("select title from issues where id=$1", [id])).rows[0].title;

  // Not in Tracker yet: it is created there.
  const local = await issues.create("owner", { projectId: p.id, title: "Written here" });
  await assert.rejects(tracker.syncIssue("outsider", p.id, local.id));
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: true, conflict: false });
  assert.equal(remote.get("TEAM-1")!.summary, "Written here");

  // Changed in Tracker: the change and a new comment come in, nothing goes back.
  Object.assign(remote.get("TEAM-1")!, { summary: "Renamed in Tracker", updatedAt: stamp() });
  comments.set("TEAM-1", [{ id: "1", text: "From Tracker", createdBy: { id: "a", display: "A" }, createdAt: stamp(), updatedAt: stamp() } as YTComment]);
  updates.length = 0;
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: false });
  assert.equal(await title(local.id), "Renamed in Tracker");
  assert.deepEqual(updates, [], "An issue that only changed in Tracker is not sent back");
  const { rows: imported } = await pool.query("select body from issue_comments where issue_id=$1", [local.id]);
  assert.equal(imported.length, 1);

  // Changed here: it is sent.
  await issues.update("owner", { projectId: p.id, id: local.id, title: "Renamed here" });
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: false });
  assert.equal(remote.get("TEAM-1")!.summary, "Renamed here");

  // Changed on both sides: nothing moves either way until a side is picked.
  await issues.update("owner", { projectId: p.id, id: local.id, title: "Local again" });
  Object.assign(remote.get("TEAM-1")!, { summary: "Remote again", updatedAt: stamp() });
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: true });
  assert.equal(await title(local.id), "Local again");
  assert.equal(remote.get("TEAM-1")!.summary, "Remote again");

  // Keep Tracker's: Tracker's version replaces the local edit and nothing is sent.
  updates.length = 0;
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "tracker"), { key: "TEAM-1", created: false, conflict: false });
  assert.equal(await title(local.id), "Remote again");
  assert.deepEqual(updates, []);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: false }, "Settled");

  // Keep mine: the local version goes to Tracker, and Tracker-only comments still come in.
  await issues.update("owner", { projectId: p.id, id: local.id, title: "Mine wins" });
  Object.assign(remote.get("TEAM-1")!, { summary: "Theirs loses", updatedAt: stamp() });
  comments.set("TEAM-1", [...comments.get("TEAM-1")!,
    { id: "2", text: "Second from Tracker", createdBy: { id: "a", display: "A" }, createdAt: stamp(), updatedAt: stamp() } as YTComment]);
  assert.equal((await tracker.syncIssue("owner", p.id, local.id)).conflict, true);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "mine"), { key: "TEAM-1", created: false, conflict: false });
  assert.equal(remote.get("TEAM-1")!.summary, "Mine wins");
  assert.equal(await title(local.id), "Mine wins");
  const texts = (await pool.query("select body from issue_comments where issue_id=$1 order by created_at", [local.id])).rows
    .map((r) => JSON.stringify(r.body));
  assert.ok(texts.some((t) => t.includes("Second from Tracker")), "Tracker's new comment came in");
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: false }, "Settled");

  // Moved out of the queue, or gone.
  Object.assign(remote.get("TEAM-1")!, { key: "OTHER-4", queue: { key: "OTHER" } });
  await assert.rejects(tracker.syncIssue("owner", p.id, local.id), /TEAM-1 moved to OTHER-4, outside TEAM/);
  remote.clear();
  await assert.rejects(tracker.syncIssue("owner", p.id, local.id), /TEAM-1 is gone from Tracker/);
  assert.equal((await pool.query("select count(*)::int as n from tracker_import_retries")).rows[0].n, 0, "A sync from the issue queues no retries");

  // Deleted here, or switched off.
  const other = await issues.create("owner", { projectId: p.id, title: "Other" });
  await pool.query("update issues set deleted_at=now() where id=$1", [other.id]);
  await assert.rejects(tracker.syncIssue("owner", p.id, other.id), /may have been deleted/);
  await pool.query("update project_integrations set enabled=false where project_id=$1", [p.id]);
  await assert.rejects(tracker.syncIssue("owner", p.id, local.id), /turned off/);
});
