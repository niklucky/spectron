import { webhookTestEmitter } from "./webhook-test-emitter";
import { jiraImportActivity, createJiraJsonOnImport, createJiraFieldOnImport, ISSUE_DESCRIPTION_MAX_LENGTH } from "@spectron/shared";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema as s } from "@spectron/db";
import { eq } from "drizzle-orm";
import {
  createJiraScheduler,
  createProjectService,
  createIssueService,
  createFieldService,
  createFileService,
  createJiraService,
  createCommentService,
  createWorklogService,
  createActivityService,
} from "@spectron/backend";
import {
  JiraClient,
  adfToText,
  textToAdf,
  type JiraIssue,
  type JiraComment,
} from "../../backend/src/integrations/jira-client";
import {
  encryptToken,
  decryptToken,
} from "../../backend/src/integrations/jira";
const secret = "test-integration-secret-at-least-32-characters";
test("Jira client rejects unsafe sites and token encryption authenticates ciphertext", () => {
  for (const url of [
    "http://team.atlassian.net",
    "https://localhost",
    "https://team.atlassian.net.evil.test",
    "https://team.atlassian.net/path",
    "https://x:y@team.atlassian.net",
    "https://team.atlassian.net:8443",
  ])
    assert.throws(() => new JiraClient(url, "email", "token"));
  const encrypted = encryptToken("private token", secret);
  assert.equal(decryptToken(encrypted, secret), "private token");
  assert.ok(!encrypted.includes("private token"));
  assert.throws(() => decryptToken(encrypted, secret + "wrong"));
  assert.equal(adfToText(textToAdf("first\n\nsecond")), "first\nsecond");
});
test("Jira project fields, import, publishing, conflicts and retry safety", async (t) => {
  const admin = createDatabase(
    process.env.TEST_DATABASE_URL ||
      "postgresql://spectron:spectron@127.0.0.1:5442/spectron",
  );
  const name = `test_jira_${randomUUID().replaceAll("-", "")}`;
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(
    process.env.TEST_DATABASE_URL ||
      "postgresql://spectron:spectron@127.0.0.1:5442/spectron",
  );
  url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  const root = await mkdtemp(join(tmpdir(), "spectron-jira-"));
  t.after(async () => {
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
  const projects = createProjectService(db),
    issues = createIssueService(db),
    fields = createFieldService(db),
    files = createFileService(db, { root }),
    jira = createJiraService(db, files, secret, webhookTestEmitter()),
    comments = createCommentService(db);
  const p = await projects.create("owner", { name: "Jira test", key: "SP" }),
    q = await projects.create("outsider", { name: "Other", key: "OT" });
  await db
    .insert(s.projectMember)
    .values({ projectId: p.id, userId: "member", role: "member" });
  await fields.save("owner", {
    projectId: p.id,
    name: "Points",
    type: "number",
  });
  await fields.save("owner", { projectId: p.id, name: "Due", type: "date" });
  await fields.save("owner", {
    projectId: p.id,
    name: "Reviewer",
    type: "user",
  });
  await fields.save("owner", { projectId: p.id, name: "Notes", type: "text" });
  const settings = await issues.settings("owner", p.id),
    definitions = settings.fields!;
  const points = definitions.find((f) => f.name === "Points")!,
    due = definitions.find((f) => f.name === "Due")!,
    reviewer = definitions.find((f) => f.name === "Reviewer")!,
    notes = definitions.find((f) => f.name === "Notes")!;
  await assert.rejects(
    fields.save("member", { projectId: p.id, name: "Denied", type: "text" }),
  );
  for (const values of [
    { [points.id]: "3" },
    { [due.id]: "2026-02-30" },
    { [reviewer.id]: "outsider" },
    { foreign: "x" },
  ])
    await assert.rejects(
      issues.create("owner", {
        projectId: p.id,
        title: "Invalid",
        fieldValues: values,
      }),
    );
  await assert.rejects(
    fields.save("owner", {
      projectId: p.id,
      id: points.id,
      name: "Points",
      type: "text",
    }),
  );
  const actor = { accountId: "jira-owner", displayName: "Jira Owner" };
  const remote: JiraIssue = {
    id: "100",
    key: "TEAM-1",
    fields: {
      project: { key: "TEAM" },
      summary: "Imported issue",
      labels: ["frontend", "urgent"],
      issuetype: { id: "10001", name: "Story" },
      description: textToAdf("One\n\nTwo"),
      status: { id: "1", name: "Open" },
      priority: { id: "2", name: "Medium" },
      reporter: actor,
      assignee: actor,
      created: "2026-01-01T10:00:00Z",
      votes: { votes: 7 },
      customfield_1: 3,
      customfield_2: "2026-09-01",
      customfield_3: actor,
      customfield_4: "notes",
      customfield_6: [{ active: false, values: [0, null, "x"] }],
      timeoriginalestimate: 7200,
      duedate: "2026-09-10",
      customfield_5: "2026-09-01T09:00:00+0300",
      attachment: [
        { id: "501", filename: "hello.txt", size: 5, author: actor },
      ],
    },
  };
  const remoteComments: JiraComment[] = [
    {
      id: "201",
      body: textToAdf("First"),
      author: actor,
      created: "2026-01-02T10:00:00Z",
    },
    {
      id: "202",
      body: textToAdf("Second"),
      author: actor,
      created: "2026-01-03T10:00:00Z",
    },
  ];
  const remoteMap = new Map<string, JiraIssue>([[remote.id, remote]]);
  let downloads = 0,
    creates = 0,
    commentCreates = 0,
    loseCreate = false,
    rejectCreate = false;
  const searchQueries: string[] = [];
  const countQueries: string[] = [];
  let countUnavailable = false;
  let paginateSearch = false;
  let unreadableIssue: string | undefined;
  let beforeIssueRead: (() => Promise<void>) | undefined;
  const writes: Record<string, unknown>[] = [];
  let lockedField: string | undefined;
  let hangNext = false;
  let requestStarted: () => void = () => {};
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)),
      path = url.pathname,
      method = init?.method ?? "GET";
    assert.equal(url.hostname, "team.atlassian.net");
    assert.equal(
      new Headers(init?.headers).get("Authorization"),
      `Basic ${Buffer.from("jira@example.test:token").toString("base64")}`,
    );
    if (hangNext && path === "/rest/api/3/issue/100") {
      hangNext = false;
      requestStarted();
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(new DOMException("Cancelled", "AbortError"));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener("abort", abort, { once: true });
      });
    }
    const json = (v: unknown, status = 200) => Response.json(v, { status });
    if (path.endsWith("/project/TEAM"))
      return json({ id: "10", key: "TEAM", name: "Team" });
    if (path.endsWith("/project/TEAM/statuses"))
      return json([
        {
          id: "10001",
          name: "Task",
          statuses: [
            { id: "1", name: "Open" },
            { id: "3", name: "Done" },
          ],
        },
      ]);
    const writable = [1, 2, 3, 4, 5, 6].map(i => ({ fieldId: `customfield_${i}`, operations: ["set"] }));
    if (path.endsWith("/editmeta")) return json({ fields: Object.fromEntries(writable.filter(f => f.fieldId !== lockedField).map(f => [f.fieldId, f])) });
    if (path.includes("/issue/createmeta/")) return json({ fields: writable, total: writable.length });
    if (path.endsWith("/priority")) return json([{ id: "2", name: "Medium" }]);
    if (path.endsWith("/field"))
      return json([
        ...[1, 2, 3, 4].map((id) => ({
          id: `customfield_${id}`,
          name: `Field ${id}`,
          schema: { type: ["number", "date", "user", "string"][id - 1] },
        })),
        { id: "votes", name: "Votes", schema: { type: "votes" } },
        { id: "customfield_6", name: "Details", schema: { type: "array" } },
        { id: "summary", name: "Summary" },
        {
          id: "timeoriginalestimate",
          name: "Original estimate",
          schema: { type: "number" },
        },
        { id: "duedate", name: "Due date", schema: { type: "date" } },
        {
          id: "customfield_5",
          name: "Start date",
          schema: { type: "datetime" },
        },
      ]);
    if (path.endsWith("/user/assignable/search")) return json([actor]);
    if (path.endsWith("/search/approximate-count")) {
      countQueries.push(JSON.parse(String(init?.body)).jql);
      return countUnavailable ? json({}, 503) : json({ count: 9 });
    }
    if (path.endsWith("/search/jql")) {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.fields, ["*all"]);
      assert.match(
        body.jql,
        /^project = "TEAM"(?: AND updated >= \d+)? ORDER BY updated ASC$/,
      );
      searchQueries.push(body.jql);
      if (paginateSearch && !body.nextPageToken)
        return json({
          issues: [remote],
          isLast: false,
          nextPageToken: "page-2",
          maxResults: 25,
        });
      return json({
        issues: paginateSearch ? [] : [remote],
        isLast: true,
        maxResults: 25,
      });
    }
    if (path.endsWith("/attachment/content/501")) {
      assert.equal(url.searchParams.get("redirect"), "false");
      downloads++;
      return new Response("hello");
    }
    if (path.endsWith("/issue") && method === "POST") {
      creates++;
      if (rejectCreate) return json({ errors: { summary: "required" } }, 400);
      const f = JSON.parse(String(init?.body)).fields;
      const created = {
        id: String(1000 + creates),
        key: `TEAM-${creates + 1}`,
        fields: { ...f, status: { id: "1", name: "Open" } },
      } as JiraIssue;
      remoteMap.set(created.id, created);
      if (loseCreate)
        throw new TypeError("Connection lost after Jira created the issue");
      return json({ id: created.id, key: created.key });
    }
    const match = path.match(/\/issue\/([^/]+)(.*)/);
    if (match) {
      const item =
        remoteMap.get(match[1]!) ??
        [...remoteMap.values()].find((r) => r.key === match[1]);
      assert.ok(item, `Unknown Jira issue ${path}`);
      const suffix = match[2];
      if (!suffix && method === "GET") {
        if (item.id === unreadableIssue) return json({}, 503);
        if (item.id === remote.id) await beforeIssueRead?.();
      }
      if (suffix === "/comment" && method === "GET") {
        const start = Number(url.searchParams.get("startAt") ?? 0);
        return json({
          comments: remoteComments.slice(start, start + 1),
          total: remoteComments.length,
          startAt: start,
          maxResults: 1,
        });
      }
      if (suffix === "/worklog")
        return json({
          worklogs: [
            {
              id: "301",
              author: actor,
              started: "2026-01-02T12:00:00Z",
              timeSpentSeconds: 3600,
              comment: textToAdf("Work"),
              created: "2026-01-02T12:00:00Z",
            },
          ],
          total: 1,
          startAt: 0,
          maxResults: 50,
        });
      if (suffix === "/transitions") {
        if (method === "POST") {
          item.fields.status = { id: "3", name: "Done" };
          return new Response(null, { status: 204 });
        }
        return json({
          transitions: [
            { id: "31", name: "Done", to: { id: "3", name: "Done" } },
          ],
        });
      }
      if (suffix?.startsWith("/comment") && ["POST", "PUT"].includes(method)) {
        const body = JSON.parse(String(init?.body)).body;
        const old = remoteComments.find((c) => suffix === `/comment/${c.id}`);
        if (old) {
          old.body = body;
          return json(old);
        }
        commentCreates++;
        const comment = {
          id: String(800 + commentCreates),
          body,
          author: actor,
        };
        remoteComments.push(comment);
        return json(comment);
      }
      if (method === "PUT") {
        const f = JSON.parse(String(init?.body)).fields;
        writes.push(f);
        Object.assign(item.fields, f);
        if (f.timetracking)
          item.fields.timeoriginalestimate =
            f.timetracking.originalEstimate === null
              ? null
              : Number.parseFloat(f.timetracking.originalEstimate) * 60;
        return new Response(null, { status: 204 });
      }
      return json(item);
    }
    throw new Error(`Unexpected Jira request ${method} ${path}`);
  };
  t.after(() => {
    globalThis.fetch = fetchBefore;
  });
  const config = {
    baseUrl: "https://team.atlassian.net",
    projectKey: "TEAM",
    email: "jira@example.test",
    apiToken: "token",
    issueTypeId: "10001",
  };
  await assert.rejects(jira.save("member", p.id, config));
  await assert.rejects(jira.test("member", p.id, config));
  await assert.rejects(jira.test("outsider", p.id, config));
  assert.ok((await jira.test("owner", p.id, config)).issueTypes.length);
  assert.equal(await jira.get("owner", p.id), null, "Testing must not save a connection");
  const saved = await jira.save("owner", p.id, { ...config, issueTypeId: "" });
  assert.equal(saved.issueTypeId, config.issueTypeId, "New connections provision a valid default before mapping");
  const beforeTest = await jira.get("owner", p.id);
  await jira.test("owner", p.id, { ...config, apiToken: "", issueTypeId: "other" });
  assert.deepEqual(await jira.get("owner", p.id), beforeTest, "Testing must not modify credentials or mappings");
  await jira.save("outsider", q.id, config);
  const beforeAuto = await issues.settings("outsider", q.id);
  const autoMapped = await jira.prepare("outsider", q.id);
  assert.equal(
    autoMapped.mappings.statuses["3"],
    beforeAuto.states.find((s) => s.name === "Done")!.id,
  );
  assert.equal(
    (await issues.settings("outsider", q.id)).states.filter(
      (s) => s.name === "Done",
    ).length,
    1,
  );

  await jira.save("owner", p.id, { ...config, apiToken: "" });
  await pool.query(
    "update jira_integrations set lease='test', lease_until=now()+interval '1 minute' where project_id=$1",
    [p.id],
  );
  await assert.rejects(
    jira.import("owner", p.id, "100"),
    /Another Jira operation/,
  );
  await pool.query(
    "update jira_integrations set lease=null, lease_until=null where project_id=$1",
    [p.id],
  );
  assert.ok(!("encryptedToken" in saved));
  assert.ok(!JSON.stringify(saved).includes('"token"'));
  await assert.rejects(jira.get("outsider", p.id));
  assert.equal((await jira.discover("owner", p.id)).issueTypes[0]!.id, "10001");
  remote.fields.summary = "T".repeat(256);
  await assert.rejects(jira.import("owner", p.id, "100"), /Jira title has 256 characters; Spectron allows 255/);
  remote.fields.summary = "T".repeat(153);
  const originalDescription = remote.fields.description;
  remote.fields.description = textToAdf("D".repeat(ISSUE_DESCRIPTION_MAX_LENGTH + 1));
  await assert.rejects(jira.import("owner", p.id, "100"), /Jira description has 1000001 characters; Spectron allows 1,000,000/);
  remote.fields.description = originalDescription;
  const createMappings = { ...saved.mappings, fields: {
    votes: createJiraJsonOnImport, customfield_1: createJiraFieldOnImport, customfield_2: createJiraFieldOnImport,
    customfield_5: createJiraFieldOnImport, customfield_6: createJiraFieldOnImport, customfield_3: createJiraJsonOnImport,
  } };
  await jira.mappings("owner", p.id, createMappings);
  const autoImported = await jira.import("owner", p.id, "100");
  const createdMappings = (await jira.get("owner", p.id))!.mappings;
  await jira.mappings("owner", p.id, createMappings);
  assert.deepEqual((await jira.get("owner", p.id))!.mappings.fields, createdMappings.fields);
  const createdNumber = createdMappings.fields.customfield_1!;
  const createdDate = createdMappings.fields.customfield_2!;
  const importedValues = (await issues.list("owner", p.id))[0]!.fieldValues!;
  assert.equal(importedValues[createdNumber], 3);
  assert.equal(importedValues[createdDate], "2026-09-01");
  const datetimeId = createdMappings.fields.customfield_5!;
  const jsonId = createdMappings.fields.customfield_6!;
  assert.equal(importedValues[datetimeId], "2026-09-01T06:00:00.000Z");
  assert.deepEqual(importedValues[jsonId], remote.fields.customfield_6);
  assert.deepEqual(importedValues[createdMappings.fields.customfield_3!], actor);
  const initialIssue = (await issues.list("owner", p.id))[0]!;
  await issues.update("owner", {
    projectId: p.id, id: initialIssue.id, expectedUpdatedAt: initialIssue.updatedAt,
    fieldValues: { ...importedValues, [datetimeId]: "2026-09-02T04:05:06.123+03:00", [jsonId]: { enabled: false, nested: [1, null] } },
  });
  await jira.mappings("owner", p.id, createdMappings);
  lockedField = "customfield_6";
  const writesBeforeRejection = writes.length;
  for (const overwrite of [false, true]) {
    await assert.rejects(jira.pushIssue("owner", p.id, initialIssue.id, overwrite), /Details.*customfield_6.*still pending/);
  }
  assert.equal(writes.length, writesBeforeRejection, "a rejected field leaves other changes unsent");
  lockedField = undefined;
  await jira.pushIssue("owner", p.id, initialIssue.id);
  assert.equal(writes.at(-1)!.customfield_5, "2026-09-02T01:05:06.123+0000");
  assert.deepEqual(writes.at(-1)!.customfield_6, { enabled: false, nested: [1, null] });
  assert.deepEqual(importedValues[createdMappings.fields.votes!], { votes: 7 });
  await jira.pushIssue("owner", p.id, initialIssue.id, true);
  assert.equal("votes" in writes.at(-1)!, false);
  await jira.mappings("owner", p.id, { ...createdMappings, fields: {
    ...createdMappings.fields, customfield_4: createJiraFieldOnImport, pending_json: createJiraJsonOnImport,
  } });
  const writesBeforePending = writes.length;
  await jira.pushIssue("owner", p.id, initialIssue.id);
  assert.equal(writes.length, writesBeforePending, "pending field mappings do not change sync snapshots");
  remote.fields.customfield_5 = "2026-09-01T09:00:00+0300";
  await jira.mappings("owner", p.id, { ...createdMappings, fields: {
    ...createdMappings.fields, customfield_4: createJiraFieldOnImport, missing: createJiraFieldOnImport,
  } });
  await assert.rejects(jira.prepare("owner", p.id), /Cannot create a project field/);
  await jira.mappings("owner", p.id, { ...createdMappings, fields: {
    ...createdMappings.fields, customfield_4: createJiraFieldOnImport,
  } });
  const fieldPreparation = await jira.prepare("owner", p.id);
  assert.notEqual(fieldPreparation.mappings.fields.customfield_4, createJiraFieldOnImport);
  assert.deepEqual((await jira.prepare("owner", p.id)).mappings.fields, fieldPreparation.mappings.fields);
  const createdFields = (await issues.settings("owner", p.id)).fields!;
  assert.deepEqual(createdFields.filter(f => f.name.startsWith("Field ")).map(f => [f.name, f.type]).sort(), [
    ["Field 1", "number"], ["Field 2", "date"], ["Field 3", "json"], ["Field 4", "text"],
  ]);
  assert.equal((await issues.list("owner", p.id)).find(issue => issue.id === autoImported.id)?.title, remote.fields.summary);
  assert.equal((await issues.list("owner", p.id)).length, 1);
  const identity = (await issues.settings("owner", p.id))
    .externalIdentities![0]!;
  assert.equal(identity.displayName, "Jira Owner");
  assert.equal(identity.localUserId, null);
  assert.equal((await pool.query("select * from users")).rowCount, 3);
  assert.equal(
    (
      await pool.query("select * from project_members where project_id=$1", [
        p.id,
      ])
    ).rowCount,
    2,
  );
  await assert.rejects(issues.list(identity.id, p.id));
  const importedComments = await comments.list("owner", {
    projectId: p.id,
    issueId: autoImported.id,
    parentId: null,
  });
  assert.equal(importedComments.comments.length, 2);
  assert.equal(importedComments.comments[0]!.jiraSync, "synced");
  assert.equal(importedComments.comments[0]!.authorName, "Jira Owner");
  assert.equal(importedComments.comments[0]!.canEdit, false);
  const worklogService = createWorklogService(db);
  const importedLogs = await worklogService.list("owner", {
    projectId: p.id,
    issueId: autoImported.id,
    includeDeleted: false,
  });
  assert.equal(importedLogs.entries[0]!.workerName, "Jira Owner");
  assert.equal(importedLogs.entries[0]!.workerUserId, identity.id);
  const activity = await createActivityService(db).list("owner", {
    projectId: p.id,
    issueId: autoImported.id,
  });
  assert.ok(JSON.stringify(activity).includes("Jira Owner"));
  await assert.rejects(
    issues.create("outsider", {
      projectId: q.id,
      title: "Foreign identity",
      assigneeId: identity.id,
    }),
  );
  await fields.save("outsider", {
    projectId: q.id,
    name: "Foreign reviewer",
    type: "user",
  });
  const foreignField = (await issues.settings("outsider", q.id)).fields![0]!;
  await assert.rejects(
    issues.create("outsider", {
      projectId: q.id,
      title: "Foreign identity field",
      fieldValues: { [foreignField.id]: identity.id },
    }),
  );
  const mapping = {
    issueTypes: { "10001": settings.issueTypes![0]!.id },
    statuses: {
      "1": settings.states[0]!.id,
      "3": settings.states.find((s) => s.trigger === "finished")!.id,
    },
    priorities: { "2": settings.priorities[0]!.id },
    users: { "jira-owner": "owner" },
    fields: {
      labels: "issue:tags",
      customfield_1: points.id,
      customfield_2: due.id,
      customfield_3: reviewer.id,
      customfield_4: notes.id,
      ignored: null,
      timeoriginalestimate: "issue:estimateTime",
      duedate: "issue:finishAt",
      customfield_5: "issue:startAt",
    },
  };
  await jira.mappings("owner", p.id, mapping);
  await jira.prepare("owner", p.id);
  assert.ok((await issues.settings("owner", p.id)).jiraConnected);
  await assert.rejects(jira.prepare("member", p.id));
  const imported = await jira.import("owner", p.id, "100");
  await jira.import("owner", p.id, "100");
  assert.equal(downloads, 1);
  let rows = await issues.list("owner", p.id);
  assert.equal(rows.length, 1);
  let row = rows[0]!;
  assert.equal(row.issueTypeId, settings.issueTypes![0]!.id);
  assert.equal(row.tagIds!.length, 2);
  assert.equal((await pool.query("select * from tags where project_id=$1", [p.id])).rowCount, 2);
  remote.fields.labels = [];
  await jira.import("owner", p.id, "100");
  row = (await issues.list("owner", p.id))[0]!;
  assert.deepEqual(row.tagIds, []);
  remote.fields.labels = ["frontend", "urgent"];
  await jira.import("owner", p.id, "100");
  row = (await issues.list("owner", p.id))[0]!;
  assert.equal(row.tagIds!.length, 2);
  assert.equal((await pool.query("select * from tags where project_id=$1", [p.id])).rowCount, 2);
  assert.equal(row.externalId, "100");
  assert.equal(row.externalKey, "TEAM-1");
  assert.equal(row.key, "SP-1");
  assert.equal(row.fieldValues![points.id], 3);
  assert.equal(row.estimateTime, 7200);
  assert.equal(row.startAt, "2026-09-01T06:00:00.000Z");
  assert.equal(row.finishAt, "2026-09-10T00:00:00.000Z");
  assert.equal(row.fieldValues![reviewer.id], identity.id);
  assert.equal(
    (await issues.settings("owner", p.id)).externalIdentities![0]!.localUserId,
    "owner",
  );
  const linkedComments = await comments.list("owner", {
    projectId: p.id,
    issueId: row.id,
    parentId: null,
  });
  const importedWebhooks = await db.select().from(s.webhookEvent).where(eq(s.webhookEvent.projectId, p.id));
  assert.deepEqual(importedWebhooks.map(event => event.type).sort(), ["comment.created", "comment.created", "issue.assigned", "issue.created", "issue.priority_changed"]);
  assert.ok(importedWebhooks.every(event => JSON.parse(event.payload).actor.type === "system"));
  assert.equal(importedWebhooks.find(event => event.type === "issue.created")?.subjectId, row.id);
  assert.equal(linkedComments.comments[0]!.authorName, "Owner");
  assert.equal(linkedComments.comments[0]!.canEdit, true);
  assert.equal(
    (await pool.query("select * from external_identities")).rowCount,
    1,
  );
  assert.equal(row.createdAt, "2026-01-01T10:00:00.000Z");
  assert.equal((await pool.query("select * from issue_comments")).rowCount, 2);
  assert.equal((await pool.query("select * from issue_worklogs")).rowCount, 1);
  assert.equal((await files.attachments("owner", p.id, row.id)).length, 1);
  await assert.rejects(jira.pushIssue("owner", q.id, row.id));
  row = await issues.update("owner", {
    projectId: p.id,
    id: row.id,
    expectedUpdatedAt: row.updatedAt,
    title: "Local edit",
  });
  await jira.import("owner", p.id, "100");
  assert.equal((await issues.list("owner", p.id))[0]!.title, "Local edit");
  remote.fields.summary = "Remote edit";
  await assert.rejects(
    jira.import("owner", p.id, "100"),
    /Both Spectron and Jira changed/,
  );
  await assert.rejects(jira.pushIssue("owner", p.id, row.id), /Jira changed/);
  await jira.pushIssue("owner", p.id, row.id, true);
  assert.equal(remote.fields.summary, "Local edit");
  assert.deepEqual((remote.fields.labels as string[]).slice().sort(), ["frontend", "urgent"]);
  assert.equal(remote.fields.issuetype?.id, "10001");

  const linkedComment = linkedComments.comments[0]!;
  const mentionBody = [{ type: "mention" as const, userId: "member", label: "Member" }];
  await comments.save("owner", {
    projectId: p.id,
    issueId: row.id,
    id: linkedComment.id,
    expectedUpdatedAt: linkedComment.updatedAt,
    body: mentionBody,
    files: [],
  });
  await jira.pushComment("owner", p.id, linkedComment.id);
  row = await issues.update("owner", {
    projectId: p.id,
    id: row.id,
    expectedUpdatedAt: row.updatedAt,
    title: "Another local edit",
  });
  remote.fields.summary = "Latest Jira title";
  await assert.rejects(jira.pushIssue("owner", p.id, row.id), /Jira changed/);
  await assert.rejects(jira.reimportIssue("member", p.id, row.id, row.updatedAt));
  const writesBeforeReimport = writes.length;
  const confirmedRevision = row.updatedAt;
  beforeIssueRead = async () => {
    beforeIssueRead = undefined;
    row = await issues.update("member", {
      projectId: p.id,
      id: row.id,
      expectedUpdatedAt: confirmedRevision,
      title: "Edited while Jira was loading",
    });
  };
  await assert.rejects(jira.reimportIssue("owner", p.id, row.id, confirmedRevision), /local issue changed/);
  assert.equal((await issues.list("owner", p.id))[0]!.title, "Edited while Jira was loading");
  const reimported = await jira.reimportIssue("owner", p.id, row.id, row.updatedAt);
  assert.deepEqual(reimported, { id: row.id, key: row.externalKey });
  row = (await issues.list("owner", p.id))[0]!;
  assert.equal(row.title, "Latest Jira title");
  const preservedComment = (await comments.list("owner", {
    projectId: p.id,
    issueId: row.id,
    parentId: null,
  })).comments.find((entry) => entry.id === linkedComment.id);
  assert.deepEqual(preservedComment?.body, mentionBody);
  assert.equal(preservedComment?.jiraSync, "synced");
  await jira.pushIssue("owner", p.id, row.id);
  assert.equal(writes.length, writesBeforeReimport);

  await issues.update("owner", {
    projectId: p.id,
    id: row.id,
    expectedUpdatedAt: row.updatedAt,
    title: "Title only",
  });
  await jira.pushIssue("owner", p.id, row.id);
  assert.deepEqual(
    Object.keys(writes.at(-1)!),
    ["summary"],
    "Unchanged ADF description must not be rewritten",
  );
  row = (await issues.list("owner", p.id))[0]!;
  await issues.update("owner", {
    projectId: p.id,
    id: row.id,
    expectedUpdatedAt: row.updatedAt,
    stateId: mapping.statuses["3"],
  });
  await jira.pushIssue("owner", p.id, row.id);
  assert.equal(remote.fields.status!.id, "3");
  const comment = await comments.save("owner", {
    projectId: p.id,
    issueId: row.id,
    parentId: null,
    body: [{ type: "text", text: "Local comment" }],
    files: [],
  });
  const syncState = async () => (await comments.list("owner", { projectId: p.id, issueId: row.id, parentId: null })).comments.find(c => c.id === comment.id)!.jiraSync;
  assert.equal(await syncState(), "unsynced");
  await jira.pushComment("owner", p.id, comment.id);
  assert.equal(await syncState(), "synced");
  await jira.pushComment("owner", p.id, comment.id);
  assert.equal(commentCreates, 1);
  assert.equal(await syncState(), "synced");
  const localComment = (
    await pool.query("select * from issue_comments where id=$1", [comment.id])
  ).rows[0];
  await comments.save("owner", {
    projectId: p.id,
    issueId: row.id,
    id: comment.id,
    expectedUpdatedAt: new Date(localComment.updated_at).toISOString(),
    body: [{ type: "text", text: "Edited comment" }],
    files: [],
  });
  assert.equal(await syncState(), "unsynced");
  // Switched off, comments say nothing about Jira.
  await jira.setEnabled("owner", p.id, false);
  assert.equal(await syncState(), undefined);
  await jira.setEnabled("owner", p.id, true);
  assert.equal(await syncState(), "unsynced");
  await jira.pushComment("owner", p.id, comment.id);
  assert.equal(commentCreates, 1);
  assert.equal(await syncState(), "synced");
  assert.equal(adfToText(remoteComments.at(-1)!.body), "Edited comment");
  const localNew = await issues.create("owner", {
    projectId: p.id,
    title: "Publish me",
    stateId: mapping.statuses["1"],
    priorityId: settings.priorities[0]!.id,
  });
  rejectCreate = true;
  await assert.rejects(jira.pushIssue("owner", p.id, localNew.id));
  assert.equal((await jira.pending("owner", p.id)).length, 0);
  rejectCreate = false;
  loseCreate = true;
  await assert.rejects(jira.pushIssue("owner", p.id, localNew.id));
  const createsAfter = creates;
  await assert.rejects(
    jira.pushIssue("owner", p.id, localNew.id),
    /unknown outcome/,
  );
  assert.equal(creates, createsAfter);
  assert.equal((await jira.pending("owner", p.id)).length, 1);
  await assert.rejects(
    jira.reconcile("owner", p.id, "issue", localNew.id, "100"),
    /already linked/,
  );
  assert.equal(
    (await issues.list("owner", p.id)).find((r) => r.id === localNew.id)!
      .externalId,
    null,
  );
  loseCreate = false;
  await jira.reconcile(
    "owner",
    p.id,
    "issue",
    localNew.id,
    String(1000 + creates),
  );
  await jira.pushIssue("owner", p.id, localNew.id);
  assert.equal(creates, createsAfter);
  assert.equal((await jira.pending("owner", p.id)).length, 0);

  const partiallyLinked = await issues.create("owner", {
    projectId: p.id,
    title: "Read fails after Jira creates the issue",
    stateId: mapping.statuses["1"],
  });
  await assert.rejects(jira.reimportIssue("owner", p.id, partiallyLinked.id, partiallyLinked.updatedAt), /not linked/);
  unreadableIssue = String(1000 + creates + 1);
  await assert.rejects(jira.pushIssue("owner", p.id, partiallyLinked.id), /503/);
  const pendingExternalId = unreadableIssue;
  unreadableIssue = undefined;
  const beforeRetry = await issues.list("owner", p.id);
  const pendingLocal = beforeRetry.find((item) => item.id === partiallyLinked.id)!;
  assert.equal(pendingLocal.externalId, pendingExternalId);
  await assert.rejects(jira.reimportIssue("owner", p.id, pendingLocal.id, pendingLocal.updatedAt), /Reconcile/);
  assert.equal((await issues.list("owner", p.id)).length, beforeRetry.length);
  await jira.reconcile("owner", p.id, "issue", partiallyLinked.id, pendingExternalId);
  assert.equal((await jira.reimportIssue("owner", p.id, pendingLocal.id, pendingLocal.updatedAt)).id, partiallyLinked.id);

  let timed = (await issues.list("owner", p.id)).find(
    (i) => i.externalId === "100",
  )!;
  await assert.rejects(
    issues.update("owner", {
      projectId: p.id,
      id: timed.id,
      expectedUpdatedAt: timed.updatedAt,
      estimateTime: -1,
    }),
  );
  await assert.rejects(
    issues.update("owner", {
      projectId: p.id,
      id: timed.id,
      expectedUpdatedAt: timed.updatedAt,
      finishAt: "2026-01-01T00:00:00Z",
    }),
    /Finish at/,
  );
  timed = await issues.update("owner", {
    projectId: p.id,
    id: timed.id,
    expectedUpdatedAt: timed.updatedAt,
    estimateTime: 5400,
    startAt: "2026-09-02T09:30:00Z",
    finishAt: "2026-09-12T00:00:00Z",
  });
  assert.equal(timed.estimateTime, 5400);
  assert.equal(timed.startAt, "2026-09-02T09:30:00.000Z");
  const timingHistory = await issues.history("owner", p.id, timed.id, 0);
  assert.ok(timingHistory.some((h) => h.changes.estimateTime?.after === 5400));
  await jira.pushIssue("owner", p.id, timed.id);
  assert.deepEqual(writes.at(-1)!.timetracking, { originalEstimate: "90m" });
  assert.equal(writes.at(-1)!.duedate, "2026-09-12");
  assert.equal(writes.at(-1)!.customfield_5, "2026-09-02T09:30:00.000Z");
  timed = (await issues.list("owner", p.id)).find((i) => i.id === timed.id)!;
  await issues.update("owner", {
    projectId: p.id,
    id: timed.id,
    expectedUpdatedAt: timed.updatedAt,
    estimateTime: null,
    startAt: null,
    finishAt: null,
  });
  await jira.pushIssue("owner", p.id, timed.id);
  assert.deepEqual(writes.at(-1)!.timetracking, { originalEstimate: null });
  assert.equal(writes.at(-1)!.duedate, null);
  assert.equal(writes.at(-1)!.customfield_5, null);
  await assert.rejects(
    jira.mappings("owner", p.id, {
      ...mapping,
      fields: { ...mapping.fields, bad: "issue:unknown" },
    }),
  );
  await assert.rejects(
    jira.mappings("owner", p.id, {
      ...mapping,
      fields: { ...mapping.fields, second: "issue:finishAt" },
    }),
    /one-to-one/,
  );
  remote.fields.summary = "Only this title changed";
  await jira.import("owner", p.id, "100");
  const { rows: deltaRows } = await pool.query(
    "SELECT changes FROM issue_history WHERE issue_id = $1 AND entity_type = 'issue' ORDER BY created_at DESC, id DESC LIMIT 1",
    [timed.id],
  );
  assert.deepEqual(deltaRows[0].changes, {
    title: { before: timed.title, after: "Only this title changed" },
  });
  const run = await jira.startImport("owner", p.id);
  await assert.rejects(jira.stopImport("member", p.id, run.runId));
  const started = new Promise<void>((resolve) => {
    requestStarted = resolve;
  });
  hangNext = true;
  const cancelled = assert.rejects(
    jira.import("owner", p.id, "100", false, run.runId),
    /Import stopped/,
  );
  await started;
  await jira.stopImport("owner", p.id, run.runId);
  await cancelled;
  await assert.rejects(
    jira.search("owner", p.id, undefined, run.runId),
    /Import stopped/,
  );
  await assert.rejects(
    jira.import("owner", p.id, "100", false, run.runId),
    /Import stopped/,
  );
  await jira.finishImport("owner", p.id, run.runId);
  const resumed = await jira.startImport("owner", p.id);
  await jira.stopImport("owner", p.id, run.runId);
  await jira.prepare("owner", p.id, resumed.runId);
  await jira.import("owner", p.id, "100", false, resumed.runId);
  await jira.finishImport("owner", p.id, resumed.runId);
  assert.equal((await jira.get("owner", p.id))!.importRunId, null);
  await assert.rejects(jira.schedule("member", p.id, 15));
  await assert.rejects(jira.schedule("owner", p.id, 7));
  const scheduled = await jira.schedule("owner", p.id, 15);
  assert.equal(scheduled.scheduleMinutes, 15);
  assert.ok(scheduled.nextImportAt);
  const makeScheduleDue = () =>
    pool.query(
      "UPDATE jira_integrations SET next_import_at = now() - interval '1 minute' WHERE id = $1",
      [scheduled.id],
    );
  await makeScheduleDue();
  // A connection that is switched off keeps its schedule but starts nothing.
  await jira.setEnabled("owner", p.id, false);
  await createJiraScheduler(db, jira).tick();
  assert.equal((await jira.get("owner", p.id))!.lastScheduledAt, null);
  assert.equal((await jira.get("owner", p.id))!.scheduleMinutes, 15);
  // Turning it off releases a queued full import at once, so the settings do
  // not stay locked until the scheduler's turn; none can be queued while off.
  await jira.setEnabled("owner", p.id, true);
  assert.ok((await jira.startFullImport("owner", p.id)).importRunId);
  await jira.setEnabled("owner", p.id, false);
  const switchedOff = (await jira.get("owner", p.id))!;
  assert.equal(switchedOff.importRunId, null);
  assert.equal(switchedOff.importProgress?.status, "stopped");
  assert.equal((await pool.query("SELECT full_import_user_id FROM jira_integrations WHERE id = $1", [scheduled.id])).rows[0].full_import_user_id, null);
  await assert.rejects(jira.startFullImport("owner", p.id), /turned off/);
  await createJiraScheduler(db, jira).tick();
  assert.equal((await jira.get("owner", p.id))!.lastScheduledAt, null);
  await jira.setEnabled("owner", p.id, true);
  let prepared = 0;
  let release!: () => void;
  let entered!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const claimed = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wrapped = {
    ...jira,
    prepare: async (...args: Parameters<typeof jira.prepare>) => {
      prepared++;
      entered();
      await barrier;
      return jira.prepare(...args);
    },
  };
  const worker = createJiraScheduler(db, wrapped);
  const active = worker.tick();
  await claimed;
  await createJiraScheduler(db, wrapped).tick();
  await assert.rejects(jira.startImport("owner", p.id), /current Jira request/);
  assert.equal(prepared, 1);
  const previousDescription = remote.fields.description;
  remote.fields.description = textToAdf("The scheduled import mentions @member.");
  release();
  await active;
  remote.fields.description = previousDescription;
  const scheduledWebhook = (await db.select().from(s.webhookEvent).where(eq(s.webhookEvent.subjectId, row.id)))
    .find(event => event.type === "mention.created" && JSON.parse(event.payload).data.excerpt.includes("scheduled import"));
  assert.ok(scheduledWebhook, "scheduled Jira imports enqueue webhook events");
  assert.deepEqual(JSON.parse(scheduledWebhook.payload).actor, { type: "system", id: null });
  assert.equal(JSON.parse(scheduledWebhook.payload).data.mentioned.id, "member");
  let status = (await jira.get("owner", p.id))!;
  assert.equal(status.importRunId, null);
  assert.match(status.lastScheduleResult!, /1 imported, 0 failed/);
  const watermark = async () => {
    const { rows } = await pool.query(
      "SELECT scheduled_import_watermark FROM jira_integrations WHERE id = $1",
      [scheduled.id],
    );
    return rows[0].scheduled_import_watermark?.toISOString() as
      | string
      | undefined;
  };
  const firstWatermark = await watermark();
  assert.equal(
    firstWatermark,
    status.lastScheduledAt,
    "checkpoint uses run start, not completion",
  );
  assert.equal(
    searchQueries.at(-1),
    'project = "TEAM" ORDER BY updated ASC',
    "first scheduled import is full",
  );
  await worker.tick();
  assert.equal(prepared, 1, "future schedule is not run early");

  // The next schedule is in the future, but the previous worker lost its lease.
  await pool.query(
    "UPDATE jira_integrations SET import_run_id = 'abandoned-schedule', schedule_lease_until = now() - interval '1 minute' WHERE id = $1",
    [scheduled.id],
  );
  paginateSearch = true;
  await worker.tick();
  paginateSearch = false;
  assert.equal(prepared, 2);
  const incrementalJql = `project = "TEAM" AND updated >= ${Date.parse(firstWatermark!) - 5 * 60_000} ORDER BY updated ASC`;
  assert.deepEqual(
    searchQueries.slice(-2),
    [incrementalJql, incrementalJql],
    "every page keeps the same lower bound",
  );
  assert.deepEqual(countQueries, [incrementalJql.replace(" ORDER BY updated ASC", "")]);
  const successfulWatermark = await watermark();

  const abandonRun = async () => {
    const id = "orphaned-run";
    await pool.query(`UPDATE jira_integrations SET import_run_id=$2, import_cancelled=false,
      schedule_lease_until=now()-interval '1 minute',
      import_progress=jsonb_build_object('id', $2::text, 'kind', 'scheduled', 'status', 'running', 'currentKey', 'X-1')
      WHERE id=$1`, [scheduled.id, id]);
    return id;
  };
  const orphan = await abandonRun();
  await jira.stopImport("owner", p.id, orphan);
  const stoppedOrphan = (await jira.get("owner", p.id))!;
  assert.equal(stoppedOrphan.importRunId, null);
  assert.equal(stoppedOrphan.importProgress?.status, "stopped");
  assert.equal(stoppedOrphan.importProgress?.currentKey, null);

  await makeScheduleDue();
  await createJiraScheduler(db, {
    ...jira,
    import: async () => {
      throw new Error("Test issue conflict");
    },
  }).tick();
  assert.equal(
    await watermark(),
    successfulWatermark,
    "an issue failure must not advance the checkpoint",
  );
  assert.match(
    (await jira.get("owner", p.id))!.lastScheduleResult!,
    /1 failed/,
  );

  await makeScheduleDue();
  await createJiraScheduler(db, {
    ...jira,
    search: async () => {
      throw new Error("Test search failure");
    },
  }).tick();
  assert.equal(
    await watermark(),
    successfulWatermark,
    "a search failure must not advance the checkpoint",
  );

  // Stop remains effective for jobs started by the scheduler.
  await makeScheduleDue();
  await createJiraScheduler(db, {
    ...jira,
    prepare: async (userId, projectId, runId) => {
      await jira.stopImport(userId, projectId, runId!);
      return jira.prepare(userId, projectId, runId);
    },
  }).tick();
  status = (await jira.get("owner", p.id))!;
  assert.equal(status.importRunId, null);
  assert.match(status.lastScheduleResult!, /Import stopped/);
  assert.equal(
    await watermark(),
    successfulWatermark,
    "cancellation preserves the checkpoint",
  );

  // Even a cancellation arriving with the final empty page cannot advance it.
  await makeScheduleDue();
  await createJiraScheduler(db, {
    ...jira,
    search: async (userId, projectId, _token, runId) => {
      await jira.stopImport(userId, projectId, runId!);
      return { issues: [], nextPageToken: null };
    },
  }).tick();
  assert.equal(await watermark(), successfulWatermark);

  await makeScheduleDue();
  await createJiraScheduler(db, {
    ...jira,
    search: async () => ({ issues: [], nextPageToken: null }),
  }).tick();
  assert.equal(
    await watermark(),
    (await jira.get("owner", p.id))!.lastScheduledAt,
    "empty successful runs also advance the checkpoint",
  );
  const beforeManual = await watermark();
  await jira.search("owner", p.id);
  assert.equal(
    searchQueries.at(-1),
    'project = "TEAM" ORDER BY updated ASC',
    "manual full import ignores the scheduled checkpoint",
  );
  assert.equal(await watermark(), beforeManual);
  const disabled = await jira.schedule("owner", p.id, null);
  assert.equal(disabled.nextImportAt, null);
  await abandonRun();
  await worker.tick();
  assert.equal((await jira.get("owner", p.id))!.importRunId, null);
  assert.equal((await jira.get("owner", p.id))!.importProgress?.status, "stopped");
  await worker.tick();
  assert.equal(prepared, 2);
  // The client only queues work. A new reader can reconnect before, during
  // and after execution without owning or keeping the import alive.
  await assert.rejects(jira.startFullImport("member", p.id));
  const queued = await jira.startFullImport("owner", p.id);
  assert.equal(queued.importProgress?.status, "queued");
  assert.match(jiraImportActivity(queued)!, /queued/);
  await assert.rejects(jira.startFullImport("owner", p.id), /current Jira operation/);
  await assert.rejects(jira.startImport("owner", p.id), /current Jira request/);
  await jira.finishImport("owner", p.id, queued.importRunId!);
  const reader = createJiraService(db, files, secret);
  paginateSearch = true;
  let seenDuringImport = false;
  await createJiraScheduler(db, {
    ...jira,
    import: async (...args) => {
      const ongoing = (await reader.get("owner", p.id))!;
      assert.equal(ongoing.importRunId, queued.importRunId);
      assert.equal(ongoing.importProgress?.status, "running");
      assert.equal(ongoing.importProgress.total, 9);
      assert.equal(ongoing.importProgress.totalIsEstimate, true);
      assert.match(jiraImportActivity(ongoing)!, /TEAM-1 · 0 imported/);
      await createJiraScheduler(db, jira).tick();
      seenDuringImport = true;
      return jira.import(...args);
    },
  }).tick();
  paginateSearch = false;
  assert.ok(seenDuringImport);
  assert.equal(countQueries.at(-1), 'project = "TEAM"');
  const finished = (await reader.get("owner", p.id))!;
  assert.equal(finished.importRunId, null);
  assert.equal(jiraImportActivity(finished), null);
  assert.equal(finished.importProgress?.id, queued.importRunId);
  assert.equal(finished.importProgress?.status, "finished");
  assert.equal(finished.importProgress.imported, 1);
  assert.equal(finished.importProgress.total, 1);
  assert.equal(finished.importProgress.totalIsEstimate, false);
  assert.equal(finished.lastScheduledAt, disabled.lastScheduledAt);
  assert.equal(await watermark(), beforeManual);
  assert.equal(searchQueries.at(-1), 'project = "TEAM" ORDER BY updated ASC');

  // Optional count failures leave the import running and the last page
  // still supplies an exact total, even when it contains no further issues.
  paginateSearch = true;
  countUnavailable = true;
  await jira.startFullImport("owner", p.id);
  await worker.tick();
  const unestimated = (await reader.get("owner", p.id))!.importProgress!;
  assert.equal(unestimated.status, "finished");
  assert.equal(unestimated.total, 1);
  assert.equal(unestimated.totalIsEstimate, false);
  paginateSearch = false;
  countUnavailable = false;

  const toStop = await jira.startFullImport("owner", p.id);
  await reader.stopImport("owner", p.id, toStop.importRunId!);
  // No worker holds a queued import, so it stops at once instead of waiting for the scheduler.
  const stoppedQueued = (await reader.get("owner", p.id))!;
  assert.equal(jiraImportActivity(stoppedQueued), null);
  assert.equal(stoppedQueued.importProgress?.status, "stopped");
  await worker.tick();
  assert.equal((await reader.get("owner", p.id))!.importProgress?.status, "stopped");
  await jira.startFullImport("owner", p.id);
  await createJiraScheduler(db, {
    ...jira,
    import: async () => { throw new Error("Test retry"); },
  }).tick();
  const failed = (await reader.get("owner", p.id))!.importProgress!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.total, 1);
  assert.equal(failed.failed, 1);
  assert.deepEqual(failed.errors, [{ id: "100", key: "TEAM-1", error: "Test retry" }]);
  const retry = await reader.startImport("owner", p.id);
  await reader.import("owner", p.id, "100", false, retry.runId);
  await reader.finishImport("owner", p.id, retry.runId);
  assert.deepEqual((await reader.get("owner", p.id))!.importProgress?.errors, []);
  await jira.startFullImport("owner", p.id);
  const failures = Array.from({ length: 107 }, (_, n) => ({ id: String(n), key: `FAIL-${n}` }));
  await createJiraScheduler(db, {
    ...jira,
    search: async () => ({ issues: failures, nextPageToken: null }),
    import: async () => { throw new Error("x".repeat(1500)); },
  }).tick();
  const limited = (await reader.get("owner", p.id))!.importProgress!;
  assert.equal(limited.failed, 107);
  assert.equal(limited.errors.length, 100);
  assert.equal(limited.errors[99]?.id, "99");
  assert.equal(limited.errors[0]?.error.length, 1000);

  const restart = await jira.startFullImport("owner", p.id);
  let signalPageRequested!: () => void;
  let releasePage!: () => void;
  const pageRequested = new Promise<void>(resolve => { signalPageRequested = resolve; });
  const resume = new Promise<void>(resolve => { releasePage = resolve; });
  const stopWorker = createJiraScheduler(db, {
    ...jira,
    search: async () => {
      signalPageRequested();
      await resume;
      return { issues: [{ id: "100", key: "TEAM-1" }], nextPageToken: null };
    },
  }).start();
  await pageRequested;
  const shutdown = stopWorker();
  releasePage();
  await shutdown;
  const released = (await reader.get("owner", p.id))!;
  assert.equal(released.importRunId, restart.importRunId);
  assert.equal(released.importProgress?.status, "queued");
  await worker.tick();
  assert.equal((await reader.get("owner", p.id))?.importProgress?.status, "finished");

  const historical: JiraIssue = {
    id: "909",
    key: "TEAM-909",
    fields: {
      ...remote.fields,
      summary: "Historically completed",
      status: { id: "3", name: "Done", statusCategory: { key: "done" } },
      attachment: [],
      resolutiondate: null,
    },
  };
  remoteMap.set(historical.id, historical);
  const importHistorical = async () => {
    const { id } = await jira.import("owner", p.id, historical.id);
    return (await issues.list("owner", p.id)).find((issue) => issue.id === id)!;
  };
  const withoutDate = await importHistorical();
  assert.equal(withoutDate.resolvedAt, null);
  historical.fields.resolutiondate = "2026-01-03T11:00:00.000+0300";
  const backfilled = await importHistorical();
  assert.equal(backfilled.resolvedAt, "2026-01-03T08:00:00.000Z");
  assert.equal(backfilled.updatedAt, withoutDate.updatedAt);
  historical.fields.resolutiondate = "2026-01-04T11:00:00.000+0300";
  historical.fields.summary = "Updated after completion";
  const refreshed = await importHistorical();
  assert.equal(refreshed.resolvedAt, backfilled.resolvedAt);
  historical.fields.status = { id: "1", name: "Open" };
  assert.equal((await importHistorical()).resolvedAt, null);

  await projects.archive("owner", p.id);
  await assert.rejects(
    jira.import("owner", p.id, imported.id),
    /Archived projects/,
  );
});

