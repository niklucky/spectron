/** The statuses Spectron reads from and writes to Sentry. */
export const sentryStatuses = ["unresolved", "resolved", "ignored"] as const;
export type SentryStatus = (typeof sentryStatuses)[number];
export const SENTRY_DEFAULT_BASE_URL = "https://sentry.io";
/**
 * Which server an integration talks to. GlitchTip speaks Sentry's issue API but has
 * no internal integrations: its issues arrive through alert webhooks, and their
 * status changes are read by polling.
 */
export const sentryKinds = ["sentry", "glitchtip"] as const;
export type SentryKind = (typeof sentryKinds)[number];

export type SentryConnection = {
  id: string;
  kind: SentryKind;
  /** False until the credentials are saved, and after disconnecting. */
  connected: boolean;
  baseUrl: string;
  organization: string;
  /** Project slugs whose issues come in; empty means every project. */
  projects: string[];
  /**
   * Path of the webhook endpoint, relative to the app origin. A GlitchTip one
   * carries its secret, so it exists only while connected.
   */
  webhookPath: string | null;
  lastDeliveryAt: string | null;
  /** GlitchTip only: when Spectron last read the status of its issues, and why that failed. */
  checkedAt: string | null;
  checkError: string | null;
  linkedIssues: number;
  /** Status changes waiting for, or retrying, their send to Sentry. */
  pending: number;
  /** Status changes that could not be sent after retrying, and GlitchTip issues that could not be imported. */
  failed: { key: string; title: string; error: string }[];
  createdAt: string;
};
/** Creates an integration without credentials, so its webhook URL can go into Sentry first. */
export type SentryIntegrationInput = {
  projectId: string;
  /** Defaults to Sentry; fixed once created. */
  kind?: SentryKind | undefined;
  baseUrl: string;
  organization: string;
  projects: string[];
};
export type SentryConnectionInput = SentryIntegrationInput & {
  id: string;
  /** Omit to keep the saved token. */
  token?: string | undefined;
  /** Sentry only. Omit to keep the saved client secret. */
  clientSecret?: string | undefined;
};
