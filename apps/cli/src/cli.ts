/**
 * `spectron`: issues from the terminal, for people and agents. Every command
 * is a call to the public REST API (/api/v1, docs/api.md) authenticated with
 * a personal access token. Text output is for people; --json prints the API's
 * own response shapes for scripts and agents.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { access, constants, copyFile, link, lstat, readFile, rename, rm, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { ApiFailure, createClient, type Client, type Fetch, type Query } from "./client.js";
import { checkForUpgrade, installUpgrade } from "./upgrade.js";
import {
  deleteConfig,
  normalizeURL,
  readConfig,
  resolveCredentials,
  configPath,
  UsageError,
  writeConfig,
  type Env,
} from "./config.js";
import {
  commentText,
  fileTable,
  issueDetail,
  issueTable,
  linkTable,
  parseDuration,
  personLabel,
  projectDetail,
  sprintDetail,
  sprintLine,
  sprintTable,
  table,
  type Comment,
  type Issue,
  type IssueLink,
  type Project,
  type ProjectDetail,
  type Sprint,
  type SprintDetail,
  type StoredFile,
} from "./format.js";

declare const __SPECTRON_VERSION__: string | undefined;
/** The release this CLI was built from (build.mjs stamps it); 0.0.0-dev from source. */
export const VERSION = typeof __SPECTRON_VERSION__ === "string" ? __SPECTRON_VERSION__ : "0.0.0-dev";
const TOKEN_HELP = "Create one in Spectron: account menu → AI connections & agents → API tokens.";

export type IO = {
  env: Env;
  cwd: string;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };
  stdout: Writable & { isTTY?: boolean; columns?: number };
  stderr: Writable;
  fetch: Fetch;
  /** The server the CLI was installed from, if any. */
  defaultURL?: string;
  /** The running bundle, when the installer put it there (`spectron upgrade` replaces it). */
  bundle?: string;
};

type OptionSpec = { type: "string" | "boolean"; short?: string; multiple?: boolean; help: string };
type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;
type Context = {
  io: IO;
  values: Values;
  args: string[];
  json: boolean;
  client: () => Promise<Client>;
  out: (text: string) => void;
  data: (value: unknown) => void;
  note: (text: string) => void;
  width: number | undefined;
};
type Command = {
  name: string;
  args?: string;
  /** Most positional arguments accepted; defaults to the count in `args` (unlimited with `...`). */
  maxArgs?: number;
  /**
   * How many of the leading arguments may be an id, given how many there are.
   * Default: those before a list (`[text...]`, `<file>...`). See `prepareArgs`.
   */
  idArgs?: number | ((count: number) => number);
  summary: string;
  group: string;
  options?: Record<string, OptionSpec>;
  run: (ctx: Context) => Promise<void>;
};

const str = (ctx: Context, name: string) => {
  const value = ctx.values[name];
  return typeof value === "string" ? value : undefined;
};
const strings = (ctx: Context, name: string) => {
  const value = ctx.values[name];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
};
const flag = (ctx: Context, name: string) => ctx.values[name] === true;
const path = (ref: string) => encodeURIComponent(ref);

function need(ctx: Context, count: number, names: string) {
  if (ctx.args.length < count) throw new UsageError(`Missing ${names}.`);
}

async function readAll(stream: NodeJS.ReadableStream) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** A file's text, or stdin for `-`. */
async function readText(io: IO, file: string) {
  if (file === "-") return readAll(io.stdin);
  try {
    return await readFile(resolve(io.cwd, file), "utf8");
  } catch {
    throw new UsageError(`Couldn't read ${file}.`);
  }
}

/** Reads one line from the terminal; hidden input is not echoed. */
function prompt(io: IO, question: string, hidden = false) {
  io.stderr.write(question);
  const { stdin } = io;
  const raw = hidden && stdin.isTTY && typeof stdin.setRawMode === "function";
  return new Promise<string>((done, fail) => {
    let value = "";
    const finish = (settle: () => void) => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      if (raw) {
        stdin.setRawMode!(false);
        io.stderr.write("\n");
      }
      stdin.pause();
      settle();
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString()) {
        if (ch === "\r" || ch === "\n") return finish(() => done(value.trim()));
        if (ch === "\u0003" || ch === "\u0004") return finish(() => fail(new UsageError("Cancelled.")));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    // Ctrl-D on a line-mode terminal ends the stream instead of sending a byte.
    const onEnd = () => finish(() => fail(new UsageError("Cancelled.")));
    const onError = (error: Error) => finish(() => fail(error));
    if (raw) stdin.setRawMode!(true);
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
    stdin.resume();
  });
}

/** Checks every local file before any upload, so a typo can't leave earlier files orphaned. */
async function readableFiles(ctx: Context, files: string[]) {
  const checked: { full: string; size: number }[] = [];
  for (const file of files) {
    const full = resolve(ctx.io.cwd, file);
    let info;
    try {
      info = await stat(full);
      await access(full, constants.R_OK);
    } catch {
      throw new UsageError(`Couldn't read ${file}.`);
    }
    if (!info.isFile()) throw new UsageError(`${file} is not a file.`);
    // The server refuses empty files; finding out before uploading the rest keeps the batch all-or-nothing.
    if (info.size === 0) throw new UsageError(`${file} is empty. Spectron doesn't accept empty files.`);
    checked.push({ full, size: info.size });
  }
  return checked;
}

/** Streams a checked local file to an upload endpoint. */
async function uploadFile(ctx: Context, endpoint: string, { full, size }: { full: string; size: number }) {
  const client = await ctx.client();
  return client.json<StoredFile>("POST", endpoint, {
    query: { filename: basename(full) },
    body: Readable.toWeb(createReadStream(full)) as ReadableStream<Uint8Array>,
    length: size,
    headers: { "content-type": "application/octet-stream" },
  });
}

/** Follows `nextCursor` until `limit` items (or all, without a limit). */
async function collect<T>(
  fetchPage: (cursor: string | undefined, pageSize: number) => Promise<{ items: T[]; nextCursor: string | null }>,
  limit = Infinity,
  cursor?: string,
) {
  const items: T[] = [];
  let next: string | null | undefined = cursor;
  do {
    const page = await fetchPage(next ?? undefined, Math.min(200, limit - items.length));
    items.push(...page.items);
    next = page.nextCursor;
  } while (next && items.length < limit);
  return { items, nextCursor: next ?? null };
}

const fieldOptions: Record<string, OptionSpec> = {
  title: { type: "string", short: "t", help: "Title" },
  description: { type: "string", short: "d", help: "Description (Markdown)" },
  "description-file": { type: "string", help: "Read the description from a file, or - for stdin" },
  status: { type: "string", short: "s", help: "Status name" },
  priority: { type: "string", help: "Priority name" },
  type: { type: "string", help: "Issue type name" },
  assignee: { type: "string", short: "a", help: "me, an email or a member id" },
  parent: { type: "string", help: "Parent issue key, e.g. SP-1" },
  tag: { type: "string", multiple: true, help: "Tag name; repeat for several" },
  sprint: { type: "string", multiple: true, help: "Sprint name, or active for the running one; repeat for several" },
  start: { type: "string", help: "Start date, e.g. 2026-12-01" },
  due: { type: "string", help: "Due date, e.g. 2026-12-10" },
  estimate: { type: "string", help: "Estimate, e.g. 2h30m, 90m, or seconds" },
};

/** Issue fields from the shared flags, in the API's names. */
async function issueFields(ctx: Context) {
  const body: Record<string, unknown> = {};
  const set = (key: string, value: unknown) => {
    if (value !== undefined) body[key] = value;
  };
  set("title", str(ctx, "title"));
  const descriptionFile = str(ctx, "description-file");
  if (descriptionFile !== undefined && str(ctx, "description") !== undefined)
    throw new UsageError("Use either --description or --description-file.");
  set("description", descriptionFile !== undefined ? await readText(ctx.io, descriptionFile) : str(ctx, "description"));
  set("status", str(ctx, "status"));
  set("priority", str(ctx, "priority"));
  set("type", str(ctx, "type"));
  set("assignee", str(ctx, "assignee"));
  set("parent", str(ctx, "parent"));
  set("startAt", str(ctx, "start"));
  set("dueAt", str(ctx, "due"));
  const estimate = str(ctx, "estimate");
  if (estimate !== undefined) {
    const seconds = parseDuration(estimate);
    if (seconds === null) throw new UsageError(`Can't read estimate "${estimate}". Use e.g. 2h30m, 90m or 3600 (at most 2147483647 seconds).`);
    body.estimateSeconds = seconds;
  }
  if (ctx.values.tag !== undefined) body.tags = strings(ctx, "tag");
  if (ctx.values.sprint !== undefined) body.sprints = strings(ctx, "sprint");
  return body;
}

