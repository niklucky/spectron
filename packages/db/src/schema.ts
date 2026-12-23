import {
  createId,
  issueTriggers,
  type CommentBody,
  type HistoryChanges,
  type SprintState,
  aiProviders,
  aiEfforts,
} from "@spectron/shared";
import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  timestamp,
  boolean,
  index,
  uniqueIndex,
  integer,
  bigint,
  primaryKey,
  pgEnum,
  jsonb,
  foreignKey,
  check,
  doublePrecision,
} from "drizzle-orm/pg-core";

const external = () => ({ externalId: text("external_id") });

const dates = () => ({
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const user = pgTable("users", {
  ...external(),
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  ...dates(),
});

export const profileAvatar = pgTable("profile_avatars", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  key: text("key").notNull().unique(),
  data: text("data").notNull(),
});

export const session = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    ...dates(),
  },
  (table) => [
    index("sessions_user_idx").on(table.userId),
    index("sessions_expiry_idx").on(table.expiresAt),
  ],
);

// Credential passwords live here; this also leaves room for later OAuth providers.
export const account = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    password: text("password"),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      withTimezone: true,
    }),
    scope: text("scope"),
    ...dates(),
  },
  (table) => [
    index("accounts_user_idx").on(table.userId),
    uniqueIndex("accounts_provider_unique").on(
      table.providerId,
      table.accountId,
    ),
  ],
);

export const verification = pgTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...dates(),
  },
  (table) => [index("verifications_identifier_idx").on(table.identifier)],
);

export const rateLimit = pgTable("rate_limits", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
});

/**
 * Personal access tokens for the public API (/api/v1). Only a SHA-256 hash of
 * the secret is stored; `prefix` is the first characters shown in settings so
 * people can tell their tokens apart.
 */
export const apiToken = pgTable(
  "api_tokens",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("api_tokens_user_idx").on(t.userId)],
);

/*
 * OAuth 2.1 authorization server for MCP clients (@better-auth/mcp, built on
 * @better-auth/oauth-provider) and the JWT plugin's signing keys. Export names
 * and property names are what Better Auth's Drizzle adapter looks up; columns
 * mirror its generated schema with timezone-aware timestamps.
 */
const authTime = (name: string) => timestamp(name, { withTimezone: true });
export const jwks = pgTable("jwks", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: authTime("created_at").notNull(),
  expiresAt: authTime("expires_at"),
  alg: text("alg"),
  crv: text("crv"),
});
export const oauthClient = pgTable(
  "oauth_clients",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: boolean("disabled").default(false),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    scopes: text("scopes").array(),
    clientCredentialsScopes: text("client_credentials_scopes").array().default([]),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    createdAt: authTime("created_at"),
    updatedAt: authTime("updated_at"),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    metadata: jsonb("metadata"),
  },
  (t) => [
    index("oauth_clients_user_id_idx").on(t.userId),
    // The provider would fetch these URLs server-side (back-channel logout,
    // client keys) with only a syntactic private-host check. MCP clients are
    // public clients that need neither, so no registration may store them.
    check("oauth_clients_no_backchannel_logout", sql`${t.backchannelLogoutUri} IS NULL`),
    check("oauth_clients_no_jwks_uri", sql`${t.jwksUri} IS NULL`),
  ],
);
export const oauthResource = pgTable("oauth_resources", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required").default(false),
  disabled: boolean("disabled").default(false),
  createdAt: authTime("created_at"),
  updatedAt: authTime("updated_at"),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});
export const oauthClientResource = pgTable(
  "oauth_client_resources",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: "cascade" }),
    metadata: jsonb("metadata"),
    createdAt: authTime("created_at"),
  },
  (t) => [
    uniqueIndex("oauth_client_resources_client_resource_unique").on(t.clientId, t.resourceId),
    index("oauth_client_resources_resource_id_idx").on(t.resourceId),
  ],
);
export const oauthRefreshToken = pgTable(
  "oauth_refresh_tokens",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => session.id, { onDelete: "set null" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: authTime("expires_at").notNull(),
    createdAt: authTime("created_at").notNull(),
    revoked: authTime("revoked"),
    rotatedAt: authTime("rotated_at"),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: authTime("rotation_replay_expires_at"),
    authTime: authTime("auth_time"),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (t) => [
    index("oauth_refresh_tokens_client_id_idx").on(t.clientId),
    index("oauth_refresh_tokens_session_id_idx").on(t.sessionId),
    index("oauth_refresh_tokens_user_id_idx").on(t.userId),
    index("oauth_refresh_tokens_authorization_code_id_idx").on(t.authorizationCodeId),
  ],
);
export const oauthAccessToken = pgTable(
  "oauth_access_tokens",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => session.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: text("refresh_id").references(() => oauthRefreshToken.id, { onDelete: "cascade" }),
    expiresAt: authTime("expires_at").notNull(),
    createdAt: authTime("created_at").notNull(),
    revoked: authTime("revoked"),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (t) => [
    index("oauth_access_tokens_client_id_idx").on(t.clientId),
    index("oauth_access_tokens_session_id_idx").on(t.sessionId),
    index("oauth_access_tokens_user_id_idx").on(t.userId),
    index("oauth_access_tokens_authorization_code_id_idx").on(t.authorizationCodeId),
    index("oauth_access_tokens_refresh_id_idx").on(t.refreshId),
  ],
);
export const oauthConsent = pgTable(
  "oauth_consents",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    scopes: text("scopes").array().notNull(),
    createdAt: authTime("created_at").notNull(),
    updatedAt: authTime("updated_at").notNull(),
  },
  (t) => [
    index("oauth_consents_client_id_idx").on(t.clientId),
    index("oauth_consents_user_id_idx").on(t.userId),
  ],
);
/**
 * When a person last disconnected an app. Access tokens issued in or before
 * that second stay refused even if they reconnect within it; JWT `iat` and
 * the provider's timestamps only have one-second precision.
 */
export const oauthDisconnect = pgTable(
  "oauth_disconnects",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    disconnectedAt: authTime("disconnected_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId] })],
);
export const oauthClientAssertion = pgTable("oauth_client_assertions", {
  id: text("id").primaryKey(),
  expiresAt: authTime("expires_at").notNull(),
});

export type User = typeof user.$inferSelect;
export type Session = typeof session.$inferSelect;
export type Account = typeof account.$inferSelect;
export type Verification = typeof verification.$inferSelect;

export const projectColor = pgEnum("project_color", ["blue", "slate", "sand"]);
export const projectRole = pgEnum("project_role", ["owner", "member"]);

export const projectState = pgEnum("project_state", ["active", "archived"]);
export const invitationStatus = pgEnum("invitation_status", [
  "sending",
  "pending",
  "accepted",
  "cancelled",
  "expired",
  "failed",
]);

export const project = pgTable("projects", {
  ...external(),
  id: text("id").$defaultFn(createId).primaryKey(),
  name: text("name").notNull(),
  key: text("key").notNull(),
  state: projectState("state").default("active").notNull(),
  color: projectColor("color").default("blue").notNull(),
  url: text("url"),
  logo: text("logo"),
  issueCounter: integer("issue_counter").default(0).notNull(),
  boardDoneLimit: integer("board_done_limit").default(10).notNull(),
  ...dates(),
});

export const projectMember = pgTable(
  "project_members",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    canMerge: boolean("can_merge").default(false).notNull(),
  role: projectRole("role").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.userId] }),
    index("project_members_user_idx").on(table.userId),
  ],
);

export type Project = typeof project.$inferSelect;
export type ProjectMember = typeof projectMember.$inferSelect;

