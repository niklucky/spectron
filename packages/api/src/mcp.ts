/**
 * MCP server at /api/mcp: the same issue operations as /api/v1, as tools.
 *
 * Accepts two kinds of bearer token:
 * - OAuth access tokens issued by the Better Auth MCP plugin. Clients find
 *   the authorization server through the RFC 9728 metadata linked from the
 *   401 challenge, then sign the person in and ask for consent.
 * - Personal access tokens (spk_…), for clients configured with a header.
 * Either way the tools act as that person, who must have a verified email.
 */

import { readFile } from "node:fs/promises";
import {
  createMcpHandler,
  McpServer,
  originValidationResponse,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createMcpCredentialReader,
  MCP_DPOP_ALGORITHMS,
  type ApiTokenService,
  type Auth,
  type FileService,
  type OAuthAppService,
  type WebhookService,
} from "@spectron/backend";
import { issueTriggers } from "@spectron/shared";
import {
  ApiError,
  closeSprintInput,
  createCommentInput,
  createIssueInput,
  createSprintInput,
  id,
  sprintStateFilter,
  updateSprintFields,
  linkIssueInput,
  reorderIssueFields,
  sortMessage,
  updateIssueFields,
  type Operations,
} from "./operations";
import { apiErrorStatus } from "./v1";
import { webhookDeliveryId, webhookDeliveryPage, webhookEndpointId, webhookInput, webhookOverlap } from "./webhooks";

/** Decoded file size accepted by upload_file; the request carries it base64-encoded. */
export const MCP_MAX_FILE_BYTES = 3 * 1024 * 1024;
/** Request bodies above this are refused before parsing. */
export const MCP_MAX_BODY_BYTES = 5 * 1024 * 1024;

type Actor = { userId: string; via: string };

const dateFilter = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })])
  .optional()
  .describe("ISO date (2026-12-01, midnight UTC) or date-time.");
const projectRef = z.string().min(1).max(64).describe("Project key (SP) or id.");
const sprintRef = z.string().trim().min(1).max(255).describe('Sprint name or id, or "active" for the project\'s running sprint.');
const issueRef = z
  .string()
  .min(1)
  .max(64)
  .describe("Spectron issue key such as SP-12, or the issue id.");

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  structuredContent: value as Record<string, unknown>,
});
function presentIssue<T extends { jiraKey: string | null }>({ jiraKey, ...issue }: T) {
  return { ...issue, externalKey: jiraKey };
}

async function run(action: () => Promise<unknown>) {
  try {
    return json(await action());
  } catch (error) {
    const { status, code, message } = apiErrorStatus(error);
    if (status === 500) console.error("MCP tool call failed.");
    // Tool errors are results the model can read and correct, not protocol errors.
    return { isError: true, content: [{ type: "text" as const, text: `${code}: ${message}` }] };
  }
}

