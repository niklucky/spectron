import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema } from "@spectron/db";
import { createCommentService, createIssueService, createProjectService, createWorklogService } from "@spectron/backend";
import { createTrackerService, sealToken } from "../../backend/src/integrations/tracker";
import { YandexTrackerClient, YTApiError, type YTComment, type YTIssue, type YTWorklog } from "../../backend/src/integrations/yandex-client";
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
  let worklogs: YTWorklog[] = [];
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
    override async updateComment(key: string, id: string, text: string) {
      const comment = comments.get(key)!.find((c) => c.id === id)!;
      Object.assign(comment, { text, updatedAt: stamp() });
      return { ...comment };
    }
    override async getWorklogs() {
      return worklogs.map((w) => ({ ...w }));
    }
    override async addWorklog(_key: string, input: Parameters<YandexTrackerClient["addWorklog"]>[1]) {
      const log = { id: 500 + worklogs.length, start: String(input.start), duration: `PT${input.durationMinutes}M`, comment: input.comment, createdAt: stamp(), updatedAt: stamp() } as YTWorklog;
      worklogs.push(log);
      return { ...log };
    }
    override async deleteWorklog(_key: string, id: string) {
      worklogs = worklogs.filter((w) => String(w.id) !== id);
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
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: true, conflict: false, canKeepMine: true, waitingWorklogs: 0 });
  assert.equal(remote.get("TEAM-1")!.summary, "Written here");

  // Changed in Tracker: the change and a new comment come in, nothing goes back.
  Object.assign(remote.get("TEAM-1")!, { summary: "Renamed in Tracker", updatedAt: stamp() });
  comments.set("TEAM-1", [{ id: "1", text: "From Tracker", createdBy: { id: "a", display: "A" }, createdAt: stamp(), updatedAt: stamp() } as YTComment]);
  updates.length = 0;
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 });
  assert.equal(await title(local.id), "Renamed in Tracker");
  assert.deepEqual(updates, [], "An issue that only changed in Tracker is not sent back");
  const { rows: imported } = await pool.query("select body from issue_comments where issue_id=$1", [local.id]);
  assert.equal(imported.length, 1);

  // Changed here: it is sent.
  await issues.update("owner", { projectId: p.id, id: local.id, title: "Renamed here" });
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 });
  assert.equal(remote.get("TEAM-1")!.summary, "Renamed here");

  // Changed on both sides: nothing moves either way until a side is picked.
  await issues.update("owner", { projectId: p.id, id: local.id, title: "Local again" });
  Object.assign(remote.get("TEAM-1")!, { summary: "Remote again", updatedAt: stamp() });
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: true, canKeepMine: true, waitingWorklogs: 0 });
  assert.equal(await title(local.id), "Local again");
  assert.equal(remote.get("TEAM-1")!.summary, "Remote again");

  // Keep Tracker's: Tracker's version replaces the local edit and nothing is sent.
  updates.length = 0;
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "tracker"), { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 });
  assert.equal(await title(local.id), "Remote again");
  assert.deepEqual(updates, []);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 }, "Settled");

  // Keep mine: the local version goes to Tracker, and Tracker-only comments still come in.
  await issues.update("owner", { projectId: p.id, id: local.id, title: "Mine wins" });
  Object.assign(remote.get("TEAM-1")!, { summary: "Theirs loses", updatedAt: stamp() });
  comments.set("TEAM-1", [...comments.get("TEAM-1")!,
    { id: "2", text: "Second from Tracker", createdBy: { id: "a", display: "A" }, createdAt: stamp(), updatedAt: stamp() } as YTComment]);
  assert.equal((await tracker.syncIssue("owner", p.id, local.id)).conflict, true);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "mine"), { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 });
  assert.equal(remote.get("TEAM-1")!.summary, "Mine wins");
  assert.equal(await title(local.id), "Mine wins");
  const texts = (await pool.query("select body from issue_comments where issue_id=$1 order by created_at", [local.id])).rows
    .map((r) => JSON.stringify(r.body));
  assert.ok(texts.some((t) => t.includes("Second from Tracker")), "Tracker's new comment came in");
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 }, "Settled");

  // A comment changed on both sides: Keep mine sends it, and Tracker's later comments still come in.
  const [edited] = (await pool.query("select id from issue_comments where issue_id=$1 and body::text like '%From Tracker%'", [local.id])).rows;
  await pool.query(`update issue_comments set body='[{"type":"text","text":"Edited here"}]', updated_at=now() + interval '1 minute' where id=$1`, [edited.id]);
  Object.assign(comments.get("TEAM-1")![0]!, { text: "Edited in Tracker", updatedAt: stamp() });
  comments.get("TEAM-1")!.push({ id: "3", text: "Third from Tracker", createdBy: { id: "a", display: "A" }, createdAt: stamp(), updatedAt: stamp() } as YTComment);
  remote.get("TEAM-1")!.updatedAt = stamp();
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: true, canKeepMine: true, waitingWorklogs: 0 });
  assert.equal(comments.get("TEAM-1")![0]!.text, "Edited in Tracker", "Nothing is sent before a side is picked");
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "mine"), { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 });
  assert.match(comments.get("TEAM-1")![0]!.text, /Edited here/);
  const bodies = JSON.stringify((await pool.query("select body from issue_comments where issue_id=$1", [local.id])).rows);
  assert.match(bodies, /Third from Tracker/);
  assert.doesNotMatch(bodies, /Edited in Tracker/);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 }, "Settled");

  // A conflict next to another problem is not offered as a choice: the problem is shown.
  await issues.update("owner", { projectId: p.id, id: local.id, title: "Local edit" });
  Object.assign(remote.get("TEAM-1")!, { summary: "Remote edit", updatedAt: stamp() });
  worklogs = [{ id: "not-a-number" } as unknown as YTWorklog];
  await assert.rejects(tracker.syncIssue("owner", p.id, local.id), (error: Error) =>
    /has local edits/.test(error.message) && /invalid issue or ID/.test(error.message));

  // Worklogs changed on both sides can only take Tracker's version.
  worklogs = [{ id: 1, start: "2026-01-05T10:00:00.000+0300", duration: "PT1H", createdBy: { id: "a", display: "A" }, createdAt: stamp(), updatedAt: stamp() }];
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "tracker"), { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 });
  assert.equal(await title(local.id), "Remote edit");
  assert.equal((await pool.query("select duration_seconds from issue_worklogs where issue_id=$1", [local.id])).rows[0].duration_seconds, 3600);
  await pool.query("update issue_worklogs set duration_seconds=7200, updated_at=now() + interval '2 minutes' where issue_id=$1", [local.id]);
  worklogs[0] = { ...worklogs[0]!, duration: "PT3H", updatedAt: stamp() };
  await issues.update("owner", { projectId: p.id, id: local.id, title: "Mine again" });
  Object.assign(remote.get("TEAM-1")!, { summary: "Theirs again", updatedAt: stamp() });
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { key: "TEAM-1", created: false, conflict: true, canKeepMine: false, waitingWorklogs: 0 });
  updates.length = 0;
  await assert.rejects(tracker.syncIssue("owner", p.id, local.id, "mine"), /Only Tracker’s version can be kept/);
  assert.deepEqual(updates, [], "Refused before anything is sent");
  assert.equal(remote.get("TEAM-1")!.summary, "Theirs again");
  await tracker.syncIssue("owner", p.id, local.id, "tracker");
  assert.equal(await title(local.id), "Theirs again");
  assert.equal((await pool.query("select duration_seconds from issue_worklogs where issue_id=$1", [local.id])).rows[0].duration_seconds, 10800);
  worklogs = [];
  const settled = { key: "TEAM-1", created: false, conflict: false, canKeepMine: true, waitingWorklogs: 0 };
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), settled);

  // A comment and a worklog written here and not sent yet go with the sync, and so does a worklog deleted here.
  await createCommentService(db).save("owner", { projectId: p.id, issueId: local.id, body: [{ type: "text", text: "Written here, not sent" }], files: [] });
  await createWorklogService(db).save("owner", { projectId: p.id, issueId: local.id, workerUserId: "owner", startedAt: "2026-01-06T10:00:00.000Z", durationSeconds: 1800, description: "Local work" });
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), settled);
  assert.ok(comments.get("TEAM-1")!.some((c) => c.text.includes("Written here, not sent")));
  assert.deepEqual(worklogs.map((w) => w.comment), ["Local work"]);
  await pool.query("update issue_worklogs set deleted_at=now(), updated_at=now() + interval '3 minutes' where description='Local work'");
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), settled);
  assert.deepEqual(worklogs, []);

  // A comment edited here but deleted in Tracker is a conflict, found before anything is sent.
  const [sent] = (await pool.query("select id from issue_comments where body::text like '%Written here, not sent%'")).rows;
  await pool.query(`update issue_comments set body='[{"type":"text","text":"Edited, gone in Tracker"}]', updated_at=now() + interval '4 minutes' where id=$1`, [sent.id]);
  comments.set("TEAM-1", comments.get("TEAM-1")!.filter((c) => !c.text.includes("Written here, not sent")));
  const remoteCount = comments.get("TEAM-1")!.length;
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { ...settled, conflict: true });
  // Keep Tracker's: it stays gone there, and later syncs stop offering it.
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "tracker"), settled);
  assert.equal(comments.get("TEAM-1")!.length, remoteCount);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), settled);
  // Keep mine: it is sent again as a new comment.
  await pool.query(`update issue_comments set body='[{"type":"text","text":"Edited again"}]', updated_at=now() + interval '5 minutes' where id=$1`, [sent.id]);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { ...settled, conflict: true });
  assert.equal(comments.get("TEAM-1")!.length, remoteCount, "Nothing is sent before a side is picked");
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "mine"), settled);
  assert.ok(comments.get("TEAM-1")!.some((c) => c.text.includes("Edited again")));
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), settled);

  // A worklog deleted here after it changed in Tracker is a conflict, found before anything is sent.
  worklogs = [{ id: 900, start: "2026-01-07T10:00:00.000+0300", duration: "PT1H", createdBy: { id: "a", display: "A" }, createdAt: stamp(), updatedAt: stamp() }];
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), settled);
  const deleteHere = () => pool.query("update issue_worklogs set deleted_at=now(), updated_at=now() + interval '6 minutes' where external_id='900'");
  const duration = async () => (await pool.query("select duration_seconds, deleted_at from issue_worklogs where external_id='900'")).rows[0];
  await deleteHere();
  worklogs[0] = { ...worklogs[0]!, duration: "PT2H", updatedAt: stamp() };
  await issues.update("owner", { projectId: p.id, id: local.id, title: "Title waits too" });
  updates.length = 0;
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { ...settled, conflict: true });
  assert.deepEqual(updates, [], "Nothing is sent before a side is picked");
  // Keep Tracker's: it comes back with Tracker's values.
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "tracker"), settled);
  assert.deepEqual({ ...await duration() }, { duration_seconds: 7200, deleted_at: null });
  assert.equal(worklogs.length, 1);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), settled);
  // Keep mine: the deletion wins.
  await deleteHere();
  worklogs[0] = { ...worklogs[0]!, duration: "PT3H", updatedAt: stamp() };
  assert.equal((await tracker.syncIssue("owner", p.id, local.id)).conflict, true);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id, "mine"), settled);
  assert.deepEqual(worklogs, []);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), settled);

  // A worklog create with an unknown outcome is not sent again, and the sync says it waits.
  const pendingLog = await createWorklogService(db).save("owner", { projectId: p.id, issueId: local.id, workerUserId: "owner", startedAt: "2026-01-08T10:00:00.000Z", durationSeconds: 600, description: "Unsure" });
  await pool.query("insert into export_worklogs (id, provider, project_id, local_id, pending_create) values ('pending-link', 'tracker', $1, $2, true)", [p.id, pendingLog.id]);
  assert.deepEqual(await tracker.syncIssue("owner", p.id, local.id), { ...settled, waitingWorklogs: 1 });
  assert.deepEqual(worklogs, []);
  await pool.query("update issue_worklogs set deleted_at=now() where id=$1", [pendingLog.id]);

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
