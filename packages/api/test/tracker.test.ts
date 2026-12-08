import { webhookTestEmitter } from "./webhook-test-emitter";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema } from "@spectron/db";
import {
  ProjectAccessError,
  createActivityService,
  createProjectService,
  createIssueService,
  createCommentService,
  createWorklogService,
  createFieldService,
  createFileService,
} from "@spectron/backend";
import {
  createTrackerService,
  sealToken,
  openToken,
  reverseMapping,
} from "../../backend/src/integrations/tracker";
import {
  YandexTrackerClient,
  YTApiError,
  type YTIssue,
  type YTComment,
  type YTWorklog,
} from "../../backend/src/integrations/yandex-client";
test("authenticated credential encryption and unambiguous reverse mappings", () => {
  const key = Buffer.alloc(32, 7).toString("base64"),
    sealed = sealToken("private", key);
  assert.equal(openToken(sealed, key), "private");
  assert.notEqual(sealed, sealToken("private", key));
  assert.throws(() =>
    openToken(sealed, Buffer.alloc(32, 8).toString("base64")),
  );
  assert.throws(() => sealToken("token", ""));
  assert.throws(() => openToken(sealed, ""), /INTEGRATION_ENCRYPTION_KEY/);
  assert.throws(() => openToken("malformed", key), /Could not decrypt/);
  assert.throws(() => reverseMapping({ a: "one", b: "one" }, "one"));
  assert.equal(reverseMapping({ a: "one", b: null }, "one"), "a");
});
test("HTTP headers, pagination, comment cursors and redacted errors", async (t) => {
  const calls: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (url.includes("_search") && body?.queue === "RELATIVE") {
      return Response.json([], new URL(url).searchParams.has("id") ? undefined : {
        headers: { Link: '<api.tracker.yandex.net/v3/issues/_search?id=opaque%2Bcursor&perPage=10>; rel="next"' },
      });
    }
    if (url.includes("_search") && body?.filter?.queue === "SCROLL") {
      return new URL(url).searchParams.has("scrollId")
        ? Response.json([{ id: "two", key: "SCROLL-2" }])
        : Response.json([{ id: "one", key: "SCROLL-1" }], {
            headers: { "X-Scroll-Id": "snapshot+two", "X-Scroll-Token": "token-for-clear" },
          });
    }
    if (url.includes("comments"))
      return Response.json(
        calls.filter((c) => c.url.includes("comments")).length === 1
          ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }))
          : [],
      );
    if (url.includes("_findByUnique"))
      return url.includes("missing")
        ? new Response(null, { status: 404 })
        : Response.json({ id: "found" });
    if (url.includes("SECRET"))
      return new Response("TOKEN echoed", { status: 401 });
    if (new URL(url).pathname === "/v3/issuetypes")
      return Response.json([{ id: 1, key: "task", name: "Задача" }]);
    return Response.json([]);
  });
  const client = new YandexTrackerClient("secret", undefined, "org");
  const updatedAfter = new Date("2026-01-02T00:00:00Z");
  await client.getIssuesPaginated({ queue: "TEAM", page: 2, updatedAfter });
  assert.match(calls[0]!.url, /page=2/);
  assert.deepEqual(JSON.parse(calls[0]!.init.body as string).filter,
    { queue: "TEAM", updatedAt: { from: updatedAfter.toISOString() } });
  assert.equal(
    (calls[0]!.init.headers as Record<string, string>)["X-Cloud-Org-Id"],
    "org",
  );
  assert.equal((await client.getComments("TEAM-1")).length, 100);
  assert.match(calls[2]!.url, /id=100/);
  assert.equal(await client.findByUnique("missing"), undefined);
  assert.equal((await client.findByUnique("existing"))!.id, "found");
  assert.equal(calls[3]!.init.method, "POST");
  assert.match(calls[3]!.url, /_findByUnique\?unique=missing/);
  await assert.rejects(
    client.getIssue("SECRET"),
    (e) => e instanceof Error && !e.message.includes("TOKEN"),
  );
  assert.equal((await client.getQueueIssuesPage("RELATIVE")).nextCursor, "opaque+cursor");
  assert.equal((await client.getQueueIssuesPage("RELATIVE", "opaque+cursor")).nextCursor, null);
  const resumedURL = new URL(calls.at(-1)!.url);
  assert.equal(resumedURL.hostname, "api.tracker.yandex.net");
  assert.equal(resumedURL.searchParams.get("id"), "opaque+cursor");
  assert.equal(resumedURL.searchParams.has("page"), false);
  assert.deepEqual(await client.getUpdatedIssueRefs("SCROLL", updatedAfter, async () => false), [
    { externalId: "one", externalKey: "SCROLL-1" },
    { externalId: "two", externalKey: "SCROLL-2" },
  ]);
  const [first, second] = calls.slice(-2);
  assert.equal(new URL(first!.url).searchParams.get("scrollType"), "unsorted");
  assert.equal(new URL(second!.url).searchParams.get("scrollId"), "snapshot+two");
  assert.equal(first!.init.body, second!.init.body);
  assert.deepEqual(JSON.parse(first!.init.body as string).filter,
    { queue: "SCROLL", updatedAt: { from: updatedAfter.toISOString() } });
  let pages = 0;
  assert.equal(await client.getUpdatedIssueRefs("SCROLL", updatedAfter, async () => pages++ > 0), null);
  assert.match(calls.at(-1)!.url, /\/system\/search\/scroll\/_clear$/);
  assert.deepEqual(JSON.parse(calls.at(-1)!.init.body as string), { "snapshot+two": "token-for-clear" });
  assert.deepEqual(await client.getIssueTypes(), [{ id: "1", key: "task", name: "Задача" }]);
});
test("Tracker validation errors list field identifiers without echoing response text", async (t) => {
  const responses = [
    Response.json({
      errors: {
        priority: "Private issue value",
        "603fb94c38bbe65801234567--reviewer": "Unknown reviewer",
        "private-token": "Unexpected field",
        "raw Tracker text": "Unexpected error",
      },
      errorMessages: ["Private issue content"],
    }, { status: 400 }),
    Response.json({ errors: {}, errorMessages: ["Incorrect data format. Private issue content"] }, { status: 400 }),
    new Response("Private issue content", { status: 422 }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  const client = new YandexTrackerClient("private-token");
  await assert.rejects(client.updateIssue("TEAM-1", { priority: { id: "7" } }), {
    status: 400,
    message: "YT API 400 /issues/TEAM-1: Tracker rejected priority, 603fb94c38bbe65801234567--reviewer. Check the field values and mappings.",
  });
  for (const status of [400, 422]) {
    await assert.rejects(client.createIssue({ queue: "TEAM", summary: "Private issue content" }), {
      status,
      message: `YT API ${status} /issues/: Tracker rejected the request data without identifying a field.`,
    });
  }
});
test("Tracker walks all worklog pages and rejects a repeated continuation", async (t) => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }));
  const cursors: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    const cursor = url.searchParams.get("id");
    cursors.push(cursor);
    assert.equal(url.searchParams.get("perPage"), "100");
    return Response.json(cursor && url.pathname === "/v3/issues/TEAM-1/worklog"
      ? [{ id: "101" }, { id: "102" }] : firstPage);
  });
  const client = new YandexTrackerClient("private-token");
  assert.deepEqual(await client.getWorklogs("TEAM-1"), [...firstPage, { id: "101" }, { id: "102" }]);
  assert.deepEqual(cursors, [null, "100"]);
  await assert.rejects(client.getWorklogs("STUCK-1"), /worklog pagination did not advance/);
  assert.deepEqual(cursors.slice(2), [null, "100"]);
});
test("queue priorities come from Tracker validation without creating issues", async (t) => {
  const priorityErrors = { type: "No such type", assignee: "No such user" };
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/v3/priorities")
      return Response.json([
        { id: 3, key: "normal", name: "Normal" },
        { id: 7, key: "important", name: "Important" },
        { id: 9, key: "unknown", name: "Unknown" },
      ]);
    assert.equal(url.pathname, "/v3/issues/");
    assert.equal(url.searchParams.get("notify"), "false");
    assert.equal(init.method, "POST");
    const body = JSON.parse(String(init.body));
    assert.equal(body.queue, "TEAM");
    assert.equal(body.summary.length, 32767);
    assert.equal(body.type, -1);
    assert.deepEqual(body.assignee, { id: "-1" });
    assert.equal(body.unique, "spectron:priority-validation:TEAM");
    if (body.priority.id === "9") return new Response("TOKEN echoed", { status: 403 });
    const errors = body.priority.id === "7"
      ? { ...priorityErrors, priority: "Important is not allowed" }
      : priorityErrors;
    return Response.json({ errors }, { status: 422 });
  });
  const client = new YandexTrackerClient("secret", undefined, "org");
  assert.deepEqual((await client.getQueuePriorities("TEAM")).map(({ id, available }) => [id, available]), [
    ["3", true], ["7", false], ["9", null],
  ]);
  assert.equal(await client.acceptsIssuePriority("TEAM", "9"), null);
});
test("database import/push, mappings, typed fields, permissions, repeat sync and conflicts", async (t) => {
  const connection =
    process.env.TEST_DATABASE_URL ||
    "postgresql://spectron:spectron@127.0.0.1:5442/spectron";
  const name = `test_tracker_${randomUUID().replaceAll("-", "")}`,
    admin = createDatabase(connection);
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(connection);
  url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  const root = await mkdtemp(join(tmpdir(), "spectron-tracker-test-"));
  t.after(async () => {
    await pool.end();
    await admin.pool.query(`DROP DATABASE "${name}"`);
    await admin.pool.end();
    await rm(root, { recursive: true, force: true });
  });
  await migrateDatabase(db);
  await db.insert(schema.user).values([
    { id: "owner", name: "Owner", email: "owner@test.local" },
    { id: "outsider", name: "Other", email: "other@test.local" },
  ]);
  const p = await createProjectService(db).create("owner", {
    name: "Tracker",
    key: "YT",
  });
  const issues = createIssueService(db),
    fieldService = createFieldService(db),
    fields = {
      create: async (
        actor: string,
        input: {
          projectId: string;
          name: string;
          type: "text" | "date" | "number" | "user";
        },
      ) => {
        await fieldService.save(actor, input);
        return (await issues.settings(actor, input.projectId)).fields!.find(
          (f) => f.name === input.name,
        )!;
      },
    };
  const state = (await issues.settings("owner", p.id)).states.find(
    (s) => s.isDefault,
  )!;
  const number = await fields.create("owner", {
    projectId: p.id,
    name: "Estimate",
    type: "number",
  });
  const date = await fields.create("owner", {
    projectId: p.id,
    name: "Due",
    type: "date",
  });
  const reference = await fields.create("owner", {
    projectId: p.id,
    name: "Type",
    type: "text",
  });
  const person = await fields.create("owner", {
    projectId: p.id,
    name: "Reviewer",
    type: "user",
  });
  await assert.rejects(
    fields.create("outsider", { projectId: p.id, name: "Bad", type: "text" }),
  );
  for (const values of [
    { [number.id]: "wrong" },
    { [date.id]: "2026-02-30" },
    { [person.id]: "outsider" },
  ])
    await assert.rejects(
      issues.create("owner", {
        projectId: p.id,
        title: "Bad",
        fieldValues: values,
      }),
    );
  let version = 1,
    created = 0,
    commentCreates = 0;
  const remote: YTIssue = {
    id: "remote1",
    key: "TEAM-1",
    version: 1,
    summary: "Imported",
    createdBy: { id: "remote-author", uid: 202, login: "remote.author", display: "Remote Author" },
    status: { id: "open", key: "open", display: "Open" },
    createdAt: "2026-01-01T10:00:00.000+0300",
    updatedAt: "2026-01-01T10:00:00.000+0300",
    estimate: 3,
    due: "2026-09-07",
    reviewer: { id: "different-reference", uid: 101 },
    type: { id: "1", key: "task", display: "Задача" },
  };
  const remoteIssues = [remote];
  const remoteWorklogs = new Map<string, YTWorklog[]>();
  const comments: YTComment[] = [
    {
      id: "1",
      text: "Remote comment",
      createdBy: { id: "different-reference", uid: 101, display: "Owner" },
      createdAt: "2026-01-02T10:00:00.000+0300",
      updatedAt: "2026-01-02T10:00:00.000+0300",
    },
  ];
  let allowTransition = false,
    transitionsExecuted = 0;
  let failComment = false,
    failIssue = false;
  const attachment = { id: "original-file", name: "notes.txt", size: 5, createdAt: "2026-01-03T10:00:00.000+0300" };
  let downloads = 0;
  let commentReads = 0;
  let failImportComments = false;
  const importBounds: (Date | undefined)[] = [];
  let canVerifyPriorities = true;
  const priorityChecks: string[] = [];
  class Fake extends YandexTrackerClient {
    override async getQueue() {
      return { id: "queue-id", key: "TEAM", name: "Team" };
    }
    override async getQueueStatuses() {
      return [{ id: "open", key: "open", display: "Open" }];
    }
    override async getPriorities() {
      return [
        { id: "3", key: "normal", name: "Normal" },
        { id: "7", key: "important", name: "Important" },
      ];
    }
    override async acceptsIssuePriority(_queue: string, priorityId: string) {
      priorityChecks.push(priorityId);
      const { rows: [lock] } = await pool.query(
        "select pg_try_advisory_xact_lock(hashtext($1)) as acquired", [`tracker:${p.id}`],
      );
      assert.equal(lock.acquired, true, "Tracker verification must run outside the save transaction");
      return canVerifyPriorities ? priorityId === "3" : null;
    }
    override async getIssueTypes() {
      return [{ id: "1", key: "task", name: "Задача" }];
    }
    override async getFields() {
      return [];
    }
    override async getQueueFields() {
      return [];
    }
    override async getUsers() {
      return [{ id: "101", display: "Owner" }];
    }
    override async getIssuesPaginated(options?: Parameters<YandexTrackerClient["getIssuesPaginated"]>[0]) {
      importBounds.push(options?.updatedAfter);
      return {
        issues: remoteIssues.map((r) => ({ ...r })),
        total: remoteIssues.length,
        hasMore: false,
      };
    }
    override async getQueueIssuesPage(queue: string) {
      const { issues } = await this.getIssuesPaginated({ queue });
      return { issues, nextCursor: null as string | null };
    }
    override async getUpdatedIssueRefs(_queue: string, updatedAfter: Date) {
      importBounds.push(updatedAfter);
      return remoteIssues.map(r => ({ externalId: r.id, externalKey: r.key }));
    }
    override async getAttachments(key: string) {
      return key === remote.key ? [attachment] : [];
    }
    override async downloadAttachment() {
      downloads++;
      return new Response("notes").body!;
    }
    override async getTransitions() {
      return allowTransition
        ? [
            {
              id: "start",
              display: "Start",
              to: { id: "progress", key: "progress", display: "In progress" },
            },
          ]
        : [];
    }
    override async executeTransition(key: string) {
      transitionsExecuted++;
      Object.assign(
        remoteIssues.find((r) => r.key === key)!,
        {
          status: { id: "progress", key: "progress", display: "In progress" },
          updatedAt: `v${++version}`,
        },
      );
    }
    override async getIssue(key: string) {
      return { ...remoteIssues.find((r) => r.key === key || r.id === key)! };
    }
    override async findByUnique(unique: string) {
      return remoteIssues.find((r) => r.unique === unique);
    }
    override async getWorklogs(key: string) {
      return remoteWorklogs.get(key) ?? [];
    }
    override async createIssue(
      input: Parameters<YandexTrackerClient["createIssue"]>[0],
    ) {
      created++;
      const r = {
        ...remote,
        id: `new${created}`,
        key: `TEAM-${created + 1}`,
        summary: input.summary,
        unique: input.unique,
        updatedAt: `v${++version}`,
      };
      remoteIssues.push(r);
      if (failIssue) {
        failIssue = false;
        throw new Error("Lost create response");
      }
      return { ...r };
    }
    override async updateIssue(
      key: string,
      input: Parameters<YandexTrackerClient["updateIssue"]>[1],
    ) {
      const r = remoteIssues.find((r) => r.key === key)!;
      Object.assign(r, input, { updatedAt: `v${++version}` });
      return { ...r };
    }
    override async getComments() {
      commentReads++;
      if (failImportComments) throw new Error("Tracker temporarily unavailable");
      return comments.map((c) => ({ ...c }));
    }
    override async createComment(_key: string, text: string) {
      commentCreates++;
      const c = {
        ...comments[0]!,
        id: String(comments.length + 1),
        text,
        updatedAt: `c${++version}`,
      };
      comments.push(c);
      if (failComment) {
        failComment = false;
        throw new Error("Lost comment response");
      }
      return { ...c };
    }
    override async updateComment(_key: string, id: string, text: string) {
      const c = comments.find((c) => c.id === id)!;
      Object.assign(c, { text, updatedAt: `c${++version}` });
      return { ...c };
    }
  }
  const files = createFileService(db, { root });
  const tracker = createTrackerService(
    db,
    Buffer.alloc(32).toString("base64"),
    () => new Fake("unused"),
    files,
    webhookTestEmitter(),
  );
  const input = {
    projectId: p.id,
    organizationId: "org",
    organizationType: "cloud" as const,
    queue: "TEAM",
    token: "secret",
    mappings: {
      statuses: { open: state.id },
      priorities: {},
      users: { 101: "owner" },
      fields: {
        type: reference.id,
        estimate: number.id,
        due: date.id,
        reviewer: person.id,
        ignored: null,
      },
    },
  };
  await pool.query(
    "update issue_states set external_id='jira-state' where id=$1",
    [state.id],
  );
  await pool.query(
    "update project_fields set external_id='jira-field' where id=$1",
    [number.id],
  );
  await assert.rejects(tracker.test("outsider", input));
  await tracker.test("owner", input);
  assert.equal(await tracker.get("owner", p.id), null, "Testing must not save a connection");
  await tracker.save("owner", input);
  const beforeTest = await tracker.get("owner", p.id);
  const projectBeforeTest = (await pool.query("select external_id from projects where id=$1", [p.id])).rows;
  await tracker.test("owner", { ...input, token: undefined, queue: "OTHER" });
  assert.deepEqual(await tracker.get("owner", p.id), beforeTest, "Testing must not modify credentials or mappings");
  assert.deepEqual((await pool.query("select external_id from projects where id=$1", [p.id])).rows, projectBeforeTest);
  assert.equal(
    (
      await pool.query("select external_id from issue_states where id=$1", [
        state.id,
      ])
    ).rows[0].external_id,
    "jira-state",
  );
  assert.equal(
    (
      await pool.query("select external_id from project_fields where id=$1", [
        number.id,
      ])
    ).rows[0].external_id,
    "jira-field",
  );
  const metadata = await tracker.metadata("owner", p.id);
  assert.equal(metadata.statuses[0]!.id, "open");
  assert.deepEqual(metadata.issueTypes, [{ id: "1", key: "task", name: "Задача" }]);
  assert.deepEqual(metadata.priorities.map(({ id, available }) => [id, available]), [["3", true], ["7", false]]);
  const localPriority = (await issues.settings("owner", p.id)).priorities[0]!;
  await assert.rejects(tracker.save("owner", { ...input, token: undefined, mappings: {
    ...input.mappings, priorities: { 7: localPriority.id },
  } }), /TEAM does not accept priority Important/);
  assert.deepEqual((await tracker.get("owner", p.id))!.mappings.priorities, {});
  await tracker.save("owner", { ...input, token: undefined, mappings: {
    ...input.mappings, priorities: { normal: localPriority.id },
  } });
  assert.deepEqual((await tracker.get("owner", p.id))!.mappings.priorities, { 3: localPriority.id });
  const otherPriority = (await issues.settings("owner", p.id)).priorities[1]!;
  await pool.query("update project_integrations set mappings = jsonb_set(mappings, '{priorities}', $1) where project_id=$2",
    [JSON.stringify({ normal: localPriority.id, important: otherPriority.id }), p.id]);
  for (const duplicate of [null, otherPriority.id]) {
    await assert.rejects(tracker.save("owner", { ...input, token: undefined, mappings: {
      ...input.mappings, priorities: { normal: localPriority.id, 3: duplicate },
    } }), /Choose one mapping for each Tracker priority/);
  }
  priorityChecks.length = 0;
  await tracker.save("owner", { ...input, token: undefined, mappings: {
    ...input.mappings, priorities: { 3: localPriority.id, 7: otherPriority.id },
  } });
  assert.deepEqual(priorityChecks, [], "Canonicalizing an untouched legacy alias must not reverify it");
  assert.deepEqual((await tracker.get("owner", p.id))!.mappings.priorities, { 3: localPriority.id, 7: otherPriority.id });
  canVerifyPriorities = false;
  await tracker.save("owner", { ...input, token: undefined, mappings: {
    ...input.mappings, priorities: { 7: localPriority.id },
  } });
  assert.deepEqual((await tracker.get("owner", p.id))!.mappings.priorities, { 7: localPriority.id });
  canVerifyPriorities = true;
  await tracker.save("owner", { ...input, token: undefined });
  assert.equal(
    (await db.select().from(schema.project))[0]!.externalId,
    "queue-id",
  );
  assert.equal("token" in (await tracker.get("owner", p.id))!, false);
  assert.notEqual(
    (await db.select().from(schema.projectIntegration))[0]!.token,
    "secret",
  );
  await assert.rejects(tracker.get("outsider", p.id));
  await assert.rejects(tracker.run("outsider", p.id, "import"));
  const slotHolder = await pool.connect();
  try {
    await slotHolder.query(
      "select pg_advisory_lock(hashtext('tracker:sync-slot:0')), pg_advisory_lock(hashtext('tracker:sync-slot:1'))",
    );
    await assert.rejects(
      tracker.run("outsider", p.id, "import"),
      (error) => error instanceof ProjectAccessError,
    );
    await assert.rejects(
      tracker.run("owner", p.id, "import"),
      /Two Tracker sync/,
    );
  } finally {
    await slotHolder.query("select pg_advisory_unlock_all()");
    slotHolder.release();
  }

  await tracker.save("owner", { ...input, queue: "OTHER", token: undefined });
  assert.equal((await tracker.get("owner", p.id))!.queue, "OTHER");
  await tracker.save("owner", input);
  const unsynced = (await tracker.get("owner", p.id))!;
  assert.deepEqual([unsynced.synced, unsynced.linkedIssues], [false, 0], "Nothing has synced yet, so the queue can still change");
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await tracker.run("owner", p.id, "import"), {
      processed: 1,
      errors: [],
    });
  const synced = (await tracker.get("owner", p.id))!;
  assert.deepEqual([synced.synced, synced.linkedIssues], [true, 1], "The settings page shows the queue as fixed once an issue is linked");
  await assert.rejects(
    tracker.save("owner", { ...input, queue: "OTHER" }),
    /synced records/,
  );
  let local = (await issues.list("owner", p.id))[0]!;
  const expectedDates = [remote.createdAt, comments[0]!.createdAt, attachment.createdAt].map(date => new Date(date).toISOString());
  const assertDates = async () => {
    const [item] = await issues.list("owner", p.id);
    const [message] = await db.select().from(schema.issueComment);
    const [file] = await files.attachments("owner", p.id, local.id);
    assert.deepEqual([item!.createdAt, message!.createdAt.toISOString(), file!.attachedAt], expectedDates);
    assert.equal(item!.updatedAt, expectedDates[0]);
    assert.equal(message!.updatedAt.toISOString(), expectedDates[1]);
    assert.equal(item!.readState?.activityAt, expectedDates[2]);
    assert.deepEqual((await issues.history("owner", p.id, local.id)).map(entry => entry.createdAt), expectedDates);
    const activityService = createActivityService(db);
    const scope = { projectId: p.id, issueId: local.id };
    const activity = await activityService.list("owner", scope);
    assert.deepEqual(activity.events.map(({ entry }) => entry.createdAt), expectedDates);
    const earlier = await activityService.list("owner", { ...scope, cursor: activity.events.at(-1)!.entry.id });
    assert.deepEqual(earlier.events.map(({ entry }) => entry.createdAt), expectedDates.slice(0, 2));
    assert.equal(downloads, 1, "Repeat imports reuse the same file");
  };
  await assertDates();

  // Model an existing import whose history and revisions still show the import time.
  const importedAt = new Date();
  await pool.query("update issues set created_at=$1, updated_at=$1 where id=$2", [importedAt, local.id]);
  await pool.query("update issue_comments set created_at=$1, updated_at=$1 where issue_id=$2", [importedAt, local.id]);
  await pool.query("update issue_attachments set external_id=null, created_at=$1 where issue_id=$2", [importedAt, local.id]);
  await pool.query("update files set created_at=$1", [importedAt]);
  // Only the fixture changes the immutable audit log, to emulate data from an older release.
  await pool.query("alter table issue_history disable trigger issue_history_immutable");
  await pool.query("update issue_history set created_at=$1 where issue_id=$2", [importedAt, local.id]);
  await pool.query("alter table issue_history enable trigger issue_history_immutable");
  await pool.query("update integration_entities set local_updated_at=$1", [importedAt]);
  assert.deepEqual(await tracker.run("owner", p.id, "import"), { processed: 1, errors: [] });
  await assertDates();
  assert.ok((await db.select().from(schema.issueHistory)).every(entry => entry.createdAt.getTime() === importedAt.getTime()));
  local = (await issues.list("owner", p.id))[0]!;

  await assert.rejects(tracker.schedule("outsider", p.id, 1), ProjectAccessError);
  for (const minutes of [5, 1] as const) {
    const before = Date.now();
    await tracker.schedule("owner", p.id, minutes);
    const saved = (await tracker.get("owner", p.id))!;
    assert.equal(saved.scheduleMinutes, minutes);
    const next = Date.parse(saved.nextImportAt!);
    assert.ok(next >= before + minutes * 60_000 && next <= Date.now() + minutes * 60_000);
  }
  const callsBefore = importBounds.length;
  await tracker.runScheduledImports(() => false);
  assert.equal(importBounds.length, callsBefore, "The schedule waits until it is due");
  const makeDue = () => pool.query("update project_integrations set next_import_at=now() - interval '1 minute' where project_id=$1", [p.id]);
  await createProjectService(db).create("outsider", { name: "Other project", key: "OTHER" });
  for (const actor of [null, "outsider"]) {
    await pool.query("update project_integrations set schedule_user_id=$1 where project_id=$2", [actor, p.id]);
    await makeDue();
    const paused = (await tracker.get("owner", p.id))!;
    assert.equal(paused.scheduleNeedsOwner, true);
    assert.equal(paused.nextImportAt, null);
    await tracker.runScheduledImports(() => false);
    assert.equal(importBounds.length, callsBefore);
  }
  await tracker.schedule("owner", p.id, 1);
  assert.equal((await tracker.get("owner", p.id))!.scheduleNeedsOwner, false);
  await makeDue();
  await tracker.setEnabled("owner", p.id, false);
  await tracker.runScheduledImports(() => false);
  assert.equal(importBounds.length, callsBefore, "A disabled integration keeps its schedule paused");
  await tracker.setEnabled("owner", p.id, true);
  failImportComments = true;
  const [exportSetting] = await db.insert(schema.exportSetting).values({
    projectId: p.id, provider: "tracker", actorId: "owner",
    config: { mode: "on_save", actions: ["issue.update"], intervalMinutes: 15 },
  }).returning();
  class ExportInterrupted extends Fake {
    override async getQueueIssuesPage(queue: string, cursor?: string) {
      assert.equal(cursor, undefined);
      await db.insert(schema.exportJob).values({
        settingId: exportSetting!.id, issueId: local.id, entityId: local.id,
        action: "issue.update", availableAt: new Date(Date.now() + 4_000),
      });
      const { issues } = await super.getQueueIssuesPage(queue);
      return { issues, nextCursor: "page-two" };
    }
  }
  const scheduler = (client: YandexTrackerClient) => createTrackerService(db, Buffer.alloc(32).toString("base64"), () => client);
  await Promise.all([scheduler(new ExportInterrupted("unused")).runScheduledImports(() => false),
    scheduler(new ExportInterrupted("unused")).runScheduledImports(() => false)]);
  assert.deepEqual(importBounds.slice(callsBefore), [undefined], "Workers claim the first full import once");
  const [partial] = await db.select().from(schema.projectIntegration);
  assert.equal(partial?.scheduledFullScanCursor, "page-two");
  assert.equal(partial.scheduledImportWatermark, null);
  assert.match((await tracker.get("owner", p.id))!.lastScheduleResult!, /Paused for pending exports/);
  await db.update(schema.exportJob).set({ status: "succeeded" });

  let stopping = false;
  const resumedCursors: string[] = [];
  class ResumedScan extends Fake {
    override async getQueueIssuesPage(_queue: string, cursor?: string) {
      assert.equal(cursor, "page-two");
      resumedCursors.push(cursor);
      if (resumedCursors.length === 1) stopping = true;
      return { issues: [], nextCursor: null };
    }
  }
  await makeDue();
  await scheduler(new ResumedScan("unused")).runScheduledImports(() => stopping);
  assert.equal((await db.select().from(schema.projectIntegration))[0]!.scheduledFullScanCursor, "page-two");
  await makeDue();
  await scheduler(new ResumedScan("unused")).runScheduledImports(() => false);
  assert.deepEqual(resumedCursors, ["page-two", "page-two"]);
  const [finished] = await db.select().from(schema.projectIntegration);
  assert.equal(finished?.scheduledFullScanCursor, null);
  assert.equal(finished.scheduledImportWatermark?.getTime(), partial.scheduledFullScanStartedAt?.getTime(),
    "Use the start of the entire scan, including changes made while it was paused");
  const scheduled = (await tracker.get("owner", p.id))!;
  assert.match(scheduled.lastScheduleResult!, /1 awaiting retry/);
  assert.equal(Date.parse(scheduled.nextImportAt!) - Date.parse(scheduled.lastScheduledAt!), 60_000);
  assert.equal((await db.select().from(schema.trackerImportRetry))[0]!.externalId, remote.id);
  const readsAfterFailure = commentReads;
  await makeDue();
  await tracker.runScheduledImports(() => false);
  assert.equal(importBounds.at(-1)?.getTime(), finished.scheduledImportWatermark!.getTime() - 5 * 60_000,
    "An issue failure must not stop incremental searches");
  assert.equal(commentReads, readsAfterFailure, "The overlap must respect retry backoff");

  const beforeRetry = Date.now();
  await db.update(schema.trackerImportRetry).set({ availableAt: new Date(0) });
  await makeDue();
  await tracker.runScheduledImports(() => false);
  const [retried] = await db.select().from(schema.trackerImportRetry);
  assert.equal(retried?.attempts, 2);
  assert.ok(retried.availableAt.getTime() >= beforeRetry + 10 * 60_000, "A second failure doubles the delay");
  await db.update(schema.trackerImportRetry).set({ availableAt: new Date(0) });
  failImportComments = false;
  await makeDue();
  class ScheduleChanged extends Fake {
    override async getUpdatedIssueRefs(_queue: string, updatedAfter: Date) {
      await tracker.schedule("owner", p.id, null);
      assert.ok(updatedAfter);
      return [];
    }
  }
  await createTrackerService(db, Buffer.alloc(32).toString("base64"), () => new ScheduleChanged("unused"))
    .runScheduledImports(() => false);
  const disabledSchedule = (await tracker.get("owner", p.id))!;
  assert.equal(disabledSchedule.scheduleMinutes, null);
  assert.equal(disabledSchedule.nextImportAt, null);
  assert.equal(disabledSchedule.lastScheduleResult, "1 processed, 0 problems.");
  assert.deepEqual(await db.select().from(schema.trackerImportRetry), []);

  // The result set may change while exports run. Resume from the saved issue
  // references, including the last item, without opening another search.
  await tracker.schedule("owner", p.id, 1);
  await makeDue();
  const [beforeIncremental] = await db.select().from(schema.projectIntegration);
  let snapshots = 0;
  let fetched = 0;
  class IncrementalInterrupted extends Fake {
    override async getUpdatedIssueRefs() {
      snapshots++;
      return [
        ...Array.from({ length: 10 }, (_, n) => ({ externalId: `gone-${n}`, externalKey: `TEAM-${n + 10}` })),
        { externalId: remote.id, externalKey: remote.key },
      ];
    }
    override async getIssue(externalId: string) {
      fetched++;
      if (fetched === 1) {
        await db.insert(schema.exportJob).values({
          settingId: exportSetting!.id, issueId: local.id, entityId: local.id, action: "issue.update",
        });
      }
      if (externalId.startsWith("gone-")) throw new YTApiError(404, "Gone", "/issues");
      return super.getIssue(externalId);
    }
  }
  const incremental = () => scheduler(new IncrementalInterrupted("unused"));
  await incremental().runScheduledImports(() => false);
  assert.equal(snapshots, 1);
  assert.equal(fetched, 10);
  assert.deepEqual((await db.select().from(schema.trackerIncrementalIssue)).map(ref => ref.externalId), [remote.id]);
  const [pausedIncremental] = await db.select().from(schema.projectIntegration);
  assert.equal(pausedIncremental?.scheduledImportWatermark?.getTime(), beforeIncremental?.scheduledImportWatermark?.getTime());
  assert.ok(pausedIncremental?.scheduledIncrementalStartedAt);
  assert.match((await tracker.get("owner", p.id))!.lastScheduleResult!, /Paused for pending exports/);
  await db.update(schema.exportJob).set({ status: "succeeded" });
  await makeDue();
  await incremental().runScheduledImports(() => false);
  assert.equal(snapshots, 1, "The resumed run must not search Tracker again");
  assert.equal(fetched, 11);
  assert.deepEqual(await db.select().from(schema.trackerIncrementalIssue), []);
  const [completedIncremental] = await db.select().from(schema.projectIntegration);
  assert.equal(completedIncremental?.scheduledIncrementalStartedAt, null);
  assert.equal(completedIncremental.scheduledImportWatermark?.getTime(), pausedIncremental.scheduledIncrementalStartedAt.getTime());
  await tracker.schedule("owner", p.id, null);

  assert.equal(local.externalId, "remote1");
  assert.notEqual(local.authorId, "owner");
  assert.equal(local.author?.name, "Remote Author");
  const originalTimestamp = local.updatedAt;
  const issueVersion = async () => (await pool.query("select xmin::text as version from issues where id=$1", [local.id])).rows[0].version;
  const beforeRepeat = await issueVersion();
  await tracker.run("owner", p.id, "import");
  assert.equal(await issueVersion(), beforeRepeat, "unchanged imports must not rewrite the issue author");
  const originalAuthor = remote.createdBy!;
  remote.createdBy = { id: "changed-author", uid: 303, login: "changed-author", display: "Changed Author" };
  await tracker.run("owner", p.id, "import");
  assert.equal((await issues.list("owner", p.id))[0]!.author?.name, "Changed Author");
  remote.createdBy = originalAuthor;
  await tracker.run("owner", p.id, "import");
  // Simulate a legacy import and verify attribution-only repair preserves the
  // content version used by edits and sync checkpoints.
  await pool.query("update issues set author_id='owner', external_author_id=null where id=$1", [local.id]);
  await tracker.repairAuthors("owner", p.id, local.id);
  const repaired = (await issues.list("owner", p.id))[0]!;
  assert.equal(repaired.author?.name, "Remote Author");
  assert.equal(repaired.updatedAt, originalTimestamp);
  const importedComment = (await db.select().from(schema.issueComment))[0]!;
  const importedWebhooks = await db.select().from(schema.webhookEvent);
  assert.deepEqual(importedWebhooks.map(event => event.type).sort(), ["comment.created", "issue.created"]);
  assert.ok(importedWebhooks.every(event => JSON.parse(event.payload).actor.type === "system"));
  assert.equal(importedWebhooks.find(event => event.type === "comment.created")?.subjectId, importedComment.id);
  assert.equal(importedComment.authorId, null);
  assert.ok(importedComment.externalAuthorId);
  const mappedIdentity = (await db.select().from(schema.externalIdentity)).find(identity => identity.id === importedComment.externalAuthorId)!;
  assert.equal(mappedIdentity.localUserId, "owner");
  const commentVersions = async () => (await pool.query(
    "select c.xmin::text as comment_version, e.xmin::text as identity_version from issue_comments c join external_identities e on e.id=c.external_author_id where c.id=$1", [importedComment.id])).rows[0];
  const beforeCommentRepeat = await commentVersions();
  await tracker.run("owner", p.id, "import");
  assert.deepEqual(await commentVersions(), beforeCommentRepeat, "unchanged comment imports must not rewrite comments or identities");
  await tracker.repairAuthors("owner", p.id, local.id);
  assert.deepEqual(await commentVersions(), beforeCommentRepeat, "explicit repair must also skip settled authors");
  // Unchanged remote comments still repair legacy attribution and show unmapped
  // external authors instead of granting the importing account ownership.
  comments[0]!.createdBy = { id: "remote-author", uid: 202, display: "Remote Author" };
  await tracker.run("owner", p.id, "import");
  const externalComment = (await db.select().from(schema.issueComment))[0]!;
  assert.equal(externalComment.authorId, null);
  assert.equal(externalComment.externalAuthorId, repaired.authorId);
  const listedComment = (await createCommentService(db).list("owner", { projectId: p.id, issueId: local.id, parentId: null })).comments[0]!;
  assert.equal(listedComment.authorName, "Remote Author");
  assert.equal(listedComment.canEdit, false);
  comments[0]!.createdBy = { id: "different-reference", uid: 101, display: "Owner" };
  assert.equal(local.trackerKey, remote.key);
  assert.equal((await issues.settings("owner", p.id)).trackerConnected, true);
  assert.equal((await issues.settings("owner", p.id)).jiraConnected, false);
  assert.equal(local.fieldValues?.[reference.id], "Задача");
  assert.equal(local.fieldValues?.[number.id], 3);
  assert.equal(local.fieldValues?.[person.id], "owner");
  assert.equal((await db.select().from(schema.issueComment)).length, 1);
  comments[0]!.text = "Comment-only update @owner";
  comments[0]!.updatedAt = "comment-only-v2";
  await tracker.run("owner", p.id, "import");
  assert.match(
    JSON.stringify((await db.select().from(schema.issueComment))[0]!.body),
    /Comment-only update/,
  );
  const addedMention = (await db.select().from(schema.webhookEvent)).find(event => event.type === "mention.created");
  assert.equal(addedMention?.subjectId, local.id);
  assert.equal(JSON.parse(addedMention!.payload).data.in.id, importedComment.id);
  comments[0]!.text = "Script\n\n```bash\n  echo \"$body\"\n```";
  comments[0]!.updatedAt = "comment-markdown-v3";
  await tracker.run("owner", p.id, "import");
  assert.deepEqual((await db.select().from(schema.issueComment))[0]!.body,
    [{ type: "text", text: comments[0]!.text }]);
  remote.summary = "Remote edited";
  remote.updatedAt = "v2";
  await tracker.run("owner", p.id, "import");
  local = (await issues.list("owner", p.id))[0]!;
  assert.equal(local.title, "Remote edited");
  local = await issues.update("owner", {
    projectId: p.id,
    id: local.id,
    expectedUpdatedAt: local.updatedAt,
    title: "Local edited",
    fieldValues: { ...local.fieldValues, [number.id]: 8 },
  });
  const rejection = new YTApiError(422, "Tracker rejected estimate. Check the field values and mappings.", "/issues/TEAM-1");
  t.mock.method(Fake.prototype, "updateIssue", async () => { throw rejection; }, { times: 1 });
  assert.deepEqual((await tracker.run("owner", p.id, "push")).errors, [`Local edited: ${rejection.message}`]);
  assert.deepEqual(await tracker.run("owner", p.id, "push", false, { issueId: local.id }), {
    processed: 1,
    errors: [],
  });
  assert.equal(remote.summary, "Local edited");
  assert.equal(remote.estimate, 8);
  assert.deepEqual(await tracker.run("owner", p.id, "push", false, { issueId: "missing-issue" }), {
    processed: 0,
    errors: [],
  });
  await assert.rejects(tracker.run("outsider", p.id, "push", false, { issueId: local.id }));
  await db.insert(schema.issueComment).values({
    projectId: p.id,
    issueId: local.id,
    authorId: "owner",
    body: [{ type: "text", text: "Local comment" }],
  });
  for (let i = 0; i < 2; i++)
    assert.deepEqual((await tracker.run("owner", p.id, "push")).errors, []);
  assert.equal(commentCreates, 1);
  assert.equal(comments[1]!.text, "Local comment");
  const lc = (await db.select().from(schema.issueComment)).find(
    (c) => c.externalId === "2",
  );
  await tracker.run("owner", p.id, "import");
  const preservedAuthor = (await db.select().from(schema.issueComment)).find(c => c.id === lc!.id)!;
  assert.equal(preservedAuthor.authorId, "owner");
  assert.equal(preservedAuthor.externalAuthorId, null);
  assert.equal(preservedAuthor.createdAt.getTime(), lc!.createdAt.getTime());
  await pool.query(
    "update issue_comments set body = $1::jsonb, updated_at = $2 where id = $3",
    [
      JSON.stringify([{ type: "text", text: "Edited comment" }]),
      new Date(lc!.updatedAt.getTime() + 10),
      lc!.id,
    ],
  );
  await tracker.run("owner", p.id, "push");
  assert.equal(comments[1]!.text, "Edited comment");
  assert.equal(commentCreates, 1);
  await db.insert(schema.issueComment).values({
    projectId: p.id,
    issueId: local.id,
    authorId: "owner",
    body: [{ type: "text", text: "Retry this comment" }],
  });
  failComment = true;
  assert.equal((await tracker.run("owner", p.id, "push")).errors.length, 1);
  assert.equal(commentCreates, 2);
  assert.deepEqual((await tracker.run("owner", p.id, "push")).errors, []);
  assert.equal(commentCreates, 3);
  assert.equal(comments.at(-1)!.text, "Retry this comment");
  await tracker.run("owner", p.id, "push");
  assert.equal(commentCreates, 3);
  await issues.create("owner", {
    projectId: p.id,
    title: "New local",
    stateId: state.id,
  });
  assert.deepEqual((await tracker.run("owner", p.id, "push")).errors, []);
  await tracker.run("owner", p.id, "push");
  assert.equal(created, 1);
  await issues.create("owner", {
    projectId: p.id,
    title: "Recover lost create",
    stateId: state.id,
  });
  failIssue = true;
  assert.equal((await tracker.run("owner", p.id, "push")).errors.length, 1);
  assert.equal(created, 2);
  assert.deepEqual((await tracker.run("owner", p.id, "push")).errors, []);
  assert.equal(created, 2);
  local = (await issues.list("owner", p.id)).find((i) => i.id === local.id)!;
  await issues.update("owner", {
    projectId: p.id,
    id: local.id,
    expectedUpdatedAt: local.updatedAt,
    title: "Conflict local",
  });
  remote.summary = "Conflict remote";
  remote.updatedAt = "conflict";
  assert.ok(
    (await tracker.run("owner", p.id, "import")).errors.some((e) =>
      e.includes("local edits"),
    ),
  );
  assert.ok(
    (await tracker.run("owner", p.id, "push")).errors.some((e) =>
      e.includes("Tracker changed"),
    ),
  );
  assert.equal(remote.summary, "Conflict remote");
  assert.deepEqual(
    (await tracker.run("owner", p.id, "import", true)).errors,
    [],
  );
  assert.equal(
    (await issues.list("owner", p.id)).find((i) => i.id === local.id)!.title,
    "Conflict remote",
  );
  const progress = (await issues.settings("owner", p.id)).states.find(
    (s) => s.trigger === "in_progress",
  )!;
  await tracker.save("owner", {
    ...input,
    mappings: {
      ...input.mappings,
      statuses: { ...input.mappings.statuses, progress: progress.id },
    },
  });
  const moving = await issues.create("owner", {
    projectId: p.id,
    title: "Needs transition",
    stateId: progress.id,
  });
  assert.ok(
    (await tracker.run("owner", p.id, "push")).errors.some((e) =>
      e.includes("no transition"),
    ),
  );
  assert.equal(created, 3);
  allowTransition = true;
  assert.deepEqual((await tracker.run("owner", p.id, "push")).errors, []);
  assert.equal(created, 3);
  assert.equal(transitionsExecuted, 1);
  const pushedIssue = (await issues.list("owner", p.id)).find(
    (i) => i.id === moving.id,
  )!;
  assert.equal(
    remoteIssues.find((r) => r.key === pushedIssue.externalKey)!.status!.id,
    "progress",
  );
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  class Paused extends Fake {
    override async getIssuesPaginated() {
      entered();
      await waiting;
      return super.getIssuesPaginated();
    }
  }
  const paused = createTrackerService(
    db,
    Buffer.alloc(32).toString("base64"),
    () => new Paused("unused"),
  );
  const running = paused.run("owner", p.id, "import");
  await started;
  try {
    await assert.rejects(tracker.run("owner", p.id, "import"), /busy/);
    const idle = await pool.query(
      "select count(*)::int as count from pg_stat_activity where datname=current_database() and state='idle in transaction'",
    );
    assert.equal(idle.rows[0].count, 0);
  } finally {
    release();
    await running;
  }
  assert.deepEqual((await tracker.run("owner", p.id, "import")).errors, []);

  // Turned off while a run is fetching: it stops before the next page, and
  // stays stopped although the switch is back on by the time it looks.
  let pages = 0;
  class Switched extends Fake {
    override async getIssuesPaginated() {
      pages++;
      await tracker.setEnabled("owner", p.id, false);
      await tracker.setEnabled("owner", p.id, true);
      return { ...(await super.getIssuesPaginated()), hasMore: true };
    }
  }
  const switched = await createTrackerService(
    db,
    Buffer.alloc(32).toString("base64"),
    () => new Switched("unused"),
  ).run("owner", p.id, "import");
  assert.equal(pages, 1);
  assert.equal(switched.processed, 0);
  assert.match(switched.errors.join(), /Stopped: Yandex Tracker was turned off/);
  assert.equal((await tracker.get("owner", p.id))!.enabled, true);
  assert.deepEqual((await tracker.run("owner", p.id, "import")).errors, []);

  remote.updatedAt = "deleted-field-race";
  class DeletedField extends Fake {
    override async getIssuesPaginated() {
      await pool.query(
        "update project_fields set deleted_at=now() where id=$1",
        [number.id],
      );
      return super.getIssuesPaginated();
    }
  }
  const racing = createTrackerService(
    db,
    Buffer.alloc(32).toString("base64"),
    () => new DeletedField("unused"),
  );
  try {
    const failed = await racing.run("owner", p.id, "import");
    assert.ok(
      failed.errors.some((e) => e.includes(number.id) && e.includes("deleted")),
    );
  } finally {
    await pool.query("update project_fields set deleted_at=null where id=$1", [
      number.id,
    ]);
  }
  const [linkedFile] = await files.attachments("owner", p.id, local.id);
  await files.unlink("owner", { projectId: p.id, issueId: local.id, attachmentId: linkedFile!.attachmentId });
  assert.deepEqual((await tracker.run("owner", p.id, "import")).errors, []);
  assert.deepEqual(await files.attachments("owner", p.id, local.id), []);
  assert.equal(downloads, 1);

  await t.test("the next scheduled import fills blank issue types, including on unchanged issues", async () => {
    await db.update(schema.exportSetting).set({ config: { ...exportSetting!.config, mode: "off" } });
    const task = await issues.saveOption("owner", { projectId: p.id, kind: "type", name: "Task", color: null });
    const bug = await issues.saveOption("owner", { projectId: p.id, kind: "type", name: "Bug", color: null });
    const list = () => issues.list("owner", p.id);
    const before = await list();
    const clean = before.find((item) => item.externalId && item.externalId !== remote.id && item.id !== moving.id)!;
    const trackerType = { id: "1", key: "task", display: "Задача" };
    const cleanRemote = remoteIssues.find((item) => item.id === clean.externalId)!;
    cleanRemote.type = trackerType;
    remote.type = trackerType;
    await issues.update("owner", { projectId: p.id, id: moving.id, issueTypeId: bug.id });
    await issues.update("owner", { projectId: p.id, id: local.id, title: "Keep my local title" });
    remote.summary = "Conflicting Tracker title";
    remote.updatedAt = "type-backfill-conflict";
    remoteIssues.push({ ...remote, id: "new-type", key: "TEAM-20", summary: "New typed issue" });

    const existing = (await tracker.get("owner", p.id))!;
    const mappings = { ...existing.mappings, issueTypes: { 1: task.id } };
    await assert.rejects(tracker.save("owner", { ...input, token: undefined, mappings: {
      ...mappings, issueTypes: { 1: task.id, 2: task.id },
    } }), /distinct project value for each issue type/);
    const [beforeMapping] = await db.select().from(schema.projectIntegration);
    assert.ok(beforeMapping?.scheduledImportWatermark, "The connection has already completed a full scan");
    await tracker.save("owner", { ...input, token: undefined, mappings });
    await tracker.save("owner", { ...input, token: undefined, mappings: existing.mappings });
    assert.deepEqual((await tracker.get("owner", p.id))!.mappings.issueTypes, { 1: task.id });

    await tracker.schedule("owner", p.id, 1);
    await makeDue();
    const calls = importBounds.length;
    await tracker.runScheduledImports(() => false);
    const result = (await tracker.get("owner", p.id))!.lastScheduleResult!;
    assert.deepEqual(importBounds.slice(calls), [undefined], result);
    const after = await list();
    assert.equal(after.find((item) => item.id === clean.id)?.issueTypeId, task.id, result);
    assert.equal(after.find((item) => item.externalId === "new-type")?.issueTypeId, task.id);
    assert.equal(after.find((item) => item.id === moving.id)?.issueTypeId, bug.id);
    const conflict = after.find((item) => item.id === local.id)!;
    assert.equal(conflict.issueTypeId, task.id);
    assert.equal(conflict.title, "Keep my local title");
    assert.match(result, /has local edits/);
    const cleanCheckpoint = (await pool.query(
      "select local_updated_at from integration_entities where entity_type='issue' and local_id=$1", [clean.id],
    )).rows[0];
    assert.equal(cleanCheckpoint.local_updated_at.toISOString(), after.find((item) => item.id === clean.id)?.updatedAt);

    const repeated = await tracker.run("owner", p.id, "import");
    assert.ok(repeated.errors.some((error) => error.includes("has local edits")));
    const history = await issues.history("owner", p.id, clean.id);
    assert.deepEqual(history.filter((entry) => entry.changes.issueTypeId).map((entry) => entry.changes.issueTypeId), [
      { before: null, after: task.id },
    ]);

    const unmapped = { ...remote, id: "unmapped-type", key: "TEAM-21", type: { id: "2", key: "bug", display: "Ошибка" } };
    remoteIssues.push(unmapped);
    await tracker.run("owner", p.id, "import");
    const getUnmapped = async () => (await list()).find((item) => item.externalId === unmapped.id)!;
    assert.equal((await getUnmapped()).issueTypeId, null);
    await tracker.save("owner", { ...input, token: undefined, mappings: {
      ...mappings, issueTypes: { ...mappings.issueTypes, 2: bug.id },
    } });
    await tracker.run("owner", p.id, "import");
    assert.equal((await getUnmapped()).issueTypeId, bug.id);

    await issues.deleteOption("owner", { projectId: p.id, kind: "type", id: bug.id });
    await tracker.save("owner", { ...input, token: undefined, mappings: existing.mappings });
    assert.deepEqual((await tracker.get("owner", p.id))!.mappings.issueTypes, { 1: task.id, 2: bug.id });
    remoteIssues.push({ ...unmapped, id: "removed-type", key: "TEAM-22", summary: "Issue with a removed type mapping" });
    const afterDeletion = await tracker.run("owner", p.id, "import");
    assert.equal(afterDeletion.errors.length, 1, "Only the pending title conflict is reported");
    assert.match(afterDeletion.errors[0]!, /has local edits/);
    const withRemovedType = (await list()).find((item) => item.externalId === "removed-type");
    assert.equal(withRemovedType?.title, "Issue with a removed type mapping");
    assert.equal(withRemovedType.issueTypeId, null);
  });

  await t.test("imports Tracker timing and preserves older links and custom mappings", async () => {
    const timed: YTIssue = { ...remote, id: "timed", key: "TEAM-23", summary: "Issue with timing" };
    const getTimed = async () => (await issues.list("owner", p.id)).find((item) => item.externalId === timed.id)!;
    remoteIssues.push(timed);
    await tracker.run("owner", p.id, "import");
    const { id } = await getTimed();
    const scope = { projectId: p.id, id };
    const pushTimed = (overwrite = false) => tracker.run("owner", p.id, "push", overwrite, { issueId: id });
    await issues.update("owner", { ...scope, estimateTime: 3600 });
    await issues.update("owner", { ...scope, estimateTime: null });
    await pushTimed();

    // Simulate an existing link whose Tracker timing was previously ignored.
    const trackerTiming = {
      estimation: "P1W1DT2H30M",
      start: "2026-09-10",
      deadline: { date: "2026-09-11T00:00:00.000+0300", deadlineType: "date" },
    } as const;
    Object.assign(timed, trackerTiming);
    await issues.update("owner", { ...scope, title: "Move without changing timing", stateId: progress.id });
    allowTransition = false;
    await assert.rejects(pushTimed(), /no transition/);
    allowTransition = true;
    assert.deepEqual((await pushTimed()).errors, []);
    assert.equal(timed.status?.id, "progress");
    assert.equal(timed.estimation, trackerTiming.estimation);
    assert.equal(timed.start, trackerTiming.start);
    assert.deepEqual(timed.deadline, trackerTiming.deadline);
    assert.equal((await getTimed()).estimateTime, null);

    await tracker.run("owner", p.id, "import");
    const imported = await getTimed();
    assert.equal(imported.estimateTime, (48 * 60 + 150) * 60);
    assert.equal(imported.startAt, "2026-09-10T00:00:00.000Z");
    assert.equal(imported.finishAt, "2026-09-11T00:00:00.000Z");
    await pushTimed(true);
    assert.equal(timed.estimation, trackerTiming.estimation, "Equivalent estimates stay in their original Tracker format");

    timed.estimation = "2h";
    timed.start = null;
    delete timed.deadline;
    timed.updatedAt = "timing-cleared";
    await tracker.run("owner", p.id, "import");
    const cleared = await getTimed();
    assert.equal(cleared.estimateTime, 7200);
    assert.equal(cleared.startAt, null);
    assert.equal(cleared.finishAt, null);

    const customStart = await fields.create("owner", { projectId: p.id, name: "Tracker start", type: "date" });
    const { mappings } = (await tracker.get("owner", p.id))!;
    const saveStartMapping = (start: string | null) => tracker.save("owner", {
      ...input, token: undefined,
      mappings: { ...mappings, issueTypes: { ...mappings.issueTypes, 2: null }, fields: { ...mappings.fields, start } },
    });
    await saveStartMapping(customStart.id);
    timed.start = "2026-09-12";
    timed.updatedAt = "custom-start";
    await tracker.run("owner", p.id, "import");
    assert.equal((await getTimed()).startAt, null);
    assert.equal((await getTimed()).fieldValues?.[customStart.id], "2026-09-12");
    await issues.update("owner", { ...scope, fieldValues: { ...(await getTimed()).fieldValues, [customStart.id]: "2026-09-13" } });
    await tracker.run("owner", p.id, "push", false, { issueId: id });
    assert.equal(timed.start, "2026-09-13");

    await makeDue();
    await tracker.runScheduledImports(() => false);
    const [beforeBackfill] = await db.select().from(schema.projectIntegration);
    assert.ok(beforeBackfill?.scheduledImportWatermark);
    await saveStartMapping(null);
    const [afterBackfill] = await db.select().from(schema.projectIntegration);
    assert.equal(afterBackfill?.scheduledImportWatermark, null);
    await makeDue();
    await tracker.runScheduledImports(() => false);
    assert.equal((await getTimed()).startAt, "2026-09-13T00:00:00.000Z");

    const done = (await issues.settings("owner", p.id)).states.find((state) => state.trigger === "finished")!;
    const shipped = await issues.saveOption("owner", { projectId: p.id, kind: "state", name: "Shipped", trigger: "finished" });
    await tracker.save("owner", {
      ...input, token: undefined, mappings: {
        ...mappings, issueTypes: { ...mappings.issueTypes, 2: null },
        statuses: { ...mappings.statuses, done: done.id },
      },
    });
    const historical: YTIssue = {
      ...timed, id: "historical", key: "TEAM-24", summary: "Completed in Tracker",
      status: { id: "done", key: "done", display: "Done" },
    };
    remoteIssues.push(historical);
    await tracker.run("owner", p.id, "import");
    const completed = (await issues.list("owner", p.id)).find((item) => item.externalId === historical.id)!;
    assert.equal(completed.stateId, done.id);
    assert.equal(completed.resolvedAt, null);
    const moved = await issues.update("owner", { projectId: p.id, id: completed.id, stateId: shipped.id });
    assert.equal(moved.resolvedAt, null);
  });

  await t.test("imports Tracker worklogs, reconciles changes and sweeps issues outside the incremental results", async () => {
    const first = { ...remote, id: "timelog-one", key: "TEAM-25", summary: "First worklog issue" };
    const second = { ...remote, id: "timelog-two", key: "TEAM-26", summary: "Second worklog issue" };
    const original: YTWorklog = {
      id: 1, duration: "P1DT2M13S", comment: "Tracker work",
      start: "2026-09-10T12:30:00+0300",
      createdAt: "2026-09-10T13:30:00+0300",
      createdBy: { id: "101", display: "Tracker owner" },
    };
    remoteIssues.push(first, second);
    remoteWorklogs.set(first.key, [original]);
    remoteWorklogs.set(second.key, [{ ...original, createdBy: { id: "707", display: "Unlinked Tracker user" } }]);
    const runImport = (overwrite = false) => tracker.run("owner", p.id, "import", overwrite);
    await runImport();
    const allIssues = await issues.list("owner", p.id);
    const scope = (key: string) => ({ projectId: p.id, issueId: allIssues.find(issue => issue.trackerKey === key)!.id });
    const worklogs = createWorklogService(db);
    const list = async (key: string) => (await worklogs.list("owner", { ...scope(key), includeDeleted: true })).entries;
    const [initial] = await list(first.key);
    assert.ok(initial);
    assert.equal(initial.durationSeconds, 8 * 3600 + 133);
    assert.equal(initial.workerName, "Owner");
    assert.equal(initial.startedAt, "2026-09-10T09:30:00.000Z");
    assert.equal(initial.createdAt, "2026-09-10T10:30:00.000Z");
    assert.equal((await list(second.key))[0]?.workerName, "Unlinked Tracker user");
    await runImport();
    assert.deepEqual(await list(first.key), [initial]);

    // An already linked export must not be copied back or lose its worker.
    const outbound = await worklogs.save("owner", {
      ...scope(first.key), workerUserId: "owner", startedAt: initial.startedAt,
      durationSeconds: 30, description: "Spectron work",
    });
    await db.insert(schema.exportWorklog).values({
      projectId: p.id, provider: "tracker", localId: outbound.id, pendingCreate: true,
    });
    const remoteCopy = { ...original, id: 2, duration: "PT30S", comment: "Spectron work",
      createdBy: { id: "707", display: "Integration account" } };
    remoteWorklogs.set(first.key, [original, remoteCopy]);
    assert.ok((await runImport()).errors.some(error => error.includes("unconfirmed Tracker worklog export")));
    assert.equal((await list(first.key)).length, 2);
    await assert.rejects(tracker.run("owner", p.id, "push", false, {
      issueId: scope(first.key).issueId, worklogId: outbound.id, reconcileId: "1",
    }), /already linked to another Spectron worklog/);
    await tracker.run("owner", p.id, "push", false, { issueId: scope(first.key).issueId, worklogId: outbound.id, reconcileId: "2" });
    await runImport();
    const logs = await list(first.key);
    assert.equal(logs.length, 2);
    assert.equal(logs.find(row => row.id === outbound.id)?.workerName, "Owner");

    // Find a worklog-only edit even when the issue search returns nothing.
    class WorklogSweep extends Fake {
      override async getUpdatedIssueRefs() { return []; }
    }
    await tracker.schedule("owner", p.id, 1);
    await pool.query("update project_integrations set scheduled_import_watermark=now() where project_id=$1", [p.id]);
    const edited = { ...original, duration: "PT123S", comment: "Edited in Tracker" };
    remoteWorklogs.set(first.key, [edited, remoteCopy]);
    await makeDue();
    await scheduler(new WorklogSweep("unused")).runScheduledImports(() => false);
    const updated = (await list(first.key)).find(row => row.id === initial.id)!;
    assert.equal(updated.durationSeconds, 123);
    assert.equal(updated.description, "Edited in Tracker");

    await worklogs.save("owner", {
      ...scope(first.key), id: updated.id, expectedUpdatedAt: updated.updatedAt,
      workerUserId: updated.workerUserId, startedAt: updated.startedAt,
      durationSeconds: 300, description: "Edited in Spectron",
    });
    await issues.update("owner", { projectId: p.id, id: scope(first.key).issueId, title: "Issue edited in Spectron" });
    first.summary = "Issue edited in Tracker";
    first.updatedAt = "issue-and-worklog-edited";
    remoteWorklogs.set(first.key, [{ ...edited, duration: "PT400S" }, remoteCopy]);
    const failed = (await runImport()).errors.find(error => error.startsWith(`${first.key}: `));
    assert.match(failed!, /has local edits/);
    assert.match(failed!, /Worklog 1 changed in Spectron and Tracker/);
    assert.equal((await list(first.key)).find(row => row.id === initial.id)?.durationSeconds, 300);
    await runImport(true);
    assert.equal((await list(first.key)).find(row => row.id === initial.id)?.durationSeconds, 400);

    remoteWorklogs.set(first.key, [remoteCopy]);
    await runImport();
    assert.ok((await list(first.key)).find(row => row.id === initial.id)?.deletedAt);
    assert.equal((await list(second.key))[0]?.deletedAt, null);
    assert.equal((await list(first.key)).find(row => row.id === outbound.id)?.deletedAt, null);

    // Once a due retry stops the import, the worklog sweep must not begin.
    const [connection] = await db.select().from(schema.projectIntegration);
    await db.insert(schema.trackerImportRetry).values({
      integrationId: connection!.id, externalId: first.id, externalKey: first.key, availableAt: new Date(0),
    });
    let interrupted = false;
    class InterruptedRetry extends WorklogSweep {
      override async getIssue(externalId: string) {
        if (externalId === first.id) interrupted = true;
        return super.getIssue(externalId);
      }
    }
    const [{ cursor }] = (await pool.query(
      "select max(local_id) as cursor from integration_entities where entity_type='issue' and integration_id=$1", [connection!.id],
    )).rows;
    await db.update(schema.projectIntegration).set({ worklogImportCursor: cursor });
    await makeDue();
    await scheduler(new InterruptedRetry("unused")).runScheduledImports(() => interrupted);
    assert.equal((await db.select().from(schema.projectIntegration))[0]!.worklogImportCursor, cursor);

    class DisabledRetry extends WorklogSweep {
      override async getIssue(externalId: string) {
        if (externalId === first.id) await tracker.setEnabled("owner", p.id, false);
        return super.getIssue(externalId);
      }
    }
    await db.update(schema.projectIntegration).set({ worklogImportCursor: null });
    await makeDue();
    await scheduler(new DisabledRetry("unused")).runScheduledImports(() => false);
    const status = (await tracker.get("owner", p.id))!.lastScheduleResult!;
    assert.equal(status.match(/Stopped: Yandex Tracker was turned off/g)?.length, 1, status);
  });
});