/** `--clear` names → the API field and its empty value. */
const CLEARABLE: Record<string, [string, unknown]> = {
  description: ["description", ""],
  priority: ["priority", null],
  type: ["type", null],
  assignee: ["assignee", null],
  parent: ["parent", null],
  tags: ["tags", []],
  sprints: ["sprints", []],
  start: ["startAt", null],
  due: ["dueAt", null],
  estimate: ["estimateSeconds", null],
};

const issueRef = (ctx: Context) => {
  need(ctx, 1, "issue key, e.g. SP-12");
  return ctx.args[0]!;
};
/** Keys are case-insensitive and shown upper-case; ids are printed as given. */
const shownKey = (ref: string) => (/^[a-z][a-z0-9_]*-\d+$/i.test(ref) ? ref.toUpperCase() : ref);
const issueLine = (issue: Issue) => `${issue.key}  ${issue.title}\n${issue.url}`;

const webhookGroup = "Outgoing webhooks";
const webhookBase = "/api/webhooks";
const webhookOptions = {
  url: { type: "string", help: "Receiver HTTPS URL" },
  name: { type: "string", help: "Endpoint name" },
  events: { type: "string", help: "Comma-separated event types or *" },
  "min-priority": { type: "string", help: "Minimum priority: none, low, medium, high or urgent" },
  project: { type: "string", multiple: true, help: "Owned project key or ID (repeatable)" },
  user: { type: "string", help: "Filter by member name, email or ID" },
  match: { type: "string", help: "Combine priority and user filters with all or any" },
  header: { type: "string", help: "Extra HTTP header, for example 'Authorization: Bearer …'" },
  "allow-private-network": { type: "boolean", help: "Allow a private receiver if the server permits it" },
  disabled: { type: "boolean", help: "Disable deliveries" },
} satisfies Record<string, OptionSpec>;

type WebhookEndpointSummary = {
  id: string;
  name: string;
  enabled: boolean;
  pending_count: number;
  consecutive_failures: number;
  last_success_at: string | null;
  last_failure_at: string | null;
};
type WebhookDeliverySummary = {
  id: string;
  event_type: string;
  status: string;
  attempt_count: number;
  last_status_code: number | null;
};

function webhookFields(ctx: Context) {
  const events = str(ctx, "events");
  const header = str(ctx, "header");
  const colon = header?.indexOf(":") ?? -1;
  if (header !== undefined && colon < 1) throw new UsageError("Pass --header as 'Name: value'.");
  if (header !== undefined && flag(ctx, "clear-header")) throw new UsageError("Choose --header or --clear-header.");
  if (flag(ctx, "allow-private-network") && flag(ctx, "deny-private-network"))
    throw new UsageError("Choose --allow-private-network or --deny-private-network.");
  const clear = flag(ctx, "clear-filters");
  return {
    url: str(ctx, "url"),
    name: str(ctx, "name"),
    event_types: events?.split(",").map(value => value.trim()),
    filter_min_priority: str(ctx, "min-priority") ?? (clear ? null : undefined),
    filter_projects: ctx.values.project === undefined ? (clear ? null : undefined) : strings(ctx, "project"),
    filter_user: str(ctx, "user") ?? (clear ? null : undefined),
    filter_mode: str(ctx, "match") ?? (clear ? "all" : undefined),
    extra_header: header === undefined
      ? (flag(ctx, "clear-header") ? null : undefined)
      : { name: header.slice(0, colon).trim(), value: header.slice(colon + 1).trim() },
    allow_private_network: flag(ctx, "allow-private-network") ? true : flag(ctx, "deny-private-network") ? false : undefined,
    enabled: flag(ctx, "disabled") ? false : undefined,
  };
}

function webhookPath(ctx: Context, resource = "endpoints") {
  need(ctx, 1, resource === "endpoints" ? "webhook endpoint ID" : "webhook delivery ID");
  return webhookBase + "/" + resource + "/" + path(ctx.args[0]!);
}

function showWebhookSecret(ctx: Context, result: { secret: string; id?: string }) {
  if (ctx.json) ctx.data(result);
  else {
    if (result.id) ctx.out(result.id);
    ctx.out(result.secret);
  }
  ctx.note("Store the signing secret in your receiver's configuration.");
}

const webhookCommands: Command[] = [
  {
    name: "webhooks list", group: webhookGroup, summary: "List outgoing webhook endpoints and their health",
    async run(ctx) {
      const result = await (await ctx.client()).json<{ endpoints: WebhookEndpointSummary[] }>("GET", webhookBase + "/endpoints");
      if (ctx.json) ctx.data(result);
      else ctx.out(table(["ID", "Name", "Enabled", "Pending", "Failures", "Last success", "Last failure"],
        result.endpoints.map(row => [row.id, row.name, row.enabled ? "yes" : "no", String(row.pending_count),
          String(row.consecutive_failures), row.last_success_at ?? "–", row.last_failure_at ?? "–"]), ctx.width));
    },
  },
  {
    name: "webhooks get", group: webhookGroup, args: "<id>", summary: "Show an endpoint's settings",
    async run(ctx) { ctx.data(await (await ctx.client()).json("GET", webhookPath(ctx))); },
  },
  {
    name: "webhooks create", group: webhookGroup, summary: "Create an outgoing webhook and show its signing secret",
    options: webhookOptions,
    async run(ctx) {
      const fields = webhookFields(ctx);
      if (!fields.url) throw new UsageError("Pass a receiver URL with --url.");
      const result = await (await ctx.client()).json<{ id: string; secret: string }>("POST", webhookBase + "/endpoints", { json: fields });
      showWebhookSecret(ctx, result);
    },
  },
  {
    name: "webhooks update", group: webhookGroup, args: "<id>", summary: "Update outgoing webhook settings",
    options: {
      ...webhookOptions,
      "clear-header": { type: "boolean", help: "Remove the extra HTTP header" },
      "clear-filters": { type: "boolean", help: "Clear priority, project and user filters" },
      "deny-private-network": { type: "boolean", help: "Require a public receiver" },
    },
    async run(ctx) { ctx.data(await (await ctx.client()).json("PATCH", webhookPath(ctx), { json: webhookFields(ctx) })); },
  },
  ...(["enable", "disable"] as const).map((operation): Command => ({
    name: "webhooks " + operation, group: webhookGroup, args: "<id>", summary: operation === "enable" ? "Resume deliveries" : "Pause deliveries",
    async run(ctx) { ctx.data(await (await ctx.client()).json("PATCH", webhookPath(ctx), { json: { enabled: operation === "enable" } })); },
  })),
  {
    name: "webhooks delete", group: webhookGroup, args: "<id>", summary: "Delete an endpoint and cancel pending deliveries",
    options: { yes: { type: "boolean", help: "Confirm endpoint deletion" } },
    async run(ctx) {
      const target = webhookPath(ctx);
      if (!flag(ctx, "yes") && (!ctx.io.stdin.isTTY || !/^y(es)?$/i.test(await prompt(ctx.io, "Delete this webhook? [y/N] "))))
        throw new UsageError("Pass --yes to confirm deletion.");
      const result = await (await ctx.client()).json("DELETE", target);
      if (ctx.json) ctx.data(result);
      else ctx.out("Webhook deleted.");
    },
  },
  {
    name: "webhooks secret", group: webhookGroup, args: "<id>", summary: "Reveal the signing secret",
    async run(ctx) {
      const result = await (await ctx.client()).json<{ secret: string }>("GET", webhookPath(ctx) + "/secret");
      if (ctx.json) ctx.data(result);
      else ctx.out(result.secret);
    },
  },
  {
    name: "webhooks rotate-secret", group: webhookGroup, args: "<id>", summary: "Rotate the signing secret",
    options: { overlap: { type: "string", help: "Keep the former secret active for this many hours (default 24h)" } },
    async run(ctx) {
      const overlap = str(ctx, "overlap");
      if (overlap !== undefined && !/^\d+h?$/.test(overlap)) throw new UsageError("Enter the overlap in whole hours, for example 24h.");
      const result = await (await ctx.client()).json<{ secret: string }>("POST", webhookPath(ctx) + "/rotate-secret", {
        json: { overlap_hours: overlap === undefined ? undefined : Number(overlap.replace(/h$/, "")) },
      });
      showWebhookSecret(ctx, result);
    },
  },
  {
    name: "webhooks test", group: webhookGroup, args: "<id>", summary: "Send a signed test event",
    options: { wait: { type: "boolean", help: "Wait up to 15 seconds for the first attempt" } },
    async run(ctx) {
      ctx.data(await (await ctx.client()).json("POST", webhookPath(ctx) + "/test", { query: { wait: flag(ctx, "wait") ? "true" : undefined } }));
    },
  },
  {
    name: "webhooks deliveries", group: webhookGroup, args: "<id>", summary: "List delivery outcomes",
    options: {
      status: { type: "string", help: "Filter by pending, succeeded, failed or cancelled" },
      limit: { type: "string", help: "Maximum deliveries (default 20)" },
      cursor: { type: "string", help: "Cursor for the next page" },
    },
    async run(ctx) {
      const page = await (await ctx.client()).json<{ deliveries: WebhookDeliverySummary[]; next_cursor: string | null }>(
        "GET", webhookPath(ctx) + "/deliveries",
        { query: { status: str(ctx, "status"), limit: str(ctx, "limit") ?? 20, cursor: str(ctx, "cursor") } },
      );
      if (ctx.json) ctx.data(page);
      else {
        ctx.out(table(["ID", "Event", "Status", "Attempts", "HTTP"],
          page.deliveries.map(row => [row.id, row.event_type, row.status, String(row.attempt_count), String(row.last_status_code ?? "–")]), ctx.width));
        if (page.next_cursor) ctx.note("Use --cursor " + page.next_cursor + " for the next page.");
      }
    },
  },
  {
    name: "webhooks delivery", group: webhookGroup, args: "<delivery_id>", summary: "Show one delivery and its attempts",
    async run(ctx) { ctx.data(await (await ctx.client()).json("GET", webhookPath(ctx, "deliveries"))); },
  },
  {
    name: "webhooks redeliver", group: webhookGroup, args: "<delivery_id>", summary: "Queue an existing event for delivery again",
    async run(ctx) { ctx.data(await (await ctx.client()).json("POST", webhookPath(ctx, "deliveries") + "/redeliver")); },
  },
  {
    name: "webhooks event-types", group: webhookGroup, summary: "List outgoing webhook event types",
    async run(ctx) {
      const result = await (await ctx.client()).json<{ spec_version: string; event_types: string[] }>("GET", webhookBase + "/event-types");
      if (ctx.json) ctx.data(result);
      else ctx.out(result.event_types.join("\n"));
    },
  },
];

