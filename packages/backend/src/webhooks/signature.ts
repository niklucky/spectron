import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function crockford(value: bigint, length: number) {
  let encoded = "";
  for (let i = 0; i < length; i++, value >>= 5n) encoded = alphabet[Number(value & 31n)] + encoded;
  return encoded;
}

export function webhookId(prefix: "evt" | "dlv" | "whe" | "req", now = Date.now()) {
  const randomness = BigInt("0x" + randomBytes(10).toString("hex"));
  return `${prefix}_${crockford(BigInt(now), 10)}${crockford(randomness, 16)}`;
}

export const generateWebhookSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;

export function sealWebhookValue(key: Buffer, binding: string, value: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(binding));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function openWebhookValue(key: Buffer, binding: string, value: string) {
  const bytes = Buffer.from(value, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
    .setAAD(Buffer.from(binding))
    .setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
}

function digest(body: Buffer | string, timestamp: number, secret: string) {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest();
}

export function signWebhook(
  body: Buffer | string,
  current: string,
  now = Date.now(),
  previous?: { secret: string; expiresAt: Date },
) {
  const timestamp = Math.floor(now / 1000);
  const secrets = [current];
  if (previous && now < previous.expiresAt.getTime()) secrets.push(previous.secret);
  return `t=${timestamp}` + secrets.map(secret => `,v1=${digest(body, timestamp, secret).toString("hex")}`).join("");
}

export function verifySpectronSignature(
  rawBody: Buffer | string,
  header: string,
  secret: string,
  tolerance = 300,
  now = Math.floor(Date.now() / 1000),
) {
  const parts = header.split(",").map(part => part.trim());
  const timestamps = parts.filter(part => part.startsWith("t="));
  const timestamp = timestamps[0]?.slice(2);
  if (timestamps.length !== 1 || !timestamp || !/^\d+$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || String(seconds) !== timestamp || Math.abs(now - seconds) > tolerance) return false;
  const expected = digest(rawBody, seconds, secret);
  return parts.some(part => /^v1=[a-f0-9]{64}$/.test(part) &&
    timingSafeEqual(expected, Buffer.from(part.slice(3), "hex")));
}
