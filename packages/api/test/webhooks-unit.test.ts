import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  buildWebhookEnvelope, extractWebhookMentions, matchesWebhook, serializeWebhook, webhookExcerpt,
  webhookPeople, webhookPriority, webhookRelevance, type WebhookDraft,
} from "../../backend/src/webhooks/envelope";
import { retryDelay, webhookRetryDelays } from "../../backend/src/webhooks/config";
import { signWebhook, verifySpectronSignature } from "../../backend/src/webhooks/signature";
import { isPublicWebhookIp, resolveWebhookTarget, validateWebhookHeader } from "../../backend/src/webhooks/network";

const jsonSchema = JSON.parse(readFileSync(new URL("../../../schemas/webhook-envelope-1.0.json", import.meta.url), "utf8"));
const validate = addFormats(new Ajv2020()).compile(jsonSchema);

test("Stripe-style signature and overlap match the computed spec vectors", () => {
  const secret = "whsec_test_5f3a9c2e7b1d4f8a";
  const current = "whsec_test_NEW_9e8d7c6b5a4f3e2d";
  const t = 1764835200;
  const raw = Buffer.from('{"id":"evt_01JEXAMPLE0000000000000000","type":"ping","spec_version":"1.0","created_at":"2025-12-04T08:00:00Z","source":"spectron","data":{"message":"hello"}}');
  assert.equal(raw.length, 157);
  const oldDigest = "bd269f3c26056eb0dad978ef2a4f34237177b64731c41d9cfb7d52dea23d5382";
  const currentDigest = "ab71cbabaef1080f0f3799fdf52ccaabd5914b7a1cb4e45dede22fe711687fb1";
  const oldHeader = "t=1764835200,v1=" + oldDigest;
  const newHeader = "t=1764835200,v1=" + currentDigest;
  assert.equal(signWebhook(raw, secret, t * 1000), oldHeader);
  const rotated = signWebhook(raw, current, t * 1000, { secret, expiresAt: new Date(t * 1000 + 1) });
  assert.equal(rotated, newHeader + ",v1=" + oldDigest);
  assert.equal(signWebhook(raw, current, t * 1000, { secret, expiresAt: new Date(t * 1000) }), newHeader);
  assert.ok(verifySpectronSignature(raw, rotated, current, 300, t));
  assert.ok(verifySpectronSignature(raw, rotated, secret, 300, t));
  assert.ok(verifySpectronSignature(raw, oldHeader, secret, 300, t + 300));
  assert.ok(!verifySpectronSignature(raw, oldHeader, current, 300, t));
  assert.ok(!verifySpectronSignature(Buffer.concat([raw, Buffer.from("\n")]), oldHeader, secret, 300, t));
  for (const header of ["", "t=1764835200", "v1=" + oldDigest, oldHeader + ",t=1764835200", "t=1764835200,v1=abcd"])
    assert.ok(!verifySpectronSignature(raw, header, secret, 300, t));
  assert.ok(!verifySpectronSignature(raw, oldHeader, secret, 300, t + 301));
  assert.ok(!verifySpectronSignature(raw, oldHeader, secret, 300, t - 301));
});

test("plain and typed mentions ignore code, emails, ambiguity and unknown names", () => {
  const people = webhookPeople([
    { id: "n1", name: "Nik" }, { id: "o2", name: "Owen" }, { id: "e3", name: "Ellie" },
    { id: "f4", name: "Chris" }, { id: "f5", name: "chris" },
  ]);
  const text = [
    "Hello @nik. Ask <@o2> or @unknown.",
    "", "Email a@ellie.com. Inline " + String.fromCharCode(96) + "@ellie" + String.fromCharCode(96),
    "", "~~~md", "@ellie", "~~~",
    "", "    @ellie", "",
    "> ~~~", "> @ellie", "> ~~~", "",
    "Try \\@ellie or @chris. Repeat @Nik.",
  ].join("\n");
  const results = extractWebhookMentions(text, people);
  assert.deepEqual([...results.values()].map(({ person }) => person), [
    { type: "user", id: "n1", handle: "Nik" }, { type: "user", id: "o2", handle: "Owen" },
  ]);
  const later = extractWebhookMentions(text + " @ELLIE", people);
  assert.deepEqual([...later.keys()].filter(id => !results.has(id)), ["e3"]);
  const long = "x".repeat(220) + " @nik " + "y".repeat(220);
  const excerpt = webhookExcerpt(long, extractWebhookMentions(long, people).get("n1")!);
  assert.equal(excerpt.length, 280);
  assert.match(excerpt, /^….* @nik .*…$/);
});

const mentioned = { type: "user" as const, id: "nik", handle: "Nik" };
const priority = { priority: "low", priority_rank: 1 };
const draft: WebhookDraft = {
  type: "issue.created", actor: { type: "user", id: "reporter" }, subject: { type: "issue", id: "issue1" },
  context: { project: { id: "project1", key: "P", name: "Project" } }, mentions: [mentioned],
  relevance: webhookRelevance([mentioned], priority, mentioned, { id: "reporter", handle: null }),
  data: { issue: { id: "issue1", description: "" } }, links: { html: "https://spectron.dev" },
};

