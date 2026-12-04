import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { createDatabase, getDatabaseURL } from "@spectron/db";
import { createWebhookWorker, webhookConfig } from "@spectron/backend";

config({ path: fileURLToPath(new URL("../../../.env", import.meta.url)), quiet: true });
const appURL = process.env.APP_URL;
if (!appURL || new URL(appURL).origin !== appURL) throw new Error("Set APP_URL to the Spectron origin.");
const options = webhookConfig(appURL);
if (!options) throw new Error("Set SPECTRON_WEBHOOKS_ENABLED=true to start the worker.");
const connectionString = getDatabaseURL();
const { db, pool } = createDatabase(connectionString);
await pool.query("SELECT 1");
const stop = createWebhookWorker(db, options, { connectionString }).start();
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void stop().finally(() => pool.end());
  });
}