const sprintOptions: Record<string, OptionSpec> = {
  goal: { type: "string", short: "g", help: "What the sprint should achieve" },
  start: { type: "string", help: "Start: a date like 2026-12-07 or a date-time" },
  end: { type: "string", help: "Planned end: a date like 2026-12-11 (the whole day) or a date-time" },
};
const sprintFieldsOf = (ctx: Context) => ({
  ...(str(ctx, "goal") !== undefined ? { goal: str(ctx, "goal") } : {}),
  ...(str(ctx, "start") !== undefined ? { startAt: str(ctx, "start") } : {}),
  ...(str(ctx, "end") !== undefined ? { endAt: str(ctx, "end") } : {}),
});
/** `<project> [sprint...]`: a sprint's name may have spaces; none given means the active sprint. */
const sprintPath = (ctx: Context) =>
  `/projects/${path(ctx.args[0]!)}/sprints/${path(ctx.args.slice(1).join(" ") || "active")}`;

const commands: Command[] = [
  {
    name: "auth login",
    group: "Account",
    summary: "Sign in with a personal access token",
    options: {
      url: { type: "string", help: "Spectron address, e.g. https://spectron.example.com (default: $SPECTRON_URL, else the server you're signed in to, else the one you installed from)" },
      "with-token": { type: "boolean", help: "Read the token from stdin instead of prompting" },
    },
    async run(ctx) {
      const { io } = ctx;
      const interactive = io.stdin.isTTY === true && !flag(ctx, "with-token");
      // A broken config file must not block signing in again, which replaces it.
      let url =
        // || rather than ??: an empty SPECTRON_URL or saved url falls through.
        str(ctx, "url") ||
        io.env.SPECTRON_URL ||
        (await readConfig(io.env).catch(() => ({ url: undefined }))).url ||
        io.defaultURL;
      if (!url && interactive) url = await prompt(io, "Spectron address (e.g. https://spectron.example.com): ");
      if (!url) throw new UsageError("Pass the server address with --url.");
      url = normalizeURL(url);
      let token: string;
      if (interactive) {
        io.stderr.write(`Paste a personal access token for ${url}. ${TOKEN_HELP}\n`);
        token = await prompt(io, "Token: ", true);
      } else if (flag(ctx, "with-token")) {
        token = (await readAll(io.stdin)).trim();
      } else {
        throw new UsageError("No terminal to prompt in. Pipe the token in with --with-token.");
      }
      if (!/^spk_\S+$/.test(token)) throw new UsageError(`That doesn't look like a Spectron token (spk_…). ${TOKEN_HELP}`);
      const client = createClient({ url, token, fetch: io.fetch, userAgent: userAgent() });
      const me = await client.json<Me>("GET", "/me");
      const file = await writeConfig(io.env, { url, token });
      if (ctx.json) return ctx.data(me);
      ctx.out(`Signed in to ${url} as ${me.user.name} <${me.user.email}> with token "${me.token.name}".`);
      ctx.note(`Saved to ${file}.`);
      if (io.env.SPECTRON_TOKEN) ctx.note("SPECTRON_TOKEN is set and takes precedence over the saved token.");
    },
  },
  {
    name: "auth status",
    group: "Account",
    summary: "Show who you are signed in as",
    async run(ctx) {
      const client = await ctx.client();
      const me = await client.json<Me>("GET", "/me");
      if (ctx.json) return ctx.data({ url: client.url, ...me });
      const source = ctx.io.env.SPECTRON_TOKEN ? "SPECTRON_TOKEN" : configPath(ctx.io.env);
      ctx.out(
        [
          `${client.url}`,
          `Signed in as ${me.user.name} <${me.user.email}> · token "${me.token.name}" (from ${source})`,
          `Projects: ${me.projects.map((p) => p.key).join(", ") || "none"}`,
        ].join("\n"),
      );
    },
  },
  {
    name: "auth logout",
    group: "Account",
    summary: "Forget the saved token on this machine",
    async run(ctx) {
      await deleteConfig(ctx.io.env);
      if (ctx.json) return ctx.data({ signedOut: true });
      ctx.out("Signed out on this machine.");
      ctx.note("The token itself keeps working until you revoke it in Spectron → AI connections & agents → API tokens.");
      if (ctx.io.env.SPECTRON_TOKEN) ctx.note("SPECTRON_TOKEN is still set in your environment.");
    },
  },
  {
    name: "project list",
    group: "Projects",
    summary: "Projects you belong to",
    async run(ctx) {
      const { projects } = await (await ctx.client()).json<{ projects: Project[] }>("GET", "/projects");
      if (ctx.json) return ctx.data({ projects });
      ctx.out(table(["KEY", "ROLE", "NAME"], projects.map((p) => [p.key, p.role ?? "", p.name]), ctx.width));
    },
  },
  {
    name: "project view",
    args: "<project>",
    group: "Projects",
    summary: "Statuses, priorities, types, tags, fields and members",
    async run(ctx) {
      need(ctx, 1, "project key");
      const detail = await (await ctx.client()).json<ProjectDetail>("GET", `/projects/${path(ctx.args[0]!)}`);
      if (ctx.json) return ctx.data(detail);
      ctx.out(projectDetail(detail));
    },
  },
  {
    name: "sprint list",
    args: "<project>",
    group: "Sprints",
    summary: "A project's sprints with their progress",
    options: {
      state: { type: "string", short: "s", help: "open (planned and active), planned, active or closed" },
      limit: { type: "string", short: "L", help: "Most sprints to show (default 50)" },
    },
    async run(ctx) {
      need(ctx, 1, "project key");
      const result = await (await ctx.client()).json<{ sprints: Sprint[]; total: number }>(
        "GET", `/projects/${path(ctx.args[0]!)}/sprints`, { query: { state: str(ctx, "state"), limit: str(ctx, "limit") } },
      );
      if (ctx.json) return ctx.data(result);
      if (!result.sprints.length) return ctx.note("No sprints.");
      ctx.out(sprintTable(result.sprints, ctx.width));
      if (result.total > result.sprints.length) ctx.note(`${result.total - result.sprints.length} more; raise -L or narrow with --state.`);
    },
  },
  {
    name: "sprint view",
    args: "<project> [sprint...]",
    group: "Sprints",
    summary: "A sprint's progress and burndown (default: the active sprint)",
    async run(ctx) {
      need(ctx, 1, "project key");
      const detail = await (await ctx.client()).json<SprintDetail>("GET", sprintPath(ctx));
      if (ctx.json) return ctx.data(detail);
      ctx.out(sprintDetail(detail));
    },
  },
  {
    name: "sprint create",
    args: "<project> <name...>",
    group: "Sprints",
    summary: "Create a planned sprint",
    options: sprintOptions,
    async run(ctx) {
      need(ctx, 2, "project key and sprint name");
      const [project, ...name] = ctx.args;
      const created = await (await ctx.client()).json<Sprint>("POST", `/projects/${path(project!)}/sprints`, {
        json: { name: name.join(" "), ...sprintFieldsOf(ctx) },
      });
      if (ctx.json) return ctx.data(created);
      ctx.out(`Created ${sprintLine(created)}`);
    },
  },
  {
    name: "sprint edit",
    args: "<project> <sprint...>",
    group: "Sprints",
    summary: "Rename a sprint or change its goal and dates",
    options: {
      name: { type: "string", short: "n", help: "New name" },
      ...sprintOptions,
      clear: { type: "string", multiple: true, help: "Empty a field: goal, start or end" },
    },
    async run(ctx) {
      need(ctx, 2, "project key and sprint");
      const cleared: Record<string, null | string> = {};
      for (const field of strings(ctx, "clear")) {
        if (!["goal", "start", "end"].includes(field)) throw new UsageError("--clear takes goal, start or end.");
        cleared[field === "goal" ? "goal" : `${field}At`] = field === "goal" ? "" : null;
      }
      const json = { ...(str(ctx, "name") !== undefined ? { name: str(ctx, "name") } : {}), ...sprintFieldsOf(ctx), ...cleared };
      if (!Object.keys(json).length) throw new UsageError("Nothing to change. See `spectron sprint edit --help`.");
      const saved = await (await ctx.client()).json<Sprint>("PATCH", sprintPath(ctx), { json });
      if (ctx.json) return ctx.data(saved);
      ctx.out(sprintLine(saved));
    },
  },
  {
    name: "sprint start",
    args: "<project> <sprint...>",
    group: "Sprints",
    summary: "Start a planned sprint",
    async run(ctx) {
      need(ctx, 2, "project key and sprint");
      const started = await (await ctx.client()).json<Sprint>("POST", `${sprintPath(ctx)}/start`);
      if (ctx.json) return ctx.data(started);
      ctx.out(`Started ${sprintLine(started)}`);
    },
  },
  {
    name: "sprint close",
    args: "<project> [sprint...]",
    group: "Sprints",
    summary: "Close the active sprint, optionally carrying unfinished issues over",
    options: { "move-to": { type: "string", help: "A planned sprint the unfinished issues are also added to" } },
    async run(ctx) {
      need(ctx, 1, "project key");
      const moveTo = str(ctx, "move-to");
      const closed = await (await ctx.client()).json<Sprint & { carriedOver: { count: number; to: { name: string } | null } }>(
        "POST", `${sprintPath(ctx)}/close`, { json: moveTo ? { moveUnfinishedTo: moveTo } : {} },
      );
      if (ctx.json) return ctx.data(closed);
      ctx.out(`Closed ${sprintLine(closed)}`);
      if (closed.carriedOver.to) ctx.out(`${closed.carriedOver.count} unfinished ${closed.carriedOver.count === 1 ? "issue" : "issues"} added to ${closed.carriedOver.to.name}.`);
      // They may already be planned elsewhere, so this says only what was done here.
      else if (closed.issues.open) {
        const count = `${closed.issues.open} unfinished ${closed.issues.open === 1 ? "issue" : "issues"}`;
        ctx.note(moveTo
          ? `${count}: already in ${moveTo}, nothing to add.`
          : `${count} not carried over.`);
      }
    },
  },
  {
    name: "sprint delete",
    args: "<project> <sprint...>",
    group: "Sprints",
    summary: "Delete a sprint; its issues stay in the project",
    options: { yes: { type: "boolean", help: "Confirm the deletion" } },
    async run(ctx) {
      need(ctx, 2, "project key and sprint");
      const target = sprintPath(ctx);
      if (!flag(ctx, "yes") && (!ctx.io.stdin.isTTY || !/^y(es)?$/i.test(await prompt(ctx.io, "Delete this sprint? [y/N] "))))
        throw new UsageError("Pass --yes to confirm deletion.");
      const result = await (await ctx.client()).json<{ deleted: { name: string } }>("DELETE", target);
      if (ctx.json) return ctx.data(result);
      ctx.out(`Deleted ${result.deleted.name}.`);
    },
  },
  {
    name: "issue list",
    group: "Issues",
    summary: "Search issues",
    options: {
      project: { type: "string", short: "p", help: "Project keys, comma-separated (default: all yours)" },
      status: { type: "string", short: "s", help: "Status names, comma-separated" },
      category: {
        type: "string",
        short: "c",
        help: "Status categories: opened, in_progress, blocked, cancelled, finished",
      },
      assignee: { type: "string", short: "a", help: "me, none, an email or a member id" },
      search: { type: "string", short: "q", help: "Text in the title" },
      sprint: { type: "string", help: "active, none (in no planned or active sprint), or a sprint name" },
      "created-after": { type: "string", help: "Created on or after (date or date-time)" },
      "created-before": { type: "string", help: "Created before" },
      "updated-after": { type: "string", help: "Updated on or after" },
      "updated-before": { type: "string", help: "Updated before" },
      "resolved-after": { type: "string", help: "Completed on or after (date or date-time)" },
      "resolved-before": { type: "string", help: "Completed before" },
      "due-after": { type: "string", help: "Due on or after" },
      "due-before": { type: "string", help: "Due before" },
      "start-after": { type: "string", help: "Starting on or after" },
      "start-before": { type: "string", help: "Starting before" },
      sort: { type: "string", help: "created, updated, due, start, key or rank (board order); prefix - for descending (default -updated)" },
      limit: { type: "string", short: "L", help: "Most issues to return (default 50)" },
      cursor: { type: "string", help: "Continue from a previous --json nextCursor" },
    },
    async run(ctx) {
      const limit = Number(str(ctx, "limit") ?? 50);
      if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit must be a positive whole number.");
      const query: Query = {
        project: str(ctx, "project"),
        status: str(ctx, "status"),
        statusCategory: str(ctx, "category"),
        assignee: str(ctx, "assignee"),
        q: str(ctx, "search"),
        sprint: str(ctx, "sprint"),
        sort: str(ctx, "sort"),
      };
      for (const [option, param] of [
        ["created-after", "createdAfter"],
        ["created-before", "createdBefore"],
        ["updated-after", "updatedAfter"],
        ["updated-before", "updatedBefore"],
        ["resolved-after", "resolvedAfter"],
        ["resolved-before", "resolvedBefore"],
        ["due-after", "dueAfter"],
        ["due-before", "dueBefore"],
        ["start-after", "startAfter"],
        ["start-before", "startBefore"],
      ] as const)
        query[param] = str(ctx, option);
      const client = await ctx.client();
      const { items: issues, nextCursor } = await collect(
        async (cursor, pageSize) => {
          const page = await client.json<{ issues: Issue[]; nextCursor: string | null }>("GET", "/issues", {
            query: { ...query, limit: pageSize, cursor },
          });
          return { items: page.issues, nextCursor: page.nextCursor };
        },
        limit,
        str(ctx, "cursor"),
      );
      if (ctx.json) return ctx.data({ issues, nextCursor });
      if (!issues.length) return ctx.note("No issues match.");
      ctx.out(issueTable(issues, ctx.width));
      if (nextCursor) ctx.note(`More issues match. Raise --limit or pass --cursor ${nextCursor}`);
    },
  },
  {
    name: "issue view",
    args: "<issue>",
    group: "Issues",
    summary: "An issue with its description and fields",
    options: { comments: { type: "boolean", help: "Include comments" } },
    async run(ctx) {
      const ref = issueRef(ctx);
      const client = await ctx.client();
      const issue = await client.json<Issue>("GET", `/issues/${path(ref)}`);
      const comments = flag(ctx, "comments") ? await allComments(client, issue.id) : undefined;
      if (ctx.json) return ctx.data(comments ? { ...issue, comments } : issue);
      ctx.out(issueDetail(issue));
      if (comments?.length) ctx.out(`\nComments:\n\n${comments.map(commentText).join("\n\n")}`);
    },
  },
  {
    name: "issue create",
    group: "Issues",
    summary: "Create an issue",
    options: {
      project: { type: "string", short: "p", help: "Project key (required)" },
      ...fieldOptions,
      attach: { type: "string", multiple: true, help: "File to attach; repeat for several" },
    },
    async run(ctx) {
      const project = str(ctx, "project");
      if (!project) throw new UsageError("Pass the project with --project.");
      const body = await issueFields(ctx);
      if (!body.title) throw new UsageError("Pass a title with --title.");
      const attachments: string[] = [];
      for (const file of await readableFiles(ctx, strings(ctx, "attach")))
        attachments.push((await uploadFile(ctx, `/projects/${path(project)}/files`, file)).id);
      const issue = await (await ctx.client()).json<Issue>("POST", "/issues", {
        json: { project, ...body, ...(attachments.length ? { attachments } : {}) },
      });
      if (ctx.json) return ctx.data(issue);
      ctx.out(`Created ${issueLine(issue)}`);
    },
  },
  {
    name: "issue edit",
    args: "<issue>",
    group: "Issues",
    summary: "Change an issue's fields",
    options: {
      ...fieldOptions,
      tag: { type: "string", multiple: true, help: "Replace all tags; repeat for several" },
      "add-tag": { type: "string", multiple: true, help: "Add a tag; repeat for several" },
      "remove-tag": { type: "string", multiple: true, help: "Remove a tag; repeat for several" },
      sprint: { type: "string", multiple: true, help: "Replace all sprints; repeat for several" },
      "add-sprint": { type: "string", multiple: true, help: "Add to a sprint (name, or active); repeat for several" },
      "remove-sprint": { type: "string", multiple: true, help: "Take out of a sprint; repeat for several" },
      clear: {
        type: "string",
        multiple: true,
        help: `Empty a field: ${Object.keys(CLEARABLE).join(", ")}`,
      },
      "expected-updated-at": {
        type: "string",
        help: "Fail with a conflict if the issue changed since this updatedAt",
      },
    },
    async run(ctx) {
      const ref = issueRef(ctx);
      const body = await issueFields(ctx);
      for (const name of strings(ctx, "clear")) {
        const entry = Object.hasOwn(CLEARABLE, name) ? CLEARABLE[name] : undefined;
        if (!entry) throw new UsageError(`Can't clear "${name}". Clearable: ${Object.keys(CLEARABLE).join(", ")}.`);
        if (entry[0] in body) throw new UsageError(`--clear ${name} conflicts with setting it.`);
        body[entry[0]] = entry[1];
      }
      const expected = str(ctx, "expected-updated-at");
      if (expected !== undefined) body.expectedUpdatedAt = expected;
      const add = strings(ctx, "add-tag");
      const remove = strings(ctx, "remove-tag");
      const adjustTags = add.length > 0 || remove.length > 0;
      // Usage errors come before any request, so they exit 2 even when signed out.
      if (adjustTags && "tags" in body)
        throw new UsageError("Use --add-tag/--remove-tag or --tag/--clear tags, not both.");
      const addSprints = strings(ctx, "add-sprint");
      const removeSprints = strings(ctx, "remove-sprint");
      const adjustSprints = addSprints.length > 0 || removeSprints.length > 0;
      if (adjustSprints && "sprints" in body)
        throw new UsageError("Use --add-sprint/--remove-sprint or --sprint/--clear sprints, not both.");
      if (!adjustTags && !adjustSprints && !Object.keys(body).some((key) => key !== "expectedUpdatedAt"))
        throw new UsageError("Nothing to change. Pass at least one field; see `spectron issue edit --help`.");
      const client = await ctx.client();
      if (adjustTags || adjustSprints) {
        const current = await client.json<Issue>("GET", `/issues/${path(ref)}`);
        const lower = (name: string) => name.toLowerCase();
        if (adjustTags) {
          const removed = new Set(remove.map(lower));
          const tags = (current.tags ?? []).filter((tag) => !removed.has(lower(tag)));
          for (const tag of add) if (!tags.some((t) => lower(t) === lower(tag))) tags.push(tag);
          body.tags = tags;
        }
        if (adjustSprints) {
          // Sprints are kept by id: names can repeat, and the server reads `active` and names for the added ones.
          const removed = new Set(removeSprints.map(lower));
          const kept = (current.sprints ?? []).filter(
            (sprint) => !removed.has(lower(sprint.name)) && !removed.has(lower(sprint.id)) && !(removed.has("active") && sprint.state === "active"),
          );
          body.sprints = [...kept.map((sprint) => sprint.id), ...addSprints];
        }
        // Read-modify-write: refuse if someone changed the issue meanwhile.
        body.expectedUpdatedAt ??= current.updatedAt;
      }
      const issue = await client.json<Issue>("PATCH", `/issues/${path(ref)}`, { json: body });
      if (ctx.json) return ctx.data(issue);
      ctx.out(`Updated ${issueLine(issue)}`);
    },
  },
  {
    name: "issue status",
    args: "<issue> <status...>",
    // A status may be given by its id, as its only argument.
    idArgs: (count) => (count === 2 ? 2 : 1),
    group: "Issues",
    summary: "Move an issue to another status",
    async run(ctx) {
      need(ctx, 2, "issue key and status name");
      const [ref, ...status] = ctx.args;
      const issue = await (await ctx.client()).json<Issue>("PATCH", `/issues/${path(ref!)}`, {
        json: { status: status.join(" ") },
      });
      if (ctx.json) return ctx.data(issue);
      ctx.out(`${issue.key} → ${issue.status.name}`);
    },
  },
  {
    name: "issue reorder",
    args: "<issue>",
    group: "Issues",
    summary: "Move an issue up or down its board column; nothing else changes",
    options: {
      above: { type: "string", help: "Put it right above this issue (same status)" },
      below: { type: "string", help: "Put it right below this issue (same status)" },
      top: { type: "boolean", help: "Send it to the top of its column" },
      bottom: { type: "boolean", help: "Send it to the bottom of its column" },
    },
    async run(ctx) {
      const ref = issueRef(ctx);
      const above = str(ctx, "above");
      const below = str(ctx, "below");
      const places = [
        above !== undefined && { above },
        below !== undefined && { below },
        flag(ctx, "top") && { to: "top" },
        flag(ctx, "bottom") && { to: "bottom" },
      ].filter((place) => place !== false);
      if (places.length !== 1) throw new UsageError("Choose one of --above, --below, --top or --bottom.");
      const issue = await (await ctx.client()).json<Issue>("POST", `/issues/${path(ref)}/reorder`, { json: places[0] });
      if (ctx.json) return ctx.data(issue);
      const where = above !== undefined ? `above ${shownKey(above)}` : below !== undefined ? `below ${shownKey(below)}` : `to the ${flag(ctx, "top") ? "top" : "bottom"}`;
      ctx.out(`Moved ${issue.key} ${where} in ${issue.status.name}.`);
    },
  },
  {
    name: "issue assign",
    args: "<issue> <person>",
    group: "Issues",
    summary: "Assign an issue: me, an email, a member id, or none",
    async run(ctx) {
      need(ctx, 2, "issue key and person (me, email, member id or none)");
      const [ref, person] = ctx.args as [string, string];
      const issue = await (await ctx.client()).json<Issue>("PATCH", `/issues/${path(ref)}`, {
        json: { assignee: person.toLowerCase() === "none" ? null : person },
      });
      if (ctx.json) return ctx.data(issue);
      ctx.out(`${issue.key} → ${issue.assignee ? personLabel(issue.assignee) : "unassigned"}`);
    },
  },
  {
    name: "issue comment",
    args: "<issue> [text...]",
    group: "Issues",
    summary: "Comment on an issue; mention people with <@email>",
    options: {
      "body-file": { type: "string", short: "F", help: "Read the comment from a file, or - for stdin" },
      "reply-to": { type: "string", help: "Comment id to reply to" },
      attach: { type: "string", multiple: true, help: "File to attach; repeat for several" },
    },
    async run(ctx) {
      const ref = issueRef(ctx);
      const file = str(ctx, "body-file");
      const inline = ctx.args.slice(1).join(" ");
      if (file !== undefined && inline) throw new UsageError("Pass the comment as text or with --body-file, not both.");
      const body = file !== undefined ? await readText(ctx.io, file) : inline;
      const files = await readableFiles(ctx, strings(ctx, "attach"));
      if (!body.trim() && !files.length) throw new UsageError("Write a comment, or attach a file.");
      const client = await ctx.client();
      const attachments: string[] = [];
      if (files.length) {
        const issue = await client.json<Issue>("GET", `/issues/${path(ref)}`);
        for (const f of files) attachments.push((await uploadFile(ctx, `/projects/${issue.project.id}/files`, f)).id);
      }
      const reply = str(ctx, "reply-to");
      const comment = await client.json<Comment>("POST", `/issues/${path(ref)}/comments`, {
        json: { body, attachments, ...(reply !== undefined ? { parentId: reply } : {}) },
      });
      if (ctx.json) return ctx.data(comment);
      ctx.out(`Commented on ${shownKey(ref)} (${comment.id}).`);
    },
  },
  {
    name: "issue comments",
    args: "<issue>",
    group: "Issues",
    summary: "Comments on an issue, oldest first",
    options: { "replies-to": { type: "string", help: "Show replies to this comment id instead" } },
    async run(ctx) {
      const ref = issueRef(ctx);
      const comments = await allComments(await ctx.client(), ref, str(ctx, "replies-to"));
      if (ctx.json) return ctx.data({ comments });
      if (!comments.length) return ctx.note("No comments yet.");
      ctx.out(comments.map(commentText).join("\n\n"));
    },
  },
  {
    name: "issue attach",
    args: "<issue> <file>...",
    group: "Issues",
    summary: "Upload files and attach them to an issue",
    async run(ctx) {
      need(ctx, 2, "issue key and at least one file");
      const [ref, ...files] = ctx.args as [string, ...string[]];
      const attached: StoredFile[] = [];
      for (const file of await readableFiles(ctx, files))
        attached.push(await uploadFile(ctx, `/issues/${path(ref)}/attachments`, file));
      if (ctx.json) return ctx.data({ attachments: attached });
      ctx.out(fileTable(attached, ctx.width));
    },
  },
  {
    name: "issue attachments",
    args: "<issue>",
    group: "Issues",
    summary: "Files attached to an issue",
    async run(ctx) {
      const ref = issueRef(ctx);
      const { attachments } = await (await ctx.client()).json<{ attachments: StoredFile[] }>(
        "GET",
        `/issues/${path(ref)}/attachments`,
      );
      if (ctx.json) return ctx.data({ attachments });
      if (!attachments.length) return ctx.note("No attachments.");
      ctx.out(fileTable(attachments, ctx.width));
    },
  },
  {
    name: "issue links",
    args: "<issue>",
    group: "Issues",
    summary: "Issues linked to an issue",
    async run(ctx) {
      const ref = issueRef(ctx);
      const { links } = await (await ctx.client()).json<{ links: IssueLink[] }>("GET", `/issues/${path(ref)}/links`);
      if (ctx.json) return ctx.data({ links });
      if (!links.length) return ctx.note("No linked issues.");
      ctx.out(linkTable(links, ctx.width));
    },
  },
  {
    name: "issue link",
    args: "<issue> <other-issue>",
    group: "Issues",
    summary: "Link two issues, in one project or across projects",
    async run(ctx) {
      need(ctx, 2, "two issue keys, e.g. SP-12 SP-13");
      const [ref, target] = ctx.args as [string, string];
      const link = await (await ctx.client()).json<IssueLink>("POST", `/issues/${path(ref)}/links`, { json: { target } });
      if (ctx.json) return ctx.data(link);
      ctx.out(`Linked ${shownKey(ref)} and ${link.issue?.key ?? shownKey(target)}.`);
    },
  },
  {
    name: "issue unlink",
    args: "<issue> <other-issue>",
    group: "Issues",
    summary: "Remove the link between two issues",
    async run(ctx) {
      need(ctx, 2, "two issue keys, e.g. SP-12 SP-13");
      const [ref, target] = ctx.args as [string, string];
      const { links } = await (await ctx.client()).json<{ links: IssueLink[] }>(
        "DELETE",
        `/issues/${path(ref)}/links/${path(target)}`,
      );
      if (ctx.json) return ctx.data({ links });
      ctx.out(`Unlinked ${shownKey(ref)} and ${shownKey(target)}.`);
    },
  },
  {
    name: "file upload",
    args: "<project> <file>...",
    group: "Files",
    summary: "Upload files to a project without attaching them",
    async run(ctx) {
      need(ctx, 2, "project key and at least one file");
      const [project, ...files] = ctx.args as [string, ...string[]];
      const uploaded: StoredFile[] = [];
      for (const file of await readableFiles(ctx, files))
        uploaded.push(await uploadFile(ctx, `/projects/${path(project)}/files`, file));
      if (ctx.json) return ctx.data({ files: uploaded });
      ctx.out(fileTable(uploaded, ctx.width));
    },
  },
  {
    name: "file download",
    args: "<file-url | project file-id>",
    maxArgs: 2,
    // A project and a file id; a URL alone is never an id.
    idArgs: (count) => (count === 2 ? 2 : 0),
    group: "Files",
    summary: "Download a file",
    options: {
      output: { type: "string", short: "o", help: "Where to save it; - for stdout (default: its name, here)" },
      force: { type: "boolean", help: "Overwrite an existing file" },
    },
    async run(ctx) {
      need(ctx, 1, "file URL, or project key and file id");
      const target =
        ctx.args.length >= 2 ? `/projects/${path(ctx.args[0]!)}/files/${path(ctx.args[1]!)}` : ctx.args[0]!;
      const client = await ctx.client();
      const response = await client.send("GET", target, { headers: { accept: "*/*" } });
      if (!response.body) throw new ApiFailure(0, "empty_response", "The server sent no file.");
      const output = str(ctx, "output");
      const fallback = basename(new URL(response.url || "http://x/file").pathname);
      const name =
        output ?? dispositionName(response.headers.get("content-disposition")) ?? (fallback || "download");
      const destination = resolve(ctx.io.cwd, name);
      const exists = () =>
        new UsageError(`${name} already exists. Pass --force to overwrite it, or -o to choose another name.`);
      // lstat: a dangling symlink still occupies the name.
      if (output !== "-" && !flag(ctx, "force") && (await lstat(destination).catch(() => null))) {
        await response.body.cancel().catch(() => {});
        throw exists();
      }
      // Iterating the web stream directly: Readable.fromWeb reports a broken
      // transfer as an uncaught error on top of rejecting the pipeline.
      const body = Readable.from(response.body as unknown as AsyncIterable<Uint8Array>, { objectMode: false });
      if (output === "-") {
        await pipeline(body, ctx.io.stdout, { end: false });
        return;
      }
      // Download beside the destination and publish it only once complete,
      // so an interrupted transfer never leaves or clobbers a partial file.
      const partial = join(dirname(destination), `.spectron-${randomBytes(6).toString("hex")}.part`);
      try {
        await pipeline(body, createWriteStream(partial, { flags: "wx" }));
        if (flag(ctx, "force")) await rename(partial, destination);
        else await publishNew(partial, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw exists();
        throw error;
      } finally {
        await rm(partial, { force: true });
      }
      if (ctx.json) return ctx.data({ path: destination });
      ctx.out(`Saved ${name}.`);
    },
  },
  {
    name: "upgrade",
    group: "Advanced",
    summary: "Switch this CLI to the build its server serves",
    options: {
      check: { type: "boolean", help: "Only say whether the server serves a different build" },
    },
    async run(ctx) {
      const { io } = ctx;
      if (!io.bundle || !io.defaultURL)
        throw new UsageError(
          "This CLI wasn't installed with the Spectron installer, so it can't update itself. Install it with `curl -fsSL <server>/cli/install.sh | sh` (Windows: `irm <server>/cli/install.ps1 | iex`), or rebuild it from source.",
        );
      const options = { server: normalizeURL(io.defaultURL), bundle: io.bundle, fetch: io.fetch, userAgent: userAgent() };
      const { manifest, current, upToDate } = await checkForUpgrade(options);
      const report = (status: "current" | "available" | "updated", text: string) =>
        ctx.json ? ctx.data({ status, version: VERSION, latest: manifest.version, server: options.server }) : ctx.out(text);
      // "Update" means matching the server's build, which may be a rollback
      // or a rebuild of the same version.
      if (upToDate) return report("current", `spectron ${VERSION} matches ${options.server}.`);
      if (flag(ctx, "check"))
        return report("available", `${options.server} serves spectron ${manifest.version} (this is ${VERSION}). Run \`spectron upgrade\` to switch.`);
      await installUpgrade({ ...options, checked: current, installServer: io.defaultURL }, manifest);
      report("updated", `Updated spectron ${VERSION} → ${manifest.version}.`);
    },
  },
  {
    name: "api",
    args: "<path>",
    idArgs: 0,
    group: "Advanced",
    summary: "Call any /api/v1 endpoint, e.g. spectron api /issues/SP-12",
    options: {
      method: { type: "string", short: "X", help: "HTTP method (default GET, or POST with --data)" },
      data: { type: "string", short: "d", help: "JSON body; @file reads a file, @- reads stdin" },
    },
    async run(ctx) {
      need(ctx, 1, "path, e.g. /me");
      const raw = str(ctx, "data");
      let json: unknown;
      if (raw !== undefined) {
        const text = raw.startsWith("@") ? await readText(ctx.io, raw.slice(1)) : raw;
        try {
          json = JSON.parse(text);
        } catch {
          throw new UsageError("--data must be JSON.");
        }
      }
      const method = (str(ctx, "method") ?? (json === undefined ? "GET" : "POST")).toUpperCase();
      // The client accepts /issues, issues, /api/v1/issues or a full URL on this server.
      const response = await (await ctx.client()).send(method, ctx.args[0]!, {
        ...(json === undefined ? {} : { json }),
        headers: { accept: "*/*" },
      });
      if ((response.headers.get("content-type") ?? "").includes("application/json"))
        return ctx.data(await response.json());
      if (response.body)
        await pipeline(Readable.from(response.body as unknown as AsyncIterable<Uint8Array>, { objectMode: false }), ctx.io.stdout, {
          end: false,
        });
    },
  },
  ...webhookCommands,
];

const aliases: Record<string, string> = { whoami: "auth status", login: "auth login", logout: "auth logout" };

type Me = { user: { id: string; name: string; email: string }; token: { id: string; name: string }; projects: Project[] };

async function allComments(client: Client, ref: string, parentId?: string) {
  const { items } = await collect(async (cursor) => {
    const page = await client.json<{ comments: Comment[]; nextCursor: string | null }>(
      "GET",
      `/issues/${path(ref)}/comments`,
      { query: { cursor, parentId } },
    );
    return { items: page.comments, nextCursor: page.nextCursor };
  });
  return items;
}

/**
 * Moves a finished download into place without replacing anything at the
 * destination, a dangling symlink included. A hard link fails atomically if
 * the name is taken; filesystems without hard links get an exclusive copy,
 * which fails the same way.
 */
async function publishNew(partial: string, destination: string) {
  try {
    await link(partial, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "ENOSYS") throw error;
    await copyFile(partial, destination, constants.COPYFILE_EXCL);
  }
}

/** The file name from Content-Disposition, reduced to a bare name. */
function dispositionName(header: string | null) {
  if (!header) return null;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  let name: string | undefined;
  try {
    name = encoded ? decodeURIComponent(encoded) : undefined;
  } catch {
    name = undefined;
  }
  name ??= /filename="([^"]*)"/i.exec(header)?.[1];
  const safe = name ? basename(name.replaceAll("\\", "/")) : "";
  return safe && safe !== "." && safe !== ".." ? safe : null;
}