test("Status name matching preserves choices and avoids ambiguous or deleted targets", async () => {
  const { matchJiraStatuses } = await import("@spectron/shared");
  const local = [
    { id: "todo", name: "Todo" },
    { id: "progress", name: "In progress" },
    { id: "done", name: "Done" },
    { id: "old", name: "Archived", deletedAt: "2026-01-01" },
    { id: "duplicate1", name: "Review" },
    { id: "duplicate2", name: " review " },
    { id: "blocked", name: "Blocked" },
  ];
  const existing = { custom: "done" };
  const result = matchJiraStatuses(
    [
      { id: "1", name: " todo " },
      { id: "2", name: "IN PROGRESS" },
      { id: "2", name: "IN PROGRESS" }, // same Jira status in multiple issue types
      { id: "3", name: "Done" },
      { id: "custom", name: "Todo" },
      { id: "4", name: "Archived" },
      { id: "5", name: "Review" },
      { id: "6", name: "Blocked" },
      { id: "7", name: "blocked" },
      { id: "8", name: "Unknown" },
    ],
    local,
    existing,
  );
  // Two distinct remote Todo names are ambiguous; explicit custom -> done stays intact.
  assert.deepEqual(result, { custom: "done", "2": "progress" });
  assert.deepEqual(
    matchJiraStatuses([{ id: "1", name: " todo " }], local, {}),
    { "1": "todo" },
  );
  assert.deepEqual(existing, { custom: "done" });
});