export const aiProvider = pgEnum("ai_provider", aiProviders);
export const aiEffort = pgEnum("ai_effort", aiEfforts);
export const aiConnection = pgTable("ai_connections", {
  id: text("id").$defaultFn(createId).primaryKey(),
  ownerId: text("owner_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  provider: aiProvider("provider").notNull(),
  encryptedKey: text("encrypted_key").notNull(),
  revision: integer("revision").default(1).notNull(),
  keyUpdatedAt: timestamp("key_updated_at", { withTimezone: true }).defaultNow().notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }),
  checkStatus: text("check_status").$type<"untested" | "passed" | "failed">().default("untested").notNull(),
  ...dates(),
}, (t) => [uniqueIndex("ai_connections_owner_id_unique").on(t.ownerId, t.id)]);

export const aiAgent = pgTable("ai_agents", {
  id: text("id").$defaultFn(createId).primaryKey(),
  ownerId: text("owner_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  connectionId: text("connection_id"),
  localApp: text("local_app").$type<"codex" | "t3code">(),
  name: text("name").notNull(),
  avatar: text("avatar"),
  model: text("model").notNull(),
  effort: aiEffort("effort"),
  role: text("role").notNull(),
  instructions: text("instructions").default("").notNull(),
  revision: integer("revision").default(1).notNull(),
  ...dates(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("ai_agents_owner_id_unique").on(t.ownerId, t.id),
  index("ai_agents_connection_idx").on(t.connectionId),
  foreignKey({ columns: [t.ownerId, t.connectionId], foreignColumns: [aiConnection.ownerId, aiConnection.id], name: "ai_agents_connection_owner_fk" }).onDelete("restrict"),
  check("ai_agents_active_connection", sql`${t.deletedAt} IS NOT NULL OR (${t.localApp} IS NULL AND ${t.connectionId} IS NOT NULL) OR (${t.localApp} IS NOT NULL AND ${t.localApp} IN ('codex', 't3code') AND ${t.connectionId} IS NULL)`),
  check("ai_agents_local_app", sql`${t.localApp} IS NULL OR ${t.localApp} IN ('codex', 't3code')`),
]);

export const aiAgentShare = pgTable("ai_agent_shares", {
  agentId: text("agent_id").notNull(),
  ownerId: text("owner_id").notNull(),
  projectId: text("project_id").notNull(),
  visibility: text("visibility").$type<"selected" | "project">().notNull(),
}, (t) => [
  primaryKey({ columns: [t.agentId, t.projectId] }),
  foreignKey({ columns: [t.ownerId, t.agentId], foreignColumns: [aiAgent.ownerId, aiAgent.id], name: "ai_agent_shares_agent_fk" }).onDelete("cascade"),
  foreignKey({ columns: [t.projectId, t.ownerId], foreignColumns: [projectMember.projectId, projectMember.userId], name: "ai_agent_shares_owner_membership_fk" }).onDelete("cascade"),
  check("ai_agent_shares_visibility", sql`${t.visibility} IN ('selected', 'project')`),
]);

export const aiAgentShareMember = pgTable("ai_agent_share_members", {
  agentId: text("agent_id").notNull(),
  projectId: text("project_id").notNull(),
  userId: text("user_id").notNull(),
}, (t) => [
  primaryKey({ columns: [t.agentId, t.projectId, t.userId] }),
  foreignKey({ columns: [t.agentId, t.projectId], foreignColumns: [aiAgentShare.agentId, aiAgentShare.projectId], name: "ai_agent_share_members_share_fk" }).onDelete("cascade"),
  foreignKey({ columns: [t.projectId, t.userId], foreignColumns: [projectMember.projectId, projectMember.userId], name: "ai_agent_share_members_membership_fk" }).onDelete("cascade"),
]);

export const projectInvitation = pgTable(
  "project_invitations",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    invitedBy: text("invited_by").references(() => user.id, {
      onDelete: "set null",
    }),
    tokenHash: text("token_hash").notNull().unique(),
    status: invitationStatus("status").default("sending").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...dates(),
  },
  (table) => [
    index("project_invitations_project_idx").on(table.projectId),
    uniqueIndex("project_invitations_pending_unique")
      .on(table.projectId, table.email)
      .where(sql`${table.status} in ('sending', 'pending')`),
  ],
);

export const issueTrigger = pgEnum("issue_trigger", issueTriggers);
const optionFields = () => ({
  ...external(),
  id: text("id").$defaultFn(createId).primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => project.id, { onDelete: "restrict" }),
  name: text("name").notNull(),
  position: integer("position").notNull(),
  color: text("color"),
  icon: text("icon"),
  ...dates(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});
export const issueState = pgTable(
  "issue_states",
  {
    ...optionFields(),
    trigger: issueTrigger("trigger").notNull(),
    isDefault: boolean("is_default").default(false).notNull(),
  },
  (t) => [
    uniqueIndex("issue_states_project_id_unique").on(t.projectId, t.id),
    uniqueIndex("issue_states_default_unique")
      .on(t.projectId)
      .where(sql`${t.isDefault} AND ${t.deletedAt} IS NULL`),
    check(
      "issue_states_default_opened",
      sql`NOT ${t.isDefault} OR (${t.trigger} = 'opened' AND ${t.deletedAt} IS NULL)`,
    ),
  ],
);
export const issuePriority = pgTable(
  "issue_priorities",
  optionFields(),
  (t) => [
    uniqueIndex("issue_priorities_project_id_unique").on(t.projectId, t.id),
  ],
);
export const issueType = pgTable(
  "issue_types",
  {
    ...optionFields(),
    isDefault: boolean("is_default").default(false).notNull(),
  },
  (t) => [
    uniqueIndex("issue_types_project_id_unique").on(t.projectId, t.id),
    uniqueIndex("issue_types_default_unique")
      .on(t.projectId)
      .where(sql`${t.isDefault} AND ${t.deletedAt} IS NULL`),
    check("issue_types_default_active", sql`NOT ${t.isDefault} OR ${t.deletedAt} IS NULL`),
  ],
);
export const tag = pgTable("tags", optionFields(), (t) => [
  uniqueIndex("tags_project_id_unique").on(t.projectId, t.id),
  uniqueIndex("tags_project_name_unique").on(t.projectId, t.name).where(sql`${t.deletedAt} IS NULL`),
]);
export const externalIdentity = pgTable(
  "external_identities",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    integrationId: text("integration_id")
      .references(() => jiraIntegration.id, { onDelete: "restrict" }),
    trackerIntegrationId: text("tracker_integration_id")
      .references(() => projectIntegration.id, { onDelete: "restrict" }),
    sentryIntegrationId: text("sentry_integration_id")
      .references(() => sentryIntegration.id, { onDelete: "restrict" }),
    externalId: text("external_id").notNull(),
    displayName: text("display_name").notNull(),
    avatarUrl: text("avatar_url"),
    localUserId: text("local_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    ...dates(),
  },
  (t) => [
    uniqueIndex("external_identities_source_unique").on(
      t.integrationId,
      t.externalId,
    ),
    uniqueIndex("external_identities_tracker_unique").on(t.trackerIntegrationId, t.externalId),
    uniqueIndex("external_identities_sentry_unique").on(t.sentryIntegrationId, t.externalId),
    check("external_identities_one_source", sql`num_nonnulls(${t.integrationId}, ${t.trackerIntegrationId}, ${t.sentryIntegrationId}) = 1`),
  ],
);

export const issue = pgTable(
  "issues",
  {
    ...external(),
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    parentId: text("parent_id"),
    externalKey: text("external_key"),
    estimateTime: integer("estimate_time"),
    startAt: timestamp("start_at", { withTimezone: true, mode: "string" }),
    finishAt: timestamp("finish_at", { withTimezone: true, mode: "string" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    fieldValues: jsonb("field_values")
      .$type<import("@spectron/shared").FieldValues>()
      .default({})
      .notNull(),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    description: text("description").default("").notNull(),
    authorId: text("author_id").references(() => user.id, {
      onDelete: "restrict",
    }),
    externalAuthorId: text("external_author_id").references(
      () => externalIdentity.id,
      { onDelete: "restrict" },
    ),
    assigneeId: text("assignee_id").references(() => user.id, {
      onDelete: "restrict",
    }),
    externalAssigneeId: text("external_assignee_id").references(
      () => externalIdentity.id,
      { onDelete: "restrict" },
    ),
    stateId: text("state_id").notNull(),
    priorityId: text("priority_id"),
    issueTypeId: text("issue_type_id"),
    /**
     * Place on the board within the issue's state column: lower is higher up,
     * ties go to the newer issue. A trigger puts every new issue, and an issue
     * whose state changes without a new place, at the top of the project.
     */
    boardRank: doublePrecision("board_rank").default(0).notNull(),
    ...dates(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("issues_project_number_unique").on(t.projectId, t.number),
    index("issues_project_board_rank_idx").on(t.projectId, t.boardRank),
    uniqueIndex("issues_project_id_unique").on(t.projectId, t.id),
    index("issues_parent_idx").on(t.parentId),
    index("issues_project_resolved_idx").on(t.projectId, t.resolvedAt)
      .where(sql`${t.resolvedAt} IS NOT NULL AND ${t.deletedAt} IS NULL`),
    check(
      "issues_estimate_nonnegative",
      sql`${t.estimateTime} IS NULL OR ${t.estimateTime} >= 0`,
    ),
    check(
      "issues_date_order",
      sql`${t.startAt} IS NULL OR ${t.finishAt} IS NULL OR ${t.finishAt} >= ${t.startAt}`,
    ),
    check("issues_number_positive", sql`${t.number} > 0`),
    check(
      "issues_parent_not_self",
      sql`${t.parentId} IS NULL OR ${t.parentId} <> ${t.id}`,
    ),
    foreignKey({
      columns: [t.projectId, t.parentId],
      foreignColumns: [t.projectId, t.id],
      name: "issues_parent_fk",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.stateId],
      foreignColumns: [issueState.projectId, issueState.id],
      name: "issues_state_fk",
    }).onDelete("restrict"),
    foreignKey({ columns: [t.projectId, t.issueTypeId], foreignColumns: [issueType.projectId, issueType.id], name: "issues_type_fk" }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.priorityId],
      foreignColumns: [issuePriority.projectId, issuePriority.id],
      name: "issues_priority_fk",
    }).onDelete("restrict"),
  ],
);
export const issueTag = pgTable("issue_tags", {
  projectId: text("project_id").notNull(),
  issueId: text("issue_id").notNull(),
  tagId: text("tag_id").notNull(),
}, (t) => [
  primaryKey({ columns: [t.issueId, t.tagId] }),
  foreignKey({ columns: [t.projectId, t.issueId], foreignColumns: [issue.projectId, issue.id], name: "issue_tags_issue_fk" }).onDelete("cascade"),
  foreignKey({ columns: [t.projectId, t.tagId], foreignColumns: [tag.projectId, tag.id], name: "issue_tags_tag_fk" }).onDelete("restrict"),
]);
/**
 * An iteration of a project's work. `externalId` is the Jira sprint id for
 * sprints that came from an import; those stay editable here.
 */
export const sprint = pgTable(
  "sprints",
  {
    ...external(),
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    goal: text("goal").default("").notNull(),
    state: text("state").$type<SprintState>().default("planned").notNull(),
    startAt: timestamp("start_at", { withTimezone: true }),
    endAt: timestamp("end_at", { withTimezone: true }),
    /** When it was closed; the planned end stays in `endAt`. */
    completedAt: timestamp("completed_at", { withTimezone: true }),
    ...dates(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("sprints_project_id_unique").on(t.projectId, t.id),
    uniqueIndex("sprints_project_external_unique").on(t.projectId, t.externalId).where(sql`${t.externalId} IS NOT NULL`),
    index("sprints_project_state_idx").on(t.projectId, t.state),
    check("sprints_state", sql`${t.state} IN ('planned', 'active', 'closed')`),
  ],
);
/**
 * An issue can be in several sprints: one it is planned in now, and the closed
 * ones it was carried over from. `addedAt` is null when the time is unknown
 * (sprints rebuilt from an import).
 */
export const issueSprint = pgTable("issue_sprints", {
  projectId: text("project_id").notNull(),
  issueId: text("issue_id").notNull(),
  sprintId: text("sprint_id").notNull(),
  addedAt: timestamp("added_at", { withTimezone: true }).defaultNow(),
  /**
   * How the issue stood when the sprint was closed, saved then or before the
   * issue next changes. Null in an open sprint, and in one closed before this
   * was saved: the issue's history tells it until then.
   */
  result: text("result").$type<"done" | "open" | "cancelled">(),
  resultEstimate: integer("result_estimate"),
  /** When it was finished or cancelled, if known. */
  resultAt: timestamp("result_at", { withTimezone: true }),
}, (t) => [
  check("issue_sprints_result", sql`${t.result} IN ('done', 'open', 'cancelled')`),
  primaryKey({ columns: [t.issueId, t.sprintId] }),
  index("issue_sprints_sprint_idx").on(t.sprintId),
  foreignKey({ columns: [t.projectId, t.issueId], foreignColumns: [issue.projectId, issue.id], name: "issue_sprints_issue_fk" }).onDelete("cascade"),
  foreignKey({ columns: [t.projectId, t.sprintId], foreignColumns: [sprint.projectId, sprint.id], name: "issue_sprints_sprint_fk" }).onDelete("cascade"),
]);
export const issueReadReceipt = pgTable(
  "issue_read_receipts",
  {
    issueId: text("issue_id").notNull().references(() => issue.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    seenThrough: timestamp("seen_through", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.issueId] })],
);

/**
 * Per-user snooze: hides an issue from the user's Flow. `until` null means
 * "until the issue changes": activity after `snoozedAt` wakes it.
 */
export const issueSnooze = pgTable(
  "issue_snoozes",
  {
    issueId: text("issue_id").notNull().references(() => issue.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    until: timestamp("until", { withTimezone: true }),
    snoozedAt: timestamp("snoozed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.issueId] })],
);

/** A Jira issue on the far side of an imported link that has no local issue yet. */
export type IssueLinkTarget = { id?: string; key: string; title: string | null; status: string | null; done: boolean };

/**
 * A link between two issues. Links read the same from both ends; `label` and
 * `targetLabel` keep how an imported Jira link reads from each side ("blocks" /
 * "is blocked by"). Local links have no labels and show as "Related".
 * When a Jira link points at an issue that isn't imported, `externalTarget`
 * holds it until that issue arrives.
 */
export const issueLink = pgTable(
  "issue_links",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id").notNull(),
    issueId: text("issue_id").notNull(),
    /** The target's project: links can join issues of different projects. */
    targetProjectId: text("target_project_id"),
    targetIssueId: text("target_issue_id"),
    externalTarget: jsonb("external_target").$type<IssueLinkTarget>(),
    label: text("label"),
    targetLabel: text("target_label"),
    // Where the link was made. Jira links are read-only here; Spectron links can be sent to Jira.
    source: text("source").$type<"spectron" | "jira">().default("spectron").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    ...dates(),
  },
  (t) => [
    index("issue_links_issue_idx").on(t.issueId),
    index("issue_links_target_idx").on(t.targetIssueId),
    index("issue_links_project_idx").on(t.projectId),
    index("issue_links_target_project_idx").on(t.targetProjectId),
    // One Spectron link per pair, whichever side created it, also after it is sent to Jira.
    // Issue ids are unique across projects.
    uniqueIndex("issue_links_local_pair_unique")
      .on(sql`least(${t.issueId}, ${t.targetIssueId})`, sql`greatest(${t.issueId}, ${t.targetIssueId})`)
      .where(sql`${t.source} = 'spectron' AND ${t.targetIssueId} IS NOT NULL`),
    check("issue_links_source", sql`${t.source} IN ('spectron', 'jira')`),
    check("issue_links_one_target", sql`num_nonnulls(${t.targetIssueId}, ${t.externalTarget}) = 1`),
    check("issue_links_target_project", sql`(${t.targetIssueId} IS NULL) = (${t.targetProjectId} IS NULL)`),
    check("issue_links_not_self", sql`${t.targetIssueId} IS NULL OR ${t.targetIssueId} <> ${t.issueId}`),
    foreignKey({ columns: [t.projectId, t.issueId], foreignColumns: [issue.projectId, issue.id], name: "issue_links_issue_fk" }).onDelete("cascade"),
    foreignKey({ columns: [t.targetProjectId, t.targetIssueId], foreignColumns: [issue.projectId, issue.id], name: "issue_links_target_fk" }).onDelete("cascade"),
  ],
);

export const issueHistory = pgTable(
  "issue_history",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "restrict" }),
    entityType: text("entity_type")
      .$type<"issue" | "attachment" | "comment" | "worklog" | "link">()
      .default("issue")
      .notNull(),
    entityId: text("entity_id"),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    action: text("action")
      .$type<"created" | "updated" | "deleted" | "restored">()
      .notNull(),
    changes: jsonb("changes").$type<HistoryChanges>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("issue_history_issue_idx").on(t.issueId, t.createdAt)],
);
export const issueHistorySourceDate = pgTable("issue_history_source_dates", {
  historyId: text("history_id").primaryKey().references(() => issueHistory.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});
export const projectHistory = pgTable(
  "project_history",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    entityId: text("entity_id").notNull(),
    entityType: text("entity_type").notNull(),
    changes: jsonb("changes").$type<HistoryChanges>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("project_history_project_idx").on(t.projectId, t.createdAt)],
);

