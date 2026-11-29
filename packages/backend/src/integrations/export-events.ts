import { eq } from "drizzle-orm";
import { schema as s, type Database } from "@spectron/db";
import { providerExportActions, type ExportAction, type ExportProvider } from "@spectron/shared";
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
/**
 * `local_hash` of the record of a link sent to Jira and then removed in Spectron.
 * The record waits for the export to delete the Jira link; imports skip that link meanwhile.
 */
export const removedLinkHash = "removed";
// Called only by local mutation services, inside the same transaction as the save.
// Import code deliberately does not enqueue, preventing a sync feedback loop.
// Returns the providers that will receive the change.
export async function enqueueExport(tx: Tx, projectId: string, issueId: string, entityId: string, action: ExportAction) {
  const settings = await tx.select().from(s.exportSetting).where(eq(s.exportSetting.projectId, projectId));
  const queued: ExportProvider[] = [];
  for (const setting of settings) {
    if (setting.config.mode === "off" || !setting.config.actions.includes(action) || !providerExportActions(setting.provider).includes(action)) continue;
    await tx.insert(s.exportJob).values({ settingId: setting.id, issueId, entityId, action });
    queued.push(setting.provider);
  }
  return queued;
}