test("Built-in Jira field conversions retain units, dates and explicit clears", async () => {
  const { importBuiltIn, exportBuiltIn } = await import(
    "../../backend/src/integrations/jira-fields"
  );
  assert.equal(
    importBuiltIn("issue:estimateTime", { originalEstimateSeconds: 3600 }),
    3600,
  );
  assert.equal(
    importBuiltIn("issue:finishAt", "2026-09-01"),
    "2026-09-01T00:00:00.000Z",
  );
  assert.equal(
    importBuiltIn("issue:startAt", "2026-09-01T10:00:00+0300"),
    "2026-09-01T07:00:00.000Z",
  );
  assert.equal(importBuiltIn("issue:estimateTime", null), null);
  assert.throws(() => importBuiltIn("issue:estimateTime", "2h"));
  assert.throws(() => importBuiltIn("issue:finishAt", "2026-02-30"));
  assert.throws(() =>
    exportBuiltIn("timeoriginalestimate", "issue:estimateTime", 61),
  );
  assert.deepEqual(
    exportBuiltIn("customfield_1", "issue:startAt", "2026-09-01T10:00:00Z", {
      id: "customfield_1",
      name: "Date",
      schema: { type: "date" },
    }),
    { customfield_1: "2026-09-01" },
  );
});

test("Issue history stores field deltas and reads legacy snapshots", async () => {
  const { historyChanges, normalizeHistoryChanges } = await import(
    "../../backend/src/history-changes"
  );
  const before = {
    title: "Old",
    estimateTime: 60,
    fieldValues: { a: "keep", b: 1, removed: "value" },
  };
  const after = {
    title: "New",
    estimateTime: 60,
    fieldValues: { b: 2, a: "keep" },
  };
  const expected = {
    title: { before: "Old", after: "New" },
    "fieldValues.b": { before: 1, after: 2 },
    "fieldValues.removed": { before: "value", after: null },
  };
  assert.deepEqual(historyChanges(before, after), expected);
  assert.deepEqual(historyChanges(before, { estimateTime: 60 }), {});
  assert.deepEqual(
    historyChanges(before, {
      fieldValues: { removed: "value", b: 1, a: "keep" },
    }),
    {},
  );
  assert.deepEqual(
    normalizeHistoryChanges({ jira: { before, after } }),
    expected,
  );
  assert.deepEqual(
    historyChanges(
      { durationSeconds: 60, description: "same" },
      { durationSeconds: 120, description: "same" },
    ),
    { durationSeconds: { before: 60, after: 120 } },
  );
});