export const fileStatus = pgEnum("file_status", ["pending", "ready", "failed"]);
export const storedFile = pgTable("files", {
  ...external(),
  id: text("id").$defaultFn(createId).primaryKey(),
  uploadedBy: text("uploaded_by").references(() => user.id, {
    onDelete: "restrict",
  }),
  externalUploaderId: text("external_uploader_id").references(
    () => externalIdentity.id,
    { onDelete: "restrict" },
  ),
  storageKey: text("storage_key").notNull().unique(),
  filename: text("filename").notNull(),
  contentType: text("content_type")
    .default("application/octet-stream")
    .notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).default(0).notNull(),
  status: fileStatus("status").default("pending").notNull(),
  ...dates(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});
export const projectFile = pgTable(
  "project_files",
  {
    ...external(),
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    fileId: text("file_id")
      .notNull()
      .references(() => storedFile.id, { onDelete: "restrict" }),
    ...dates(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("project_files_project_file_unique").on(t.projectId, t.fileId),
    uniqueIndex("project_files_project_id_unique").on(t.projectId, t.id),
  ],
);
export const issueAttachment = pgTable(
  "issue_attachments",
  {
    ...external(),
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id").notNull(),
    issueId: text("issue_id").notNull(),
    projectFileId: text("project_file_id").notNull(),
    position: integer("position").notNull(),
    ...dates(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("issue_attachments_issue_file_unique").on(
      t.issueId,
      t.projectFileId,
    ),
    foreignKey({
      name: "issue_attachments_issue_fk",
      columns: [t.projectId, t.issueId],
      foreignColumns: [issue.projectId, issue.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "issue_attachments_project_file_fk",
      columns: [t.projectId, t.projectFileId],
      foreignColumns: [projectFile.projectId, projectFile.id],
    }).onDelete("restrict"),
  ],
);

export const issueComment = pgTable(
  "issue_comments",
  {
    ...external(),
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id").notNull(),
    issueId: text("issue_id").notNull(),
    parentId: text("parent_id"),
    authorId: text("author_id").references(() => user.id, {
      onDelete: "restrict",
    }),
    externalAuthorId: text("external_author_id").references(
      () => externalIdentity.id,
      { onDelete: "restrict" },
    ),
    body: jsonb("body").$type<CommentBody>().notNull(),
    ...dates(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("comments_project_id_unique").on(t.projectId, t.id),
    uniqueIndex("comments_issue_id_unique").on(t.issueId, t.id),
    index("comments_siblings_idx").on(t.issueId, t.parentId, t.createdAt, t.id),
    check(
      "comments_parent_not_self",
      sql`${t.parentId} IS NULL OR ${t.parentId} <> ${t.id}`,
    ),
    foreignKey({
      name: "comments_issue_fk",
      columns: [t.projectId, t.issueId],
      foreignColumns: [issue.projectId, issue.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "comments_parent_fk",
      columns: [t.issueId, t.parentId],
      foreignColumns: [t.issueId, t.id],
    }).onDelete("restrict"),
  ],
);
export const commentMention = pgTable(
  "comment_mentions",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    commentId: text("comment_id")
      .notNull()
      .references(() => issueComment.id, { onDelete: "restrict" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    ...dates(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("comment_mentions_active_user_idx").on(t.userId).where(sql`${t.deletedAt} IS NULL`),
    uniqueIndex("comment_mentions_user_unique").on(t.commentId, t.userId),
  ],
);
export const commentAttachment = pgTable(
  "comment_attachments",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id").notNull(),
    commentId: text("comment_id").notNull(),
    projectFileId: text("project_file_id").notNull(),
    position: integer("position").notNull(),
    ...dates(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("comment_attachments_file_unique").on(
      t.commentId,
      t.projectFileId,
    ),
    foreignKey({
      name: "comment_attachments_comment_fk",
      columns: [t.projectId, t.commentId],
      foreignColumns: [issueComment.projectId, issueComment.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "comment_attachments_file_fk",
      columns: [t.projectId, t.projectFileId],
      foreignColumns: [projectFile.projectId, projectFile.id],
    }).onDelete("restrict"),
  ],
);

export const issueWorklog = pgTable(
  "issue_worklogs",
  {
    ...external(),
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id").notNull(),
    issueId: text("issue_id").notNull(),
    workerUserId: text("worker_user_id").references(() => user.id, {
      onDelete: "restrict",
    }),
    externalWorkerId: text("external_worker_id").references(
      () => externalIdentity.id,
      { onDelete: "restrict" },
    ),
    recordedBy: text("recorded_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    description: text("description").default("").notNull(),
    ...dates(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("worklogs_issue_created_idx").on(t.issueId, t.createdAt, t.id),
    check("worklogs_duration_positive", sql`${t.durationSeconds} > 0`),
    foreignKey({
      name: "worklogs_issue_fk",
      columns: [t.projectId, t.issueId],
      foreignColumns: [issue.projectId, issue.id],
    }).onDelete("restrict"),
  ],
);

export const projectField = pgTable(
  "project_fields",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    ...external(),
    name: text("name").notNull(),
    type: text("type").$type<import("@spectron/shared").ProjectField["type"]>().notNull(),
    ...dates(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "project_fields_type",
      sql`${t.type} in ('text','date','number','user','datetime','json')`,
    ),
  ],
);

export const jiraIntegration = pgTable("jira_integrations", {
  id: text("id").$defaultFn(createId).primaryKey(),
  projectId: text("project_id")
    .notNull()
    .unique()
    .references(() => project.id, { onDelete: "restrict" }),
  baseUrl: text("base_url").notNull(),
  projectKey: text("project_key").notNull(),
  email: text("email").notNull(),
  encryptedToken: text("encrypted_token").notNull(),
  issueTypeId: text("issue_type_id").notNull(),
  mappings: jsonb("mappings")
    .$type<import("@spectron/shared").JiraMappings>()
    .default({ statuses: {}, priorities: {}, fields: {}, users: {} })
    .notNull(),
  scheduleMinutes: integer("schedule_minutes"),
  scheduleUserId: text("schedule_user_id").references(() => user.id, {
    onDelete: "set null",
  }),
  nextImportAt: timestamp("next_import_at", { withTimezone: true }),
  scheduledImportWatermark: timestamp("scheduled_import_watermark", {
    withTimezone: true,
  }),
  lastScheduledAt: timestamp("last_scheduled_at", { withTimezone: true }),
  lastScheduleResult: text("last_schedule_result"),
  scheduleLeaseUntil: timestamp("schedule_lease_until", { withTimezone: true }),
  importRunId: text("import_run_id"),
  fullImportUserId: text("full_import_user_id"),
  importProgress: jsonb("import_progress").$type<import("@spectron/shared").JiraImportProgress>(),
  importCancelled: boolean("import_cancelled").default(false).notNull(),
  lease: text("lease"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  lastImportedAt: timestamp("last_imported_at", { withTimezone: true }),
  // Off: nothing is imported, pushed or exported; the connection, mapping and links stay.
  enabled: boolean("enabled").default(true).notNull(),
  // Counts the times it was turned off: a sync that began before the latest
  // one stops, even if the connection is back on by the time it looks.
  stops: integer("stops").default(0).notNull(),
  ...dates(),
});
export const integrationRecord = pgTable(
  "integration_records",
  {
    id: text("id").$defaultFn(createId).primaryKey(),
    integrationId: text("integration_id")
      .notNull()
      .references(() => jiraIntegration.id, { onDelete: "restrict" }),
    kind: text("kind")
      .$type<"issue" | "comment" | "worklog" | "attachment" | "link">()
      .notNull(),
    localId: text("local_id").notNull(),
    externalId: text("external_id"),
    localHash: text("local_hash"),
    remoteHash: text("remote_hash"),
    pendingCreate: boolean("pending_create").default(false).notNull(),
    ...dates(),
  },
  (t) => [
    uniqueIndex("integration_records_local_unique").on(
      t.integrationId,
      t.kind,
      t.localId,
    ),
    uniqueIndex("integration_records_external_unique").on(
      t.integrationId,
      t.kind,
      t.externalId,
    ),
  ],
);

export type TrackerMappings = import("@spectron/shared").TrackerMappings;
export const projectIntegration = pgTable("project_integrations", {
  id: text("id").$defaultFn(createId).primaryKey(),
  projectId: text("project_id")
    .notNull()
    .unique()
    .references(() => project.id, { onDelete: "restrict" }),
  token: text("token").notNull(),
  organizationId: text("organization_id").notNull(),
  organizationType: text("organization_type")
    .$type<"cloud" | "360">()
    .notNull(),
  queue: text("queue").notNull(),
  mappings: jsonb("mappings")
    .$type<TrackerMappings>()
    .default({ statuses: {}, priorities: {}, users: {}, fields: {} })
    .notNull(),
  scheduleMinutes: integer("schedule_minutes").$type<import("@spectron/shared").TrackerImportInterval>(),
  scheduleUserId: text("schedule_user_id").references(() => user.id, { onDelete: "set null" }),
  nextImportAt: timestamp("next_import_at", { withTimezone: true }),
  scheduledImportWatermark: timestamp("scheduled_import_watermark", { withTimezone: true }),
  scheduledFullScanCursor: text("scheduled_full_scan_cursor"),
  scheduledFullScanStartedAt: timestamp("scheduled_full_scan_started_at", { withTimezone: true }),
  scheduledIncrementalStartedAt: timestamp("scheduled_incremental_started_at", { withTimezone: true }),
  worklogImportCursor: text("worklog_import_cursor"),
  lastScheduledAt: timestamp("last_scheduled_at", { withTimezone: true }),
  lastScheduleResult: text("last_schedule_result"),
  // Off: nothing is imported, pushed or exported; the connection, mapping and links stay.
  enabled: boolean("enabled").default(true).notNull(),
  // Counts the times it was turned off. A sync that started before the latest
  // one stops, even if the integration is back on by the time it looks.
  stops: integer("stops").default(0).notNull(),
  ...dates(),
});
// Namespaced identity and checkpoints prevent collisions and detect edits on both sides.
export const integrationEntity = pgTable(
  "integration_entities",
  {
    integrationId: text("integration_id")
      .notNull()
      .references(() => projectIntegration.id, { onDelete: "restrict" }),
    entityType: text("entity_type").$type<"issue" | "comment">().notNull(),
    localId: text("local_id").notNull(),
    externalId: text("external_id").notNull(),
    externalKey: text("external_key"),
    preserveAuthor: boolean("preserve_author").notNull().default(false),
    pendingTransition: boolean("pending_transition").notNull().default(false),
    localUpdatedAt: timestamp("local_updated_at", {
      withTimezone: true,
    }).notNull(),
    remoteUpdatedAt: text("remote_updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.integrationId, t.entityType, t.localId] }),
    uniqueIndex("integration_entities_external_unique").on(
      t.integrationId,
      t.entityType,
      t.externalId,
    ),
  ],
);

export const trackerImportRetry = pgTable("tracker_import_retries", {
  integrationId: text("integration_id").notNull().references(() => projectIntegration.id, { onDelete: "cascade" }),
  externalId: text("external_id").notNull(),
  externalKey: text("external_key").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  availableAt: timestamp("available_at", { withTimezone: true }).notNull(),
}, t => [
  primaryKey({ columns: [t.integrationId, t.externalId] }),
  index("tracker_import_retries_due_idx").on(t.integrationId, t.availableAt),
]);

export const trackerIncrementalIssue = pgTable("tracker_incremental_issues", {
  integrationId: text("integration_id").notNull().references(() => projectIntegration.id, { onDelete: "cascade" }),
  externalId: text("external_id").notNull(),
  externalKey: text("external_key").notNull(),
}, t => [primaryKey({ columns: [t.integrationId, t.externalId] })]);

export const exportSetting = pgTable("export_settings", {
  id: text("id").$defaultFn(createId).primaryKey(),
  projectId: text("project_id").notNull().references(() => project.id),
  provider: text("provider").$type<import("@spectron/shared").ExportProvider>().notNull(),
  actorId: text("actor_id").notNull().references(() => user.id),
  config: jsonb("config").$type<import("@spectron/shared").ExportConfig>().notNull(),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }),
  ...dates(),
}, t => [uniqueIndex("export_settings_project_provider").on(t.projectId, t.provider)]);
export const exportJob = pgTable("export_jobs", {
  id: text("id").$defaultFn(createId).primaryKey(),
  settingId: text("setting_id").notNull().references(() => exportSetting.id),
  issueId: text("issue_id").notNull().references(() => issue.id),
  entityId: text("entity_id").notNull(),
  action: text("action").$type<import("@spectron/shared").ExportAction>().notNull(),
  status: text("status").$type<"pending" | "running" | "succeeded" | "failed" | "cancelled">().default("pending").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  availableAt: timestamp("available_at", { withTimezone: true }).defaultNow().notNull(),
  error: text("error"),
  ...dates(),
}, t => [index("export_jobs_queue").on(t.settingId, t.status, t.availableAt)]);
// A pending create is persisted BEFORE the HTTP request; an ambiguous response must be reconciled.
export const exportWorklog = pgTable("export_worklogs", {
  id: text("id").$defaultFn(createId).primaryKey(),
  provider: text("provider").$type<import("@spectron/shared").ExportProvider>().notNull(),
  projectId: text("project_id").notNull().references(() => project.id),
  localId: text("local_id").notNull().references(() => issueWorklog.id),
  externalId: text("external_id"),
  remoteVersion: text("remote_version"),
  importedLocalUpdatedAt: timestamp("imported_local_updated_at", { withTimezone: true }),
  pendingCreate: boolean("pending_create").default(false).notNull(),
  ...dates(),
}, t => [uniqueIndex("export_worklogs_local").on(t.projectId, t.provider, t.localId), uniqueIndex("export_worklogs_remote").on(t.projectId, t.provider, t.externalId)]);

// Git connections are project scoped; Tracker's project_integrations is separate.
export const gitConnection = pgTable("git_connections", {
  id: text("id").$defaultFn(createId).primaryKey(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  creatorId: text("creator_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  name: text("name").notNull(),
  provider: text("provider").$type<import("@spectron/shared").GitProvider>().notNull(),
  baseURL: text("base_url").notNull(),
  encryptedToken: text("encrypted_token").notNull(),
  revision: integer("revision").default(1).notNull(),
  actor: jsonb("actor").$type<import("@spectron/shared").GitActor>(),
  commitAuthorName: text("commit_author_name").default("").notNull(),
  commitAuthorEmail: text("commit_author_email").default("").notNull(),
  checkStatus: text("check_status").$type<"untested" | "passed" | "failed">().default("untested").notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }),
  webhookSecret: text("webhook_secret"),
  ...dates(),
}, t => [uniqueIndex("git_connections_project_id_unique").on(t.projectId, t.id),
  check("git_connections_provider", sql`${t.provider} IN ('github', 'gitlab')`)]);

export const gitRepository = pgTable("git_repositories", {
  id: text("id").$defaultFn(createId).primaryKey(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  connectionId: text("connection_id").notNull(),
  externalId: text("external_id").notNull(),
  fullName: text("full_name").notNull(),
  webURL: text("web_url").notNull(),
  cloneURL: text("clone_url").notNull(),
  defaultBranch: text("default_branch"),
  targetBranch: text("target_branch").notNull(),
  archived: boolean("archived").default(false).notNull(),
  isDefault: boolean("is_default").default(false).notNull(),
  revision: integer("revision").default(1).notNull(),
  ...dates(),
}, t => [
  foreignKey({ columns: [t.projectId, t.connectionId], foreignColumns: [gitConnection.projectId, gitConnection.id], name: "git_repositories_connection_project_fk" }).onDelete("restrict"),
  uniqueIndex("git_repositories_remote_unique").on(t.connectionId, t.externalId),
  uniqueIndex("git_repositories_default_unique").on(t.projectId).where(sql`${t.isDefault} = true`),
]);

// Private context/configuration is never selected by the run presentation API.
export const localHandoff = pgTable("local_handoffs", {
  id: text("id").$defaultFn(createId).primaryKey(),
  projectId: text("project_id").notNull(),
  issueId: text("issue_id").notNull(),
  ownerId: text("owner_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  ownerName: text("owner_name").notNull(),
  requestId: text("request_id").notNull(),
  agentName: text("agent_name").notNull(),
  application: text("application").$type<import("@spectron/shared").LocalApp>().notNull(),
  message: text("message").notNull(),
  summary: text("summary").notNull(),
  originUrl: text("origin_url"),
  repositoryId: text("repository_id"),
  attachments: jsonb("attachments").$type<{ id: string; name: string }[]>().notNull(),
  fileToken: text("file_token"),
  filesExpireAt: timestamp("files_expire_at", { withTimezone: true }).notNull(),
  launchRequestedAt: timestamp("launch_requested_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  foreignKey({ columns: [t.projectId, t.issueId], foreignColumns: [issue.projectId, issue.id], name: "local_handoffs_issue_fk" }).onDelete("restrict"),
  uniqueIndex("local_handoffs_request_unique").on(t.ownerId, t.requestId),
  index("local_handoffs_issue_idx").on(t.issueId, t.createdAt),
  check("local_handoffs_application", sql`${t.application} IN ('codex', 't3code')`),
]);

export const agentRun = pgTable('agent_runs', {
  id: text('id').$defaultFn(createId).primaryKey(),
  projectId: text('project_id').notNull(), issueId: text('issue_id').notNull(),
  requesterId: text('requester_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  requestId: text('request_id').notNull(), agentId: text('agent_id').notNull().references(() => aiAgent.id, { onDelete: 'restrict' }),
  agent: jsonb('agent').$type<import('@spectron/shared').AgentIdentity>().notNull(),
  requesterName: text('requester_name').notNull(),
  command: text('command').$type<import('@spectron/shared').AgentCommand>().notNull(),
  message: text('message').notNull(),
  repositories: jsonb('repositories').$type<(import('@spectron/shared').GitRepository & { commit?: string })[]>().notNull(),
  review: jsonb('review').$type<import('@spectron/shared').ReviewTarget>(),
  implementation: jsonb('implementation').$type<import('@spectron/shared').ImplementationOutcome[]>().default([]).notNull(),
  context: jsonb('context').$type<Record<string, unknown>>().notNull(),
  instructions: text('instructions').notNull(), connectionId: text('connection_id').notNull(),
  handoffFromId: text('handoff_from_id'),
  state: text('state').$type<import('@spectron/shared').AgentRunState>().default('queued').notNull(),
  stopRequested: boolean('stop_requested').default(false).notNull(),
  result: jsonb('result').$type<import('@spectron/shared').AgentResult>(), error: text('error'),
  claim: text('claim'), leaseUntil: timestamp('lease_until', { withTimezone: true }),
  containerRetained: boolean('container_retained').default(false).notNull(),
  idleUntil: timestamp('idle_until', { withTimezone: true }),
  appliedAt: timestamp('applied_at', { withTimezone: true }),
  ...dates(),
}, t => [
  foreignKey({ columns: [t.projectId, t.issueId], foreignColumns: [issue.projectId, issue.id], name: 'agent_runs_issue_fk' }).onDelete('restrict'),
  uniqueIndex('agent_runs_request_unique').on(t.requesterId, t.requestId),
  index('agent_runs_issue_idx').on(t.issueId, t.createdAt), index('agent_runs_queue_idx').on(t.state, t.leaseUntil),
  check('agent_runs_state_valid', sql`${t.state} IN ('queued','preparing','working','needs_input','completed','failed','stopped')`),
]);
export const agentRunInput = pgTable('agent_run_inputs', {
  id: text('id').$defaultFn(createId).primaryKey(), runId: text('run_id').notNull().references(() => agentRun.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'restrict' }), requestId: text('request_id').notNull(),
  message: text('message').notNull(), state: text('state').$type<'queued' | 'delivered'>().default('queued').notNull(),
  feedback: jsonb('feedback').$type<import('@spectron/shared').FeedbackComment[]>().default([]).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [uniqueIndex('agent_run_inputs_request_unique').on(t.userId, t.requestId)]);
export const agentRunEvent = pgTable('agent_run_events', {
  id: text('id').$defaultFn(createId).primaryKey(), runId: text('run_id').notNull().references(() => agentRun.id, { onDelete: 'cascade' }),
  message: text('message').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, t => [index('agent_run_events_run_idx').on(t.runId, t.createdAt)]);

// A workspace survives runs. Ownership is released only after all container tools stop.
export const agentWorkspace = pgTable("agent_workspaces", {
  id: text("id").$defaultFn(createId).primaryKey(),
  projectId: text("project_id").notNull(), issueId: text("issue_id").notNull(),
  repositoryId: text("repository_id").notNull().references(() => gitRepository.id, { onDelete: "restrict" }),
  lastRunId: text("last_run_id"),
  contributions: jsonb("contributions").$type<{ runId: string; agentName: string; requesterName: string }[]>().default([]).notNull(),
  branch: text("branch").notNull(), targetBranch: text("target_branch").notNull(),
  ownerRunId: text("owner_run_id").references(() => agentRun.id, { onDelete: "restrict" }),
  baseCommit: text("base_commit"), headCommit: text("head_commit"), remoteCommit: text("remote_commit"),
  pull: jsonb("pull").$type<import('@spectron/shared').GitPullRequest>(),
  pending: jsonb("pending").$type<{ commit: string; expectedRemote: string | null; title: string; body: string; runId: string }>(),
  successorRunId: text("successor_run_id").references(() => agentRun.id, { onDelete: "restrict" }),
  operationId: text("operation_id"),
  activity: jsonb("activity").$type<import('@spectron/shared').GitActivity>(),
  syncClaim: text("sync_claim"), syncLeaseUntil: timestamp("sync_lease_until", { withTimezone: true }),
  syncedAt: timestamp("synced_at", { withTimezone: true }), nextSyncAt: timestamp("next_sync_at", { withTimezone: true }).defaultNow(),
  syncedVersion: integer("synced_version").default(0).notNull(),
  syncError: text("sync_error"), syncVersion: integer("sync_version").default(0).notNull(),
  ...dates(),
}, t => [
  foreignKey({ columns: [t.projectId, t.issueId], foreignColumns: [issue.projectId, issue.id], name: "agent_workspaces_issue_fk" }).onDelete("restrict"),
  uniqueIndex("agent_workspaces_issue_repo_unique").on(t.issueId, t.repositoryId),
  uniqueIndex("agent_workspaces_branch_unique").on(t.repositoryId, t.branch),
  index("agent_workspaces_sync_due").on(t.nextSyncAt),
]);

export const agentReviewFinding = pgTable("agent_review_findings", {
  id: text("id").$defaultFn(createId).primaryKey(),
  runId: text("run_id").notNull().references(() => agentRun.id, { onDelete: "cascade" }),
  ordinal: integer("ordinal").notNull(),
  path: text("path").notNull(), line: integer("line").notNull(),
  side: text("side").$type<"LEFT" | "RIGHT">().notNull(),
  explanation: text("explanation").notNull(), suggestedFix: text("suggested_fix").notNull().default(""),
  revision: integer("revision").notNull().default(1),
  state: text("state").$type<import('@spectron/shared').ReviewFinding["state"]>().notNull().default("draft"),
  error: text("error"), externalId: text("external_id"), externalURL: text("external_url"),
  publishedBy: text("published_by").references(() => user.id, { onDelete: "restrict" }),
  ...dates(),
}, t => [uniqueIndex("agent_review_findings_run_ordinal").on(t.runId, t.ordinal),
  check("agent_review_findings_state_valid", sql`${t.state} IN ('draft','dismissed','publishing','published','stale','uncertain')`),
  check("agent_review_findings_location_valid", sql`${t.line} > 0 AND ${t.side} IN ('LEFT','RIGHT')`)]);

export const gitDiscussion = pgTable("git_discussions", {
  id: text("id").$defaultFn(createId).primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => agentWorkspace.id, { onDelete: "cascade" }),
  externalId: text("external_id").notNull(),
  data: jsonb("data").$type<import('@spectron/shared').GitDiscussionData>().notNull(),
  ...dates(),
}, t => [uniqueIndex("git_discussions_external_unique").on(t.workspaceId, t.externalId)]);
export const gitReplyDraft = pgTable("git_reply_drafts", {
  discardedAt: timestamp("discarded_at", { withTimezone: true }),
  id: text("id").$defaultFn(createId).primaryKey(),
  discussionId: text("discussion_id").notNull().references(() => gitDiscussion.id, { onDelete: "cascade" }),
  authorId: text("author_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  runId: text("run_id").references(() => agentRun.id, { onDelete: "restrict" }),
  body: text("body").notNull(), revision: integer("revision").default(1).notNull(),
  state: text("state").$type<import('@spectron/shared').GitReplyDraft['state']>().default("draft").notNull(),
  externalId: text("external_id"), error: text("error"), ...dates(),
}, t => [uniqueIndex("git_reply_drafts_run_thread").on(t.runId, t.discussionId)]);
export const gitOperation = pgTable("git_operations", {
  attemptId: text("attempt_id").$defaultFn(createId).notNull(),
  id: text("id").$defaultFn(createId).primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => agentWorkspace.id, { onDelete: "restrict" }),
  requesterId: text("requester_id").notNull().references(() => user.id, { onDelete: "restrict" }), requestId: text("request_id").notNull(),
  kind: text("kind").$type<import('@spectron/shared').GitOperationKind>().notNull(),
  state: text("state").$type<import('@spectron/shared').GitOperation['state']>().default("dispatching").notNull(),
  payload: jsonb("payload").$type<{ expectedHead: string; discussionId?: string; replyId?: string; body?: string; mergeMethod?: 'merge' | 'squash' | 'rebase' }>().notNull(),
  error: text("error"), ...dates(),
}, t => [uniqueIndex("git_operations_request_unique").on(t.requesterId, t.requestId)]);
export const gitWebhookDelivery = pgTable("git_webhook_deliveries", {
  connectionId: text("connection_id").notNull().references(() => gitConnection.id, { onDelete: "cascade" }),
  deliveryId: text("delivery_id").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [uniqueIndex("git_webhook_delivery_unique").on(t.connectionId, t.deliveryId)]);

/**
 * A project's Sentry connection. The row outlives a disconnect (token and secret
 * cleared) because the "Sentry" author identity and issue links point at it;
 * reconnecting picks the links up again.
 */
/**
 * One Sentry internal integration, or one GlitchTip organization. A project can
 * have several. It is created first without credentials, so its webhook URL can
 * go into Sentry; the token and client secret come after. A GlitchTip one keeps
 * the secret of its webhook URL in `encryptedSecret`, made when it connects.
 * Disconnecting clears them and keeps the row.
 */
export const sentryIntegration = pgTable("sentry_integrations", {
  id: text("id").$defaultFn(createId).primaryKey(),
  kind: text("kind").$type<import("@spectron/shared").SentryKind>().default("sentry").notNull(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "restrict" }),
  /** The owner who connected Sentry; issue history records changes from Sentry as theirs. */
  actorId: text("actor_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  baseUrl: text("base_url").notNull(),
  organization: text("organization").notNull(),
  encryptedToken: text("encrypted_token"),
  encryptedSecret: text("encrypted_secret"),
  /** Sentry project slugs whose issues come in; empty means every project. */
  sentryProjects: text("sentry_projects").array().default(sql`'{}'::text[]`).notNull(),
  /** Sentry's IDs for those projects, looked up when connecting; slugs can be renamed. */
  sentryProjectIds: text("sentry_project_ids").array().default(sql`'{}'::text[]`).notNull(),
  lastDeliveryAt: timestamp("last_delivery_at", { withTimezone: true }),
  /** GlitchTip: when the status of its issues is read next. Also the lease of the worker reading it. */
  nextCheckAt: timestamp("next_check_at", { withTimezone: true }),
  checkedAt: timestamp("checked_at", { withTimezone: true }),
  checkError: text("check_error"),
  ...dates(),
}, t => [
  index("sentry_integrations_project").on(t.projectId),
  check("sentry_integrations_connected", sql`(${t.encryptedToken} IS NULL) = (${t.encryptedSecret} IS NULL)`),
  check("sentry_integrations_kind", sql`${t.kind} IN ('sentry', 'glitchtip')`),
]);
/**
 * One Sentry issue (a group of events) per Spectron issue. `pendingStatus` is a
 * status change made in Spectron that still has to reach Sentry; while it is set,
 * Sentry's webhooks update `remoteStatus` but leave the Spectron issue alone.
 */
export const sentryIssue = pgTable("sentry_issues", {
  integrationId: text("integration_id").notNull().references(() => sentryIntegration.id, { onDelete: "restrict" }),
  sentryIssueId: text("sentry_issue_id").notNull(),
  shortId: text("short_id"),
  /** The Sentry project's ID (stable, unlike its slug): which integration's filter the link belongs to. */
  sentryProjectId: text("sentry_project_id"),
  issueId: text("issue_id").notNull().unique().references(() => issue.id, { onDelete: "restrict" }),
  remoteStatus: text("remote_status").$type<import("@spectron/shared").SentryStatus>().notNull(),
  pendingStatus: text("pending_status").$type<import("@spectron/shared").SentryStatus>(),
  /** Bumped by every local change, so a send only clears the change it carried. */
  generation: integer("generation").default(0).notNull(),
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  /** A worker is sending this row until then; a newer local change doesn't shorten it. */
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  error: text("error"),
  ...dates(),
}, t => [
  primaryKey({ columns: [t.integrationId, t.sentryIssueId] }),
  index("sentry_issues_pending").on(t.nextAttemptAt).where(sql`${t.pendingStatus} IS NOT NULL`),
]);
/**
 * A GlitchTip issue an alert named, waiting to be read through the API and imported.
 * `nextAttemptAt` is null once it stopped retrying; while a worker reads it, it is the lease.
 */
export const sentryImport = pgTable("sentry_imports", {
  integrationId: text("integration_id").notNull().references(() => sentryIntegration.id, { onDelete: "cascade" }),
  sentryIssueId: text("sentry_issue_id").notNull(),
  /** The alert's title, shown if the import gives up. */
  title: text("title").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  primaryKey({ columns: [t.integrationId, t.sentryIssueId] }),
  index("sentry_imports_due").on(t.nextAttemptAt),
]);
export const sentryDelivery = pgTable("sentry_deliveries", {
  integrationId: text("integration_id").notNull().references(() => sentryIntegration.id, { onDelete: "cascade" }),
  requestId: text("request_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [primaryKey({ columns: [t.integrationId, t.requestId] })]);

export const webhookEndpoint = pgTable("webhook_endpoints", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  enabled: boolean("enabled").default(true).notNull(),
  disabledReason: text("disabled_reason").$type<"manual" | "gone_410" | "too_many_failures">(),
  eventTypes: text("event_types").array().notNull(),
  filterMinPriorityRank: integer("filter_min_priority_rank"),
  filterProjectIds: text("filter_project_ids").array(),
  filterUserId: text("filter_user_id"),
  filterMode: text("filter_mode").$type<"all" | "any">().default("all").notNull(),
  secretCurrent: text("secret_current").notNull(),
  secretPrevious: text("secret_previous"),
  secretPreviousExpiresAt: timestamp("secret_previous_expires_at", { withTimezone: true }),
  extraHeaderName: text("extra_header_name"),
  extraHeaderValue: text("extra_header_value"),
  specVersion: text("spec_version").default("1").notNull(),
  allowPrivateNetwork: boolean("allow_private_network").default(false).notNull(),
  consecutiveFailures: integer("consecutive_failures").default(0).notNull(),
  firstFailureAt: timestamp("first_failure_at", { withTimezone: true }),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  createdBy: text("created_by").notNull().references(() => user.id, { onDelete: "cascade" }),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  ...dates(),
}, (t) => [
  index("webhook_endpoints_owner_idx").on(t.createdBy).where(sql`${t.deletedAt} IS NULL`),
  check("webhook_endpoints_priority_range", sql`${t.filterMinPriorityRank} BETWEEN 0 AND 4`),
  check("webhook_endpoints_filter_mode", sql`${t.filterMode} IN ('all', 'any')`),
]);

export const webhookSequence = pgTable("webhook_sequences", {
  subjectType: text("subject_type").notNull(),
  subjectId: text("subject_id").notNull(),
  sequence: integer("sequence").notNull(),
}, (t) => [primaryKey({ columns: [t.subjectType, t.subjectId] })]);

export const webhookEvent = pgTable("webhook_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  subjectType: text("subject_type").notNull(),
  subjectId: text("subject_id").notNull(),
  sequence: integer("sequence").notNull(),
  projectId: text("project_id"),
  payload: text("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (t) => [index("webhook_events_created_idx").on(t.createdAt)]);

export const webhookDelivery = pgTable("webhook_deliveries", {
  id: text("id").primaryKey(),
  eventId: text("event_id").notNull().references(() => webhookEvent.id, { onDelete: "cascade" }),
  endpointId: text("endpoint_id").notNull().references(() => webhookEndpoint.id, { onDelete: "cascade" }),
  status: text("status").$type<"pending" | "succeeded" | "failed" | "cancelled">().default("pending").notNull(),
  attemptCount: integer("attempt_count").default(0).notNull(),
  retryCount: integer("retry_count").default(0).notNull(),
  redeliverRequested: boolean("redeliver_requested").default(false).notNull(),
  requeuedAt: timestamp("requeued_at", { withTimezone: true }),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow().notNull(),
  lastStatusCode: integer("last_status_code"),
  lastError: text("last_error"),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  lockedBy: text("locked_by"),
  // Use a separate timestamp so manual redelivery cannot reset the first-success metric.
  succeededAt: timestamp("succeeded_at", { withTimezone: true }),
  ...dates(),
}, (t) => [
  uniqueIndex("webhook_deliveries_event_endpoint_unique").on(t.eventId, t.endpointId),
  index("webhook_deliveries_due_idx").on(t.status, t.nextAttemptAt),
  index("webhook_deliveries_active_lease_idx").on(t.lockedUntil).where(sql`${t.lockedUntil} IS NOT NULL`),
  index("webhook_deliveries_finished_idx").on(t.updatedAt).where(sql`${t.status} <> 'pending'`),
  index("webhook_deliveries_endpoint_idx").on(t.endpointId, t.createdAt, t.id),
]);

export const webhookAttempt = pgTable("webhook_attempts", {
  id: text("id").primaryKey(),
  deliveryId: text("delivery_id").notNull().references(() => webhookDelivery.id, { onDelete: "cascade" }),
  attemptNo: integer("attempt_no").notNull(),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
  durationMs: integer("duration_ms"),
  requestHeaders: jsonb("request_headers").$type<Record<string, string>>(),
  responseStatus: integer("response_status"),
  responseHeaders: jsonb("response_headers").$type<Record<string, string>>(),
  responseBodySnippet: text("response_body_snippet"),
  error: text("error"),
  // Available only to the caller waiting for the first ping attempt.
  encryptedTestSignature: text("encrypted_test_signature"),
}, (t) => [
  uniqueIndex("webhook_attempts_delivery_number_unique").on(t.deliveryId, t.attemptNo),
  index("webhook_attempts_requested_idx").on(t.requestedAt),
]);

export const webhookMetric = pgTable("webhook_metrics", {
  endpointId: text("endpoint_id").default("").notNull(),
  projectId: text("project_id").default("").notNull(),
  name: text("name").notNull(),
  label: text("label").default("").notNull(),
  bucket: integer("bucket").default(-1).notNull(),
  count: bigint("count", { mode: "number" }).default(1).notNull(),
}, (t) => [
  primaryKey({ columns: [t.name, t.endpointId, t.projectId, t.label, t.bucket] }),
]);
