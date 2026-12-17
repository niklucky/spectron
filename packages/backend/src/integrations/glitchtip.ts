import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { IssueInputError } from "../issues";

/**
 * GlitchTip speaks Sentry's issue API (`/api/0/...`) but has no internal integrations:
 * webhooks come only from alert rules ("General webhook" recipients), unsigned and
 * Slack-shaped, and nothing is sent when an issue is resolved or reopened.
 * So an alert only names issues; Spectron reads each one through the API with the
 * saved token, and polls the status of the issues it imported.
 */

/** Any HTTPS origin without credentials, a path or a query. The API calls refuse private addresses. */
export function glitchtipBaseUrl(value: string) {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new IssueInputError("Enter your GlitchTip address, such as https://glitchtip.example.com."); }
  if (url.protocol !== "https:" || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash)
    throw new IssueInputError("Enter your GlitchTip address as https://host, without a path.");
  // sentry.io is a Sentry integration, and its issue IDs would mix with these.
  if (url.hostname === "sentry.io" || url.hostname.endsWith(".sentry.io"))
    throw new IssueInputError("For sentry.io, add a Sentry integration instead.");
  return url.origin;
}

/** The secret in a GlitchTip integration's webhook URL. */
export const newWebhookSecret = () => randomBytes(24).toString("base64url");
/** Compares in constant time, whatever the lengths. */
export function sameSecret(received: string, expected: string) {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(received), digest(expected)) && received.length === expected.length;
}

/** At most this many issues are read from one alert; GlitchTip sends 3 unless its MAX_ISSUES_PER_ALERT says otherwise. */
const MAX_ISSUES = 100;

/**
 * The issues a GlitchTip alert names: `{ text, attachments: [{ title, title_link, ... }] }`,
 * where `title_link` is `<GLITCHTIP_URL>/<organization>/issues/<id>`. Only links into
 * `organization` count. The origin isn't compared: it comes from GlitchTip's own
 * GLITCHTIP_URL setting, which needn't match the address the API is reached at, and the
 * ID is only ever looked up on the integration's server with its token.
 * Uptime alerts have no link and are skipped.
 */
export function glitchtipAlertIssues(payload: unknown, organization: string) {
  const attachments = payload && typeof payload === "object" ? (payload as { attachments?: unknown }).attachments : undefined;
  if (!Array.isArray(attachments)) return [];
  const found = new Map<string, string>();
  for (const attachment of attachments) {
    if (found.size >= MAX_ISSUES) break;
    if (!attachment || typeof attachment !== "object") continue;
    const { title, title_link: link } = attachment as { title?: unknown; title_link?: unknown };
    const id = issueIdFromLink(link, organization);
    if (id && !found.has(id)) found.set(id, typeof title === "string" && title.trim() ? title.trim().slice(0, 500) : `GlitchTip issue ${id}`);
  }
  return [...found].map(([id, title]) => ({ id, title }));
}

function issueIdFromLink(link: unknown, organization: string) {
  if (typeof link !== "string" || link.length > 2000) return null;
  let url: URL;
  try { url = new URL(link); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const match = /(?:^|\/)([^/]+)\/issues\/(\d{1,19})\/?$/.exec(url.pathname);
  if (!match) return null;
  let org: string;
  try { org = decodeURIComponent(match[1]!).toLowerCase(); } catch { return null; }
  return org === organization ? match[2]! : null;
}
