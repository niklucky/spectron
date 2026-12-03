/** The statuses Spectron reads from and writes to Sentry. */
export const sentryStatuses = ["unresolved", "resolved", "ignored"] as const;
export type SentryStatus = (typeof sentryStatuses)[number];
export const SENTRY_DEFAULT_BASE_URL = "https://sentry.io";

export type SentryConnection = {
  id: string;
  /** False until the token and client secret are saved, and after disconnecting. */
  connected: boolean;
  baseUrl: string;
  organization: string;
  /** Sentry project slugs whose issues come in; empty means every project. */
  projects: string[];
  /** Path of the webhook endpoint, relative to the app origin. */
  webhookPath: string;
  lastDeliveryAt: string | null;
  linkedIssues: number;
  /** Status changes waiting for, or retrying, their send to Sentry. */
  pending: number;
  /** Status changes that could not be sent to Sentry after retrying. */
  failed: { key: string; title: string; error: string }[];
  createdAt: string;
};
/** Creates an integration without credentials, so its webhook URL can go into Sentry first. */
export type SentryIntegrationInput = {
  projectId: string;
  baseUrl: string;
  organization: string;
  projects: string[];
};
export type SentryConnectionInput = SentryIntegrationInput & {
  id: string;
  /** Omit to keep the saved token. */
  token?: string | undefined;
  /** Omit to keep the saved client secret. */
  clientSecret?: string | undefined;
};
