import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { and, eq, inArray } = createRequire(new URL("../../backend/package.json", import.meta.url))("drizzle-orm") as typeof import("../../backend/node_modules/drizzle-orm");
import { createDatabase, migrateDatabase, schema as s } from "@spectron/db";
import { createProjectService, createIssueService, createCommentService, createWorklogService, createFileService, createJiraService, createTrackerService, createExportService } from "@spectron/backend";
import { encryptToken } from "../../backend/src/integrations/jira";
import { adfToText, textToAdf } from "../../backend/src/integrations/jira-client";
import { sealToken } from "../../backend/src/integrations/tracker";
import { exportActions, projectFileURL, type IssueSummary } from "@spectron/shared";

for (const provider of ["jira", "tracker"] as const) test(`${provider}: durable automatic export lifecycle and recovery`, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL || "postgresql://spectron:spectron@127.0.0.1:5442/spectron");
  const admin = createDatabase(url.toString());
  const name = `test_export_${randomUUID().replaceAll("-", "")}`;
  await admin.pool.query(`CREATE DATABASE "${name}"`); url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  const root = await mkdtemp(join(tmpdir(), "spectron-export-"));
  const originalFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = originalFetch; await pool.end(); await admin.pool.query(`DROP DATABASE "${name}"`); await admin.pool.end(); await rm(root, { recursive: true, force: true }); });
  await migrateDatabase(db);
  await db.insert(s.user).values([{ id: "owner", name: "Owner", email: "owner@test.invalid" }, { id: "member", name: "Member", email: "member@test.invalid" }]);
  const projects = createProjectService(db), issues = createIssueService(db), comments = createCommentService(db), worklogs = createWorklogService(db);
  const p = await projects.create("owner", { name: "Export", key: "EX" });
  await db.insert(s.projectMember).values({ projectId: p.id, userId: "member", role: "member" });
  const state = (await issues.settings("owner", p.id)).states[0]!;
  const secret = Buffer.alloc(32, 1).toString("base64");
  if (provider === "jira") await db.insert(s.jiraIntegration).values({ projectId: p.id, baseUrl: "https://test.atlassian.net", email: "test@test.invalid", encryptedToken: encryptToken("token", secret), projectKey: "TEAM", issueTypeId: "task", mappings: { statuses: { open: state.id }, priorities: {}, fields: {}, users: {} } });
  else await db.insert(s.projectIntegration).values({ projectId: p.id, organizationId: "org", organizationType: "cloud", queue: "TEAM", token: sealToken("token", secret), mappings: { statuses: { open: state.id }, priorities: {}, fields: {}, users: {} } });
  const files = createFileService(db, { root });
  const jira = createJiraService(db, files, secret), tracker = createTrackerService(db, secret);
  let worker = createExportService(db, jira, tracker);
  const remotes: any[] = [], remoteComments = new Map<string, any[]>(), logs = new Map<string, any[]>();
  const logSequences = new Map<string, number>();
  let sequence = 0, version = 0, worklogCreates = 0, issueCreates = 0, failWorklog = "", rejectTrackerUpdate = false;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname.replace(/^\/rest\/api\/3|^\/v3|^\/v2/, "").replace(/\/$/, ""), method = init?.method ?? "GET";
    const data = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === "/field") return json([]);
    if (path === "/issues/_search") return json(remotes);
    if (path === "/issues/_findByUnique") { const found = remotes.find(r => r.unique === url.searchParams.get("unique")); return found ? json(found) : json({}, 404); }
    if (["/issue", "/issues"].includes(path) && method === "POST") {
      issueCreates++;
      const id = String(++sequence), key = `TEAM-${id}`, fields = data.fields ?? data;
      const r = provider === "jira" ? { id, key, fields: { ...fields, project: { key: "TEAM" }, status: { id: "open", name: "Open" } } } : { id, key, ...fields, status: { id: "open", key: "open", display: "Open" }, version: ++version, updatedAt: `v${version}`, createdAt: "2026-01-01" };
      remotes.push(r); remoteComments.set(id, []); logs.set(id, []); return json(r);
    }
    const match = path.match(/^\/issues?\/([^/]+)(?:\/(comment|comments|worklog|transitions)(?:\/([^/]+))?)?$/);
    if (!match) throw new Error(`Unexpected request ${method} ${path}`);
    const remote = remotes.find(r => r.id === match[1] || r.key === match[1]);
    assert.ok(remote, path);
    const kind = match[2], id = match[3];
    if (!kind) {
      if (method !== "GET") {
        if (rejectTrackerUpdate) {
          rejectTrackerUpdate = false;
          return json({ errors: { priority: "Important is not allowed", busyReviewer: "Unknown reviewer" } }, 422);
        }
        if (provider === "jira") Object.assign(remote.fields, data.fields);
        else Object.assign(remote, data, { updatedAt: `v${++version}`, version });
      }
      return json(remote);
    }
    if (kind === "transitions") return json({ transitions: [] });
    if (provider === "tracker" && method !== "GET") Object.assign(remote, { updatedAt: `v${++version}`, version });
    const list = kind === "worklog" ? logs.get(remote.id)! : remoteComments.get(remote.id)!;
    if (method === "GET") return json(provider === "jira" ? { [kind === "worklog" ? "worklogs" : "comments"]: list, total: list.length, maxResults: 100, startAt: 0 } : list);
    if (method === "DELETE") { const index = list.findIndex(r => String(r.id) === id); if (index >= 0) list.splice(index, 1); return new Response(null, { status: 204 }); }
    if (method === "POST") {
      if (kind === "worklog") {
        worklogCreates++;
        if (failWorklog === "reject") { failWorklog = ""; return json({}, 429); }
      }
      const entryId = kind === "worklog" && provider === "tracker" ? String((logSequences.get(remote.id) ?? 0) + 1) : String(++sequence);
      if (kind === "worklog") logSequences.set(remote.id, Number(entryId));
      const entry = { id: entryId, ...data, updatedAt: `v${++version}`, updated: `v${version}` };
      list.push(entry);
      if (kind === "worklog" && failWorklog === "lost") { failWorklog = ""; throw new Error("Response lost"); }
      return json(entry);
    }
    const entry = list.find(r => r.id === id); assert.ok(entry);
    Object.assign(entry, data, { updatedAt: `v${++version}`, updated: `v${version}` }); return json(entry);
  };
  const config = { mode: "on_save" as const, intervalMinutes: 15 as const, actions: [...exportActions] };
  const status = () => worker.get("owner", p.id, provider);
  const newIssue = (title: string) => issues.create("member", { projectId: p.id, title, stateId: state.id });
  assert.equal((await status()).config.mode, "off");
  await newIssue("Before enabling"); assert.equal((await status()).entries.length, 0);
  await assert.rejects(worker.save("member", p.id, provider, config));
  await assert.rejects(worker.get("member", p.id, provider));
  await worker.save("owner", p.id, provider, config);
  const file = await files.upload("member", p.id, "Screenshot [QA].txt", new Blob(["QA attachment"]).stream());
  const fileLink = `[Screenshot \\[QA\\].txt](${projectFileURL(p.id, file.projectFileId)})`;
  const description = `Compare:\n\n${fileLink}`;
  let issue: IssueSummary = await issues.create("member", {
    projectId: p.id, title: "First", stateId: state.id, description, projectFileIds: [file.projectFileId],
    ...(provider === "tracker" && {
      estimateTime: 1800, startAt: "2026-09-09T14:30:00Z", finishAt: "2026-09-10T16:30:00Z",
    }),
  });
  assert.equal((await status()).counts.pending, 1);
  if (provider === "tracker") {
    await tracker.schedule("owner", p.id, 1);
    await db.update(s.projectIntegration).set({ nextImportAt: new Date(0) }).where(eq(s.projectIntegration.projectId, p.id));
    await tracker.runScheduledImports(() => false);
    assert.equal((await tracker.get("owner", p.id))!.lastScheduledAt, null, "Due exports take priority");
    const guard = await pool.connect();
    try {
      await guard.query("select pg_advisory_lock(hashtext($1))", [`tracker:${p.id}`]);
      for (let i = 0; i < 5; i++) {
        await db.update(s.exportJob).set({ availableAt: new Date(0) }).where(eq(s.exportJob.entityId, issue.id));
        await worker.tick();
      }
      const [waiting] = await db.select().from(s.exportJob).where(eq(s.exportJob.entityId, issue.id));
      assert.equal(waiting?.status, "pending");
      assert.equal(waiting.attempts, 0, "Busy imports do not consume export attempts");
    } finally {
      await guard.query("select pg_advisory_unlock(hashtext($1))", [`tracker:${p.id}`]);
      guard.release();
    }
    await tracker.schedule("owner", p.id, null);
  }
  await db.update(s.exportJob).set({ status: "running", availableAt: new Date(0) }).where(eq(s.exportJob.entityId, issue.id));
  worker = createExportService(db, jira, tracker); // Recover an interrupted claim after restart.
  await Promise.all([worker.tick(), createExportService(db, jira, tracker).tick()]);
  assert.equal(issueCreates, 1, JSON.stringify(await status()));
  assert.equal((await status()).counts.succeeded, 1);
  if (provider === "tracker") {
    assert.equal(remotes[0].estimation, "PT30M");
    assert.equal(remotes[0].start, "2026-09-09");
    assert.equal(remotes[0].deadline, "2026-09-10");
  }
  issue = await issues.update("member", {
    projectId: p.id, id: issue.id, expectedUpdatedAt: issue.updatedAt, title: "Changed",
    ...(provider === "tracker" && { estimateTime: 91, startAt: null, finishAt: "2026-09-11T00:00:00Z" }),
  });
  if (provider === "tracker") {
    rejectTrackerUpdate = true;
    await worker.tick();
    const failed = (await status()).entries.find(e => e.entityId === issue.id && e.action === "issue.update")!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.attempts, 1);
    assert.match(failed.error!, /Tracker rejected priority, busyReviewer\./);
    await worker.retry("owner", p.id, provider, failed.id);
  }
  await worker.tick(); assert.equal(provider === "jira" ? remotes[0].fields.summary : remotes[0].summary, "Changed");
  if (provider === "tracker") {
    assert.equal(remotes[0].estimation, "PT91S");
    assert.equal(remotes[0].start, null);
    assert.equal(remotes[0].deadline, "2026-09-11");
  }
  const scope = { projectId: p.id, issueId: issue.id };
  const comment = await comments.save("member", { ...scope, body: [{ type: "text", text: "Hello" }], files: [] });
  await worker.tick(); assert.equal(remoteComments.get(remotes[0].id)!.length, 1, JSON.stringify(await status()));
  const [savedComment] = await db.select().from(s.issueComment).where(eq(s.issueComment.id, comment.id));
  const commentBody = [{ type: "text" as const, text: `Edited with ${fileLink}` }];
  await comments.save("member", {
    ...scope, id: comment.id, expectedUpdatedAt: savedComment!.updatedAt.toISOString(), body: commentBody,
    files: [{ projectId: p.id, projectFileId: file.projectFileId }],
  });
  await worker.tick(); assert.equal(remoteComments.get(remotes[0].id)!.length, 1); assert.match(JSON.stringify(remoteComments.get(remotes[0].id)), /Edited/);
  const remote = remotes[0], remoteComment = remoteComments.get(remote.id)![0]!;
  const syncIn = async () => {
    if (provider === "jira") await jira.import("owner", p.id, remote.id);
    else assert.deepEqual((await tracker.run("owner", p.id, "import")).errors, []);
  };
  const readComment = async () => (await comments.list("owner", { ...scope, parentId: null })).comments.find((row) => row.id === comment.id)!;
  await t.test("round trips inline attachment labels without losing their links", async () => {
    const commentRevision = (await readComment()).updatedAt;
    assert.equal(provider === "jira" ? adfToText(remote.fields.description) : remote.description,
      provider === "jira" ? "Compare:\nScreenshot [QA].txt" : "Compare:\n\nScreenshot [QA].txt");
    assert.equal(provider === "jira" ? adfToText(remoteComment.body) : remoteComment.text, "Edited with Screenshot [QA].txt");
    await syncIn();
    assert.equal((await issues.list("owner", p.id)).find((row) => row.id === issue.id)?.updatedAt, issue.updatedAt);
    assert.deepEqual((await readComment()).body, commentBody);

    if (provider === "jira") remote.fields.summary = "Remote title";
    else Object.assign(remote, { summary: "Remote title", updatedAt: `v${++version}`, version });
    remoteComment.updated = remoteComment.updatedAt = `v${++version}`;
    await syncIn();
    issue = (await issues.list("owner", p.id)).find((row) => row.id === issue.id)!;
    assert.equal(issue.title, "Remote title");
    assert.equal(issue.description, description);
    assert.equal((await files.attachments("owner", p.id, issue.id))[0]?.inDescription, true);
    assert.deepEqual((await readComment()).body, commentBody);
    assert.equal((await readComment()).updatedAt, commentRevision);

    if (provider === "jira") {
      remote.fields.description = textToAdf("Remote description edit");
      remoteComment.body = textToAdf("Remote comment edit");
    } else {
      Object.assign(remote, { description: "Remote description edit", updatedAt: `v${++version}`, version });
      Object.assign(remoteComment, { text: "Remote comment edit", updatedAt: `v${++version}` });
    }
    await syncIn();
    issue = (await issues.list("owner", p.id)).find((row) => row.id === issue.id)!;
    assert.equal(issue.description, "Remote description edit");
    assert.deepEqual((await readComment()).body, [{ type: "text", text: "Remote comment edit" }]);
  });
  const newLog = () => worklogs.save("member", { ...scope, workerUserId: "member", startedAt: "2026-09-09T10:00:00.000Z", durationSeconds: 91, description: "Work" });
  const deleteLog = async (id: string) => { const [log] = await db.select().from(s.issueWorklog).where(eq(s.issueWorklog.id, id)); await worklogs.setDeleted("member", { ...scope, id, expectedUpdatedAt: log!.updatedAt.toISOString(), deleted: true }); };
  const log = await newLog(); await worker.tick();
  assert.equal(logs.get(remotes[0].id)!.length, 1, JSON.stringify(await status()));
  assert.equal(provider === "jira" ? logs.get(remotes[0].id)![0].timeSpentSeconds : logs.get(remotes[0].id)![0].duration, provider === "jira" ? 91 : "PT91S");
  await deleteLog(log.id); await worker.tick(); assert.equal(logs.get(remotes[0].id)!.length, 0);
  assert.equal((await status()).counts.succeeded, 6);
  issue = await issues.update("member", { projectId: p.id, id: issue.id, expectedUpdatedAt: issue.updatedAt, title: "After child exports" });
  await worker.tick();
  assert.equal(provider === "jira" ? remotes[0].fields.summary : remotes[0].summary, "After child exports", JSON.stringify(await status()));
  // Scheduled mode does not send before its due time; create and delete coalesce safely.
  await worker.save("owner", p.id, provider, { ...config, mode: "scheduled" });
  const discarded = await newLog(); await deleteLog(discarded.id);
  const scheduledIssue = await newIssue("Scheduled"); await worker.tick(); assert.equal(issueCreates, 1);
  await db.update(s.exportSetting).set({ nextRunAt: new Date(0) }).where(eq(s.exportSetting.projectId, p.id));
  await worker.tick(); assert.equal(issueCreates, 2); assert.equal(worklogCreates, 1);
  // Worklog uncertain creates never blindly POST again, even after restarting.
  await worker.save("owner", p.id, provider, config);
  failWorklog = "lost"; const uncertain = await newLog(); await worker.tick();
  await db.update(s.exportJob).set({ availableAt: new Date(0) }).where(eq(s.exportJob.status, "pending")); await worker.tick();
  let failed = (await status()).entries.find(e => e.entityId === uncertain.id)!;
  assert.equal(failed.status, "failed", JSON.stringify(await status()));
  await worker.retry("owner", p.id, provider, failed.id); worker = createExportService(db, jira, tracker); await worker.tick();
  assert.equal(worklogCreates, 2); failed = (await status()).entries.find(e => e.entityId === uncertain.id)!; assert.match(failed.error!, /reconciliation/);
  await worker.reconcile("owner", p.id, provider, failed.id, String(logs.get(remotes[0].id)![0].id));
  await worker.retry("owner", p.id, provider, failed.id); await worker.tick(); assert.equal(worklogCreates, 2);
  // Remote edits prevent deletion.
  logs.get(remotes[0].id)![0].comment = "Remote edit";
  await deleteLog(uncertain.id); await worker.tick();
  assert.equal(logs.get(remotes[0].id)!.length, 1);
  assert.ok((await status()).entries.some(e => e.entityId === uncertain.id && e.status === "failed" && e.error?.includes("changed")));
  // A definitive 429 rejection can be retried without reconciliation.
  failWorklog = "reject"; const rateLimited = await newLog(); await worker.tick();
  await db.update(s.exportJob).set({ availableAt: new Date(0) }).where(eq(s.exportJob.status, "pending"));
  // Tracker wraps provider errors in its result, so an owner can explicitly retry it.
  const rejected = (await status()).entries.find(e => e.entityId === rateLimited.id)!;
  if (rejected.status === "failed") await worker.retry("owner", p.id, provider, rejected.id);
  await worker.tick(); assert.equal(worklogCreates, 4);
  const secondIssueLog = await worklogs.save("member", { projectId: p.id, issueId: scheduledIssue.id, workerUserId: "member", startedAt: "2026-09-09T10:00:00.000Z", durationSeconds: 60, description: "Other issue" });
  await worker.tick();
  assert.ok((await status()).entries.some(e => e.entityId === secondIssueLog.id && e.status === "succeeded"), JSON.stringify(await status()));
  // The queue write and local mutation commit together.
  await pool.query("CREATE FUNCTION reject_export_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'queue unavailable'; END $$");
  await pool.query("CREATE TRIGGER reject_export_test BEFORE INSERT ON export_jobs FOR EACH ROW EXECUTE FUNCTION reject_export_test()");
  await assert.rejects(newIssue("Must roll back"));
  await pool.query("DROP TRIGGER reject_export_test ON export_jobs");
  assert.equal(Number((await pool.query("SELECT count(*) FROM issues WHERE title = 'Must roll back'")).rows[0].count), 0);
  // Comment updates cannot bypass the disabled create action.
  await worker.save("owner", p.id, provider, { ...config, actions: ["comment.update"] });
  const localComment = await comments.save("member", { ...scope, body: [{ type: "text", text: "Local only" }], files: [] });
  const [unlinkedComment] = await db.select().from(s.issueComment).where(eq(s.issueComment.id, localComment.id));
  await comments.save("member", { ...scope, id: localComment.id, expectedUpdatedAt: unlinkedComment!.updatedAt.toISOString(), body: [{ type: "text", text: "Still local" }], files: [] });
  await worker.tick();
  assert.equal(remoteComments.get(remotes[0].id)!.length, 1);
  assert.ok((await status()).entries.some(e => e.entityId === localComment.id && e.status === "failed"));
  // Disabled actions do not enqueue; turning Off cancels queued changes.
  await worker.save("owner", p.id, provider, { ...config, actions: ["issue.update"] });
  const before = (await status()).entries.length;
  await newIssue("Not exported"); assert.equal((await status()).entries.length, before);
  await issues.update("member", { projectId: p.id, id: scheduledIssue.id, expectedUpdatedAt: scheduledIssue.updatedAt, title: "Cancelled export" });
  await worker.save("owner", p.id, provider, { ...config, mode: "off" });
  await worker.tick(); assert.ok((await status()).counts.cancelled > 0);
  // An integration that is switched off queues nothing, cancels what waited and refuses to run.
  await worker.save("owner", p.id, provider, config);
  const waiting = await newIssue("Waits for the switch");
  // A job a worker claimed just before the switch is cancelled with the rest, and never recovered.
  const claimed = await newIssue("Claimed before the switch");
  await db.update(s.exportJob).set({ status: "running" }).where(eq(s.exportJob.entityId, claimed.id));
  await assert.rejects(worker.setEnabled("member", p.id, provider, false));
  assert.deepEqual(await worker.setEnabled("owner", p.id, provider, false), { enabled: false });
  assert.equal((await (provider === "jira" ? jira : tracker).get("owner", p.id))!.enabled, false);
  const [cancelled] = await db.select().from(s.exportJob).where(eq(s.exportJob.entityId, waiting.id)); assert.equal(cancelled!.status, "cancelled");
  const jobs = async () => (await db.select().from(s.exportJob)).length;
  const queued = await jobs(), created = issueCreates;
  const madeWhileOff = await newIssue("Made while off"); await worker.tick();
  assert.equal(await jobs(), queued); assert.equal(issueCreates, created);
  const connected = async () => { const settings = await issues.settings("owner", p.id); return provider === "jira" ? settings.jiraConnected : settings.trackerConnected; };
  assert.equal(await connected(), false);
  if (provider === "jira") {
    await assert.rejects(jira.pushIssue("owner", p.id, madeWhileOff.id), /turned off/);
    await assert.rejects(jira.startFullImport("owner", p.id), /turned off/);
    await assert.rejects(jira.startImport("owner", p.id), /turned off/);
    // The mapping can still be prepared while it is off. Rows are changed one
    // by one, so what an import added meanwhile is kept.
    const saved = (await jira.get("owner", p.id))!.mappings;
    await jira.mappings("owner", p.id, { changes: { users: { "remote-user": "member" } } });
    assert.deepEqual((await jira.get("owner", p.id))!.mappings, { ...saved, users: { ...saved.users, "remote-user": "member" } });
    await jira.mappings("owner", p.id, { changes: { users: { "remote-user": "" } } });
    assert.deepEqual((await jira.get("owner", p.id))!.mappings, saved);
  } else {
    await assert.rejects(tracker.run("owner", p.id, "push"), /turned off/);
    await assert.rejects(tracker.run("owner", p.id, "import"), /turned off/);
  }
  await assert.rejects(worker.retry("owner", p.id, provider, cancelled!.id), /Turn the integration on/);
  // A change whose save was under way when the switch was flipped lands in the
  // queue afterwards. The worker cancels it while off; so does turning it on.
  const [exportSetting] = await db.select().from(s.exportSetting).where(and(eq(s.exportSetting.projectId, p.id), eq(s.exportSetting.provider, provider)));
  const slipIn = async () => (await db.insert(s.exportJob).values({ settingId: exportSetting!.id, issueId: madeWhileOff.id, entityId: madeWhileOff.id, action: "issue.create" }).returning())[0]!;
  const jobStatus = async (id: string) => (await db.select().from(s.exportJob).where(eq(s.exportJob.id, id)))[0]!.status;
  const duringOff = await slipIn(); await worker.tick();
  assert.equal(await jobStatus(duringOff.id), "cancelled");
  // Also for a schedule whose next run is still ahead.
  await db.update(s.exportSetting).set({ config: { ...config, mode: "scheduled" }, nextRunAt: new Date(Date.now() + 3_600_000) }).where(eq(s.exportSetting.id, exportSetting!.id));
  const beforeRun = await slipIn(); await worker.tick();
  assert.equal(await jobStatus(beforeRun.id), "cancelled");
  await db.update(s.exportSetting).set({ config: exportSetting!.config, nextRunAt: exportSetting!.nextRunAt }).where(eq(s.exportSetting.id, exportSetting!.id));
  const beforeOn = await slipIn();
  // The export settings survive the switch: turning it back on resumes them.
  await worker.setEnabled("owner", p.id, provider, true);
  assert.equal(await jobStatus(beforeOn.id), "cancelled"); await worker.tick(); assert.equal(issueCreates, created);
  assert.equal((await status()).config.mode, "on_save");
  assert.equal(await connected(), true);
  const resumed = await newIssue("Made after it is back on"); await worker.tick();
  assert.deepEqual((await db.select({ status: s.exportJob.status }).from(s.exportJob).where(inArray(s.exportJob.entityId, [waiting.id, claimed.id]))).map(job => job.status), ["cancelled", "cancelled"]);
  assert.ok((await status()).entries.some(e => e.entityId === resumed.id && e.status === "succeeded"), JSON.stringify(await status()));
  // Turning on what is already on (a stale tab) leaves the queue alone.
  const keptJob = await newIssue("Queued while on");
  await worker.setEnabled("owner", p.id, provider, true);
  assert.equal((await db.select().from(s.exportJob).where(eq(s.exportJob.entityId, keptJob.id)))[0]!.status, "pending");
  await worker.tick();
  assert.ok((await status()).entries.some(e => e.entityId === keptJob.id && e.status === "succeeded"));
  // A job the worker claimed stays unsent after a quick off and on: the
  // provider is handed the worker's look at the switch and refuses the job.
  const service: any = provider === "jira" ? jira : tracker, method = provider === "jira" ? "pushIssue" : "run", send = service[method];
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), atProvider = new Promise<void>(resolve => { reached = resolve; });
  service[method] = async (...args: unknown[]) => { reached(); await gate; return send.apply(service, args); };
  const paused = await newIssue("Claimed, then off and on");
  const ticking = worker.tick(); await atProvider;
  await worker.setEnabled("owner", p.id, provider, false); await worker.setEnabled("owner", p.id, provider, true);
  const sentBefore = issueCreates; release(); await ticking; service[method] = send;
  assert.equal(issueCreates, sentBefore);
  assert.equal((await db.select().from(s.exportJob).where(eq(s.exportJob.entityId, paused.id)))[0]!.status, "cancelled");
  if (provider === "jira") {
    // A push that is under way asks Jira nothing more once the switch goes off.
    const inner = globalThis.fetch; let requests = 0;
    globalThis.fetch = async (input, init) => { if (++requests === 1) await worker.setEnabled("owner", p.id, "jira", false); return inner(input, init); };
    await assert.rejects(jira.pushIssue("owner", p.id, paused.id), /turned off/);
    assert.equal(requests, 1);
    globalThis.fetch = inner; await worker.setEnabled("owner", p.id, "jira", true);
    // Turned off after a create is marked as pending and before it is sent:
    // nothing reached Jira, so the retry needs no reconciliation.
    const unsent = await newIssue("Off before its create is sent"), insert = db.insert.bind(db), createsBefore = issueCreates;
    (db as any).insert = (table: unknown) => table !== s.integrationRecord ? insert(table as any) : {
      values: (values: any) => ({ onConflictDoUpdate: async (conflict: any) => {
        (db as any).insert = insert;
        await insert(s.integrationRecord).values(values).onConflictDoUpdate(conflict);
        await worker.setEnabled("owner", p.id, "jira", false);
      } }),
    };
    await assert.rejects(jira.pushIssue("owner", p.id, unsent.id), /turned off/);
    (db as any).insert = insert;
    assert.equal(issueCreates, createsBefore);
    await worker.setEnabled("owner", p.id, "jira", true);
    await jira.pushIssue("owner", p.id, unsent.id);
    assert.equal(issueCreates, createsBefore + 1);
  }
  // A worklog create whose answer was lost can still be linked after the
  // switch cancelled its failed job.
  failWorklog = "lost"; const lostLog = await newLog(); await worker.tick();
  await db.update(s.exportJob).set({ availableAt: new Date(0) }).where(eq(s.exportJob.status, "pending")); await worker.tick();
  assert.equal((await status()).entries.find(e => e.entityId === lostLog.id)!.status, "failed", JSON.stringify(await status()));
  await worker.setEnabled("owner", p.id, provider, false); await worker.setEnabled("owner", p.id, provider, true);
  const lost = (await status()).entries.find(e => e.entityId === lostLog.id)!;
  assert.equal(lost.status, "cancelled"); assert.equal(lost.reconcile, true);
  // Fifty newer entries do not push it out of the log.
  const [settings] = await db.select().from(s.exportSetting).where(eq(s.exportSetting.projectId, p.id));
  const newer = await db.insert(s.exportJob).values(Array.from({ length: 50 }, () => ({ settingId: settings!.id, issueId: issue.id, entityId: issue.id, action: "issue.update" as const, status: "succeeded" as const, createdAt: new Date(Date.now() + 60_000) }))).returning({ id: s.exportJob.id });
  assert.equal((await status()).entries.find(e => e.entityId === lostLog.id)?.reconcile, true);
  await db.delete(s.exportJob).where(inArray(s.exportJob.id, newer.map(row => row.id)));
  // A cancelled worklog that was never sent has nothing to link, and linking exports no issue.
  const unsentIssue = await newIssue("Cancelled before it was sent");
  const unsentLog = await worklogs.save("member", { projectId: p.id, issueId: unsentIssue.id, workerUserId: "member", startedAt: "2026-09-09T10:00:00.000Z", durationSeconds: 60, description: "Never sent" });
  await worker.setEnabled("owner", p.id, provider, false); await worker.setEnabled("owner", p.id, provider, true);
  const neverSent = (await status()).entries.find(e => e.entityId === unsentLog.id)!;
  assert.equal(neverSent.status, "cancelled"); assert.equal(neverSent.reconcile, undefined);
  const createdBefore = issueCreates;
  await assert.rejects(worker.reconcile("owner", p.id, provider, neverSent.id, "1"), /No uncertain worklog create/);
  // Also when a marker exists but the issue has no link (a stale entry): the issue is not created.
  await db.insert(s.exportWorklog).values({ projectId: p.id, provider, localId: unsentLog.id, pendingCreate: true });
  await assert.rejects(worker.reconcile("owner", p.id, provider, neverSent.id, "1"), /issue is not linked/);
  const [staleDelete] = await db.insert(s.exportJob).values({ settingId: settings!.id, issueId: unsentIssue.id, entityId: unsentLog.id, action: "worklog.delete", status: "cancelled" }).returning();
  await assert.rejects(worker.reconcile("owner", p.id, provider, staleDelete!.id, "1"), /issue is not linked/);
  await db.delete(s.exportJob).where(eq(s.exportJob.id, staleDelete!.id));
  await db.delete(s.exportWorklog).where(eq(s.exportWorklog.localId, unsentLog.id));
  assert.equal(issueCreates, createdBefore);
  await worker.reconcile("owner", p.id, provider, lost.id, String(logs.get(remotes[0].id)!.at(-1).id));
  assert.equal((await status()).entries.find(e => e.entityId === lostLog.id)!.reconcile, undefined);
  // The worklog was deleted while its create was unconfirmed: the delete is
  // the entry that links it, also after the switch cancelled it.
  failWorklog = "lost"; const removed = await newLog(); await worker.tick();
  await deleteLog(removed.id);
  await db.update(s.exportJob).set({ availableAt: new Date(0) }).where(eq(s.exportJob.status, "pending")); await worker.tick();
  const removal = async () => (await status()).entries.find(e => e.entityId === removed.id && e.action === "worklog.delete")!;
  assert.equal((await removal()).status, "failed", JSON.stringify(await status()));
  await worker.setEnabled("owner", p.id, provider, false); await worker.setEnabled("owner", p.id, provider, true);
  assert.deepEqual([(await removal()).status, (await removal()).reconcile], ["cancelled", true]);
  await worker.reconcile("owner", p.id, provider, (await removal()).id, String(logs.get(remotes[0].id)!.at(-1).id));
  assert.equal((await removal()).reconcile, undefined);
  // Export settings do not grant a removed owner continuing background access.
  await worker.save("owner", p.id, provider, config); const blocked = await newIssue("Revoked owner");
  await db.delete(s.projectMember).where(and(eq(s.projectMember.projectId, p.id), eq(s.projectMember.userId, "owner")));
  await worker.tick();
  const [job] = await db.select().from(s.exportJob).where(eq(s.exportJob.entityId, blocked.id)); assert.equal(job!.status, "failed");
});