/**
 * A Spectron id that starts with a dash. Ids are 21 characters of NanoID's
 * alphabet; new ones avoid the dash, but one in 64 of the older ones has it.
 */
const dashId = /^-[A-Za-z0-9_-]{20}$/;

/**
 * parseArgs refuses a value that starts with a dash (`--sort -updated`).
 * Glue such a value to its option unless it is itself a known flag.
 *
 * It also reads an id that starts with a dash (`issue view -_x…`) as options
 * and fails on the first letter it does not know. An argument of the shape of
 * an id that has no reading as this command's options, and is not an option of
 * another command, is held back in `ids`,
 * and a placeholder takes its place among the arguments; `run` puts it back
 * where the command takes an id (`idArgs`) and refuses it as an unknown option
 * anywhere else, so a mistyped option never becomes comment text. NUL cannot
 * occur in a real argument, so the placeholder never collides with one.
 *
 * Whatever parseArgs accepts as options stays options, so every command line
 * that worked before means the same. That leaves out an id that starts with
 * one of the command's short options (`-t…` for `issue edit`): it goes after
 * `--`, like any argument that starts with a dash.
 */
function prepareArgs(args: string[], specs: Record<string, OptionSpec>) {
  const flags = new Set(
    Object.entries(specs).flatMap(([name, spec]) => [`--${name}`, ...(spec.short ? [`-${spec.short}`] : [])]),
  );
  const shorts = new Map(Object.values(specs).flatMap((spec) => (spec.short ? [[spec.short, spec.type] as const] : [])));
  /**
   * Whether parseArgs takes it as options: a long name, or short flags run
   * together. A string flag among them takes the rest as its value, and a dash
   * after boolean flags ends the options (parseArgs expands it to `--`).
   */
  const readsAsOptions = (arg: string) => {
    if (arg.startsWith("--")) return flags.has(arg);
    for (const letter of arg.slice(1)) {
      const type = shorts.get(letter);
      if (type !== "boolean") return type === "string" || letter === "-";
    }
    return true;
  };
  /** `--`, or boolean short flags run together and then a dash, which parseArgs expands to `--`: arguments from here on. */
  const endsOptions = (arg: string) => {
    if (arg === "--") return true;
    if (arg.startsWith("--") || !arg.startsWith("-")) return false;
    const end = [...arg.slice(1)].findIndex((letter) => shorts.get(letter) !== "boolean");
    return end > 0 && arg[end + 1] === "-";
  };
  /** Short flags run together that end in a string flag: it takes the next argument as its value. */
  const awaitsValue = (arg: string | undefined) => {
    if (!arg || arg.length < 3 || !arg.startsWith("-") || arg.startsWith("--")) return false;
    const letters = [...arg.slice(1)];
    return letters.slice(0, -1).every((letter) => shorts.get(letter) === "boolean") && shorts.get(letters.at(-1)!) === "string";
  };
  /** The long name of a string option, for `--name` or its `-x` short form. */
  const valueOption = (arg: string) => {
    const name = arg.startsWith("--")
      ? arg.slice(2)
      : Object.entries(specs).find(([, s]) => s.short && `-${s.short}` === arg)?.[0];
    return name && Object.hasOwn(specs, name) && specs[name]!.type === "string" ? name : undefined;
  };
  const out: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const next = args[i + 1];
    if (endsOptions(arg)) {
      out.push(...args.slice(i));
      break;
    }
    const name = valueOption(arg);
    const looksLikeFlag = next !== undefined && (next === "--" || flags.has(next.split("=")[0]!));
    if (name && next !== undefined && next.startsWith("-") && next !== "-" && !looksLikeFlag) {
      // `-d=-x` would parse as "=-x"; the long form keeps the value intact.
      out.push(`--${name}=${next}`);
      i++;
    } else if (dashId.test(arg) && !readsAsOptions(arg) && !everyFlag.has(arg) && !awaitsValue(out.at(-1)))
      out.push(`\0${ids.push(arg) - 1}`);
    else out.push(arg);
  }
  return { args: out, ids };
}