function buildServer(ops: Operations, files: FileService, actor: Actor, webhooks?: WebhookService) {
  const me = actor.userId;
  const server = new McpServer(
    { name: "spectron", version: "1.0.0" },
    {
      instructions: [
        "Spectron is an issue tracker. Issues are addressed by their Spectron key (SP-12) or id.",
        "Call get_project first to learn a project's statuses, priorities, types, tags, sprints and members.",
        "Statuses, priorities, types, tags and sprints are given by name; people by email, member id or \"me\".",
        "An issue can be in several sprints: the one it is planned in and closed ones it was carried over from. search_issues with sprint \"active\" lists the current sprint's issues.",
        "Plan iterations with create_sprint, start_sprint and close_sprint; list_sprints and get_sprint show progress and burndown.",
        "reorder_issue changes an issue's place in its board column and nothing else.",
        "Mention people in comments as <@email> or <@member-id>.",
        "Changes are made as the signed-in person and appear in issue history.",
      ].join(" "),
    },
  );
  const read = { readOnlyHint: true, openWorldHint: false } as const;
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

  server.registerTool(
    "whoami",
    { description: "The signed-in person and the projects they belong to.", annotations: read },
    () => run(async () => ({ userId: me, via: actor.via, projects: await ops.projects(me) })),
  );
  server.registerTool(
    "list_projects",
    { description: "Projects the signed-in person belongs to, with their keys.", annotations: read },
    () => run(async () => ({ projects: await ops.projects(me) })),
  );
  server.registerTool(
    "get_project",
    {
      description:
        "A project's statuses (with categories), priorities, types, tags, sprints (the active one first, then planned, then closed from the latest), custom fields and members. Use it to find valid names before creating or updating issues.",
      inputSchema: z.object({ project: projectRef }),
      annotations: read,
    },
    ({ project }) => run(() => ops.project(me, project)),
  );
  server.registerTool(
    "search_issues",
    {
      description:
        "Search issues across the person's projects. Date filters ending in After are inclusive, Before exclusive. Returns a page of issues and nextCursor; pass it back as cursor for the next page.",
      inputSchema: z.object({
        project: z.array(z.string().min(1).max(64)).max(20).optional().describe("Project keys or ids. Default: all."),
        status: z.array(z.string().min(1).max(80)).max(50).optional().describe("Status names or ids."),
        statusCategory: z.array(z.enum(issueTriggers)).max(5).optional(),
        assignee: z.string().max(254).optional().describe('"me", "none", an email or a member id.'),
        externalKey: z.string().trim().min(1).max(255).optional()
          .describe("Exact integration issue key, case-insensitive (for example TPTIKETS-308)."),
        q: z.string().max(255).optional().describe("Case-insensitive title search."),
        sprint: z.string().trim().min(1).max(255).optional()
          .describe('"active" for the active sprint, "none" for issues in no planned or active sprint, or a sprint name or id from get_project.'),
        createdAfter: dateFilter,
        createdBefore: dateFilter,
        updatedAfter: dateFilter,
        updatedBefore: dateFilter,
        resolvedAfter: dateFilter.describe("Issues completed on or after this date."),
        resolvedBefore: dateFilter.describe("Issues completed before this date."),
        dueAfter: dateFilter,
        dueBefore: dateFilter,
        startAfter: dateFilter,
        startBefore: dateFilter,
        sort: z.string().max(20).optional().describe(`${sortMessage} Default -updated.`),
        limit: z.number().int().min(1).max(100).optional().describe("Default 25."),
        cursor: z.string().max(200).optional(),
      }),
      annotations: read,
    },
    (input) =>
      run(async () => {
        const date = (value: string | undefined) => (value === undefined ? undefined : new Date(value));
        const result = await ops.searchIssues(me, {
          projects: input.project,
          statuses: input.status,
          statusCategories: input.statusCategory,
          assignee: input.assignee,
          q: input.q,
          sprint: input.sprint,
          externalKey: input.externalKey,
          createdAfter: date(input.createdAfter),
          createdBefore: date(input.createdBefore),
          updatedAfter: date(input.updatedAfter),
          updatedBefore: date(input.updatedBefore),
          resolvedAfter: date(input.resolvedAfter),
          resolvedBefore: date(input.resolvedBefore),
          dueAfter: date(input.dueAfter),
          dueBefore: date(input.dueBefore),
          startAfter: date(input.startAfter),
          startBefore: date(input.startBefore),
          sort: input.sort ?? "-updated",
          limit: input.limit ?? 25,
          cursor: input.cursor,
        });
        return { ...result, issues: result.issues.map(presentIssue) };
      }),
  );
  server.registerTool(
    "get_issue",
    {
      description:
        "An issue with its description, tags, sprints, custom fields and linked issues. Each link has the other issue (key, project, title, status), which can be in another of your projects, or, for a Jira issue that isn't imported, its Jira key; label is Jira's wording from this side (\"blocks\"), null for links made in Spectron.",
      inputSchema: z.object({ issue: issueRef }),
      annotations: read,
    },
    ({ issue }) => run(async () => presentIssue(await ops.getIssue(me, issue))),
  );
  server.registerTool(
    "create_issue",
    {
      description:
        "Create an issue. Use names for status, priority, type, tags and sprints, and an email, member id or \"me\" for assignee. dueAt/startAt take ISO dates. attachments takes file ids from upload_file.",
      inputSchema: createIssueInput,
      annotations: write,
    },
    (input) => run(async () => presentIssue(await ops.createIssue(me, input))),
  );
  server.registerTool(
    "update_issue",
    {
      description:
        "Change an issue, including its status. Only the fields you send are written; send null to clear one. Pass expectedUpdatedAt (the issue's updatedAt) to fail with a conflict if someone changed it since you read it.",
      inputSchema: updateIssueFields.extend({ issue: issueRef }),
      annotations: { ...write, idempotentHint: true },
    },
    ({ issue, ...fields }) =>
      run(async () => {
        if (!Object.keys(fields).some((key) => key !== "expectedUpdatedAt"))
          throw new ApiError(400, "invalid_request", "Send at least one field to change.");
        return presentIssue(await ops.updateIssue(me, issue, fields));
      }),
  );
  server.registerTool(
    "reorder_issue",
    {
      description:
        "Move an issue up or down its column on the board, without changing its status, priority or anything else: right above or below another issue in the same status, or to the top or bottom. Send one of above, below or to. Done and cancelled columns list their latest issues first and can't be reordered. search_issues with status and sort \"rank\" lists a column in board order.",
      inputSchema: reorderIssueFields.extend({ issue: issueRef }),
      annotations: { ...write, idempotentHint: true },
    },
    ({ issue, ...place }) => run(async () => presentIssue(await ops.reorderIssue(me, issue, place))),
  );
  server.registerTool(
    "list_sprints",
    {
      description:
        "A project's sprints with their dates, goal and progress (issues total, done, open, cancelled, and estimateSeconds total, done, open; a closed sprint keeps them as of its close): the active one first, then planned ones, then closed ones from the latest. state narrows the list; \"open\" is planned and active together.",
      inputSchema: z.object({
        project: projectRef,
        state: sprintStateFilter.optional(),
        limit: z.number().int().min(1).max(500).default(50),
      }),
      annotations: read,
    },
    ({ project, ...options }) => run(() => ops.listSprints(me, project, options)),
  );
  server.registerTool(
    "get_sprint",
    {
      description:
        "One sprint with its progress and, once it has started, its burndown: open issues at the end of each day (UTC) next to the ideal pace. Use search_issues with the sprint for the issues themselves.",
      inputSchema: z.object({ project: projectRef, sprint: sprintRef }),
      annotations: read,
    },
    ({ project, sprint }) => run(() => ops.getSprint(me, project, sprint)),
  );
  server.registerTool(
    "create_sprint",
    {
      description:
        "Create a planned sprint. Add issues to it with update_issue (sprints), then start it with start_sprint.",
      inputSchema: createSprintInput.extend({ project: projectRef }),
      annotations: write,
    },
    ({ project, ...input }) => run(() => ops.createSprint(me, project, input)),
  );
  server.registerTool(
    "update_sprint",
    {
      description: "Rename a sprint or change its goal or dates. Only the fields you send are written.",
      inputSchema: updateSprintFields.extend({ project: projectRef, sprint: sprintRef }),
      annotations: { ...write, idempotentHint: true },
    },
    ({ project, sprint, ...fields }) =>
      run(async () => {
        if (!Object.keys(fields).length) throw new ApiError(400, "invalid_request", "Send at least one field to change.");
        return ops.updateSprint(me, project, sprint, fields);
      }),
  );
  server.registerTool(
    "start_sprint",
    {
      description:
        "Start a planned sprint. A project runs one sprint at a time, so close the active one first. A start date in the future moves to now.",
      inputSchema: z.object({ project: projectRef, sprint: sprintRef }),
      annotations: { ...write, idempotentHint: true },
    },
    ({ project, sprint }) => run(() => ops.startSprint(me, project, sprint)),
  );
  server.registerTool(
    "close_sprint",
    {
      description:
        "Close the active sprint. Its issues stay in it as the record. With moveUnfinishedTo, the issues that aren't done or cancelled are also added to that planned sprint. Returns the final progress and how many were carried over.",
      inputSchema: closeSprintInput.extend({ project: projectRef, sprint: sprintRef }),
      annotations: { ...write, idempotentHint: true },
    },
    ({ project, sprint, ...input }) => run(() => ops.closeSprint(me, project, sprint, input)),
  );
  server.registerTool(
    "link_issues",
    {
      description:
        "Link an issue to another issue, in the same project or another project you are a member of. target is looked up in issue's project first, then in your other projects; use the issue id if several projects share the key. Links made in Spectron have no type and read as related from both sides. Returns the new link as seen from issue.",
      inputSchema: linkIssueInput.extend({ issue: issueRef }),
      annotations: write,
    },
    ({ issue, target }) => run(() => ops.linkIssues(me, issue, target)),
  );
  server.registerTool(
    "unlink_issues",
    {
      description:
        "Remove the link between two issues, given both keys. The other issue can be in another project you are a member of. Links that come from Jira (fromJira) can only be removed in Jira. Returns the issue's remaining links.",
      inputSchema: z.object({
        issue: issueRef,
        target: z.string().trim().min(1).max(64).describe("The linked issue's Spectron key or id, or the Jira key of a Jira issue that isn't imported."),
      }),
      annotations: { ...write, destructiveHint: true, idempotentHint: false },
    },
    ({ issue, target }) => run(() => ops.unlinkIssues(me, issue, target)),
  );
  server.registerTool(
    "list_comments",
    {
      description:
        "Top-level comments on an issue, oldest first, or the replies to one comment when parentId is given. Mentions appear as <@member-id> with names in mentions.",
      inputSchema: z.object({ issue: issueRef, parentId: id.optional(), cursor: z.string().max(200).optional() }),
      annotations: read,
    },
    ({ issue, parentId, cursor }) => run(() => ops.listComments(me, issue, { parentId, cursor })),
  );
  server.registerTool(
    "add_comment",
    {
      description:
        "Comment on an issue. Mention project members as <@email> or <@member-id>; they are notified. Set parentId to reply in a thread. attachments takes file ids from upload_file.",
      inputSchema: createCommentInput.extend({ issue: issueRef }),
      annotations: write,
    },
    ({ issue, ...input }) => run(() => ops.addComment(me, issue, input)),
  );
  server.registerTool(
    "list_attachments",
    {
      description:
        "Files attached to an issue. Read one with read_file; each url is a REST download link that needs a personal access token.",
      inputSchema: z.object({ issue: issueRef }),
      annotations: read,
    },
    ({ issue }) => run(() => ops.listAttachments(me, issue)),
  );
  server.registerTool(
    "read_file",
    {
      description: `Read an attached file by its id (from list_attachments, get_issue or comments). Text is returned as text, images as images, other files as base64. Files over ${MCP_MAX_FILE_BYTES / 1024 / 1024} MB are refused.`,
      inputSchema: z.object({
        project: z.string().min(1).max(64).describe("Project key or id the file belongs to."),
        fileId: id,
      }),
      annotations: read,
    },
    async ({ project, fileId }) => {
      try {
        const p = await ops.resolveProject(me, project);
        const file = await files.download(me, p.id, fileId);
        if (file.sizeBytes > MCP_MAX_FILE_BYTES)
          throw new ApiError(413, "file_too_large", `This file is larger than ${MCP_MAX_FILE_BYTES / 1024 / 1024} MB.`);
        const bytes = await readFile(file.path);
        const type = file.contentType;
        if (type.startsWith("text/") || /^application\/(json|xml|yaml|x-yaml|javascript)/.test(type))
          return { content: [{ type: "text" as const, text: bytes.toString("utf8") }] };
        if (/^image\/(png|jpeg|gif|webp)$/.test(type))
          return { content: [{ type: "image" as const, data: bytes.toString("base64"), mimeType: type }] };
        return {
          content: [
            {
              type: "resource" as const,
              resource: { uri: `spectron://files/${p.id}/${fileId}`, mimeType: type, blob: bytes.toString("base64") },
            },
          ],
        };
      } catch (error) {
        const { status, code, message } = apiErrorStatus(error);
        if (status === 500) console.error("MCP tool call failed.");
        return { isError: true, content: [{ type: "text" as const, text: `${code}: ${message}` }] };
      }
    },
  );
  server.registerTool(
    "upload_file",
    {
      description: `Upload a file (base64, up to ${MCP_MAX_FILE_BYTES / 1024 / 1024} MB). With issue, it is attached to that issue; with project only, use the returned id in add_comment or create_issue attachments.`,
      inputSchema: z
        .object({
          issue: issueRef.optional(),
          project: z.string().min(1).max(64).optional().describe("Project key or id, when not attaching to an issue."),
          filename: z.string().min(1).max(255),
          contentBase64: z.string().min(1).max(Math.ceil(MCP_MAX_FILE_BYTES / 3) * 4 + 4),
        })
        .refine((input) => input.issue || input.project, "Give an issue to attach to, or a project."),
      annotations: write,
    },
    (input) =>
      run(async () => {
        const bytes = Buffer.from(input.contentBase64, "base64");
        if (!bytes.length) throw new ApiError(422, "invalid_input", "contentBase64 decodes to an empty file.");
        let projectId: string;
        let attachToIssueId: string | undefined;
        if (input.issue) {
          const target = await ops.resolveIssue(me, input.issue);
          projectId = target.projectId;
          attachToIssueId = target.id;
        } else projectId = (await ops.resolveProject(me, input.project!)).id;
        return ops.uploadFile(me, {
          projectId,
          filename: input.filename,
          body: new Blob([bytes]).stream(),
          length: bytes.length,
          attachToIssueId,
        });
      }),
  );
  if (webhooks) {
    const endpoint = z.object({ id: webhookEndpointId });
    const delivery = z.object({ delivery_id: webhookDeliveryId });
    const shape = webhookInput.shape;
    const mutation = webhookInput.omit({
      filter_min_priority: true, filter_projects: true, filter_user: true, filter_mode: true,
    }).extend({
      min_priority: shape.filter_min_priority, projects: shape.filter_projects,
      user: shape.filter_user, match: shape.filter_mode,
    });
    const normalize = ({ min_priority, projects, user, match, ...input }: z.infer<typeof mutation>) => ({
      ...input, filter_min_priority: min_priority, filter_projects: projects, filter_user: user, filter_mode: match,
    });
    const external = { ...write, openWorldHint: true };
    server.registerTool("webhooks_list", { description: "List your outgoing webhook endpoints.", annotations: read },
      () => run(() => webhooks.list(me)));
    server.registerTool("webhooks_get", { description: "Get webhook settings and health.", inputSchema: endpoint, annotations: read },
      ({ id }) => run(() => webhooks.get(me, id)));
    server.registerTool("webhooks_create", {
      description: "Create an outgoing webhook for projects you own. Save the signing secret from the response.",
      inputSchema: mutation.extend({ url: shape.url.unwrap() }), annotations: external,
    }, input => run(() => webhooks.create(me, { ...normalize(input), url: input.url })));
    server.registerTool("webhooks_update", {
      description: "Update outgoing webhook settings. Null clears an optional filter or extra header.",
      inputSchema: mutation.extend({ id: webhookEndpointId }), annotations: external,
    }, ({ id, ...input }) => run(() => webhooks.update(me, id, normalize(input))));
    server.registerTool("webhooks_delete", {
      description: "Delete an outgoing webhook and cancel its pending deliveries.",
      inputSchema: endpoint, annotations: { ...write, destructiveHint: true },
    }, ({ id }) => run(() => webhooks.delete(me, id)));
    server.registerTool("webhooks_get_secret", {
      description: "Reveal the signing secret for a receiver. Avoid sharing it in discussion.",
      inputSchema: endpoint, annotations: read,
    }, ({ id }) => run(() => webhooks.secret(me, id)));
    server.registerTool("webhooks_rotate_secret", {
      description: "Issue a new signing secret. The previous secret remains valid during the overlap (default 24 hours).",
      inputSchema: endpoint.extend({ overlap_hours: webhookOverlap }), annotations: write,
    }, ({ id, overlap_hours }) => run(() => webhooks.rotateSecret(me, id, overlap_hours)));
    server.registerTool("webhooks_test", {
      description: "Send a signed ping to the receiver and wait up to 15 seconds for the first attempt.",
      inputSchema: endpoint, annotations: external,
    }, ({ id }) => run(() => webhooks.test(me, id, true)));
    server.registerTool("webhooks_deliveries", {
      description: "List delivery statuses for an outgoing webhook.",
      inputSchema: webhookDeliveryPage.extend({ endpoint_id: webhookEndpointId }), annotations: read,
    }, ({ endpoint_id, ...page }) => run(() => webhooks.deliveries(me, endpoint_id, page)));
    server.registerTool("webhooks_delivery", {
      description: "Get one delivery and its attempt log with request credentials masked.",
      inputSchema: delivery, annotations: read,
    }, ({ delivery_id }) => run(() => webhooks.delivery(me, delivery_id)));
    server.registerTool("webhooks_redeliver", {
      description: "Queue the original event body for delivery again to the same endpoint.",
      inputSchema: delivery, annotations: external,
    }, ({ delivery_id }) => run(() => webhooks.redeliver(me, delivery_id)));
    server.registerTool("webhooks_event_types", { description: "List outgoing webhook event types and schema version.", annotations: read },
      () => run(() => webhooks.eventTypes(me)));
  }
  return server;
}

