/** The statuses Spectron reads from and writes to Sentry. */
export const sentryStatuses = ["unresolved", "resolved", "ignored"] as const;
export type SentryStatus = (typeof sentryStatuses)[number];
export const SENTRY_DEFAULT_BASE_URL = "https://sentry.io";

export type SentryConnection = {
  connected: boolean;
  baseUrl: string;
  organization: string;
  /** Sentry project slugs whose issues come in; empty means every project. */
  projects: string[];
  /** Path of the webhook endpoint, relative to the app origin. */
  webhookPath: string;
  lastDeliveryAt: string | null;
  linkedIssues: number;
  /** Status changes that could not be sent to Sentry after retrying. */
  failed: { key: string; title: string; error: string }[];
  createdAt: string;
};
export type SentryConnectionInput = {
  projectId: string;
  baseUrl: string;
  organization: string;
  /** Omit to keep the saved token. */
  token?: string | undefined;
  /** Omit to keep the saved client secret. */
  clientSecret?: string | undefined;
  projects: string[];
};
