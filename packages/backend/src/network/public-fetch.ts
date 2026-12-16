import { request } from "node:https";
import { isIP } from "node:net";
import { resolveHost } from "./dns";
import { isPublicAddress } from "../project-logo/safe-fetch";

/** The host resolved to an address on a private network, and its origin isn't allowed to. */
export class NonPublicAddressError extends Error {
  constructor(readonly origin: string) { super(`${origin} resolves to a non-public address.`); }
}

const MAX_BYTES = 2 * 1024 * 1024;

/** A `Response` for what the server answered. Statuses that can't carry a body get none. */
export function responseFrom(statusCode: number | undefined, contentType: string | string[] | undefined, body: Buffer) {
  const raw = statusCode ?? 502;
  const status = raw < 200 || raw > 599 ? 502 : raw;
  const empty = status === 204 || status === 205 || status === 304;
  return new Response(empty ? null : new Uint8Array(body), { status, headers: contentType ? { "content-type": String(contentType) } : {} });
}

/**
 * A `fetch` for servers a user names, such as a self-hosted GlitchTip: HTTPS only,
 * connects only to the public address it resolved (so DNS can't be turned against
 * the private network meanwhile), never follows redirects, and reads at most 2 MB.
 * Origins in `allowedPrivateOrigins` may resolve to private addresses.
 */
export function createPublicFetch({
  allowedPrivateOrigins = [],
  dns = "system",
  resolve = resolveHost,
}: {
  allowedPrivateOrigins?: string[];
  dns?: "system" | "cloudflare";
  resolve?: typeof resolveHost;
} = {}): typeof fetch {
  const allowed = new Set(allowedPrivateOrigins.map(entry => entry.trim()).filter(Boolean).map(entry => {
    const url = new URL(entry);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
      throw new Error("Allowed private origins must be HTTPS URLs without credentials, query parameters, or fragments.");
    return url.origin;
  }));
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "https:" || url.username || url.password) throw new TypeError("Only HTTPS URLs without credentials.");
    const signal = init.signal ?? AbortSignal.timeout(15_000);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const own = allowed.has(url.origin);
    const addresses = await new Promise<{ address: string; family: number }[]>((done, fail) => {
      const abort = () => fail(new Error("timeout"));
      signal.addEventListener("abort", abort, { once: true });
      resolve(hostname, signal, own ? "system" : dns).then(done, fail).finally(() => signal.removeEventListener("abort", abort));
    });
    if (!addresses.length) throw new TypeError(`${hostname} could not be resolved.`);
    if (!own && addresses.some(a => !isPublicAddress(a.address))) throw new NonPublicAddressError(url.origin);
    const address = addresses.find(a => a.family === 4) ?? addresses[0]!;
    const body = typeof init.body === "string" ? init.body : undefined;
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    return new Promise<Response>((done, fail) => {
      const req = request({
        protocol: "https:",
        hostname: address.address,
        servername: isIP(hostname) ? "" : hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        agent: false,
        signal,
        method: init.method ?? "GET",
        headers: {
          ...headers,
          ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}),
          host: url.host,
          "accept-encoding": "identity",
          "user-agent": "Spectron",
        },
      }, res => {
        responded = true;
        res.on("error", fail);
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) res.destroy(new Error("Response too large."));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          ended = true;
          // Thrown in this callback, an error would escape the promise and end the process.
          try { done(responseFrom(res.statusCode, res.headers["content-type"], Buffer.concat(chunks))); }
          catch (error) { fail(error); }
        });
        res.on("close", () => { if (!ended) fail(new Error("The connection closed before the response ended.")); });
      });
      // Every way a request can end settles the promise: Node answers a 101 through
      // "upgrade" and closes the socket without a response or an error otherwise.
      let responded = false;
      let ended = false;
      req.on("upgrade", (_res, socket) => { socket.destroy(); fail(new Error("The server tried to switch protocols.")); });
      req.on("close", () => { if (!responded) fail(new Error("The connection closed without a response.")); });
      req.on("error", fail);
      req.end(body);
    });
  }) as typeof fetch;
}
