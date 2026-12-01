import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema } from "@spectron/db";
import { createAuth, createIssueService } from "@spectron/backend";
import {
  applicationIdPattern,
  type IssueSummary,
  type IssueSettings,
  type ProjectSummary,
  type IssueHistoryEntry,
  issueSnoozed,
} from "@spectron/shared";
import { createAPI } from "../src/index";

test("Persistent issues, workflow configuration and audit integrity", async (t) => {
  const connection =
    process.env.TEST_DATABASE_URL ||
    "postgresql://spectron:spectron@127.0.0.1:5442/spectron";
  const name = `test_issues_${randomUUID().replaceAll("-", "")}`;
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
  const origin = "http://localhost:5173";
  const auth = createAuth(db, {
    appURL: origin,
    secret: "issue-integration-test-secret-with-32-characters",
    sendResetEmail: async () => {},
    sendMagicLinkEmail: async () => {},
    sendVerificationEmail: async () => {},
  });
  const api = createAPI(auth, { db, appURL: origin });
  const register = async (email: string) => {
    const r = await api.request(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        name: email.split("@")[0],
        email,
        password: "a long issue test password",
      }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { user: { id: string } };
    return {
      id: body.user.id,
      cookie: r.headers
        .getSetCookie()
        .map((s) => s.split(";")[0])
        .join("; "),
    };
  };
  const owner = await register("owner@example.test"),
    member = await register("member@example.test"),
    outsider = await register("outsider@example.test");
  const call = (
    procedure: string,
    actor: typeof owner | null,
    input?: unknown,
    mutation = false,
    requestOrigin = origin,
  ) =>
    api.request(
      `${origin}/api/trpc/${procedure}${mutation ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
      {
        method: mutation ? "POST" : "GET",
        headers: {
          origin: requestOrigin,
          cookie: actor?.cookie ?? "",
          "content-type": "application/json",
        },
        ...(mutation ? { body: JSON.stringify(input) } : {}),
      },
    );
  const data = async <T>(r: Response): Promise<T> => {
    assert.equal(r.status, 200, await r.clone().text());
    return ((await r.json()) as { result: { data: T } }).result.data;
  };
  const p = await data<ProjectSummary>(
    await call("projects.create", owner, { name: "Spectron", key: "SP" }, true),
  );
  const q = await data<ProjectSummary>(
    await call("projects.create", owner, { name: "Other", key: "MKS" }, true),
  );
  await pool.query(
    "INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'member')",
    [p.id, member.id],
  );
  let settings = await data<IssueSettings>(
    await call("issues.settings", owner, { projectId: p.id }),
  );
  const otherSettings = await data<IssueSettings>(
    await call("issues.settings", owner, { projectId: q.id }),
  );
  let first: IssueSummary;
  const create = async (title: string, extra: Record<string, unknown> = {}) =>
    data<IssueSummary>(
      await call(
        "issues.create",
        owner,
        { projectId: p.id, title, ...extra },
        true,
      ),
    );
  const update = async (
    row: IssueSummary,
    fields: Record<string, unknown>,
    actor = owner,
  ) =>
    data<IssueSummary>(
      await call(
        "issues.update",
        actor,
        {
          projectId: row.projectId,
          id: row.id,
          expectedUpdatedAt: row.updatedAt,
          ...fields,
        },
        true,
      ),
    );
  const deletion = async (row: IssueSummary, deleted: boolean) =>
    data<IssueSummary>(
      await call(
        "issues.setDeleted",
        owner,
        {
          projectId: row.projectId,
          id: row.id,
          expectedUpdatedAt: row.updatedAt,
          deleted,
        },
        true,
      ),
    );

  await t.test(
    "defaults, authorization, validation and isolated concurrent numbering",
    async () => {
      assert.equal(settings.states.length, 5);
      assert.equal(settings.priorities.length, 4);
      assert.equal(settings.states.filter((s) => s.isDefault).length, 1);
      assert.equal(
        (await call("issues.list", null, { projectId: p.id })).status,
        401,
      );
      assert.equal(
        (await call("issues.list", outsider, { projectId: p.id })).status,
        404,
      );
      assert.equal(
        (
          await call(
            "issues.create",
            outsider,
            { projectId: p.id, title: "No" },
            true,
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await call(
            "issues.create",
            owner,
            { projectId: p.id, title: " " },
            true,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await call(
            "issues.create",
            owner,
            { projectId: p.id, title: "No", authorId: outsider.id },
            true,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await call(
            "issues.create",
            owner,
            { projectId: p.id, title: "No" },
            true,
            "https://evil.test",
          )
        ).status,
        403,
      );
      const created = await Promise.all(
        Array.from({ length: 6 }, (_, i) => create(`Issue ${i}`)),
      );
      assert.deepEqual(
        created.map((i) => i.number).sort((a, b) => a - b),
        [1, 2, 3, 4, 5, 6],
      );
      first = created.find((i) => i.number === 1)!;
      assert.match(first.id, applicationIdPattern);
      assert.equal(first.key, "SP-1");
      assert.equal(first.assigneeId, null);
      assert.equal(first.authorId, owner.id);
      assert.equal(
        (await create("Other project", { projectId: q.id })).key,
        "MKS-1",
      );
      assert.equal(
        (
          await data<IssueSummary[]>(
            await call("issues.list", member, { projectId: p.id }),
          )
        ).length,
        6,
      );
    },
  );
  await t.test(
    "rejects foreign states, priorities, parents and assignees",
    async () => {
      const other = await create("Other", { projectId: q.id });
      for (const fields of [
        { stateId: otherSettings.states[0]!.id },
        { priorityId: otherSettings.priorities[0]!.id },
        { parentId: other.id },
        { assigneeId: outsider.id },
      ]) {
        assert.equal(
          (
            await call(
              "issues.update",
              owner,
              {
                projectId: p.id,
                id: first.id,
                expectedUpdatedAt: first.updatedAt,
                ...fields,
              },
              true,
            )
          ).status,
          400,
        );
      }
      await assert.rejects(
        pool.query("UPDATE issues SET state_id = $1 WHERE id = $2", [
          otherSettings.states[0]!.id,
          first.id,
        ]),
        { code: "23503" },
      );
      await assert.rejects(
        pool.query("UPDATE issues SET parent_id = $1 WHERE id = $2", [
          other.id,
          first.id,
        ]),
        { code: "23503" },
      );
    },
  );
  await t.test(
    "members can edit, history is atomic and stale writes conflict",
    async () => {
      const old = first;
      first = await update(
        first,
        {
          description: "Persistent description",
          assigneeId: member.id,
          priorityId: settings.priorities[0]!.id,
        },
        member,
      );
      assert.equal(
        (
          await call(
            "issues.update",
            owner,
            {
              projectId: p.id,
              id: first.id,
              expectedUpdatedAt: old.updatedAt,
              title: "Stale",
            },
            true,
          )
        ).status,
        409,
      );
      const entries = await data<IssueHistoryEntry[]>(
        await call("issues.history", member, { projectId: p.id, id: first.id }),
      );
      assert.equal(entries.length, 2);
      assert.equal(entries[1]!.actorUserId, member.id);
      assert.deepEqual(entries[1]!.changes.description, {
        before: "",
        after: "Persistent description",
      });
      const unchanged = await update(first, { title: first.title });
      assert.equal(unchanged.updatedAt, first.updatedAt);
      await assert.rejects(
        pool.query("DELETE FROM issue_history WHERE issue_id = $1", [first.id]),
        /append-only/,
      );
      await assert.rejects(
        pool.query(
          "UPDATE issue_history SET action = 'deleted' WHERE issue_id = $1",
          [first.id],
        ),
        /append-only/,
      );
      assert.equal(
        (
          await call("issues.history", outsider, {
            projectId: p.id,
            id: first.id,
          })
        ).status,
        404,
      );
      assert.equal(
        (await call("issues.history", owner, { projectId: q.id, id: first.id }))
          .status,
        404,
      );
      await pool.query(
        `CREATE FUNCTION reject_test_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test failure'; END $$; CREATE TRIGGER reject_test_history BEFORE INSERT ON issue_history FOR EACH ROW EXECUTE FUNCTION reject_test_history();`,
      );
      const countBefore = (
        await pool.query("SELECT issue_counter FROM projects WHERE id = $1", [
          p.id,
        ])
      ).rows[0].issue_counter;
      assert.equal(
        (
          await call(
            "issues.create",
            owner,
            { projectId: p.id, title: "Rolled back" },
            true,
          )
        ).status,
        500,
      );
      assert.equal(
        (
          await call(
            "issues.update",
            owner,
            {
              projectId: p.id,
              id: first.id,
              expectedUpdatedAt: first.updatedAt,
              title: "Rolled back",
            },
            true,
          )
        ).status,
        500,
      );
      assert.equal(
        (
          await pool.query("SELECT issue_counter FROM projects WHERE id = $1", [
            p.id,
          ])
        ).rows[0].issue_counter,
        countBefore,
      );
      assert.equal(
        (await pool.query("SELECT title FROM issues WHERE id = $1", [first.id]))
          .rows[0].title,
        first.title,
      );
      await pool.query(
        "DROP TRIGGER reject_test_history ON issue_history; DROP FUNCTION reject_test_history()",
      );
    },
  );
  await t.test(
    "parent trees cannot cycle and deletion preserves children and numbering",
    async () => {
      let child = await create("Child", { parentId: first.id });
      assert.equal(
        (
          await call(
            "issues.update",
            owner,
            {
              projectId: p.id,
              id: first.id,
              expectedUpdatedAt: first.updatedAt,
              parentId: child.id,
            },
            true,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await call(
            "issues.setDeleted",
            owner,
            {
              projectId: p.id,
              id: first.id,
              expectedUpdatedAt: first.updatedAt,
              deleted: true,
            },
            true,
          )
        ).status,
        400,
      );
      child = await deletion(child, true);
      assert.ok(child.deletedAt);
      first = await deletion(first, true);
      assert.equal(
        (
          await call(
            "issues.setDeleted",
            owner,
            {
              projectId: p.id,
              id: child.id,
              expectedUpdatedAt: child.updatedAt,
              deleted: false,
            },
            true,
          )
        ).status,
        400,
      );
      first = await deletion(first, false);
      child = await deletion(child, false);
      assert.equal(child.parentId, first.id);
      assert.equal((await create("After deletion")).number, child.number + 1);
      const a = await create("A"),
        b = await create("B");
      const cycle = await Promise.all([
        call(
          "issues.update",
          owner,
          {
            projectId: p.id,
            id: a.id,
            expectedUpdatedAt: a.updatedAt,
            parentId: b.id,
          },
          true,
        ),
        call(
          "issues.update",
          owner,
          {
            projectId: p.id,
            id: b.id,
            expectedUpdatedAt: b.updatedAt,
            parentId: a.id,
          },
          true,
        ),
      ]);
      assert.deepEqual(cycle.map((r) => r.status).sort(), [200, 400]);
    },
  );
  await t.test(
    "owner-configured defaults, retained deleted options and immutable prefixes",
    async () => {
      const input = {
        projectId: p.id,
        kind: "state",
        name: "Discussion",
        position: 0,
        color: null,
        trigger: "opened",
        isDefault: true,
      };
      assert.equal(
        (await call("issues.saveOption", member, input, true)).status,
        404,
      );
      assert.equal(
        (
          await call(
            "issues.saveOption",
            owner,
            { ...input, trigger: "finished" },
            true,
          )
        ).status,
        400,
      );
      const added = await data<{ id: string }>(
        await call("issues.saveOption", owner, input, true),
      );
      assert.equal((await create("Default state")).stateId, added.id);
      assert.equal(
        (
          await call(
            "issues.deleteOption",
            owner,
            { projectId: p.id, kind: "state", id: added.id },
            true,
          )
        ).status,
        400,
      );
      await data(
        await call(
          "issues.saveOption",
          owner,
          { ...input, id: added.id, name: "Open for discussion" },
          true,
        ),
      );
      const priority = settings.priorities[0]!;
      await data(
        await call(
          "issues.deleteOption",
          owner,
          { projectId: p.id, kind: "priority", id: priority.id },
          true,
        ),
      );
      first = await update(first, {
        title: "Still editable",
        priorityId: priority.id,
      });
      assert.equal(
        (
          await call(
            "issues.create",
            owner,
            { projectId: p.id, title: "No", priorityId: priority.id },
            true,
          )
        ).status,
        400,
      );
      await data(
        await call(
          "issues.deleteOption",
          owner,
          { projectId: p.id, kind: "state", id: first.stateId },
          true,
        ),
      );
      first = await update(first, {
        description: "Retained state",
        stateId: first.stateId,
      });
      assert.equal(
        (
          await call(
            "issues.create",
            owner,
            { projectId: p.id, title: "No", stateId: first.stateId },
            true,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await call(
            "projects.update",
            owner,
            { id: p.id, name: "Spectron", key: "NEW" },
            true,
          )
        ).status,
        400,
      );
      settings = await data<IssueSettings>(
        await call("issues.settings", owner, { projectId: p.id }),
      );
      assert.equal(settings.states.filter((s) => s.isDefault).length, 1);
      assert.ok(
        settings.priorities.find((s) => s.id === priority.id)!.deletedAt,
      );
      assert.equal(
        (await createIssueService(db).list(owner.id, p.id)).find(
          (i) => i.id === first.id,
        )!.description,
        "Retained state",
      );
    },
  );
  await t.test("options move, append at the end and keep their icons", async () => {
    const service = createIssueService(db);
    const read = () => service.settings(owner.id, p.id);
    const live = (rows: { id: string; deletedAt: string | null }[]) => rows.filter((row) => !row.deletedAt).map((row) => row.id);
    const before = live((await read()).priorities);
    assert.ok(before.length > 2);
    const [a, b, c] = before as [string, string, string];
    const move = (user: typeof owner, id: string, beforeId: string | null, kind = "priority") =>
      call("issues.moveOption", user, { projectId: p.id, kind, id, beforeId }, true);
    assert.equal((await move(member, a, null)).status, 404);
    assert.equal((await move(owner, a, a)).status, 400);
    assert.equal((await move(owner, a, settings.states[0]!.id)).status, 400);
    assert.equal((await move(owner, settings.states[0]!.id, null)).status, 400);
    await data(await move(owner, a, null));
    assert.deepEqual(live((await read()).priorities), [b, c, ...before.slice(3), a]);
    await data(await move(owner, c, b));
    assert.deepEqual(live((await read()).priorities), [c, b, ...before.slice(3), a]);
    await data(await move(owner, a, c));
    assert.deepEqual(live((await read()).priorities), [a, c, b, ...before.slice(3)]);
    // Live positions run from 0.
    assert.deepEqual((await read()).priorities.filter((row) => !row.deletedAt).map((row) => row.position), before.map((_, i) => i));

    const urgent = await service.saveOption(owner.id, { projectId: p.id, kind: "priority", name: "Urgent", color: "#e5484d", icon: "bars-4" });
    let priorities = (await read()).priorities;
    assert.equal(live(priorities).at(-1), urgent.id);
    assert.equal(urgent.position, before.length);
    const place = urgent.position;
    await service.saveOption(owner.id, { projectId: p.id, kind: "priority", id: urgent.id, name: "Critical", color: null });
    priorities = (await read()).priorities;
    assert.deepEqual(
      (({ name, position, icon }) => ({ name, position, icon }))(priorities.find((row) => row.id === urgent.id)!),
      { name: "Critical", position: place, icon: "bars-4" },
    );
    // A deleted last option does not hold its place, and a full range is renumbered.
    await service.deleteOption(owner.id, { projectId: p.id, kind: "priority", id: urgent.id });
    const next = await service.saveOption(owner.id, { projectId: p.id, kind: "priority", name: "Next", color: null });
    assert.equal(next.position, place);
    await service.saveOption(owner.id, { projectId: p.id, kind: "priority", id: next.id, name: "Next", color: null, position: 2147483647 });
    const last = await service.saveOption(owner.id, { projectId: p.id, kind: "priority", name: "Last", color: null });
    priorities = (await read()).priorities;
    assert.deepEqual(live(priorities).slice(-2), [next.id, last.id]);
    assert.equal(last.position, before.length + 1);

    // Rows tied on position (old imports) keep the order settings show
    // when other options move.
    const tied = await db.insert(schema.issuePriority).values([
      { projectId: p.id, name: "Zulu", position: before.length + 1 },
      { projectId: p.id, name: "Alpha", position: before.length + 1 },
    ]).returning();
    const pair = (ids: string[]) => ids.filter((id) => tied.some((row) => row.id === id));
    const shown = live((await read()).priorities);
    await data(await move(owner, shown[1]!, shown[0]!));
    assert.deepEqual(pair(live((await read()).priorities)), pair(shown));
    for (const row of tied) await service.deleteOption(owner.id, { projectId: p.id, kind: "priority", id: row.id });

    // Style changes touch only color and icon.
    const style = (user: typeof owner, input: Record<string, unknown>) =>
      call("issues.styleOption", user, { projectId: p.id, kind: "priority", id: last.id, ...input }, true);
    assert.equal((await style(member, { color: "#3b82f6" })).status, 404);
    assert.equal((await style(owner, { icon: "bug" })).status, 400);
    await service.saveOption(owner.id, { projectId: p.id, kind: "priority", id: last.id, name: "Renamed", color: "#8b929c", icon: "bars-1" });
    await data(await style(owner, { color: "#3b82f6" }));
    await data(await style(owner, { icon: "bars-3" }));
    assert.deepEqual(
      (({ name, color, icon }) => ({ name, color, icon }))((await read()).priorities.find((row) => row.id === last.id)!),
      { name: "Renamed", color: "#3b82f6", icon: "bars-3" },
    );

    await assert.rejects(service.saveOption(owner.id, { projectId: p.id, kind: "priority", name: "Odd", color: null, icon: "bug" }));
    await assert.rejects(service.saveOption(owner.id, { projectId: p.id, kind: "tag", name: "Odd", color: null, icon: "🐛" }));
    await assert.rejects(service.saveOption(owner.id, { projectId: p.id, kind: "type", name: "Odd", color: null, icon: "not an emoji" }));
    await assert.rejects(service.saveOption(owner.id, { projectId: p.id, kind: "type", name: "Odd", color: null, icon: "🧪🚀" }));
    const spike = await service.saveOption(owner.id, { projectId: p.id, kind: "type", name: "Spike", color: null, icon: "🧪" });
    const chore = await service.saveOption(owner.id, { projectId: p.id, kind: "type", name: "Chore", color: "#8b929c", icon: "wrench" });
    const keycap = await service.saveOption(owner.id, { projectId: p.id, kind: "type", name: "First", color: null, icon: "1️⃣" });
    const types = (await read()).issueTypes!;
    assert.equal(types.find((row) => row.id === spike.id)!.icon, "🧪");
    assert.equal(types.find((row) => row.id === chore.id)!.icon, "wrench");
    assert.equal(types.find((row) => row.id === keycap.id)!.icon, "1️⃣");
    await data(await move(owner, chore.id, spike.id, "type"));
    const typeOrder = live((await read()).issueTypes!);
    assert.equal(typeOrder.indexOf(chore.id) + 1, typeOrder.indexOf(spike.id));
  });
  await t.test("tags and issue types are project-scoped, audited and retained after removal", async () => {
    const service = createIssueService(db);
    const tag = await service.saveOption(owner.id, { projectId: p.id, kind: "tag", name: "frontend", position: 0, color: null });
    const second = await service.saveOption(owner.id, { projectId: p.id, kind: "tag", name: "urgent", position: 1, color: null });
    const foreign = await service.saveOption(owner.id, { projectId: q.id, kind: "tag", name: "foreign", position: 0, color: null });
    const typeId = settings.issueTypes![0]!.id;
    await assert.rejects(service.saveOption(member.id, { projectId: p.id, kind: "tag", name: "forbidden", position: 0, color: null }));
    await assert.rejects(create("Foreign tag", { tagIds: [foreign.id] }));
    await assert.rejects(create("Foreign type", { issueTypeId: otherSettings.issueTypes![0]!.id }));
    await assert.rejects(create("Duplicate tag", { tagIds: [tag.id, tag.id] }));
    let tagged = await create("Tagged", { tagIds: [tag.id, second.id], issueTypeId: typeId });
    const another = await create("Shared tag", { tagIds: [tag.id] });
    assert.deepEqual(tagged.tagIds, [tag.id, second.id].sort());
    assert.equal(tagged.issueTypeId, typeId);
    assert.deepEqual((await service.list(owner.id, p.id)).find(row => row.id === another.id)!.tagIds, [tag.id]);
    tagged = await update(tagged, { tagIds: [], issueTypeId: null }, member);
    assert.deepEqual(tagged.tagIds, []);
    const history = await service.history(owner.id, p.id, tagged.id, 0);
    assert.ok(history.some(entry => entry.changes.tagIds && entry.changes.issueTypeId));
    await service.deleteOption(owner.id, { projectId: p.id, kind: "tag", id: tag.id });
    assert.deepEqual((await service.list(owner.id, p.id)).find(row => row.id === another.id)!.tagIds, [tag.id]);
    await assert.rejects(create("Deleted tag", { tagIds: [tag.id] }));
  });
  await t.test("chat creation uses the destination project's current default issue type", async () => {
    const [story, epic] = settings.issueTypes!;
    assert.ok(story && epic);
    const otherType = otherSettings.issueTypes![0]!;
    const saveType = (
      type: { id: string; projectId: string; name: string },
      isDefault?: boolean,
      actor = owner,
    ) => call("issues.saveOption", actor, {
      kind: "type", id: type.id, projectId: type.projectId, name: type.name, isDefault,
    }, true);
    const createFromChat = async (projectId = p.id, actor = member) =>
      data<IssueSummary>(await call("issues.create", actor, {
        projectId, title: "From chat", useDefaultIssueType: true,
      }, true));
    const readSettings = async () =>
      data<IssueSettings>(await call("issues.settings", member, { projectId: p.id }));

    assert.equal((await createFromChat()).issueTypeId, null);
    assert.equal((await saveType(story, true, member)).status, 404);
    await data(await saveType(story, true));
    await data(await saveType(story));
    const original = await createFromChat();
    assert.equal(original.issueTypeId, story.id);
    assert.equal((await create("Regular creation")).issueTypeId, null);
    assert.equal((await create("Explicit type", { useDefaultIssueType: true, issueTypeId: epic.id })).issueTypeId, epic.id);
    assert.equal((await create("Explicit untyped", { useDefaultIssueType: true, issueTypeId: null })).issueTypeId, null);

    await data(await saveType(otherType, true));
    await data(await saveType(epic, true));
    assert.deepEqual((await readSettings()).issueTypes!.filter((type) => type.isDefault).map((type) => type.id), [epic.id]);
    assert.equal((await createFromChat()).issueTypeId, epic.id);
    assert.equal((await createFromChat(q.id, owner)).issueTypeId, otherType.id);

    await data(await saveType(epic, false));
    assert.equal((await createFromChat()).issueTypeId, null);
    await data(await saveType(story, true));
    await data(await call("issues.deleteOption", owner, { projectId: p.id, kind: "type", id: story.id }, true));
    const deletedType = (await readSettings()).issueTypes!.find((type) => type.id === story.id)!;
    assert.ok(deletedType.deletedAt);
    assert.equal(deletedType.isDefault, false);
    assert.equal((await createFromChat()).issueTypeId, null);
    const issues = await data<IssueSummary[]>(await call("issues.list", member, { projectId: p.id }));
    assert.equal(issues.find((row) => row.id === original.id)!.issueTypeId, story.id);
  });
  await t.test("per-user snooze: until it changes, timed, validation and access", async () => {
    const row = await create("Waiting for review");
    const listed = async (actor = owner) =>
      (await data<IssueSummary[]>(await call("issues.list", actor, { projectId: p.id }))).find((i) => i.id === row.id)!;
    const snooze = (until: string | null, actor = owner) =>
      call("issues.snooze", actor, { projectId: p.id, id: row.id, until }, true);
    assert.equal((await listed()).snooze, null);
    assert.equal((await snooze(null, outsider)).status, 404);
    assert.equal((await snooze(new Date(Date.now() - 60_000).toISOString())).status, 400);
    assert.equal((await snooze(new Date(Date.now() + 400 * 86_400_000).toISOString())).status, 400);

    const untilChange = await data<{ until: string | null; snoozedAt: string }>(await snooze(null));
    assert.equal(untilChange.until, null);
    let mine = await listed();
    assert.deepEqual(mine.snooze, untilChange);
    assert.equal(issueSnoozed(mine), true);
    assert.equal((await listed(member)).snooze, null, "snoozes are personal");
    const changed = await update(mine, { title: "Waiting for review (answered)" }, member);
    mine = await listed();
    assert.equal(issueSnoozed(mine), false, "a change wakes an until-change snooze");

    const until = new Date(Date.now() + 3_600_000).toISOString();
    const timed = await data<{ until: string | null; snoozedAt: string }>(await snooze(until));
    assert.equal(timed.until, until);
    await update(changed, { title: "Still moving" }, member);
    mine = await listed();
    assert.equal(issueSnoozed(mine), true, "activity does not wake a timed snooze");
    assert.equal(issueSnoozed(mine, Date.parse(until) + 1), false);

    await data(await call("issues.unsnooze", owner, { projectId: q.id, id: row.id }, true));
    assert.deepEqual((await listed()).snooze, timed, "unsnooze is scoped to the given project");
    await data(await call("issues.unsnooze", owner, { projectId: p.id, id: row.id }, true));
    assert.equal((await listed()).snooze, null);

    // A mention ends the snooze for good, even if the mention is removed later.
    await data(await snooze(until));
    const scope = { projectId: p.id, issueId: row.id };
    const created = await data<{ id: string }>(await call("comments.create", member, {
      ...scope, parentId: null, files: [],
      body: [{ type: "mention", userId: owner.id, label: "owner" }, { type: "text", text: " can you check?" }],
    }, true));
    assert.equal((await listed()).snooze, null);
    const page = await data<{ comments: { id: string; updatedAt: string }[] }>(
      await call("comments.list", member, { ...scope, parentId: null }));
    const comment = page.comments.find((c) => c.id === created.id)!;
    await data(await call("comments.update", member, {
      ...scope, id: comment.id, expectedUpdatedAt: comment.updatedAt, files: [],
      body: [{ type: "text", text: "never mind" }],
    }, true));
    assert.equal((await listed()).snooze, null);
  });


  await t.test(
    "archive retains readable issues and history but blocks writes",
    async () => {
      await data(await call("projects.archive", owner, { id: p.id }, true));
      assert.equal(
        (await call("issues.list", member, { projectId: p.id })).status,
        200,
      );
      assert.equal(
        (
          await call("issues.history", member, {
            projectId: p.id,
            id: first.id,
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await call(
            "issues.create",
            owner,
            { projectId: p.id, title: "No" },
            true,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await call(
            "issues.setDeleted",
            owner,
            {
              projectId: p.id,
              id: first.id,
              expectedUpdatedAt: first.updatedAt,
              deleted: true,
            },
            true,
          )
        ).status,
        400,
      );
    },
  );

});
