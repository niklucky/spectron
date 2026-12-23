import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { createDatabase, migrateDatabase, schema } from "@spectron/db";
import { createAuth } from "@spectron/backend";
import { applicationIdPattern, createId, type ProjectSummary } from "@spectron/shared";
import { createAPI } from "../src/index";
import { run } from "../../../apps/cli/src/cli";

type Issue = {
  id: string;
  key: string;
  title: string;
  description?: string;
  status: { name: string };
  priority: { name: string } | null;
  assignee: { id: string; email: string | null } | null;
  tags?: string[];
  dueAt: string | null;
  estimateSeconds: number | null;
  resolvedAt: string | null;
  updatedAt: string;
};
type StoredFile = { id: string; filename: string; url: string };

test("CLI: login, issues, comments, files and raw API calls", async (t) => {
  const connection = process.env.TEST_DATABASE_URL || "postgresql://spectron:spectron@127.0.0.1:5442/spectron";
  const name = `test_cli_${randomUUID().replaceAll("-", "")}`;
  const admin = createDatabase(connection);
  await admin.pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(connection);
  url.pathname = `/${name}`;
  const { db, pool } = createDatabase(url.toString());
  const root = await mkdtemp(join(tmpdir(), "spectron-cli-test-"));
  const files = join(root, "files");
  const home = join(root, "config");
  const work = join(root, "work");
  t.after(async () => {
    await pool.end();
    await admin.pool.query(`DROP DATABASE "${name}"`);
    await admin.pool.end();
    await rm(root, { recursive: true, force: true });
  });
  await migrateDatabase(db);
  const origin = "http://localhost:5173";
  const auth = createAuth(db, {
    appURL: origin,
    secret: "cli-integration-test-secret-with-32-characters",
    sendResetEmail: async () => {},
    sendMagicLinkEmail: async () => {},
    sendVerificationEmail: async () => {},
  });
  const api = createAPI(auth, { db, appURL: origin, fileStorage: { root: files, maxBytes: 4096 } });
  await mkdir(work, { recursive: true });

  const register = async (email: string) => {
    const r = await api.request(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name: email.split("@")[0], email, password: "a long cli test password" }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { user: { id: string } };
    return { id: body.user.id, email, cookie: r.headers.getSetCookie().map((s) => s.split(";")[0]).join("; ") };
  };
  const trpc = async <T>(procedure: string, actor: { cookie: string }, input: unknown) => {
    const r = await api.request(`${origin}/api/trpc/${procedure}`, {
      method: "POST",
      headers: { origin, cookie: actor.cookie, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    assert.equal(r.status, 200, await r.clone().text());
    return ((await r.json()) as { result: { data: T } }).result.data;
  };
  const owner = await register("owner@example.test");
  const member = await register("member@example.test");
  await pool.query("UPDATE users SET email_verified = true");
  const { token } = await trpc<{ token: string }>("apiTokens.create", owner, { name: "Terminal", expiresInDays: 30 });
  const p = await trpc<ProjectSummary>("projects.create", owner, { name: "Spectron", key: "SP" });
  await pool.query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'member')", [p.id, member.id]);
  await db.insert(schema.tag).values([
    { projectId: p.id, name: "backend", position: 0 },
    { projectId: p.id, name: "agents", position: 1 },
  ]);

  type Fetch = (target: string, init: RequestInit) => Promise<Response>;
  const viaAPI: Fetch = async (target, init) => api.request(target, init);
  const cli = async (
    args: string[],
    options: { stdin?: string | NodeJS.ReadableStream; env?: Record<string, string>; fetch?: Fetch } = {},
  ) => {
    const sink = () => {
      const chunks: Buffer[] = [];
      const stream = new Writable({
        write(chunk, _encoding, done) {
          chunks.push(Buffer.from(chunk));
          done();
        },
      });
      return { stream, bytes: () => Buffer.concat(chunks) };
    };
    const stdout = sink();
    const stderr = sink();
    const code = await run(args, {
      env: { SPECTRON_CONFIG_DIR: home, ...options.env },
      cwd: work,
      stdin:
        typeof options.stdin === "object"
          ? options.stdin
          : Readable.from(options.stdin === undefined ? [] : [options.stdin]),
      stdout: stdout.stream,
      stderr: stderr.stream,
      fetch: options.fetch ?? viaAPI,
    });
    return {
      code,
      out: stdout.bytes().toString("utf8"),
      err: stderr.bytes().toString("utf8"),
      bytes: stdout.bytes(),
    };
  };
  const ok = async (args: string[], options?: Parameters<typeof cli>[1]) => {
    const result = await cli(args, options);
    assert.equal(result.code, 0, `${args.join(" ")}\n${result.err}`);
    return result.out;
  };
  const json = async <T>(args: string[], options?: Parameters<typeof cli>[1]) =>
    JSON.parse(await ok([...args, "--json"], options)) as T;

  // Help and usage errors.
  assert.match(await ok(["--help"]), /issue list\s+Search issues/);
  assert.match(await ok(["issue", "edit", "--help"]), /--clear <value>/);
  assert.equal((await cli([])).code, 2);
  assert.equal((await cli(["issue"])).code, 2);
  assert.match((await cli(["nope"])).err, /Unknown command "nope"/);
  assert.equal((await cli(["issue", "list", "--bogus"])).code, 2);
  // Names inherited from Object.prototype are not commands.
  const proto = await cli(["constructor", "--json"]);
  assert.equal(proto.code, 2);
  assert.match(JSON.parse(proto.err).error.message, /Unknown command/);

  // Not signed in: exit 4 and a pointer to the token page.
  const signedOut = await cli(["issue", "list"]);
  assert.equal(signedOut.code, 4);
  assert.match(signedOut.err, /spectron auth login.*API tokens/);

  // Login validates the token against /me before saving it, owner-only.
  assert.equal((await cli(["auth", "login", "--url", origin, "--with-token"], { stdin: "nope" })).code, 2);
  assert.equal((await cli(["auth", "login", "--url", "http://example.test", "--with-token"], { stdin: token })).code, 2);
  const rejected = await cli(["auth", "login", "--url", origin, "--with-token"], { stdin: `${token}x\n` });
  assert.equal(rejected.code, 4);
  await assert.rejects(stat(join(home, "config.json")));
  assert.equal((await cli(["auth", "login", "--url", origin])).code, 2, "no terminal and no --with-token");
  assert.match(await ok(["auth", "login", "--url", `${origin}/`, "--with-token"], { stdin: `${token}\n` }), /as owner <owner@example\.test> with token "Terminal"/);
  const config = join(home, "config.json");
  const privateMode = async () => {
    // POSIX modes only; Windows relies on the profile directory's ACL.
    if (process.platform !== "win32") assert.equal((await stat(config)).mode & 0o777, 0o600);
  };
  await privateMode();
  assert.deepEqual(await readdir(home), ["config.json"], "no temporary files left behind");
  // Logging in again replaces the file and keeps it private.
  await ok(["auth", "login", "--url", ` ${origin} `, "--with-token"], { stdin: token });
  await privateMode();
  // A corrupt config never blocks signing in again, which replaces it.
  await writeFile(config, "{ broken");
  await ok(["auth", "login", "--url", origin, "--with-token"], { stdin: token });
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), { url: origin, token });
  // Ctrl-D at an interactive prompt cancels instead of exiting silently.
  const terminal = Object.assign(Readable.from([]), { isTTY: true });
  const cancelled = await cli(["auth", "login"], { stdin: terminal, env: { SPECTRON_CONFIG_DIR: join(root, "empty") } });
  assert.equal(cancelled.code, 2);
  assert.match(cancelled.err, /Cancelled/);
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), { url: origin, token });
  const me = await json<{ url: string; user: { email: string }; projects: { key: string }[] }>(["whoami"]);
  assert.equal(me.url, origin);
  assert.equal(me.user.email, owner.email);
  assert.deepEqual(me.projects.map((x) => x.key), ["SP"]);

  // The saved token only goes to the server it was saved for.
  let sent = false;
  const elsewhere = await cli(["whoami"], {
    env: { SPECTRON_URL: "https://elsewhere.example" },
    fetch: async () => {
      sent = true;
      return new Response("{}");
    },
  });
  assert.equal(elsewhere.code, 4);
  assert.equal(sent, false);
  assert.match(elsewhere.err, /saved token belongs to http:\/\/localhost:5173/);
  assert.equal((await cli(["whoami"], { env: { SPECTRON_URL: `${origin}/` } })).code, 0, "same origin is fine");
  // Redirects are not followed: the token would skip the address check.
  const redirected = await cli(["whoami"], {
    fetch: async (_target, init) => {
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/api/v1/me" } });
    },
  });
  assert.equal(redirected.code, 1);
  assert.match(redirected.err, /redirected the request to https:\/\/elsewhere\.example/);

  // Projects.
  assert.match(await ok(["project", "list"]), /SP\s+owner\s+Spectron/);
  const projectText = await ok(["project", "view", "sp"]);
  assert.match(projectText, /Statuses: Todo \(opened, default\), In progress/);
  // Tags follow the project order.
  assert.match(projectText, /Tags: backend, agents/);
  assert.match(projectText, /member <member@example\.test>/);

  // Create, with a description from stdin and an attachment.
  await writeFile(join(work, "notes.txt"), "first notes");
  const first = await json<Issue>(
    [
      "issue", "create", "-p", "SP", "-t", "Ship the CLI", "--description-file", "-",
      "--priority", "high", "-a", member.email, "--due", "2026-12-10", "--estimate", "1h30m",
      "--tag", "backend", "--attach", "notes.txt",
    ],
    { stdin: "Agents want a **terminal**.\n" },
  );
  assert.equal(first.key, "SP-1");
  assert.equal(first.description, "Agents want a **terminal**.\n");
  assert.equal(first.priority?.name, "High");
  assert.equal(first.assignee?.id, member.id);
  assert.equal(first.dueAt, "2026-12-10T00:00:00.000Z");
  assert.equal(first.estimateSeconds, 5400);
  assert.deepEqual(first.tags, ["backend"]);
  assert.match(await ok(["issue", "create", "-p", "SP", "-t", "Write docs", "-a", "me"]), /^Created SP-2 {2}Write docs\nhttp:\/\/localhost:5173\/#project\//);
  await ok(["issue", "create", "-p", "SP", "-t", "Undated chore"]);
  assert.match((await cli(["issue", "create", "-p", "SP"])).err, /--title/);
  assert.match((await cli(["issue", "create", "-t", "x"])).err, /--project/);
  assert.equal((await cli(["issue", "create", "-p", "SP", "-t", "x", "--estimate", "soon"])).code, 2);
  assert.equal((await cli(["issue", "edit", "SP-1", "--estimate", "9".repeat(400)])).code, 2);
  assert.equal((await cli(["issue", "edit", "SP-1", "--estimate", "2147483648"])).code, 2);
  const badStatus = await cli(["issue", "create", "-p", "SP", "-t", "x", "-s", "Shipped", "--json"]);
  assert.equal(badStatus.code, 1);
  assert.deepEqual(JSON.parse(badStatus.err).error.status, 422);
  assert.match(JSON.parse(badStatus.err).error.message, /Unknown status "Shipped"/);

  // List: filters, sort, text table, and pagination across pages.
  const keys = async (...args: string[]) =>
    (await json<{ issues: Issue[] }>(["issue", "list", ...args])).issues.map((i) => i.key);
  assert.deepEqual(await keys("-p", "SP", "--sort", "key"), ["SP-1", "SP-2", "SP-3"]);
  assert.deepEqual(await keys("-a", "me"), ["SP-2"]);
  assert.deepEqual(await keys("-a", "none", "--sort", "key"), ["SP-3"]);
  assert.deepEqual(await keys("--due-after", "2026-12-01"), ["SP-1"]);
  assert.deepEqual(await keys("-q", "docs"), ["SP-2"]);
  assert.deepEqual(await keys("-c", "opened", "--sort", "-key"), ["SP-3", "SP-2", "SP-1"]);
  const table = await ok(["issue", "list", "--sort", "key"]);
  assert.match(table.split("\n")[0]!, /^KEY\s+STATUS\s+ASSIGNEE\s+DUE\s+TITLE$/);
  assert.match(table, /SP-1\s+Todo\s+member\s+2026-12-10\s+Ship the CLI/);
  const page = await json<{ issues: Issue[]; nextCursor: string | null }>(["issue", "list", "--sort", "key", "-L", "2"]);
  assert.deepEqual(page.issues.map((i) => i.key), ["SP-1", "SP-2"]);
  assert.ok(page.nextCursor);
  assert.deepEqual(await keys("--sort", "key", "--cursor", page.nextCursor), ["SP-3"]);
  assert.match((await cli(["issue", "list", "--sort", "key", "-L", "1"])).err, /More issues match/);
  assert.match((await cli(["issue", "list", "-q", "nothing-like-this"])).err, /No issues match/);
  assert.equal((await cli(["issue", "list", "-L", "0"])).code, 2);

  // View.
  const view = await ok(["issue", "view", "sp-1"]);
  assert.match(view, /^SP-1 {2}Ship the CLI/);
  assert.match(view, /Status: Todo · Priority: High/);
  assert.match(view, /Assignee: member <member@example\.test>/);
  assert.match(view, /Tags: backend/);
  assert.match(view, /Due: 2026-12-10 · Estimate: 1h 30m/);
  assert.match(view, /Agents want a \*\*terminal\*\*\./);
  const missing = await cli(["issue", "view", "SP-99"]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /not found/);

  // Status, assignment and edits.
  const completed = await json<Issue>(["issue", "status", "SP-1", "Done"]);
  assert.ok(completed.resolvedAt);
  assert.deepEqual(await keys("--resolved-after", completed.resolvedAt), ["SP-1"]);
  assert.deepEqual(await keys("--resolved-before", completed.resolvedAt), []);
  assert.match(await ok(["issue", "view", "SP-1"]), /Resolved: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.equal(await ok(["issue", "status", "SP-1", "in", "progress"]), "SP-1 → In progress\n");
  assert.equal(await ok(["issue", "assign", "SP-1", "none"]), "SP-1 → unassigned\n");
  assert.equal(await ok(["issue", "assign", "SP-1", "me"]), "SP-1 → owner <owner@example.test>\n");
  let edited = await json<Issue>(["issue", "edit", "SP-1", "--clear", "due", "--clear", "estimate", "-t", "Ship the CLI v1"]);
  assert.equal(edited.dueAt, null);
  assert.equal(edited.estimateSeconds, null);
  assert.equal(edited.title, "Ship the CLI v1");
  edited = await json<Issue>(["issue", "edit", "SP-1", "--add-tag", "Agents", "--remove-tag", "BACKEND"]);
  assert.deepEqual(edited.tags, ["agents"]);
  edited = await json<Issue>(["issue", "edit", "SP-1", "--add-tag", "backend", "--add-tag", "agents"]);
  assert.deepEqual(edited.tags, ["agents", "backend"]);
  edited = await json<Issue>(["issue", "edit", "SP-1", "--clear", "tags"]);
  assert.deepEqual(edited.tags, []);
  // Sprints: by name or `active`; an issue can be in several.
  type Planned = Issue & { sprints: { name: string; state: string }[] };
  const running = await trpc<{ id: string }>("sprints.save", owner, { projectId: p.id, name: "Week 50", startAt: "2026-12-07T00:00:00.000Z", endAt: "2026-12-11T23:59:59.000Z" });
  await trpc("sprints.save", owner, { projectId: p.id, name: "Week 51" });
  await trpc("sprints.start", owner, { projectId: p.id, id: running.id });
  let planned = await json<Planned>(["issue", "edit", "SP-1", "--sprint", "active", "--sprint", "week 51"]);
  assert.deepEqual(planned.sprints.map((sprint) => [sprint.name, sprint.state]), [["Week 50", "active"], ["Week 51", "planned"]]);
  assert.match(await ok(["issue", "view", "SP-1"]), /Sprints:\s+Week 50 \(active\), Week 51/);
  assert.match(await ok(["project", "view", "SP"]), /Week 50/);
  assert.deepEqual((await json<{ issues: Issue[] }>(["issue", "list", "-p", "SP", "--sprint", "active"])).issues.map((i) => i.key), ["SP-1"]);
  assert.equal((await json<{ issues: Issue[] }>(["issue", "list", "-p", "SP", "--sprint", "none"])).issues.some((i) => i.key === "SP-1"), false);
  planned = await json<Planned>(["issue", "edit", "SP-1", "--remove-sprint", "Week 50"]);
  assert.deepEqual(planned.sprints.map((sprint) => sprint.name), ["Week 51"]);
  planned = await json<Planned>(["issue", "edit", "SP-1", "--add-sprint", "active"]);
  assert.deepEqual(planned.sprints.map((sprint) => sprint.name), ["Week 50", "Week 51"]);
  assert.match((await cli(["issue", "edit", "SP-1", "--add-sprint", "Week 99"])).err, /Unknown sprint "Week 99"/);
  assert.equal((await cli(["issue", "edit", "SP-1", "--sprint", "x", "--add-sprint", "y"])).code, 2);
  planned = await json<Planned>(["issue", "edit", "SP-1", "--clear", "sprints"]);
  assert.deepEqual(planned.sprints, []);
  // Sprints themselves: planned, run and closed from the command line. A name with spaces needs no quotes.
  type CliSprint = { id: string; name: string; state: string; goal: string; startAt: string | null; endAt: string | null; issues: { total: number; done: number; open: number } };
  const made = await json<CliSprint>(["sprint", "create", "SP", "Week", "52", "--goal", "Reports", "--start", "2026-12-21", "--end", "2026-12-25"]);
  assert.deepEqual([made.name, made.state, made.goal, made.startAt, made.endAt], ["Week 52", "planned", "Reports", "2026-12-21T00:00:00.000Z", "2026-12-25T23:59:59.000Z"]);
  assert.match(await ok(["sprint", "create", "SP", "Later"]), /^Created Later · planned · no issues/);
  assert.match(await ok(["sprint", "list", "SP"]), /active\s+2026-12-07\s+2026-12-11\s+Week 50\n[\s\S]*planned\s+2026-12-21\s+2026-12-25\s+Week 52/);
  assert.deepEqual((await json<{ sprints: CliSprint[]; total: number }>(["sprint", "list", "SP", "--state", "planned"])).sprints.map((item) => item.name), ["Week 52", "Later", "Week 51"]);
  const renamed = await json<CliSprint>(["sprint", "edit", "SP", "Week", "52", "--name", "Week 52b", "--clear", "goal", "--end", "2026-12-24"]);
  assert.deepEqual([renamed.name, renamed.goal, renamed.startAt, renamed.endAt], ["Week 52b", "", "2026-12-21T00:00:00.000Z", "2026-12-24T23:59:59.000Z"]);
  assert.equal((await cli(["sprint", "edit", "SP", "Week 52b"])).code, 2);
  assert.equal((await cli(["sprint", "edit", "SP", "Week 52b", "--clear", "name"])).code, 2);
  await json<Planned>(["issue", "edit", "SP-1", "--sprint", "active", "--estimate", "2h30m"]);
  // No sprint named: the active one.
  const viewed = await ok(["sprint", "view", "SP"]);
  assert.match(viewed, /^Week 50 · active · 2026-12-07 – 2026-12-11 · 0\/1 done\nIssues: 0 done, 1 open\nEstimate: 0m of 2h 30m done/);
  assert.match(viewed, /Burndown: /);
  assert.equal((await json<CliSprint & { burndown: { days: unknown[] } | null }>(["sprint", "view", "SP", "Week", "51"])).burndown, null);
  assert.match((await cli(["sprint", "start", "SP", "Week 51"])).err, /Close “Week 50” before starting another sprint/);
  assert.match((await cli(["sprint", "view", "SP", "Week 99"])).err, /Week 99/);
  const closedOut = await ok(["sprint", "close", "SP", "--move-to", "Week 51"]);
  assert.match(closedOut, /^Closed Week 50 · closed · 2026-12-07 – 2026-12-11 · 0\/1 done\n1 unfinished issue added to Week 51\./);
  assert.match(await ok(["sprint", "start", "SP", "Week", "51"]), /^Started Week 51 · active · /);
  assert.equal((await cli(["sprint", "delete", "SP", "Later"])).code, 2);
  assert.match(await ok(["sprint", "delete", "SP", "Later", "--yes"]), /^Deleted Later\./);
  assert.deepEqual((await json<{ sprints: CliSprint[] }>(["sprint", "list", "SP"])).sprints.map((item) => [item.name, item.state]), [["Week 51", "active"], ["Week 52b", "planned"], ["Week 50", "closed"]]);
  planned = await json<Planned>(["issue", "edit", "SP-1", "--clear", "sprints"]);
  assert.deepEqual(planned.sprints, []);
  assert.equal((await cli(["issue", "edit", "SP-1"])).code, 2);
  assert.equal((await cli(["issue", "edit", "SP-1", "--clear", "title"])).code, 2);
  // Inherited property names are not fields, and nothing is written.
  assert.equal((await cli(["issue", "edit", "SP-1", "-t", "Never saved", "--clear", "constructor"])).code, 2);
  assert.notEqual((await json<Issue>(["issue", "view", "SP-1"])).title, "Never saved");
  assert.equal((await cli(["issue", "edit", "SP-1", "--clear", "due", "--due", "2026-12-01"])).code, 2);
  assert.equal((await cli(["issue", "edit", "SP-1", "--tag", "x", "--add-tag", "y"])).code, 2);
  const stale = await cli(["issue", "edit", "SP-1", "-t", "Stale", "--expected-updated-at", "2000-01-01T00:00:00.000Z", "--json"]);
  assert.equal(stale.code, 1);
  assert.equal(JSON.parse(stale.err).error.code, "conflict");
  assert.match(await ok(["issue", "edit", "SP-1", "-d", "Short."]), /^Updated SP-1 {2}Ship the CLI v1/);
  // Values that start with a dash, for long and short options.
  assert.equal((await json<Issue>(["issue", "edit", "SP-1", "-d", "-starts with a dash"])).description, "-starts with a dash");
  assert.equal((await json<Issue>(["issue", "edit", "SP-1", "--description", "--also"])).description, "--also");
  assert.deepEqual((await json<{ issues: Issue[] }>(["issue", "list", "-p", "SP", "--sort", "-key", "-L", "1"])).issues.map((i) => i.key), ["SP-3"]);

  // Comments with mentions, attachments and replies.
  await writeFile(join(work, "trace.log"), "stack trace");
  const comment = await json<{ id: string; body: string; mentions: { id: string }[]; attachments: StoredFile[] }>([
    "issue", "comment", "SP-1", "Please review <@member@example.test>", "--attach", "trace.log",
  ]);
  assert.equal(comment.body, `Please review <@${member.id}>`);
  assert.deepEqual(comment.mentions.map((m) => m.id), [member.id]);
  assert.deepEqual(comment.attachments.map((f) => f.filename), ["trace.log"]);
  assert.match(await ok(["issue", "comment", "SP-1", "--reply-to", comment.id, "--body-file", "-"], { stdin: "On it." }), /^Commented on SP-1/);
  assert.equal((await cli(["issue", "comment", "SP-1"])).code, 2);
  // After `--`, --json is comment text, not an output switch.
  const literal = await cli(["issue", "comment", "SP-1", "--reply-to", comment.id, "--", "--json"]);
  assert.equal(literal.code, 0, literal.err);
  assert.match(literal.out, /^Commented on SP-1/);
  const thread = await ok(["issue", "comments", "SP-1"]);
  assert.match(thread, /^owner · \d{4}-\d\d-\d\d \d\d:\d\d · \S+ · 2 replies\n {2}Please review @member\n {2}Attachment: trace\.log \(11 B\)/);
  const replies = await json<{ comments: { body: string }[] }>(["issue", "comments", "SP-1", "--replies-to", comment.id]);
  assert.deepEqual(replies.comments.map((c) => c.body), ["On it.", "--json"]);
  const withComments = await json<{ comments: { id: string }[] }>(["issue", "view", "SP-1", "--comments"]);
  assert.deepEqual(withComments.comments.map((c) => c.id), [comment.id]);

  // Links, by issue key; text output reads like the issue table.
  assert.match((await cli(["issue", "links", "SP-1"])).err, /No linked issues/);
  assert.equal(await ok(["issue", "link", "sp-1", "SP-2"]), "Linked SP-1 and SP-2.\n");
  const linked = await json<{ id: string; issue: { key: string } }>(["issue", "link", "SP-3", "SP-1"]);
  assert.equal(linked.issue.key, "SP-1");
  assert.deepEqual(
    (await json<{ links: { issue: { key: string } }[] }>(["issue", "links", "SP-1"])).links.map((l) => l.issue.key),
    ["SP-2", "SP-3"],
  );
  const linkText = await ok(["issue", "links", "SP-2"]);
  assert.match(linkText, /^RELATION\s+KEY\s+STATUS\s+TITLE\nrelated\s+SP-1\s+In progress\s+Ship the CLI v1\n$/);
  assert.match(await ok(["issue", "view", "SP-1"]), /\nLinks:\n {2}RELATION\s+KEY\s+STATUS\s+TITLE\n {2}related\s+SP-2\s+Todo\s+Write docs\n {2}related\s+SP-3\s+Todo\s+Undated chore\n/);
  const duplicate = await cli(["issue", "link", "SP-2", "SP-1", "--json"]);
  assert.equal(duplicate.code, 1);
  assert.match(JSON.parse(duplicate.err).error.message, /already linked/);
  assert.equal((await cli(["issue", "link", "SP-1"])).code, 2);
  assert.equal((await cli(["issue", "unlink", "SP-1", "SP-2", "SP-3"])).code, 2);
  assert.equal(await ok(["issue", "unlink", "SP-2", "sp-1"]), "Unlinked SP-2 and SP-1.\n");
  assert.deepEqual((await json<{ links: unknown[] }>(["issue", "unlink", "SP-1", "SP-3"])).links, []);
  const notLinked = await cli(["issue", "unlink", "SP-1", "SP-3", "--json"]);
  assert.equal(notLinked.code, 1);
  assert.deepEqual([JSON.parse(notLinked.err).error.status, JSON.parse(notLinked.err).error.code], [404, "not_found"]);
  // Across projects: the other issue's key is looked up in the caller's other projects too.
  await trpc("projects.create", owner, { name: "Other", key: "OT" });
  await ok(["issue", "create", "-p", "OT", "-t", "Platform fix"]);
  assert.equal(await ok(["issue", "link", "SP-1", "ot-1"]), "Linked SP-1 and OT-1.\n");
  assert.match(await ok(["issue", "links", "OT-1"]), /\nrelated\s+SP-1\s+/);
  assert.deepEqual(
    (await json<{ links: { issue: { project: { key: string } } }[] }>(["issue", "links", "SP-1"])).links.map((l) => l.issue.project.key),
    ["OT"],
  );
  assert.equal(await ok(["issue", "unlink", "OT-1", "SP-1"]), "Unlinked OT-1 and SP-1.\n");

  // Attachments and downloads.
  await writeFile(join(work, "a.txt"), "alpha");
  await writeFile(join(work, "b.txt"), "beta");
  const attached = await json<{ attachments: StoredFile[] }>(["issue", "attach", "SP-1", "a.txt", "b.txt"]);
  assert.deepEqual(attached.attachments.map((f) => f.filename), ["a.txt", "b.txt"]);
  assert.equal((await cli(["issue", "attach", "SP-1", "missing.txt"])).code, 2);
  const listed = await json<{ attachments: StoredFile[] }>(["issue", "attachments", "SP-1"]);
  assert.deepEqual(listed.attachments.map((f) => f.filename).sort(), ["a.txt", "b.txt", "notes.txt", "trace.log"], "comment files are listed too");
  assert.match(await ok(["issue", "attachments", "SP-1"]), /^ID\s+SIZE\s+ADDED\s+NAME/);
  const alpha = attached.attachments[0]!;
  assert.equal((await cli(["file", "download", alpha.url, "-o", "-"])).bytes.toString(), "alpha");
  await rm(join(work, "a.txt"));
  assert.equal(await ok(["file", "download", "SP", alpha.id]), "Saved a.txt.\n");
  assert.equal(await readFile(join(work, "a.txt"), "utf8"), "alpha");
  assert.match((await cli(["file", "download", "SP", alpha.id])).err, /already exists/);
  await ok(["file", "download", "SP", alpha.id, "--force", "-o", "copy.txt"]);
  assert.equal(await readFile(join(work, "copy.txt"), "utf8"), "alpha");
  // A transfer that breaks midway publishes nothing and keeps what was there.
  const broken: Fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("par"));
          controller.error(new Error("connection reset"));
        },
      }),
      { headers: { "content-disposition": 'attachment; filename="broken.txt"' } },
    );
  assert.equal((await cli(["file", "download", "SP", alpha.id], { fetch: broken })).code, 1);
  await assert.rejects(stat(join(work, "broken.txt")));
  assert.equal((await cli(["file", "download", "SP", alpha.id, "-o", "copy.txt", "--force"], { fetch: broken })).code, 1);
  assert.equal(await readFile(join(work, "copy.txt"), "utf8"), "alpha");
  assert.deepEqual((await readdir(work)).filter((f) => f.endsWith(".part")), []);
  assert.equal((await cli(["file", "download", "https://elsewhere.test/api/v1/projects/SP/files/x"])).code, 1);
  // One id in 64 starts with a dash. An argument of that shape that has no
  // reading as the command's options is an argument, wherever it stands.
  const requests: [string, unknown][] = [];
  const stub: Fetch = async (url, init) => {
    requests.push([`${init.method} ${new URL(url).pathname}`, init.body ? JSON.parse(String(init.body)) : null]);
    return init.method === "GET" && url.includes("/files/")
      ? new Response("x", { headers: { "content-disposition": 'attachment; filename="dash.txt"' } })
      : Response.json({ id: "c" });
  };
  const paths = () => requests.splice(0).map(([request]) => request);
  for (const id of ["-_3456789012345678901", "-h3456789012345678901", "--3456789012345678901"]) {
    assert.equal((await cli(["file", "download", "SP", id], { fetch: stub })).out, "Saved dash.txt.\n", id);
    assert.equal(await readFile(join(work, "dash.txt"), "utf8"), "x");
    await rm(join(work, "dash.txt"));
    assert.equal((await cli(["file", "download", "--force", "SP", id, "-o-"], { fetch: stub })).bytes.toString(), "x", id);
    await assert.rejects(stat(join(work, "dash.txt")));
    assert.equal((await cli(["issue", "view", id, "--json"], { fetch: stub })).code, 0, id);
    assert.equal((await cli(["project", "view", "--json", id], { fetch: stub })).code, 0, id);
    assert.equal((await cli(["issue", "edit", id, "-d", "Text", "--json"], { fetch: stub })).code, 0, id);
    assert.deepEqual(paths(), [
      `GET /api/v1/projects/SP/files/${id}`, `GET /api/v1/projects/SP/files/${id}`,
      `GET /api/v1/issues/${id}`, `GET /api/v1/projects/${id}`, `PATCH /api/v1/issues/${id}`,
    ]);
  }
  // Also beside a glued value of the same shape, as a status, a member, or the first word of a comment.
  const dashed = "-_3456789012345678901";
  await writeFile(join(work, "ABCDEFGHIJKLMNOPQRS"), "From a file");
  await cli(["issue", "edit", dashed, "-tABCDEFGHIJKLMNOPQRS", "--json"], { fetch: stub });
  await cli(["issue", "status", "SP-2", dashed, "--json"], { fetch: stub });
  await cli(["issue", "status", "SP-2", "In", "progress", "--json"], { fetch: stub });
  await cli(["issue", "assign", "SP-2", "-a3456789012345678901", "--json"], { fetch: stub });
  await cli(["issue", "edit", "-t", "-ht", dashed, "--json"], { fetch: stub });
  await cli(["issue", "comment", dashed, "Looks", "good", "--json"], { fetch: stub });
  await cli(["issue", "comment", dashed, "-FABCDEFGHIJKLMNOPQRS", "--json"], { fetch: stub });
  await cli(["file", "download", "SP", dashed, "-oABCDEFGHIJKLMNOPQRT"], { fetch: stub });
  assert.deepEqual(requests.splice(0), [
    [`PATCH /api/v1/issues/${dashed}`, { title: "ABCDEFGHIJKLMNOPQRS" }],
    ["PATCH /api/v1/issues/SP-2", { status: dashed }],
    ["PATCH /api/v1/issues/SP-2", { status: "In progress" }],
    ["PATCH /api/v1/issues/SP-2", { assignee: "-a3456789012345678901" }],
    [`PATCH /api/v1/issues/${dashed}`, { title: "-ht" }],
    [`POST /api/v1/issues/${dashed}/comments`, { body: "Looks good", attachments: [] }],
    [`POST /api/v1/issues/${dashed}/comments`, { body: "From a file", attachments: [] }],
    [`GET /api/v1/projects/SP/files/${dashed}`, null],
  ]);
  assert.equal(await readFile(join(work, "ABCDEFGHIJKLMNOPQRT"), "utf8"), "x");
  // What reads as options stays options, as before: a glued value, flags run together, a long name.
  assert.equal((await json<Issue>(["issue", "edit", "SP-2", "-tABCDEFGHIJKLMNOPQRS"])).title, "ABCDEFGHIJKLMNOPQRS");
  assert.equal((await json<Issue>(["issue", "edit", "-tSRQPONMLKJIHGFEDCBA", "SP-2"])).title, "SRQPONMLKJIHGFEDCBA");
  assert.equal((await cli(["file", "download", "SP", alpha.id, "-ocopy.txt", "--force"])).code, 0);
  await cli(["issue", "comment", "SP-2", "-FABCDEFGHIJKLMNOPQRS", "--json"], { fetch: stub });
  assert.deepEqual(requests.splice(0), [["POST /api/v1/issues/SP-2/comments", { body: "From a file", attachments: [] }]]);
  assert.match((await cli(["issue", "edit", "-htABCDEFGHIJKLMNOPQR", "-d", "Text"], { fetch: stub })).out, /^Edit an issue|Usage: spectron issue edit/m);
  assert.match((await cli(["api", "-XABCDEFGHIJKLMNOPQRS"], { fetch: stub })).err, /Missing path/);
  assert.equal((await cli(["issue", "edit", "-d", "Text", "--expected-updated-at"], { fetch: stub })).code, 2);
  assert.match((await cli(["file", "download", "SP", "-_short"], { fetch: stub })).err, /Unknown option/);
  assert.equal((await cli(["issue", "list", dashed], { fetch: stub })).code, 2);
  // Where no id belongs it is the unknown option it was: an API path, a file without its project,
  // comment text, the second word of a status. A mistyped option is never posted as text.
  for (const args of [
    ["api", dashed],
    ["file", "download", dashed],
    ["issue", "comment", "SP-2", dashed],
    ["issue", "comment", "SP-2", "Looks", "good", "--expected-updated-at", "2026-12-03T00:00:00Z", "--json"],
    ["issue", "status", "SP-2", "In", dashed],
    ["issue", "status", "SP-2", "--expected-updated-at", "2026-12-03T00:00:00Z"],
    // An option of another command is a mistake wherever it stands, also where an id fits.
    ["issue", "status", "SP-2", "--expected-updated-at", "--json"],
    ["issue", "assign", "SP-2", "--expected-updated-at"],
    ["issue", "view", "--expected-updated-at"],
    ["issue", "attach", "SP-2", dashed],
  ]) {
    const refused = await cli(args, { fetch: stub });
    assert.deepEqual([refused.code, /Unknown option/.test(refused.err)], [2, true], args.join(" "));
  }
  assert.match((await cli(["file", "download", "-oABCDEFGHIJKLMNOPQRS"], { fetch: stub })).err, /Missing file URL/);
  // parseArgs ends the options at a dash inside flags run together: still help, as before.
  assert.match((await cli(["issue", "comment", "SP-2", "-h-345678901234567890", "--json"], { fetch: stub })).out, /Usage: spectron issue comment/);
  assert.match((await cli(["api", "-h-", dashed], { fetch: stub })).out, /Usage: spectron api/);
  assert.match((await cli(["issue", "edit", "-h-345678901234567890", dashed], { fetch: stub })).out, /Usage: spectron issue edit/);
  // Flags run together that end in a string flag still refuse a dash-leading value.
  assert.match((await cli(["issue", "edit", "SP-2", "-ht", dashed], { fetch: stub })).err, /ambiguous/);
  assert.equal(requests.length, 0);
  // So an id that starts with one of the command's own options goes after `--`.
  await cli(["issue", "edit", "-d", "Text", "--json", "--", "-t3456789012345678901"], { fetch: stub });
  await cli(["issue", "edit", "-d", "Text", "--json", "--", "--expected-updated-at"], { fetch: stub });
  await cli(["file", "download", "-o", "-", "SP", "--", "-o3456789012345678901"], { fetch: stub });
  // After `--` nothing is judged: a path is sent as written.
  await cli(["api", "--", dashed], { fetch: stub });
  await cli(["file", "download", "-o", "-", "--", dashed], { fetch: stub });
  assert.deepEqual(paths(), [
    "PATCH /api/v1/issues/-t3456789012345678901",
    "PATCH /api/v1/issues/--expected-updated-at",
    "GET /api/v1/projects/SP/files/-o3456789012345678901",
    `GET /api/v1/${dashed}`,
    `GET /api/v1/${dashed}`,
  ]);
  assert.match(await ok(["issue", "edit", "--help"]), /after `--`/);
  const uploaded = await json<{ files: StoredFile[] }>(["file", "upload", "SP", "b.txt"]);
  assert.equal(uploaded.files[0]!.filename, "b.txt");

  // Raw API access.
  assert.equal((await json<Issue>(["api", "/issues/SP-1"])).key, "SP-1");
  assert.equal((await json<Issue>(["api", "api/v1/issues/SP-2"])).key, "SP-2");
  const patched = await json<Issue>(["api", "-X", "PATCH", "/issues/SP-2", "-d", '{"title":"Docs via api"}']);
  assert.equal(patched.title, "Docs via api");
  const posted = await json<Issue>(["api", "/issues", "-d", "@-"], { stdin: '{"project":"SP","title":"From stdin"}' });
  assert.equal(posted.key, "SP-4");
  assert.equal((await cli(["api", "/issues", "-d", "{nope"])).code, 2);
  assert.equal((await cli(["api", "/nothing-here"])).code, 1);

  // Arguments the command does not take, empty values and flag-like values.
  assert.match((await cli(["issue", "list", "SP"])).err, /Unexpected argument "SP"/);
  assert.equal((await cli(["issue", "view", "SP-1", "SP-2"])).code, 2);
  assert.equal((await cli(["issue", "assign", "SP-1", "alice", "bob"])).code, 2);
  assert.equal((await cli(["file", "download", "SP", alpha.id, "extra"])).code, 2);
  const empty = await cli(["issue", "list", "--project", "", "--json"]);
  assert.equal(empty.code, 2);
  assert.deepEqual(JSON.parse(empty.err), { error: { message: "--project needs a value.", code: "usage" } });
  assert.equal((await cli(["issue", "edit", "SP-1", "-t", "x", "--expected-updated-at", ""])).code, 2);
  assert.equal((await cli(["issue", "comment", "SP-1", "--reply-to", "", "hi"])).code, 2);
  assert.equal((await json<Issue>(["issue", "edit", "SP-1", "--description", ""])).description, "");
  assert.equal((await cli(["issue", "create", "-p", "SP", "--title", "--status=Done"])).code, 2);
  assert.equal((await cli(["issue", "edit", "SP-1", "-d", "--"])).code, 2);
  assert.equal((await json<Issue>(["issue", "edit", "SP-1", "--estimate", " 3600 "])).estimateSeconds, 3600);

  // Comments addressed by issue id echo the id as given.
  assert.match(await ok(["issue", "comment", first.id, "By id"]), new RegExp(`^Commented on ${first.id} `));

  // Uploads check every local file first, so nothing is orphaned.
  const before = (await json<{ attachments: StoredFile[] }>(["issue", "attachments", "SP-1"])).attachments.length;
  assert.match((await cli(["issue", "attach", "SP-1", "b.txt", "missing.txt"])).err, /Couldn't read missing\.txt/);
  assert.equal((await json<{ attachments: StoredFile[] }>(["issue", "attachments", "SP-1"])).attachments.length, before);
  await writeFile(join(work, "empty.txt"), "");
  assert.match((await cli(["issue", "attach", "SP-1", "b.txt", "empty.txt"])).err, /empty\.txt is empty/);
  assert.equal((await json<{ attachments: StoredFile[] }>(["issue", "attachments", "SP-1"])).attachments.length, before);

  // Address forms: API-prefixed paths, any scheme case; never credentials.
  assert.equal(
    (await cli(["file", "download", `/api/v1/projects/${p.id}/files/${alpha.id}`, "-o", "-"])).bytes.toString(),
    "alpha",
  );
  assert.equal((await json<{ user: { email: string } }>(["api", "HTTP://LOCALHOST:5173/api/v1/me"])).user.email, owner.email);
  const withCredentials = await cli(["api", "http://user:secret@localhost:5173/api/v1/me", "--json"]);
  assert.equal(withCredentials.code, 1);
  assert.deepEqual(Object.keys(JSON.parse(withCredentials.err).error), ["message", "code"], "no status without a response");
  assert.equal(JSON.parse(withCredentials.err).error.code, "invalid_url");
  assert.equal(JSON.parse((await cli(["api", "http://[bad", "--json"])).err).error.code, "invalid_url");

  // --force really replaces an existing file; served names are reduced to a bare name.
  await writeFile(join(work, "copy.txt"), "old");
  await ok(["file", "download", "SP", alpha.id, "--force", "-o", "copy.txt"]);
  assert.equal(await readFile(join(work, "copy.txt"), "utf8"), "alpha");
  const named = (disposition: string): Fetch => async () =>
    new Response("named", { headers: { "content-disposition": disposition } });
  assert.equal(
    await ok(["file", "download", "SP", alpha.id], {
      fetch: named(`attachment; filename="..\\..\\evil.txt"; filename*=UTF-8''..%2F..%2F%C3%A9t%C3%A9.txt`),
    }),
    "Saved été.txt.\n",
  );
  assert.equal(await readFile(join(work, "été.txt"), "utf8"), "named");
  assert.equal(await ok(["file", "download", "SP", alpha.id], { fetch: named('attachment; filename="../evil.txt"') }), "Saved evil.txt.\n");
  await assert.rejects(stat(join(root, "evil.txt")));
  // A dangling symlink occupies its name too.
  if (process.platform !== "win32") {
    const { symlink } = await import("node:fs/promises");
    await symlink(join(root, "nowhere.txt"), join(work, "dangling.txt"));
    assert.match((await cli(["file", "download", "SP", alpha.id, "-o", "dangling.txt"])).err, /already exists/);
    await assert.rejects(stat(join(root, "nowhere.txt")));
  }

  // One command talks to one server, even if the saved login changes midway.
  const servers = new Set<string>();
  const switching: Fetch = async (target, init) => {
    servers.add(new URL(target).origin);
    if (servers.size === 1) await writeFile(config, JSON.stringify({ url: "https://elsewhere.example", token: "spk_other" }));
    return api.request(target, init);
  };
  await ok(["issue", "comment", "SP-1", "Same server", "--attach", "b.txt"], { fetch: switching });
  assert.deepEqual([...servers], [origin]);
  await writeFile(config, JSON.stringify({ url: origin, token }));

  // Pagination spans pages of at most 200 and stops at --limit.
  const limits: string[] = [];
  const paged: Fetch = async (target) => {
    const query = new URL(target).searchParams;
    limits.push(query.get("limit")!);
    const offset = Number(query.get("cursor") ?? 0);
    const size = Number(query.get("limit"));
    const issues = Array.from({ length: size }, (_, i) => ({ key: `SP-${offset + i + 1}` }));
    return Response.json({ issues, nextCursor: String(offset + size) });
  };
  const many = await json<{ issues: Issue[]; nextCursor: string }>(["issue", "list", "-L", "450"], { fetch: paged });
  assert.equal(many.issues.length, 450);
  assert.equal(many.issues.at(-1)!.key, "SP-450");
  assert.equal(many.nextCursor, "450");
  assert.deepEqual(limits, ["200", "200", "50"]);

  // Tag changes refuse to overwrite an edit made after they read the issue.
  const racing: Fetch = async (target, init) => {
    if (init.method === "PATCH") {
      await new Promise((done) => setTimeout(done, 5));
      await api.request(`${origin}/api/v1/issues/SP-1`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "Changed meanwhile" }),
      });
    }
    return api.request(target, init);
  };
  const raced = await cli(["issue", "edit", "SP-1", "--add-tag", "backend", "--json"], { fetch: racing });
  assert.equal(raced.code, 1);
  assert.equal(JSON.parse(raced.err).error.code, "conflict");

  // Usage errors win over authentication: they exit 2 even when signed out.
  const signedOutEnv = { SPECTRON_CONFIG_DIR: join(root, "empty") };
  assert.equal((await cli(["issue", "edit", "SP-1"], { env: signedOutEnv })).code, 2);
  assert.equal((await cli(["issue", "edit", "SP-1", "--tag", "x", "--add-tag", "y"], { env: signedOutEnv })).code, 2);
  const notSignedIn = JSON.parse((await cli(["whoami", "--json"], { env: signedOutEnv })).err).error;
  assert.deepEqual([notSignedIn.code, notSignedIn.status], ["not_signed_in", undefined]);
  // A page that is not the API still reports the status it answered with.
  const html: Fetch = async () => new Response("<html></html>", { headers: { "content-type": "text/html" } });
  const notAPI = JSON.parse((await cli(["whoami", "--json"], { fetch: html })).err).error;
  assert.deepEqual([notAPI.code, notAPI.status], ["not_spectron", 200]);

  // Environment overrides the saved login; logout forgets it.
  assert.equal((await cli(["whoami"], { env: { SPECTRON_TOKEN: "spk_wrong" } })).code, 4);
  // With both overrides set the config file is not read at all.
  await writeFile(config, "{ not json");
  assert.equal((await cli(["whoami"], { env: { SPECTRON_URL: origin, SPECTRON_TOKEN: token } })).code, 0);
  assert.match((await cli(["whoami"])).err, /Couldn't read/);
  assert.match((await cli(["auth", "logout"])).out, /Signed out/);
  await assert.rejects(stat(config));
  assert.equal((await cli(["whoami"])).code, 4);
  assert.equal(
    (await json<{ user: { email: string } }>(["whoami"], { env: { SPECTRON_URL: origin, SPECTRON_TOKEN: token } })).user.email,
    owner.email,
  );
});

test("New ids never start with a dash", () => {
  // Without the rule, 1 in 64 would: 20,000 draws cannot miss it.
  for (let i = 0; i < 20_000; i++) {
    const id = createId();
    assert.match(id, applicationIdPattern);
    assert.notEqual(id[0], "-");
  }
});