const ALLOW_EMPTY = new Set(["description"]);

const userAgent = () => `spectron-cli/${VERSION} node/${process.versions.node}`;

const globalOptions: Record<string, OptionSpec> = {
  json: { type: "boolean", help: "Print the API's JSON response" },
  help: { type: "boolean", short: "h", help: "Show help" },
};

/** The long name of every option of every command: one given to the wrong command is a mistake, never an id. */
const everyFlag = new Set(
  [globalOptions, ...commands.map((command) => command.options ?? {})].flatMap((specs) => Object.keys(specs).map((name) => `--${name}`)),
);

function commandHelp(command: Command) {
  const options = { ...command.options, ...globalOptions };
  const rows = Object.entries(options).map(([name, spec]) => [
    `${spec.short ? `-${spec.short}, ` : "    "}--${name}${spec.type === "string" ? " <value>" : ""}`,
    spec.help,
  ]);
  return [
    `${command.summary}.`,
    "",
    `Usage: spectron ${command.name}${command.args ? ` ${command.args}` : ""} [options]`,
    "",
    "Options:",
    table(["", ""], rows).split("\n").slice(1).map((line) => `  ${line}`).join("\n"),
    ...(command.args ? ["", "Put an argument that starts with a dash after `--`, for example an id: `-- -tQ3…`."] : []),
  ].join("\n");
}

