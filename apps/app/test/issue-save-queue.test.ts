import assert from "node:assert/strict";
import { test } from "node:test";
import { createIssueSaveQueue } from "../src/lib/issue-save-queue";

/** A fake server: one issue, rejects a stale revision, answers when told. */
function server() {
  let revision = 1;
  const sent: string[] = [];
  const waiting: (() => void)[] = [];
  const send = (expected: string) =>
    new Promise<{ updatedAt: string }>((resolve, reject) => {
      sent.push(expected);
      waiting.push(() => {
        if (expected !== `v${revision}`) return reject(new Error(`conflict: ${expected} is not v${revision}`));
        revision += 1;
        resolve({ updatedAt: `v${revision}` });
      });
    });
  const answer = async () => {
    while (!waiting.length) await new Promise((r) => setTimeout(r, 0));
    waiting.shift()!();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { send, sent, answer };
}

test("saves made from the same copy follow each other", async () => {
  const { send, sent, answer } = server();
  const save = createIssueSaveQueue();
  const row = { id: "a", updatedAt: "v1" };
  const first = save(row, send);
  const second = save(row, send);
  await answer();
  await answer();
  assert.deepEqual(await Promise.all([first, second]), [{ updatedAt: "v2" }, { updatedAt: "v3" }]);
  assert.deepEqual(sent, ["v1", "v2"]);
});

test("a third save from a copy the queue produced follows the one still running", async () => {
  const { send, sent, answer } = server();
  const save = createIssueSaveQueue();
  const first = save({ id: "a", updatedAt: "v1" }, send);
  const second = save({ id: "a", updatedAt: "v1" }, send);
  await answer();
  // The first save's result reached the screen; the third pick is made from it.
  const third = save({ id: "a", updatedAt: "v2" }, send);
  await answer();
  await answer();
  assert.deepEqual(await Promise.all([first, second, third]), [{ updatedAt: "v2" }, { updatedAt: "v3" }, { updatedAt: "v4" }]);
  assert.deepEqual(sent, ["v1", "v2", "v3"]);
});

test("a copy from outside the queue keeps its revision and conflicts", async () => {
  const { send, sent, answer } = server();
  const save = createIssueSaveQueue();
  const first = save({ id: "a", updatedAt: "v1" }, send);
  const stale = assert.rejects(save({ id: "a", updatedAt: "v0" }, send), /conflict/);
  await answer();
  await answer();
  assert.deepEqual(await first, { updatedAt: "v2" });
  await stale;
  assert.deepEqual(sent, ["v1", "v0"]);
});

test("after a failed save the next one keeps its own revision", async () => {
  const save = createIssueSaveQueue();
  const sent: string[] = [];
  const first = save({ id: "a", updatedAt: "v1" }, async (expected) => {
    sent.push(expected);
    throw new Error("offline");
  });
  const second = save({ id: "a", updatedAt: "v1" }, async (expected) => {
    sent.push(expected);
    return { updatedAt: "v2" };
  });
  await Promise.all([assert.rejects(first, /offline/), second.then((saved) => assert.deepEqual(saved, { updatedAt: "v2" }))]);
  assert.deepEqual(sent, ["v1", "v1"]);
});

test("issues do not wait for each other", async () => {
  const save = createIssueSaveQueue();
  let release!: () => void;
  const slow = save({ id: "a", updatedAt: "v1" }, () => new Promise<{ updatedAt: string }>((resolve) => { release = () => resolve({ updatedAt: "v2" }); }));
  assert.deepEqual(await save({ id: "b", updatedAt: "v1" }, async () => ({ updatedAt: "v2" })), { updatedAt: "v2" });
  release();
  await slow;
});

test("a failed save in the middle passes on the revision before it", async () => {
  const save = createIssueSaveQueue();
  const sent: string[] = [];
  const ok = (next: string) => async (expected: string) => { sent.push(expected); return { updatedAt: next }; };
  const first = save({ id: "a", updatedAt: "v1" }, ok("v2"));
  const failing = assert.rejects(save({ id: "a", updatedAt: "v1" }, async (expected) => { sent.push(expected); throw new Error("invalid"); }), /invalid/);
  const third = save({ id: "a", updatedAt: "v1" }, ok("v3"));
  await Promise.all([first, failing, third]);
  assert.deepEqual(sent, ["v1", "v2", "v2"]);
});

test("a stale copy stays stale for every save made from it", async () => {
  const { send, sent, answer } = server();
  const save = createIssueSaveQueue();
  const first = save({ id: "a", updatedAt: "v1" }, send);
  const stale = assert.rejects(save({ id: "a", updatedAt: "v0" }, send), /conflict/);
  const staleAgain = assert.rejects(save({ id: "a", updatedAt: "v0" }, send), /conflict/);
  await answer();
  await answer();
  await answer();
  await Promise.all([first, stale, staleAgain]);
  assert.deepEqual(sent, ["v1", "v0", "v0"]);
});