test("Tracker suggestions match Russian names and keys without overwriting choices or ambiguous pairs", async () => {
  const { matchTrackerMappings, trackerFieldType } =
    await import("@spectron/shared");
  assert.deepEqual(
    matchTrackerMappings(
      "statuses",
      [
        { id: "1", display: "В работе" },
        { id: "2", display: "Открыт" },
      ],
      [
        { id: "progress", name: "In progress" },
        { id: "open", name: "Open" },
      ],
      { "2": null },
    ),
    { "1": "progress", "2": null },
  );
  assert.deepEqual(
    matchTrackerMappings(
      "priorities",
      [{ id: "1", display: "Высокий" }],
      [{ id: "high", name: "High" }],
      {},
    ),
    { "1": "high" },
  );
  assert.deepEqual(
    matchTrackerMappings(
      "statuses",
      [
        { id: "1", display: "В работе" },
        { id: "2", display: "In progress" },
      ],
      [{ id: "progress", name: "In progress" }],
      {},
    ),
    {},
  );
  assert.deepEqual(
    matchTrackerMappings(
      "statuses",
      [{ id: "1", display: "Открыт" }],
      [
        { id: "a", name: "Open" },
        { id: "b", name: "Open" },
      ],
      {},
    ),
    {},
  );
  assert.deepEqual(
    matchTrackerMappings(
      "fields",
      [
        {
          id: "remote",
          display: "Дата начала",
          key: "startDate",
          schema: { type: "date" },
        },
      ],
      [{ id: "local", name: "Start date", type: "date" }],
      {},
    ),
    { remote: "local" },
  );
  assert.deepEqual(
    matchTrackerMappings(
      "fields",
      [{ id: "remote", display: "Оценка", schema: { type: "number" } }],
      [{ id: "local", name: "Estimate", type: "text" }],
      {},
    ),
    {},
  );
  assert.deepEqual(
    matchTrackerMappings(
      "fields",
      [{ id: "r", display: "Мой показатель", schema: { type: "number" } }],
      [{ id: "l", name: "  МОЙ показатель ", type: "number" }],
      { other: "l" },
    ),
    { r: "l" },
  );
  assert.equal(
    trackerFieldType({ id: "r", schema: { type: "array" } }),
    undefined,
  );
});

