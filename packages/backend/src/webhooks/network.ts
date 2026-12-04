import { request as httpRequest, validateHeaderName, validateHeaderValue, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { resolveHost } from "../network/dns";
import { WebhookError, type WebhookConfig } from "./config";

const localhost = new Set(["localhost", "127.0.0.1", "::1"]);
const nat64 = ipaddr.IPv6.parse("64:ff9b::");
const globalIPv6 = ipaddr.IPv6.parse("2000::");
const blockedHeaders = new Set([
  "host", "content-length", "content-type", "transfer-encoding", "connection", "keep-alive", "expect",
  "upgrade", "te", "trailer", "user-agent", "cookie", "set-cookie", "forwarded",
]);

export function validateWebhookHeader(name: string, value: string) {
  try {
    validateHeaderName(name);
    validateHeaderValue(name, value);
  } catch {
    throw new WebhookError(422, "extra_header", "Enter a valid HTTP header name and value.");
  }
  const normalized = name.toLowerCase();
  if (blockedHeaders.has(normalized) || /^(spectron-|proxy-|x-forwarded-)/.test(normalized))
    throw new WebhookError(422, "extra_header", "This header is reserved.");
}

export function isPublicWebhookIp(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.parse(address);
  if (ip instanceof ipaddr.IPv6) {
    if (ip.isIPv4MappedAddress()) return isPublicWebhookIp(ip.toIPv4Address().toString());
    if (ip.match(nat64, 96)) {
      const bytes = ip.toByteArray().slice(-4);
      return isPublicWebhookIp(bytes.join("."));
    }
    if (!ip.match(globalIPv6, 3)) return false;
  }
  return ip.range() === "unicast";
}

export class WebhookNetworkError extends Error {
  constructor(readonly code: string) { super(code); }
}

export async function resolveWebhookTarget(
  value: string,
  privateNetwork: boolean,
  config: Pick<WebhookConfig, "allowPrivate" | "allowHttpLocalhost">,
  signal: AbortSignal = AbortSignal.timeout(5000),
  lookup = resolveHost,
) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WebhookNetworkError("invalid_url");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const localHttp = url.protocol === "http:" && config.allowHttpLocalhost && localhost.has(hostname);
  if ((!localHttp && url.protocol !== "https:") || url.username || url.password || url.hash || url.port === "0")
    throw new WebhookNetworkError("invalid_url");
  if (privateNetwork && !config.allowPrivate) throw new WebhookNetworkError("ssrf_blocked");

  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await new Promise<Awaited<ReturnType<typeof lookup>>>((resolve, reject) => {
    const abort = () => reject(new WebhookNetworkError("timeout"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else void lookup(hostname, signal).then(resolve, () => reject(new WebhookNetworkError("dns")))
      .finally(() => signal.removeEventListener("abort", abort));
  });
  if (!addresses.length) throw new WebhookNetworkError("dns");

  // A local HTTP exception trusts only loopback answers even if DNS is misconfigured.
  const allowed = localHttp
    ? addresses.every(({ address }) => ipaddr.isValid(address) && ipaddr.process(address).range() === "loopback")
    : config.allowPrivate && privateNetwork || addresses.every(({ address }) => isPublicWebhookIp(address));
  if (!allowed) throw new WebhookNetworkError("ssrf_blocked");
  return { url, hostname, pinned: addresses[0]! };
}

export type WebhookResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
};

export async function postWebhook(
  target: Awaited<ReturnType<typeof resolveWebhookTarget>>,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  connectMs: number,
): Promise<WebhookResponse> {
  const { url, hostname, pinned } = target;
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<WebhookResponse>((resolve, reject) => {
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: "POST",
      headers,
      agent: false,
      family: pinned.family,
      autoSelectFamily: false,
      // Node sees the original hostname for Host and certificate verification,
      // but every connection uses this answer from the validation pass.
      lookup: (_name, _options, done) => done(null, pinned.address, pinned.family),
      signal,
      ...(url.protocol === "https:" && { rejectUnauthorized: true }),
    };
    const req = request(options, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) });
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        const part = chunk.subarray(0, 65536 - size);
        chunks.push(part);
        size += part.length;
        if (size === 65536) {
          finish();
          response.destroy();
        }
      });
      response.on("end", finish);
    });
    const timer = setTimeout(() => req.destroy(new WebhookNetworkError("timeout")), connectMs);
    req.once("socket", (socket) => {
      socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () => clearTimeout(timer));
    });
    req.once("close", () => clearTimeout(timer));
    req.once("error", (error: NodeJS.ErrnoException) => {
      if (error instanceof WebhookNetworkError) reject(error);
      else if (signal.aborted) reject(new WebhookNetworkError("timeout"));
      else if (error.code === "ECONNREFUSED") reject(new WebhookNetworkError("connection_refused"));
      else if (/CERT|TLS|SSL|VERIFY|SELF_SIGNED/.test(error.code ?? "")) reject(new WebhookNetworkError("tls"));
      else reject(new WebhookNetworkError("network"));
    });
    req.end(body);
  }).catch((error: unknown) => {
    if (error instanceof WebhookNetworkError) throw error;
    throw new WebhookNetworkError(signal.aborted ? "timeout" : "network");
  });
}
