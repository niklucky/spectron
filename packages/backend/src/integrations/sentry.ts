import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { schema as s, type Database } from "@spectron/db";
import {
  ISSUE_TITLE_MAX_LENGTH,
  SENTRY_DEFAULT_BASE_URL,
  type CommentBody,
  type IssueTrigger,
  type SentryConnection,
  type SentryConnectionInput,
  type SentryIntegrationInput,
  type SentryStatus,
} from "@spectron/shared";
import { issueAccess, IssueInputError } from "../issues";
import { ProjectAccessError } from "../projects";
import { decryptGitToken, encryptGitToken } from "../git/credentials";
import { historyChanges } from "../history-changes";
import { enqueueExport } from "./export-events";
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Integration = typeof s.sentryIntegration.$inferSelect;
type Fetch = typeof fetch;

export class SentryApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const slug = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const MAX_ATTEMPTS = 8;
const WEBHOOK_MAX_BYTES = 1024 * 1024;

/** sentry.io and its regional hosts only, so a project owner can't point the server elsewhere. */
export function sentryBaseUrl(value: string) {
  let url: URL;
  try { url = new URL(value.trim() || SENTRY_DEFAULT_BASE_URL); } catch { throw new IssueInputError("Enter the Sentry address, such as https://sentry.io."); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash
    || !(url.hostname === "sentry.io" || /^[a-z]{2}\.sentry\.io$/.test(url.hostname)))
    throw new IssueInputError("Use https://sentry.io or your Sentry region, such as https://de.sentry.io.");
  return url.origin;
}

/** The webhook's Sentry issue, as far as Spectron reads it. Everything else is ignored. */
type SentryIssuePayload = {
  id: string;
  shortId: string | null;
  title: string;
  culprit: string | null;
  level: string | null;
  platform: string | null;
  project: string | null;
  firstSeen: string | null;
  count: string | null;
  userCount: number | null;
  errorType: string | null;
  errorValue: string | null;
  url: string | null;
};
const str = (value: unknown, max = 2000) => typeof value === "string" && value.trim() ? value.slice(0, max) : null;
function readIssue(value: unknown): SentryIssuePayload | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const id = typeof v.id === "number" ? String(v.id) : str(v.id, 64);
  if (!id || !/^\d+$/.test(id)) return null;
  const project = v.project && typeof v.project === "object" ? (v.project as Record<string, unknown>) : {};
  const metadata = v.metadata && typeof v.metadata === "object" ? (v.metadata as Record<string, unknown>) : {};
  return {
    id,
    shortId: str(v.shortId, 100),
    title: str(v.title, 4000) ?? "Sentry issue",
    culprit: str(v.culprit, 1000),
    level: str(v.level, 32),
    platform: str(v.platform, 64),
    project: str(project.slug, 100),
    firstSeen: str(v.firstSeen, 64),
    count: typeof v.count === "number" ? String(v.count) : str(v.count, 32),
    userCount: typeof v.userCount === "number" ? v.userCount : null,
    errorType: str(metadata.type, 500),
    errorValue: str(metadata.value, 4000),
    url: str(v.web_url, 2000) ?? str(v.permalink, 2000),
  };
}

/** Sentry's own link when it's a Sentry page; otherwise one built from the organization. */
function issueUrl(c: Integration, issue: SentryIssuePayload) {
  try {
    const url = new URL(issue.url ?? "");
    // Parentheses would end the Markdown link early.
    if (url.protocol === "https:" && (url.hostname === "sentry.io" || url.hostname.endsWith(".sentry.io")))
      return url.toString().replace(/\(/g, "%28").replace(/\)/g, "%29");
  } catch { /* Built below. */ }
  return `https://${c.organization}.sentry.io/issues/${issue.id}/`;
}

