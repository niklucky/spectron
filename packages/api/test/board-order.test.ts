import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createDatabase, migrateDatabase } from "@spectron/db";
import { createAuth } from "@spectron/backend";
import {
  boardRankBetween,
  compareBoardRank,
  type IssueHistoryEntry,
  type IssueSettings,
  type IssueSummary,
  type ProjectSummary,
} from "@spectron/shared";
import { createAPI } from "../src/index";

test("A rank between two others, and none when they are too close", () => {
  assert.equal(boardRankBetween(null, null), 0);
  assert.equal(boardRankBetween(null, 0), -1024);
  assert.equal(boardRankBetween(2048, undefined), 3072);
  assert.equal(boardRankBetween(1024, 2048), 1536);
  assert.equal(boardRankBetween(5, 5), null);
  assert.equal(boardRankBetween(1, 1 + Number.EPSILON), null);
  // Equal ranks: the newer issue first.
  assert.deepEqual(
    [{ boardRank: 1, number: 1 }, { boardRank: 0, number: 2 }, { boardRank: 1, number: 3 }].sort(compareBoardRank).map((i) => i.number),
    [2, 3, 1],
  );
});

test("Board order: reorder through the app, the REST API and MCP; nothing else changes", async (t) => {
  const connection = process.env.TEST_DATABASE_URL || "postgresql://spectron:spectron@127.0.0.1:5442/spectron";
  const name = `test_board_order_${randomUUID().replaceAll("-", "")}`;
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
    secret: "board-order-integration-test-secret-32-chars",
    sendResetEmail: async () => {},
    sendMagicLinkEmail: async () => {},
    sendVerificationEmail: async () => {},
  });
  const api = createAPI(auth, { db, appURL: origin });
  const signUp = await api.request(`${origin}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ name: "owner", email: "owner@example.test", password: "a long board order password" }),
  });
  assert.equal(signUp.status, 200);
  const cookie = signUp.headers.getSetCookie().map((s) => s.split(";")[0]).join("; ");
  await pool.query("UPDATE users SET email_verified = true");

  const trpc = async <T>(procedure: string, input: unknown, mutation = true): Promise<T> => {
    const r = await api.request(
      `${origin}/api/trpc/${procedure}${mutation ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
      {
        method: mutation ? "POST" : "GET",
        headers: { origin, cookie, "content-type": "application/json" },
        ...(mutation ? { body: JSON.stringify(input) } : {}),
      },
    );
    const text = await r.text();
    if (r.status !== 200) throw new Error(text);
    return (JSON.parse(text) as { result: { data: T } }).result.data;
  };
  const p = await trpc<ProjectSummary>("projects.create", { name: "Spectron", key: "SP" });
  const other = await trpc<ProjectSummary>("projects.create", { name: "Other", key: "OT" });
  const settings = await trpc<IssueSettings>("issues.settings", { projectId: p.id }, false);
  const state = (name: string) => settings.states.find((s) => s.name === name)!.id;
  const create = (title: string, projectId = p.id) => trpc<IssueSummary>("issues.create", { projectId, title });
  const list = () => trpc<IssueSummary[]>("issues.list", { projectId: p.id }, false);
  /** Titles of a column, top to bottom, as the board shows them. */
  const column = async (stateName: string) =>
    (await list()).filter((i) => i.stateId === state(stateName) && !i.deletedAt).sort(compareBoardRank).map((i) => i.title);
  const byTitle = async (title: string) => (await list()).find((i) => i.title === title)!;
  const reorder = async (title: string, place: { after?: string; before?: string; edge?: "top" | "bottom" }) => {
    const issue = await byTitle(title);
    const id = async (other?: string) => (other === undefined ? undefined : (await byTitle(other)).id);
    return trpc<IssueSummary>("issues.reorder", {
      projectId: p.id,
      id: issue.id,
      after: await id(place.after),
      before: await id(place.before),
      edge: place.edge,
    });
  };
  const move = async (title: string, stateName: string) => {
    const issue = await byTitle(title);
    return trpc<IssueSummary>("issues.update", { projectId: p.id, id: issue.id, expectedUpdatedAt: issue.updatedAt, stateId: state(stateName) });
  };

  // New issues go on top.
  for (const title of ["A", "B", "C", "D"]) await create(title);
  assert.deepEqual(await column("Todo"), ["D", "C", "B", "A"]);

  // A reorder changes the place and nothing else: no new time of change, no history.
  const before = await byTitle("B");
  const moved = await reorder("B", { edge: "top" });
  assert.equal(moved.updatedAt, before.updatedAt);
  assert.deepEqual(moved.tagIds, []);
  assert.deepEqual(await column("Todo"), ["B", "D", "C", "A"]);
  assert.equal((await byTitle("B")).updatedAt, before.updatedAt);
  const history = await trpc<IssueHistoryEntry[]>("issues.history", { projectId: p.id, id: before.id }, false);
  assert.deepEqual(history.map((entry) => entry.action), ["created"]);
  assert.equal("boardRank" in history[0]!.changes, false);
  const jobs = await pool.query("SELECT 1 FROM webhook_events");
  assert.equal(jobs.rowCount, 0);

  // Between two cards, below one, above one, at the bottom.
  await reorder("A", { after: "B", before: "D" });
  assert.deepEqual(await column("Todo"), ["B", "A", "D", "C"]);
  await reorder("B", { after: "C" });
  assert.deepEqual(await column("Todo"), ["A", "D", "C", "B"]);
  await reorder("B", { before: "D" });
  assert.deepEqual(await column("Todo"), ["A", "B", "D", "C"]);
  await reorder("A", { edge: "bottom" });
  assert.deepEqual(await column("Todo"), ["B", "D", "C", "A"]);
  // Two cards seen in an order that has changed since: right below the first.
  await reorder("B", { after: "C", before: "D" });
  assert.deepEqual(await column("Todo"), ["D", "C", "B", "A"]);
  // Already there: nothing is written.
  const still = await byTitle("C");
  assert.equal((await reorder("C", { after: "D" })).boardRank, still.boardRank);

  // A card that changes state without a place goes on top of its new column.
  await move("A", "In progress");
  await move("C", "In progress");
  assert.deepEqual(await column("In progress"), ["C", "A"]);
  assert.deepEqual(await column("Todo"), ["D", "B"]);
  // The board's drop into another column: the move, then the place.
  await move("D", "In progress");
  await reorder("D", { after: "C", before: "A" });
  assert.deepEqual(await column("In progress"), ["C", "D", "A"]);

  // Refused: another state, the issue itself, a done column, nowhere, another project.
  await assert.rejects(reorder("B", { before: "C" }), /different states/);
  await assert.rejects(reorder("B", { after: "B" }), /another issue/);
  await move("C", "Done");
  await assert.rejects(reorder("C", { edge: "top" }), /latest issues first/);
  await assert.rejects(reorder("B", {}), /Say where/);
  const outside = await create("Elsewhere", other.id);
  await assert.rejects(
    trpc("issues.reorder", { projectId: p.id, id: (await byTitle("B")).id, after: outside.id }),
    /isn't in this project/,
  );

  // Moving cards into the same gap again and again runs out of room; the column is spaced out and keeps its order.
  for (const title of ["E", "F", "G"]) await create(title);
  await reorder("E", { edge: "top" });
  await reorder("F", { after: "E" });
  await reorder("G", { after: "F" });
  let expected = await column("Todo");
  assert.deepEqual(expected.slice(0, 3), ["E", "F", "G"]);
  for (let round = 0; round < 70; round++) {
    // The third card goes right below the first: the gap under the first card halves every time.
    const third = expected[2]!;
    await reorder(third, { after: "E" });
    expected = [expected[0]!, third, expected[1]!, ...expected.slice(3)];
    assert.deepEqual(await column("Todo"), expected, `round ${round}`);
  }
  const ranks = (await list()).filter((i) => i.stateId === state("Todo")).map((i) => i.boardRank);
  assert.equal(new Set(ranks).size, ranks.length);

  // --- REST and MCP, with a personal token -----------------------------------
  const { token } = await trpc<{ token: string }>("apiTokens.create", { name: "Agent", expiresInDays: 30 });
  const rest = (method: string, path: string, body?: unknown) =>
    api.request(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const keyOf = async (title: string) => (await byTitle(title)).key;
  const restMoved = await rest("POST", `/issues/${await keyOf("B")}/reorder`, { above: await keyOf("E") });
  assert.equal(restMoved.status, 200, await restMoved.clone().text());
  const restIssue = (await restMoved.json()) as { key: string; boardRank: number; status: { name: string } };
  assert.equal(restIssue.status.name, "Todo");
  assert.equal(typeof restIssue.boardRank, "number");
  expected = ["B", ...expected.filter((title) => title !== "B")];
  assert.deepEqual(await column("Todo"), expected);
  // Search in board order.
  const searched = await rest("GET", `/issues?project=SP&status=Todo&sort=rank`);
  assert.equal(searched.status, 200);
  const page = (await searched.json()) as { issues: { title: string }[] };
  assert.deepEqual(page.issues.map((issue) => issue.title), expected);
  // One place at a time, and a neighbour from the same project.
  assert.equal((await rest("POST", `/issues/${await keyOf("B")}/reorder`, {})).status, 400);
  assert.equal((await rest("POST", `/issues/${await keyOf("B")}/reorder`, { to: "top", above: await keyOf("E") })).status, 400);
  const foreign = await rest("POST", `/issues/${await keyOf("B")}/reorder`, { below: outside.key });
  assert.equal(foreign.status, 422, await foreign.clone().text());
  assert.match(await foreign.text(), /OT-1 isn't an issue in SP/);
  const done = await rest("POST", `/issues/${await keyOf("C")}/reorder`, { to: "bottom" });
  assert.equal(done.status, 422);

  const mcp = async (method: string, params?: unknown) => {
    const r = await api.request(`${origin}/api/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
    const text = await r.text();
    assert.equal(r.status, 200, text);
    const json = text.startsWith("{") ? text : /^data: (.*)$/m.exec(text)![1]!;
    return (JSON.parse(json) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } }).result;
  };
  const viaTool = await mcp("tools/call", { name: "reorder_issue", arguments: { issue: await keyOf("B"), to: "bottom" } });
  assert.equal(viaTool.isError, undefined, viaTool.content[0]?.text);
  assert.equal(viaTool.structuredContent.key, await keyOf("B"));
  expected = [...expected.filter((title) => title !== "B"), "B"];
  assert.deepEqual(await column("Todo"), expected);
  const twoPlaces = await mcp("tools/call", { name: "reorder_issue", arguments: { issue: await keyOf("B"), to: "top", below: await keyOf("E") } });
  assert.equal(twoPlaces.isError, true);
  assert.match(twoPlaces.content[0]!.text, /one of above, below or to/);
});