function mainHelp() {
  const groups = new Map<string, Command[]>();
  for (const c of commands) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
  const width = Math.max(...commands.map((c) => c.name.length)) + 2;
  return [
    "Work with Spectron issues from the terminal.",
    "",
    "Usage: spectron <command> [options]",
    ...[...groups].flatMap(([group, list]) => [
      "",
      `${group}:`,
      ...list.map((c) => `  ${c.name.padEnd(width)}${c.summary}`),
    ]),
    "",
    "Add --json to any command for machine-readable output, and --help for its options.",
    "Issues are addressed by Spectron key (SP-12); people by me, email or member id.",
    "SPECTRON_URL and SPECTRON_TOKEN override the saved login.",
  ].join("\n");
}

/** Runs one invocation and returns the exit code. */
export async function run(argv: string[], io: IO): Promise<number> {
  // Until the arguments are parsed, a --json before any `--` decides how errors print.
  const terminator = argv.indexOf("--");
  let json = (terminator === -1 ? argv : argv.slice(0, terminator)).includes("--json");
  const fail = (code: number, message: string, details: { status?: number; code: string } = { code: code === 2 ? "usage" : "error" }) => {
    io.stderr.write(json ? `${JSON.stringify({ error: { message, ...details } })}\n` : `error: ${message}\n`);
    return code;
  };
  const first = argv[0];
  if (!first || first === "--help" || first === "-h" || first === "help") {
    io.stdout.write(`${mainHelp()}\n`);
    return first ? 0 : 2;
  }
  if (first === "--version" || first === "-v" || first === "version") {
    io.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const alias = Object.hasOwn(aliases, first) ? aliases[first] : undefined;
  const words = alias ? [...alias.split(" "), ...argv.slice(1)] : argv;
  const command =
    commands.find((c) => c.name === `${words[0]} ${words[1]}`) ?? commands.find((c) => c.name === words[0]);
  if (!command) {
    const group = commands.filter((c) => c.name.startsWith(`${first} `));
    if (group.length && (argv.length === 1 || argv[1] === "--help" || argv[1] === "-h")) {
      io.stdout.write(`${group.map((c) => `spectron ${c.name.padEnd(20)}${c.summary}`).join("\n")}\n`);
      return argv.length === 1 ? 2 : 0;
    }
    return fail(2, `Unknown command "${words.slice(0, 2).join(" ")}". Run \`spectron --help\` for the list.`);
  }
  const rest = words.slice(command.name.split(" ").length);
  const specs = { ...command.options, ...globalOptions };
  const maxArgs =
    command.maxArgs ?? (command.args?.includes("...") ? Infinity : (command.args?.match(/[<[]/g) ?? []).length);
  const prepared = prepareArgs(rest, specs);
  let parsed;
  try {
    parsed = parseArgs({
      args: prepared.args,
      allowPositionals: true,
      strict: true,
      options: Object.fromEntries(
        Object.entries(specs).map(([name, { type, short, multiple }]) => [
          name,
          { type, ...(short ? { short } : {}), ...(multiple ? { multiple } : {}) },
        ]),
      ),
    });
  } catch (error) {
    return fail(2, `${(error as Error).message.split("\n")[0]} Run \`spectron ${command.name} --help\` for its options.`);
  }
  const held = (arg: string) => (arg.startsWith("\0") ? prepared.ids[Number(arg.slice(1))] : undefined);
  const positionals = parsed.positionals.map((arg) => held(arg) ?? arg);
  // An id that starts with a dash only where the command takes an id; anywhere else it is what it was before.
  const list = (command.args?.match(/[<[][^>\]]*[>\]](\.\.\.)?/g) ?? []).findIndex((slot) => slot.includes("..."));
  const idArgs =
    typeof command.idArgs === "function"
      ? command.idArgs(positionals.length)
      : (command.idArgs ?? (list === -1 ? maxArgs : list));
  const stray = parsed.positionals.find((arg, slot) => held(arg) !== undefined && slot >= idArgs);
  if (stray !== undefined)
    return fail(2, `Unknown option '${held(stray)}'. Run \`spectron ${command.name} --help\` for its options.`);
  json = parsed.values.json === true;
  if (parsed.values.help) {
    io.stdout.write(`${commandHelp(command)}\n`);
    return 0;
  }
  // An empty value (often an unset shell variable) would silently widen a
  // filter or drop a safety check, so it is an error. Only text may be empty.
  for (const [name, value] of Object.entries(parsed.values))
    if ((value === "" || (Array.isArray(value) && value.includes(""))) && !ALLOW_EMPTY.has(name))
      return fail(2, `--${name} needs a value.`);
  if (positionals.length > maxArgs)
    return fail(
      2,
      `Unexpected argument "${positionals[maxArgs]}". Usage: spectron ${command.name}${command.args ? ` ${command.args}` : ""}. Quote values that contain spaces.`,
    );
  const width = io.stdout.isTTY ? io.stdout.columns : undefined;
  let clientPromise: Promise<Client> | undefined;
  const ctx: Context = {
    io,
    values: parsed.values as Values,
    args: positionals,
    json,
    width,
    out: (text) => void io.stdout.write(`${text}\n`),
    data: (value) => void io.stdout.write(`${JSON.stringify(value, null, 2)}\n`),
    note: (text) => void io.stderr.write(`${text}\n`),
    // Resolved once, so every request of one command goes to the same server
    // even if another terminal signs in elsewhere meanwhile.
    client: () => (clientPromise ??= resolveClient()),
  };
  async function resolveClient() {
    const { url, token, problem } = await resolveCredentials(io.env);
    if (problem) throw new ApiFailure(401, "not_signed_in", problem);
    if (!url || !token)
      throw new ApiFailure(
        401,
        "not_signed_in",
        `Not signed in. Run \`spectron auth login\` with a personal access token. ${TOKEN_HELP}`,
      );
    return createClient({ url, token, fetch: io.fetch, userAgent: userAgent() });
  }
  try {
    await command.run(ctx);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) return fail(2, error.message);
    if (error instanceof ApiFailure) {
      const message =
        error.status === 401 && error.code !== "not_signed_in" && error.code !== "upgrade_unavailable"
          ? `The server rejected the token: it may be revoked or expired, or the account's email isn't verified. Run \`spectron auth login\` with a new one. ${TOKEN_HELP}`
          : error.message;
      // `status` only when a server actually answered; local failures carry just a code.
      const answered = error.status > 0 && error.code !== "not_signed_in";
      // 4 is for the token; the upgrade routes take none.
      const signedOut = error.status === 401 && error.code !== "upgrade_unavailable";
      const invalidWebhookInput = command.group === webhookGroup && error.status === 422;
      const exit = signedOut ? 4 : invalidWebhookInput ? 2 : 1;
      return fail(exit, message, {
        ...(answered ? { status: error.status } : {}),
        code: error.code,
      });
    }
    return fail(1, error instanceof Error ? error.message : String(error));
  }
}