test("relevance, priority mapping and endpoint filters carry routing information", () => {
  assert.deepEqual(draft.relevance, {
    user_ids: ["nik", "reporter"], reasons: { nik: ["mentioned", "assigned"], reporter: ["reporter"] },
    ...priority,
  });
  assert.deepEqual(webhookPriority({ name: "Normal", icon: null }), { priority: "medium", priority_rank: 2 });
  assert.deepEqual(webhookPriority({ name: "Blocker", icon: "bars-4" }), { priority: "urgent", priority_rank: 4 });
  assert.deepEqual(webhookPriority({ name: "constructor", icon: null }), { priority: "constructor", priority_rank: 0 });
  const endpoint = {
    eventTypes: ["issue.*"], filterProjectIds: ["project1"], filterMinPriorityRank: 3, filterUserId: "nik",
    filterMode: "any" as const,
  };
  assert.ok(matchesWebhook(endpoint, draft));
  assert.ok(!matchesWebhook({ ...endpoint, filterMode: "all" }, draft));
  assert.ok(!matchesWebhook({ ...endpoint, filterProjectIds: ["project2"] }, draft));
  assert.ok(!matchesWebhook({ ...endpoint, eventTypes: ["comment.*"] }, draft));
  assert.ok(matchesWebhook({ ...endpoint, eventTypes: ["*"], filterMinPriorityRank: null, filterMode: "all" }, draft));
  assert.ok(matchesWebhook({ ...endpoint, eventTypes: ["*"], filterMinPriorityRank: null, filterUserId: null }, draft));
  assert.ok(!matchesWebhook({ ...endpoint, filterUserId: null }, draft));
  assert.ok(matchesWebhook({ ...endpoint, eventTypes: ["ping"], filterProjectIds: null, filterUserId: null }, {
    ...draft, type: "ping", relevance: webhookRelevance([], null),
  }));
});

test("long fields and oversized snapshots produce schema-valid bodies under 256 KiB", () => {
  const envelope = buildWebhookEnvelope(draft, "https://spectron.dev", new Date(), "req_example", 1);
  envelope.data = { issue: { id: "issue1", description: "🚀".repeat(100000) } };
  const payload = serializeWebhook(envelope);
  assert.ok(Buffer.byteLength(payload) <= 256 * 1024);
  const truncated = JSON.parse(payload) as { data: { issue: { truncated: boolean; description: string } } };
  assert.ok(validate(truncated), JSON.stringify(validate.errors));
  assert.equal(truncated.data.issue.truncated, true);
  assert.equal(Buffer.byteLength(truncated.data.issue.description), 8192);
  assert.equal((envelope.data.issue as { description: string }).description.length, 200000);
  envelope.data = { issue: { id: "issue1", labels: ["x".repeat(300000)] } };
  const fallback = serializeWebhook(envelope);
  assert.ok(Buffer.byteLength(fallback) <= 256 * 1024);
  assert.deepEqual(JSON.parse(fallback).data, { issue: { id: "issue1" }, truncated: true });
  assert.ok(validate(JSON.parse(fallback)), JSON.stringify(validate.errors));
});

test("retry schedule has eleven jittered delays and bounds Retry-After", () => {
  assert.deepEqual(webhookRetryDelays, [10, 30, 120, 300, 900, 1800, 3600, 7200, 14400, 21600, 36000].map(s => s * 1000));
  for (const [index, time] of webhookRetryDelays.entries()) {
    assert.equal(retryDelay(index + 1, undefined, 0, 0), time * 0.8);
    assert.equal(retryDelay(index + 1, undefined, 0, 1), time * 1.2);
  }
  assert.equal(retryDelay(12), null);
  assert.equal(retryDelay(1, "60", 0, 0.5), 60000);
  assert.equal(retryDelay(1, "Thu, 01 Jan 1970 00:01:00 GMT", 0, 0.5), 60000);
  assert.equal(retryDelay(1, "3601", 0, 0.5), 10000);
});

test("SSRF protection rejects reserved ranges and any unsafe DNS answer", async () => {
  for (const ip of [
    "127.1.2.3", "10.1.2.3", "172.16.0.0", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.13.4.5", "224.1.2.3", "240.1.2.3", "::", "::1", "fc00::1",
    "fdab::1", "fe80::1", "::ffff:192.168.1.1", "64:ff9b::a9fe:a9fe",
  ]) assert.equal(isPublicWebhookIp(ip), false, ip);
  for (const ip of ["8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"])
    assert.equal(isPublicWebhookIp(ip), true, ip);

  const locked = { allowPrivate: false, allowHttpLocalhost: false };
  const loopback = { ...locked, allowHttpLocalhost: true };
  for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
    await assert.rejects(resolveWebhookTarget("http://" + host, false, locked), /invalid_url/);
    await resolveWebhookTarget("http://" + host + ":3000/test", false, loopback);
  }
  await assert.rejects(resolveWebhookTarget("http://127.0.0.2", false, loopback), /invalid_url/);
  await assert.rejects(resolveWebhookTarget("http://10.0.0.1", true, { ...locked, allowPrivate: true }), /invalid_url/);
  await assert.rejects(resolveWebhookTarget("https://127.0.0.1", true, locked), /ssrf_blocked/);
  await assert.rejects(resolveWebhookTarget("https://one.example", false, locked, undefined, async () => [
    { address: "8.8.8.8", family: 4 }, { address: "fd00::1", family: 6 },
  ]), /ssrf_blocked/);
  const target = await resolveWebhookTarget("https://one.example:1234/path", false, locked, undefined, async () => [
    { address: "8.8.8.8", family: 4 },
  ]);
  assert.equal(target.hostname, "one.example");
  assert.deepEqual(target.pinned, { address: "8.8.8.8", family: 4 });
  assert.equal((await resolveWebhookTarget("https://10.0.0.1", true, { ...locked, allowPrivate: true })).pinned.address, "10.0.0.1");
  for (const header of ["Host", "Content-Length", "Spectron-Signature", "TE", "Connection"])
    assert.throws(() => validateWebhookHeader(header, "abc"), /reserved/);
  assert.throws(() => validateWebhookHeader("X-Example", "value\r\nHost: test"), /valid HTTP/);
  validateWebhookHeader("Authorization", "Bearer abc");
});