export function createMcpRoute({
  auth,
  tokens,
  apps,
  files,
  operations,
  appURL,
  webhooks,
}: {
  auth: Auth;
  tokens: ApiTokenService;
  apps: OAuthAppService;
  files: FileService;
  operations: Operations;
  appURL: string;
  webhooks?: WebhookService | undefined;
}) {
  const readCredential = createMcpCredentialReader(auth, appURL);
  const metadata = `${appURL}/.well-known/oauth-protected-resource/api/mcp`;
  // Browsers send Origin; native and server-side clients usually do not. A
  // present Origin must be Spectron's own (MCP Streamable HTTP, DNS rebinding).
  const allowedHosts = [new URL(appURL).hostname];
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const actor = authInfo?.extra as Actor | undefined;
      // The route below always sets this; a missing actor must never fall back to anyone.
      if (!actor?.userId) throw new Error("MCP request without an authenticated actor.");
      return buildServer(operations, files, actor, webhooks);
    },
    { maxRequestBodySize: MCP_MAX_BODY_BYTES, onerror: () => console.error("MCP request failed.") },
  );
  const serve = (request: Request, info: AuthInfo) => handler.fetch(request, { authInfo: info });
  const reply = (status: number, message: string, challenge?: string) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
      status,
      headers: {
        "content-type": "application/json",
        ...(challenge ? { "www-authenticate": challenge } : {}),
      },
    });
  /** RFC 6750 / RFC 9728 challenge: tells MCP clients where to start OAuth. */
  const challenge = (
    scheme: "Bearer" | "DPoP",
    error?: "invalid_token" | "invalid_request" | "invalid_dpop_proof",
  ) =>
    `${scheme} ${error ? `error="${error}", ` : ""}${
      scheme === "DPoP" ? `algs="${MCP_DPOP_ALGORITHMS.join(" ")}", ` : ""
    }resource_metadata="${metadata}"`;

  return async (request: Request): Promise<Response> => {
    const rejectedOrigin = originValidationResponse(request, allowedHosts);
    if (rejectedOrigin) return rejectedOrigin;
    const credential = await readCredential(request);
    switch (credential.kind) {
      case "missing":
        return reply(401, "Sign in to Spectron to use this MCP server.", challenge("Bearer"));
      case "malformed":
        return reply(400, "Malformed Authorization header.", challenge("Bearer", "invalid_request"));
      case "invalid":
        return reply(
          401,
          credential.error === "invalid_dpop_proof" ? "Invalid or missing DPoP proof." : "Invalid or expired access token.",
          challenge(credential.scheme, credential.error),
        );
      case "personal": {
        const actor = await tokens.authenticate(credential.token);
        if (!actor) return reply(401, "Invalid or revoked personal access token.", challenge("Bearer", "invalid_token"));
        return serve(request, {
          token: "",
          clientId: `pat:${actor.token.id}`,
          scopes: [],
          extra: { userId: actor.user.id, via: `token:${actor.token.name}` } satisfies Actor,
        });
      }
      case "oauth": {
        const { claims } = credential;
        const person = await tokens.verifiedUser(claims.sub);
        // Not something re-authorizing fixes, so no challenge (RFC 6750 §3.1).
        if (!person) return reply(403, "Your Spectron account must have a verified email.");
        const clientId = typeof claims.azp === "string" ? claims.azp : String(claims.client_id ?? "");
        // The token must belong to the person's current connection with this
        // app: disconnecting deletes it, and reconnecting starts a new one, so
        // tokens from before either are refused immediately.
        if (!clientId || !(await apps.acceptsToken(person.id, clientId, claims.iat)))
          return reply(401, "This app was disconnected from Spectron. Connect it again.", challenge(credential.scheme, "invalid_token"));
        return serve(request, {
          token: "",
          clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
          extra: { userId: person.id, via: `oauth:${clientId}` } satisfies Actor,
        });
      }
    }
  };
}
