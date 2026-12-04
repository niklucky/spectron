import type { WebhookEmitter } from "../webhooks/emitter";
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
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
/** How long a worker holds a row it is sending: well past the 15-second request timeout. */
const LEASE_MS = 60_000;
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
  /** The issue's status when Sentry built the payload; rebuilt on every retry. */
  status: SentryStatus | null;
  shortId: string | null;
  title: string;
  culprit: string | null;
  level: string | null;
  platform: string | null;
  project: string | null;
  projectId: string | null;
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
  const status = str(v.status, 32);
  return {
    id,
    status: status === "resolved" || status === "unresolved" || status === "ignored" ? status : null,
    shortId: str(v.shortId, 100),
    title: str(v.title, 4000) ?? "Sentry issue",
    culprit: str(v.culprit, 1000),
    level: str(v.level, 32),
    platform: str(v.platform, 64),
    project: str(project.slug, 100),
    projectId: typeof project.id === "number" ? String(project.id) : str(project.id, 64),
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

export function createSentryService(db: Database, secret?: string, fetchImpl: Fetch = fetch, webhooks?: WebhookEmitter) {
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
  /** Each Sentry project comes in through one integration per Spectron project, so an issue is never imported twice. */
  async function rejectOverlap(tx: Tx, projectId: string, organization: string, projects: string[], except?: string, ids: string[] = []) {
    const others = await tx.select().from(s.sentryIntegration)
      .where(and(eq(s.sentryIntegration.projectId, projectId), eq(s.sentryIntegration.organization, organization)));
    // By slug, and by ID where both are known: a renamed project keeps its ID.
    const clash = others.find(o => o.id !== except && (!o.sentryProjects.length || !projects.length
      || o.sentryProjects.some(p => projects.includes(p)) || o.sentryProjectIds.some(id => ids.includes(id))));
    if (!clash) return;
    const shared = !clash.sentryProjects.length ? projects : !projects.length ? clash.sentryProjects : clash.sentryProjects.filter(p => projects.includes(p));
    throw new IssueInputError(shared.length
      ? `Another Sentry integration here already receives ${shared.join(", ")} from ${organization}. Each Sentry project can come in through one integration.`
      : clash.sentryProjects.length && projects.length
        ? `Another Sentry integration here (${clash.sentryProjects.join(", ")}) already receives one of these projects from ${organization} under its former name. Each Sentry project can come in through one integration.`
        : `Another Sentry integration here already receives every project from ${organization}. List Sentry projects so they don't overlap.`);
  }
  const linkKey = (link: { integrationId: string; sentryIssueId: string }) =>
    and(eq(s.sentryIssue.integrationId, link.integrationId), eq(s.sentryIssue.sentryIssueId, link.sentryIssueId));
  /**
   * Whether the integration receives this Sentry project: all of them without a filter,
   * else by ID once connecting looked the IDs up, else by slug.
   */
  const covers = (c: Pick<Integration, "sentryProjects" | "sentryProjectIds">, id: string | null, slug: string | null) =>
    !c.sentryProjects.length || (id && c.sentryProjectIds.length ? c.sentryProjectIds.includes(id) : !!slug && c.sentryProjects.includes(slug));
  /** A link moves to `to`, keeping any send in progress; a change that gave up gets a fresh try. */
  async function moveLink(tx: Tx, link: typeof s.sentryIssue.$inferSelect, to: string, sentryProjectId = link.sentryProjectId) {
    const [moved] = await tx.update(s.sentryIssue).set({
      integrationId: to,
      sentryProjectId,
      ...(link.pendingStatus && !link.nextAttemptAt ? { nextAttemptAt: new Date(), attempts: 0, error: null } : {}),
      updatedAt: new Date(),
    }).where(linkKey(link)).returning();
    return moved!;
  }
  /**
   * When `c` is connected or its filter changes while connected: it takes over the links in its
   * Spectron project whose Sentry project it now receives and their own integration no longer does.
   */
  async function adoptLinks(tx: Tx, c: Pick<Integration, "id" | "projectId" | "organization" | "sentryProjects" | "sentryProjectIds">) {
    const rows = await tx.select({ link: s.sentryIssue, own: s.sentryIntegration }).from(s.sentryIssue)
      .innerJoin(s.sentryIntegration, eq(s.sentryIntegration.id, s.sentryIssue.integrationId))
      .where(and(
        eq(s.sentryIntegration.projectId, c.projectId),
        eq(s.sentryIntegration.organization, c.organization),
        sql`${s.sentryIssue.integrationId} <> ${c.id}`,
        isNotNull(s.sentryIssue.sentryProjectId),
      ))
      .for("update", { of: s.sentryIssue });
    for (const { link, own } of rows) {
      if (covers(own, link.sentryProjectId, null) || !covers(c, link.sentryProjectId, null)) continue;
      await moveLink(tx, link, c.id);
    }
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
    const [pending] = await db.select({ count: sql<number>`count(*)::int` }).from(s.sentryIssue)
      .where(and(eq(s.sentryIssue.integrationId, c.id), isNotNull(s.sentryIssue.pendingStatus), isNotNull(s.sentryIssue.nextAttemptAt)));
    return {
      id: c.id,
      connected: !!c.encryptedToken,
      baseUrl: c.baseUrl,
      organization: c.organization,
      projects: c.sentryProjects,
      webhookPath: `/api/integrations/sentry/${c.id}`,
      lastDeliveryAt: c.lastDeliveryAt?.toISOString() ?? null,
      linkedIssues: linked?.count ?? 0,
      pending: pending?.count ?? 0,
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
    // A late "created" can find the issue already resolved or archived: start it there.
    const state = (status === "resolved" ? await stateFor(tx, c.projectId, ["finished"])
      : status === "ignored" ? await stateFor(tx, c.projectId, ["cancelled", "finished"])
      : undefined) ?? await stateFor(tx, c.projectId, [], true);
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
    await tx.insert(s.sentryIssue).values({ integrationId: c.id, sentryIssueId: remote.id, shortId: remote.shortId, sentryProjectId: remote.projectId, issueId: row!.id, remoteStatus: status });
    await enqueueExport(tx, p.id, row!.id, row!.id, "issue.create");
    await webhooks?.issueChanged(tx, { type: "system" }, row!);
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
    await webhooks?.commentChanged(tx, { type: "system" }, row!);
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
    // Sentry already has the queued change, unless an older one is still being sent:
    // that send could land after this and change Sentry again.
    const sending = !!link.lockedUntil && link.lockedUntil > new Date();
    const pendingStatus = link.pendingStatus === status && !sending ? null : link.pendingStatus;
    await tx.update(s.sentryIssue)
      .set({ remoteStatus: status, pendingStatus, ...(pendingStatus ? {} : { nextAttemptAt: null, attempts: 0, error: null }), updatedAt: new Date() })
      .where(linkKey(link));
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
    if (status === "resolved") {
      if (current?.trigger === "finished") return;
      const state = await stateFor(tx, c.projectId, ["finished"]);
      if (state) await moveIssue(tx, c, issue, state.id);
      return;
    }
    // Archived: the cancelled state, even from a finished one. Without one, finished will do.
    if (current?.trigger === "cancelled") return;
    const state = await stateFor(tx, c.projectId, ["cancelled", "finished"]);
    if (state && state.id !== issue.stateId && !(state.trigger === "finished" && current?.trigger === "finished")) await moveIssue(tx, c, issue, state.id);
  }

  /**
   * Sends one claimed change. Every write afterwards is fenced to this claim's lease
   * (a worker that outlived it changes nothing) and only clears the generation it carried.
   */
  async function push(c: Integration, link: typeof s.sentryIssue.$inferSelect) {
    const status = link.pendingStatus!;
    const claim = and(linkKey(link), eq(s.sentryIssue.lockedUntil, link.lockedUntil!));
    const mine = and(claim, eq(s.sentryIssue.generation, link.generation));
    try {
      await request(c, open(c.encryptedToken!, c, "token"), `/organizations/${encodeURIComponent(c.organization)}/issues/${encodeURIComponent(link.sentryIssueId)}/`, { method: "PUT", body: JSON.stringify({ status }) });
      await db.transaction(async tx => {
        await tx.update(s.sentryIssue).set({ pendingStatus: null, attempts: 0, error: null, nextAttemptAt: null }).where(mine);
        await tx.update(s.sentryIssue).set({ remoteStatus: status, lockedUntil: null, updatedAt: new Date() }).where(claim);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Sending the status to Sentry failed.";
      const code = error instanceof SentryApiError ? error.status : 0;
      const attempts = link.attempts + 1;
      const retry = attempts < MAX_ATTEMPTS && (code === 0 || code === 429 || code >= 500);
      await db.transaction(async tx => {
        // New credentials were saved while this send used the old ones: try again with them.
        // Locked, so a save either commits first (and this sees its token) or waits and then requeues this row.
        const [now] = await tx.select({ token: s.sentryIntegration.encryptedToken }).from(s.sentryIntegration).where(eq(s.sentryIntegration.id, c.id)).for("share");
        if (now?.token && now.token !== c.encryptedToken)
          await tx.update(s.sentryIssue).set({ nextAttemptAt: new Date(), updatedAt: new Date() }).where(mine);
        else
          await tx.update(s.sentryIssue)
            .set({
              attempts,
              error: message.slice(0, 500),
              nextAttemptAt: retry ? new Date(Date.now() + Math.min(30 * 60_000, 10_000 * 2 ** attempts)) : null,
              updatedAt: new Date(),
            })
            .where(mine);
        await tx.update(s.sentryIssue).set({ lockedUntil: null }).where(claim);
      });
    }
  }

  let running = false;
  let stopped = false;
  /** Sends Spectron's status changes to Sentry, one claimed row at a time. */
  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      for (let i = 0; i < 20 && !stopped; i++) {
        // The lease outlasts the request timeout, so no other process sends this row meanwhile.
        const claimed = await db.transaction(async tx => {
          const now = new Date();
          const [row] = await tx.select({ link: s.sentryIssue, integration: s.sentryIntegration })
            .from(s.sentryIssue)
            .innerJoin(s.sentryIntegration, eq(s.sentryIntegration.id, s.sentryIssue.integrationId))
            // Archived projects don't sync; their changes wait until the project is restored.
            .innerJoin(s.project, and(eq(s.project.id, s.sentryIntegration.projectId), eq(s.project.state, "active")))
            .where(and(
              isNotNull(s.sentryIssue.pendingStatus),
              lte(s.sentryIssue.nextAttemptAt, now),
              or(isNull(s.sentryIssue.lockedUntil), lte(s.sentryIssue.lockedUntil, now)),
              isNotNull(s.sentryIntegration.encryptedToken),
            ))
            .orderBy(asc(s.sentryIssue.nextAttemptAt))
            .limit(1)
            .for("update", { of: s.sentryIssue, skipLocked: true });
          if (!row) return null;
          // The lease's value is also this claim's token.
          const lockedUntil = new Date(now.getTime() + LEASE_MS);
          await tx.update(s.sentryIssue).set({ lockedUntil }).where(linkKey(row.link));
          return { ...row, link: { ...row.link, lockedUntil } };
        });
        if (!claimed) break;
        await push(claimed.integration, claimed.link);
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
        await rejectOverlap(tx, input.projectId, organization, projects);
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
      /** Under the project lock: the integration is as read above, and the change is allowed. */
      const check = async (tx: Tx, ids: string[] = []) => {
        await issueAccess(tx, actor, input.projectId, true, true);
        const [fresh] = await tx.select().from(s.sentryIntegration).where(eq(s.sentryIntegration.id, current.id)).for("update");
        if (!fresh || fresh.encryptedToken !== current.encryptedToken || fresh.encryptedSecret !== current.encryptedSecret
          || fresh.organization !== current.organization || fresh.baseUrl !== current.baseUrl || fresh.sentryProjects.join() !== current.sentryProjects.join())
          throw new IssueInputError("Someone changed this Sentry integration meanwhile. Reload the page and try again.");
        if (organization !== current.organization || baseUrl !== current.baseUrl) {
          const [linked] = await tx.select({ id: s.sentryIssue.issueId }).from(s.sentryIssue).where(eq(s.sentryIssue.integrationId, current.id)).limit(1);
          if (linked) throw new IssueInputError("Issues came from this integration, so its organization and region stay. Add another integration for a different one.");
        }
        await rejectOverlap(tx, input.projectId, organization, projects, current.id, ids);
      };
      const newToken = input.token?.trim() ?? "";
      const newSecret = input.clientSecret?.trim() ?? "";
      if (!current.encryptedToken && !newToken && !newSecret) {
        await db.transaction(async tx => {
          await check(tx);
          // IDs are looked up again when connecting.
          await tx.update(s.sentryIntegration).set({ baseUrl, organization, sentryProjects: projects, sentryProjectIds: [], updatedAt: new Date() })
            .where(eq(s.sentryIntegration.id, current.id));
        });
        return;
      }
      // Another organization or region means another Sentry integration: neither saved value carries over.
      const same = current.organization === organization && current.baseUrl === baseUrl;
      const token = newToken || (current.encryptedToken && same ? open(current.encryptedToken, current, "token") : "");
      const clientSecret = newSecret || (current.encryptedSecret && same ? open(current.encryptedSecret, current, "secret") : "");
      if (!token) throw new IssueInputError("Enter the token of your Sentry internal integration.");
      if (!clientSecret) throw new IssueInputError("Enter the client secret of your Sentry internal integration.");
      // Fail fast on what doesn't need Sentry; the transaction checks again.
      await db.transaction(check);
      // Only endpoints the integration's own permissions cover: listing an organization's
      // projects would need Organization: Read, which Spectron doesn't otherwise use.
      const org = encodeURIComponent(organization);
      const call = (path: string) => request({ baseUrl }, token, path).catch((error: unknown) => {
        throw error instanceof SentryApiError && error.status === 404 ? error : new IssueInputError(error instanceof Error ? error.message : "Sentry could not be reached.");
      });
      await call(`/organizations/${org}/issues/?limit=1`).catch((error: unknown) => {
        throw error instanceof SentryApiError ? new IssueInputError(`Sentry has no organization ${organization}, or the token belongs to another one.`) : error;
      });
      const missing: string[] = [];
      const ids: string[] = [];
      for (const project of projects) {
        const found = await call(`/projects/${org}/${encodeURIComponent(project)}/`).catch((error: unknown) => {
          if (error instanceof SentryApiError) { missing.push(project); return null; }
          throw error;
        });
        const id = found && typeof found === "object" ? (found as { id?: unknown }).id : undefined;
        if (typeof id === "string" || typeof id === "number") ids.push(String(id));
      }
      if (missing.length) throw new IssueInputError(`Sentry has no project ${missing.join(", ")} in ${organization}, or the token can't see it.`);
      await db.transaction(async tx => {
        await check(tx, ids);
        await tx.update(s.sentryIntegration).set({
          actorId: actor, baseUrl, organization, sentryProjects: projects, sentryProjectIds: ids,
          encryptedToken: seal(token, current, "token"), encryptedSecret: seal(clientSecret, current, "secret"), updatedAt: new Date(),
        }).where(eq(s.sentryIntegration.id, current.id));
        // Only a connected integration takes links over, so their sync never waits on one that isn't.
        await adoptLinks(tx, { ...current, organization, sentryProjects: projects, sentryProjectIds: ids });
        // Changes that gave up (a revoked token, missing permission) get another try with these credentials.
        await tx.update(s.sentryIssue).set({ nextAttemptAt: new Date(), attempts: 0, error: null })
          .where(and(eq(s.sentryIssue.integrationId, current.id), isNotNull(s.sentryIssue.pendingStatus), isNull(s.sentryIssue.nextAttemptAt)));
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
        const inUse = new IssueInputError("Issues came from this Sentry integration, so it can't be deleted. Disconnect it instead.");
        if (linked) throw inUse;
        // Its issues may have moved to another integration while still written by its "Sentry".
        try {
          await tx.transaction(async sp => {
            await sp.delete(s.externalIdentity).where(eq(s.externalIdentity.sentryIntegrationId, id));
            await sp.delete(s.sentryIntegration).where(eq(s.sentryIntegration.id, id));
          });
        } catch (error) {
          const code = (error as { code?: string; cause?: { code?: string } }).cause?.code ?? (error as { code?: string }).code;
          if (code === "23503") throw inUse;
          throw error;
        }
      });
    },
    /** Sentry's issue webhooks. Throws ProjectAccessError for anything not signed by the connection. */
    async webhook(integrationId: string, headers: Headers, body: string) {
      if (Buffer.byteLength(body) > WEBHOOK_MAX_BYTES) throw new IssueInputError("Webhook too large.");
      const [c] = await db.select().from(s.sentryIntegration).where(eq(s.sentryIntegration.id, integrationId));
      if (!c?.encryptedSecret) throw new ProjectAccessError("Webhook not configured.");
      const key = open(c.encryptedSecret, c, "secret");
      const expected = createHmac("sha256", key).update(body, "utf8").digest();
      const received = Buffer.from(headers.get("sentry-hook-signature") ?? "", "utf8");
      const hex = Buffer.from(expected.toString("hex"), "utf8");
      if (hex.length !== received.length || !timingSafeEqual(hex, received))
        throw new ProjectAccessError("Invalid webhook signature.");
      if (headers.get("sentry-hook-resource") !== "issue") return;
      let payload: { action?: unknown; data?: { issue?: unknown } };
      try { payload = JSON.parse(body); } catch { throw new IssueInputError("Webhook body is not JSON."); }
      const action = typeof payload.action === "string" ? statusOf(payload.action) : null;
      const remote = readIssue(payload.data?.issue);
      if (!action || !remote) return;
      // The issue's own status, not the action: Sentry rebuilds the payload when it retries,
      // so a late retry of "resolved" carries the issue's status by then.
      const status = remote.status ?? action;
      const requestId = headers.get("request-id");
      await db.transaction(async tx => {
        // The same lock as every write to the project's issues.
        const [p] = await tx.select().from(s.project).where(eq(s.project.id, c.projectId)).for("update");
        if (!p || p.state !== "active") return;
        // Disconnected or given a new secret while this request waited: the signature no longer counts.
        const [fresh] = await tx.select().from(s.sentryIntegration).where(eq(s.sentryIntegration.id, c.id)).for("update");
        // Compared by value: saving settings re-encrypts the same secret.
        if (!fresh?.encryptedSecret || (fresh.encryptedSecret !== c.encryptedSecret && open(fresh.encryptedSecret, fresh, "secret") !== key))
          throw new ProjectAccessError("Webhook not configured.");
        if (!covers(fresh, remote.projectId, remote.project)) return;
        if (requestId && requestId.length <= 255) {
          const [fresh] = await tx.insert(s.sentryDelivery).values({ integrationId: c.id, requestId }).onConflictDoNothing().returning();
          if (!fresh) return;
        }
        await tx.update(s.sentryIntegration).set({ lastDeliveryAt: new Date() }).where(eq(s.sentryIntegration.id, c.id));
        // Any link to this Sentry issue in the Spectron project, so moving a Sentry
        // project between integrations doesn't import its issues again.
        const [found] = await tx.select({ link: s.sentryIssue }).from(s.sentryIssue)
          .innerJoin(s.sentryIntegration, eq(s.sentryIntegration.id, s.sentryIssue.integrationId))
          .where(and(
            eq(s.sentryIssue.sentryIssueId, remote.id),
            eq(s.sentryIntegration.projectId, fresh.projectId),
            eq(s.sentryIntegration.organization, fresh.organization),
          ))
          .orderBy(sql`${s.sentryIssue.integrationId} = ${fresh.id} desc`)
          .limit(1)
          .for("update", { of: s.sentryIssue });
        let link = found?.link;
        // The link follows its Sentry project to this integration, and status sync goes through it.
        // A send in progress keeps its lease, so it isn't overlapped; its writes no longer match and change nothing.
        // A change that gave up gets a fresh try under this integration.
        if (link && link.integrationId !== fresh.id) link = await moveLink(tx, link, fresh.id, remote.projectId ?? link.sentryProjectId);
        // "created" only ever imports: a retry of it carries the snapshot from creation time,
        // and the workflow webhooks own the status of an issue that is already here.
        if (link) { if (payload.action !== "created") await applyStatus(tx, fresh, link, status); }
        // Every new or reopened Sentry issue becomes a Spectron issue; resolved ones Spectron never saw stay out,
        // unless this is the (possibly late) delivery about its creation.
        else if (status === "unresolved" || payload.action === "created") await createIssue(tx, fresh, remote, status);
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
