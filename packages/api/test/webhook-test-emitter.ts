import { createWebhookEmitter } from "@spectron/backend";

export function webhookTestEmitter() {
  return createWebhookEmitter({
    appURL: "https://spectron.example",
    encryptionKey: Buffer.alloc(32),
    allowPrivate: false,
    allowHttpLocalhost: false,
    storeAllEvents: true,
  });
}
