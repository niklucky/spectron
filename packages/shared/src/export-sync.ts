export const exportActions = ["issue.create", "issue.update", "comment.create", "comment.update", "worklog.create", "worklog.delete", "link.create", "link.delete"] as const;
export type ExportAction = typeof exportActions[number];
export type ExportProvider = "jira" | "tracker";
/** Issue links are sent to Jira only. */
export const providerExportActions = (provider: ExportProvider): readonly ExportAction[] =>
  provider === "jira" ? exportActions : exportActions.filter(action => !action.startsWith("link."));
export type ExportConfig = {
  mode: "off" | "on_save" | "scheduled";
  intervalMinutes: 15 | 60 | 1440;
  actions: ExportAction[];
};
export type ExportStatus = {
  config: ExportConfig;
  nextRunAt: string | null;
  counts: Record<"pending" | "running" | "succeeded" | "failed" | "cancelled", number>;
  entries: {
    id: string; action: ExportAction; entityId: string; issueId: string; status: string; attempts: number; error: string | null; createdAt: string;
    /** A worklog create whose answer was lost: the owner links the remote worklog by its ID. */
    reconcile?: boolean;
  }[];
};