test("Tracker user metadata uses distinct uid values as mapping IDs", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json([
      { uid: 101, display: "First" },
      { uid: "202", display: "Second" },
      { id: "legacy", display: "Legacy" },
    ]),
  );
  const users = await new YandexTrackerClient(
    "test",
    undefined,
    "org",
  ).getUsers();
  assert.deepEqual(
    users.map((u) => u.id),
    ["101", "202", "legacy"],
  );
  const mappings = { [users[0]!.id]: "local-user" };
  assert.equal(mappings[users[1]!.id], undefined);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json([{ display: "Missing ID" }]),
  );
  await assert.rejects(
    new YandexTrackerClient("test", undefined, "org").getUsers(),
    /without an identifier/,
  );
});

test("Tracker network failures report a retryable, credential-free error", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("network failure with secret");
  });
  await assert.rejects(
    new YandexTrackerClient(
      "private-token",
      undefined,
      "org",
    ).getIssuesPaginated({ queue: "TEAM" }),
    (e) =>
      e instanceof Error &&
      e.message.includes("timed out") &&
      !e.message.includes("secret") &&
      !e.message.includes("private-token"),
  );
});

test("Tracker mapping refresh drops deleted local targets and preserves explicit ignores", async () => {
  const { matchTrackerMappings } = await import("@spectron/shared");
  assert.deepEqual(
    matchTrackerMappings(
      "statuses",
      [
        { id: "open", name: "Open" },
        { id: "ignored", name: "Other" },
      ],
      [{ id: "replacement", name: "Open" }],
      { open: "deleted", ignored: null },
    ),
    { open: "replacement", ignored: null },
  );
  assert.deepEqual(
    matchTrackerMappings(
      "fields",
      [{ id: "field", name: "Gone", schema: { type: "string" } }],
      [],
      { field: "deleted" },
    ),
    {},
  );
});