const fence = (text: string) => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(m => m[0].length));
  return `${"`".repeat(longest + 1)}\n${text}\n${"`".repeat(longest + 1)}`;
};
const inline = (text: string) => text.replace(/[\\`*_[\]<>#|~]/g, "\\$&").replace(/\s+/g, " ");

/** Facts about the error and a link back; event data like users or request bodies is left out. */
export function sentryDescription(c: Integration, issue: SentryIssuePayload) {
  const facts = [
    issue.level && `**Level:** ${inline(issue.level)}`,
    issue.project && `**Project:** ${inline(issue.project)}`,
    issue.platform && `**Platform:** ${inline(issue.platform)}`,
  ].filter(Boolean).join(" · ");
  const seen = [
    issue.firstSeen && `**First seen:** ${inline(issue.firstSeen.slice(0, 19).replace("T", " "))} UTC`,
    issue.count && `**Events:** ${inline(issue.count)}`,
    issue.userCount !== null && `**Users:** ${issue.userCount}`,
  ].filter(Boolean).join(" · ");
  const error = [issue.errorType, issue.errorValue].filter(Boolean).join(": ");
  return [
    error && fence(error),
    issue.culprit && `**Where:** \`${issue.culprit.replace(/`/g, "'")}\``,
    facts,
    seen,
    `[Open ${inline(issue.shortId ?? "the issue")} in Sentry](${issueUrl(c, issue)})`,
  ].filter(Boolean).join("\n\n");
}

/** Sentry's webhook actions, as the status they leave the Sentry issue in. */
function statusOf(action: string): SentryStatus | null {
  if (action === "created" || action === "unresolved") return "unresolved";
  if (action === "resolved") return "resolved";
  if (action === "ignored" || action === "archived") return "ignored";
  return null;
}

export function createSentryService(db: Database, secret?: string, fetchImpl: Fetch = fetch) {
  const binding = (c: { id: string; projectId: string }, kind: "token" | "secret") => JSON.stringify(["sentry", kind, c.projectId, c.id]);
  const seal = (value: string, c: { id: string; projectId: string }, kind: "token" | "secret") => {
    if (!secret || secret.length < 32) throw new IssueInputError("Sentry requires INTEGRATION_SECRET (at least 32 characters) on the API server.");
    return encryptGitToken(value, binding(c, kind), secret);
  };
  const open = (value: string, c: { id: string; projectId: string }, kind: "token" | "secret") => {
    try { return decryptGitToken(value, binding(c, kind), secret); }
    catch { throw new IssueInputError("The saved Sentry credentials cannot be decrypted. Enter the token and client secret again."); }
  };

  /** `path` is below /api/0. */
  async function request(c: Pick<Integration, "baseUrl">, token: string, path: string, init: RequestInit = {}) {
    let response: Response;
    try {
      response = await fetchImpl(`${c.baseUrl}/api/0${path}`, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}) },
      });
    } catch {
      throw new SentryApiError(0, "Sentry could not be reached.");
    }
    if (response.ok) return response.json() as Promise<unknown>;
    const message =
      response.status === 401 ? "Sentry rejected the token."
      : response.status === 403 ? "The Sentry token lacks permission. Give the integration Read & Write on Issue & Event and Read on Project."
      : response.status === 404 ? "Sentry did not find that organization or issue."
      : `Sentry answered ${response.status}.`;
    throw new SentryApiError(response.status, message);
  }

  async function owner(actor: string, projectId: string, write = false) {
    await db.transaction(tx => issueAccess(tx, actor, projectId, write, true));
  }
  async function integrationFor(projectId: string, id: string) {
    const [c] = await db.select().from(s.sentryIntegration).where(and(eq(s.sentryIntegration.id, id), eq(s.sentryIntegration.projectId, projectId)));
    if (!c) throw new IssueInputError("This Sentry integration no longer exists. Reload the page.");
    return c;
  }
  function settings(input: SentryIntegrationInput) {
    const baseUrl = sentryBaseUrl(input.baseUrl);
    const organization = input.organization.trim().toLowerCase();
    if (!slug.test(organization)) throw new IssueInputError("Enter the organization slug from your Sentry address, such as acme in acme.sentry.io.");
    const projects = [...new Set(input.projects.map(p => p.trim().toLowerCase()).filter(Boolean))].sort();
    if (projects.length > 100 || projects.some(p => !slug.test(p))) throw new IssueInputError("Enter up to 100 Sentry project slugs.");
    return { baseUrl, organization, projects };
  }
  async function summary(c: Integration): Promise<SentryConnection> {
    const [linked] = await db.select({ count: sql<number>`count(*)::int` }).from(s.sentryIssue).where(eq(s.sentryIssue.integrationId, c.id));
    const failed = await db.select({ number: s.issue.number, title: s.issue.title, error: s.sentryIssue.error, key: s.project.key })
      .from(s.sentryIssue)
      .innerJoin(s.issue, eq(s.issue.id, s.sentryIssue.issueId))
      .innerJoin(s.project, eq(s.project.id, s.issue.projectId))
      .where(and(eq(s.sentryIssue.integrationId, c.id), isNotNull(s.sentryIssue.pendingStatus), isNull(s.sentryIssue.nextAttemptAt), isNotNull(s.sentryIssue.error)))
      .orderBy(asc(s.issue.number))
      .limit(20);
    return {
      id: c.id,
      connected: !!c.encryptedToken,
      baseUrl: c.baseUrl,
      organization: c.organization,
      projects: c.sentryProjects,
      webhookPath: `/api/integrations/sentry/${c.id}`,
      lastDeliveryAt: c.lastDeliveryAt?.toISOString() ?? null,
      linkedIssues: linked?.count ?? 0,
      failed: failed.map(row => ({ key: `${row.key}-${row.number}`, title: row.title, error: row.error! })),
      createdAt: c.createdAt.toISOString(),
    };
  }

  /** The "Sentry" author of the issues and comments the integration writes. */
  async function identity(tx: Tx, c: Integration) {
    const [row] = await tx.insert(s.externalIdentity)
      .values({ projectId: c.projectId, sentryIntegrationId: c.id, externalId: "sentry", displayName: "Sentry" })
      .onConflictDoUpdate({ target: [s.externalIdentity.sentryIntegrationId, s.externalIdentity.externalId], set: { displayName: "Sentry" } })
      .returning();
    return row!.id;
  }

  async function stateFor(tx: Tx, projectId: string, triggers: IssueTrigger[], defaultOnly = false) {
    const states = await tx.select().from(s.issueState)
      .where(and(eq(s.issueState.projectId, projectId), isNull(s.issueState.deletedAt)))
      .orderBy(asc(s.issueState.position), asc(s.issueState.name), asc(s.issueState.id));
    if (defaultOnly) return states.find(state => state.isDefault);
    for (const trigger of triggers) {
      const state = states.find(candidate => candidate.trigger === trigger);
      if (state) return state;
    }
    return undefined;
  }

  async function createIssue(tx: Tx, c: Integration, remote: SentryIssuePayload, status: SentryStatus) {
    const p = (await tx.select().from(s.project).where(eq(s.project.id, c.projectId)))[0]!;
    const state = await stateFor(tx, c.projectId, [], true);
    if (!state) throw new IssueInputError("Select a default Opened state in project settings.");
    const types = await tx.select().from(s.issueType)
      .where(and(eq(s.issueType.projectId, c.projectId), isNull(s.issueType.deletedAt)));
    const type = types.find(t => t.name.trim().toLowerCase() === "bug") ?? types.find(t => t.isDefault);
    const number = p.issueCounter + 1;
    await tx.update(s.project).set({ issueCounter: number }).where(eq(s.project.id, p.id));
    const title = remote.title.trim().slice(0, ISSUE_TITLE_MAX_LENGTH) || "Sentry issue";
    const [row] = await tx.insert(s.issue).values({
      projectId: p.id,
      number,
      title,
      description: sentryDescription(c, remote),
      stateId: state.id,
      issueTypeId: type?.id ?? null,
      authorId: null,
      externalAuthorId: await identity(tx, c),
    }).returning();
    await tx.insert(s.issueHistory).values({
      issueId: row!.id,
      actorUserId: c.actorId,
      action: "created",
      createdAt: row!.createdAt,
      changes: historyChanges({}, { title, description: row!.description, stateId: state.id, issueTypeId: row!.issueTypeId }),
    });
    await tx.insert(s.sentryIssue).values({ integrationId: c.id, sentryIssueId: remote.id, shortId: remote.shortId, issueId: row!.id, remoteStatus: status });
    await enqueueExport(tx, p.id, row!.id, row!.id, "issue.create");
  }

  async function comment(tx: Tx, c: Integration, issue: typeof s.issue.$inferSelect, text: string) {
    const body: CommentBody = [{ type: "text", text }];
    const [row] = await tx.insert(s.issueComment).values({
      projectId: issue.projectId, issueId: issue.id, externalAuthorId: await identity(tx, c), body,
    }).returning();
    await tx.insert(s.issueHistory).values({
      issueId: issue.id, entityType: "comment", entityId: row!.id, actorUserId: c.actorId, action: "created",
      changes: { body: { before: null, after: body } },
    });
    await enqueueExport(tx, issue.projectId, issue.id, row!.id, "comment.create");
  }

  async function moveIssue(tx: Tx, c: Integration, issue: typeof s.issue.$inferSelect, stateId: string) {
    await tx.update(s.issue)
      .set({ stateId, updatedAt: new Date(Math.max(Date.now(), issue.updatedAt.getTime() + 1)) })
      .where(eq(s.issue.id, issue.id));
    await tx.insert(s.issueHistory).values({
      issueId: issue.id, actorUserId: c.actorId, action: "updated",
      changes: historyChanges({ stateId: issue.stateId }, { stateId }),
    });
    await enqueueExport(tx, issue.projectId, issue.id, issue.id, "issue.update");
  }

  /** Brings the Spectron issue in line with a status Sentry reports. */
  async function applyStatus(tx: Tx, c: Integration, link: typeof s.sentryIssue.$inferSelect, status: SentryStatus) {
    const pendingStatus = link.pendingStatus === status ? null : link.pendingStatus;
    await tx.update(s.sentryIssue)
      .set({ remoteStatus: status, pendingStatus, ...(pendingStatus ? {} : { nextAttemptAt: null, attempts: 0, error: null }), updatedAt: new Date() })
      .where(and(eq(s.sentryIssue.integrationId, c.id), eq(s.sentryIssue.sentryIssueId, link.sentryIssueId)));
    // A change made in Spectron is still on its way to Sentry: it wins.
    if (link.pendingStatus) return;
    const [issue] = await tx.select().from(s.issue).where(eq(s.issue.id, link.issueId));
    if (!issue || issue.deletedAt) return;
    const [current] = await tx.select({ trigger: s.issueState.trigger }).from(s.issueState).where(eq(s.issueState.id, issue.stateId));
    const closed = current?.trigger === "finished" || current?.trigger === "cancelled";
    if (status === "unresolved") {
      if (!closed) return;
      const state = await stateFor(tx, c.projectId, [], true);
      if (!state) return;
      await moveIssue(tx, c, issue, state.id);
      await comment(tx, c, issue, "This error is happening again in Sentry, so the issue was reopened.");
      return;
    }
    if (status === "resolved" ? current?.trigger === "finished" : closed) return;
    const state = await stateFor(tx, c.projectId, status === "resolved" ? ["finished"] : ["cancelled", "finished"]);
    if (state) await moveIssue(tx, c, issue, state.id);
  }

  async function push(c: Integration, link: typeof s.sentryIssue.$inferSelect) {
    const status = link.pendingStatus!;
    try {
      await request(c, open(c.encryptedToken!, c, "token"), `/organizations/${encodeURIComponent(c.organization)}/issues/${encodeURIComponent(link.sentryIssueId)}/`, { method: "PUT", body: JSON.stringify({ status }) });
      await db.update(s.sentryIssue)
        .set({ remoteStatus: status, pendingStatus: null, attempts: 0, error: null, nextAttemptAt: null, updatedAt: new Date() })
        .where(and(eq(s.sentryIssue.integrationId, c.id), eq(s.sentryIssue.sentryIssueId, link.sentryIssueId), eq(s.sentryIssue.pendingStatus, status)));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Sending the status to Sentry failed.";
      const code = error instanceof SentryApiError ? error.status : 0;
      const attempts = link.attempts + 1;
      const retry = attempts < MAX_ATTEMPTS && (code === 0 || code === 429 || code >= 500);
      await db.update(s.sentryIssue)
        .set({
          attempts,
          error: message.slice(0, 500),
          nextAttemptAt: retry ? new Date(Date.now() + Math.min(30 * 60_000, 10_000 * 2 ** attempts)) : null,
          updatedAt: new Date(),
        })
        .where(and(eq(s.sentryIssue.integrationId, c.id), eq(s.sentryIssue.sentryIssueId, link.sentryIssueId), eq(s.sentryIssue.pendingStatus, status)));
    }
  }

  let running = false;
  let stopped = false;
  /** Sends Spectron's status changes to Sentry. */
  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      // Claiming moves next_attempt_at past the request, so a second server process skips the row.
      const claimed = await db.transaction(async tx => {
        const rows = await tx.select({ link: s.sentryIssue, integration: s.sentryIntegration })
          .from(s.sentryIssue)
          .innerJoin(s.sentryIntegration, eq(s.sentryIntegration.id, s.sentryIssue.integrationId))
          .where(and(isNotNull(s.sentryIssue.pendingStatus), lte(s.sentryIssue.nextAttemptAt, new Date()), isNotNull(s.sentryIntegration.encryptedToken)))
          .orderBy(asc(s.sentryIssue.nextAttemptAt))
          .limit(20)
          .for("update", { of: s.sentryIssue, skipLocked: true });
        for (const { link } of rows)
          await tx.update(s.sentryIssue).set({ nextAttemptAt: new Date(Date.now() + 60_000) })
            .where(and(eq(s.sentryIssue.integrationId, link.integrationId), eq(s.sentryIssue.sentryIssueId, link.sentryIssueId)));
        return rows;
      });
      for (const { link, integration } of claimed) {
        if (stopped) break;
        await push(integration, link);
      }
    } finally { running = false; }
  }

  return {
    async list(actor: string, projectId: string): Promise<SentryConnection[]> {
      await owner(actor, projectId);
      const rows = await db.select().from(s.sentryIntegration)
        .where(eq(s.sentryIntegration.projectId, projectId))
        .orderBy(asc(s.sentryIntegration.createdAt), asc(s.sentryIntegration.id));
      return Promise.all(rows.map(summary));
    },
    /** Step one: no credentials yet, only the webhook URL to paste into Sentry. */
    async create(actor: string, input: SentryIntegrationInput): Promise<SentryConnection> {
      const { baseUrl, organization, projects } = settings(input);
      const row = await db.transaction(async tx => {
        await issueAccess(tx, actor, input.projectId, true, true);
        const [row] = await tx.insert(s.sentryIntegration)
          .values({ projectId: input.projectId, actorId: actor, baseUrl, organization, sentryProjects: projects })
          .returning();
        return row!;
      });
      return summary(row);
    },
    /**
     * Step two, and later changes. Checks the token against Sentry whenever
     * credentials are involved; before they are, only the settings change.
     */
    async save(actor: string, input: SentryConnectionInput) {
      await owner(actor, input.projectId, true);
      const { baseUrl, organization, projects } = settings(input);
      const current = await integrationFor(input.projectId, input.id);
      const newToken = input.token?.trim() ?? "";
      const newSecret = input.clientSecret?.trim() ?? "";
      if (!current.encryptedToken && !newToken && !newSecret) {
        await db.transaction(async tx => {
          await issueAccess(tx, actor, input.projectId, true, true);
          await tx.update(s.sentryIntegration).set({ baseUrl, organization, sentryProjects: projects, updatedAt: new Date() })
            .where(and(eq(s.sentryIntegration.id, current.id), isNull(s.sentryIntegration.encryptedToken)));
        });
        return;
      }
      const token = newToken || (current.encryptedToken && current.organization === organization && current.baseUrl === baseUrl ? open(current.encryptedToken, current, "token") : "");
      const clientSecret = newSecret || (current.encryptedSecret ? open(current.encryptedSecret, current, "secret") : "");
      if (!token) throw new IssueInputError("Enter the token of your Sentry internal integration.");
      if (!clientSecret) throw new IssueInputError("Enter the client secret of your Sentry internal integration.");
      // Only endpoints the integration's own permissions cover: listing an organization's
      // projects would need Organization: Read, which Spectron doesn't otherwise use.
      const org = encodeURIComponent(organization);
      const check = (path: string) => request({ baseUrl }, token, path).catch((error: unknown) => {
        throw error instanceof SentryApiError && error.status === 404 ? error : new IssueInputError(error instanceof Error ? error.message : "Sentry could not be reached.");
      });
      await check(`/organizations/${org}/issues/?limit=1`).catch((error: unknown) => {
        throw error instanceof SentryApiError ? new IssueInputError(`Sentry has no organization ${organization}, or the token belongs to another one.`) : error;
      });
      const missing: string[] = [];
      for (const project of projects)
        await check(`/projects/${org}/${encodeURIComponent(project)}/`).catch((error: unknown) => {
          if (error instanceof SentryApiError) missing.push(project);
          else throw error;
        });
      if (missing.length) throw new IssueInputError(`Sentry has no project ${missing.join(", ")} in ${organization}, or the token can't see it.`);
      await db.transaction(async tx => {
        await issueAccess(tx, actor, input.projectId, true, true);
        await tx.update(s.sentryIntegration).set({
          actorId: actor, baseUrl, organization, sentryProjects: projects,
          encryptedToken: seal(token, current, "token"), encryptedSecret: seal(clientSecret, current, "secret"), updatedAt: new Date(),
        }).where(eq(s.sentryIntegration.id, current.id));
      });
    },
    /** Stops both directions. Issues keep their link, so reconnecting picks them up again. */
    async disconnect(actor: string, projectId: string, id: string) {
      await db.transaction(async tx => {
        await issueAccess(tx, actor, projectId, true, true);
        await tx.update(s.sentryIntegration).set({ encryptedToken: null, encryptedSecret: null, updatedAt: new Date() })
          .where(and(eq(s.sentryIntegration.id, id), eq(s.sentryIntegration.projectId, projectId)));
      });
    },
    /** Deletes an integration that never created an issue. Ones that did can only be disconnected. */
    async remove(actor: string, projectId: string, id: string) {
      await db.transaction(async tx => {
        await issueAccess(tx, actor, projectId, true, true);
        const [c] = await tx.select().from(s.sentryIntegration)
          .where(and(eq(s.sentryIntegration.id, id), eq(s.sentryIntegration.projectId, projectId)))
          .for("update");
        if (!c) return;
        const [linked] = await tx.select({ id: s.sentryIssue.issueId }).from(s.sentryIssue).where(eq(s.sentryIssue.integrationId, id)).limit(1);
        if (linked) throw new IssueInputError("Issues came from this Sentry integration, so it can't be deleted. Disconnect it instead.");
        await tx.delete(s.externalIdentity).where(eq(s.externalIdentity.sentryIntegrationId, id));
        await tx.delete(s.sentryIntegration).where(eq(s.sentryIntegration.id, id));
      });
    },
    /** Sentry's issue webhooks. Throws ProjectAccessError for anything not signed by the connection. */
    async webhook(integrationId: string, headers: Headers, body: string) {
      if (Buffer.byteLength(body) > WEBHOOK_MAX_BYTES) throw new IssueInputError("Webhook too large.");
      const [c] = await db.select().from(s.sentryIntegration).where(eq(s.sentryIntegration.id, integrationId));
      if (!c?.encryptedSecret) throw new ProjectAccessError("Webhook not configured.");
      const expected = createHmac("sha256", open(c.encryptedSecret, c, "secret")).update(body, "utf8").digest("hex");
      const received = headers.get("sentry-hook-signature") ?? "";
      if (expected.length !== received.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(received)))
        throw new ProjectAccessError("Invalid webhook signature.");
      if (headers.get("sentry-hook-resource") !== "issue") return;
      let payload: { action?: unknown; data?: { issue?: unknown } };
      try { payload = JSON.parse(body); } catch { throw new IssueInputError("Webhook body is not JSON."); }
      const status = typeof payload.action === "string" ? statusOf(payload.action) : null;
      const remote = readIssue(payload.data?.issue);
      if (!status || !remote) return;
      if (c.sentryProjects.length && (!remote.project || !c.sentryProjects.includes(remote.project))) return;
      const requestId = headers.get("request-id");
      await db.transaction(async tx => {
        // The same lock as every write to the project's issues.
        const [p] = await tx.select().from(s.project).where(eq(s.project.id, c.projectId)).for("update");
        if (!p || p.state !== "active") return;
        if (requestId && requestId.length <= 255) {
          const [fresh] = await tx.insert(s.sentryDelivery).values({ integrationId: c.id, requestId }).onConflictDoNothing().returning();
          if (!fresh) return;
        }
        await tx.update(s.sentryIntegration).set({ lastDeliveryAt: new Date() }).where(eq(s.sentryIntegration.id, c.id));
        const [link] = await tx.select().from(s.sentryIssue)
          .where(and(eq(s.sentryIssue.integrationId, c.id), eq(s.sentryIssue.sentryIssueId, remote.id)))
          .for("update");
        if (link) await applyStatus(tx, c, link, status);
        // Every new or reopened Sentry issue becomes a Spectron issue; resolved ones Spectron never saw stay out.
        else if (status === "unresolved") await createIssue(tx, c, remote, status);
      });
    },
    tick,
    start() {
      const timer = setInterval(() => { void tick().catch(() => console.error("Sentry sync tick failed.")); }, 3000);
      timer.unref();
      return async () => { stopped = true; clearInterval(timer); while (running) await new Promise(resolve => setTimeout(resolve, 50)); };
    },
  };
}
export type SentryService = ReturnType<typeof createSentryService>;
