import { formatDateTime } from "../../../lib/date-format";
import { IssueHeaderTags } from "./issue-header-tags";
import { IssueSprints } from "./issue-sprints";
import { AttachmentGallery } from "./attachment-gallery";
import { ISSUE_TITLE_MAX_LENGTH, equalJson, type IssueAttachmentSummary } from "@spectron/shared";
import { Menu } from "../../ui/menu";
import { OptionMark } from "../../ui/option";
import { DescriptionText, InlineDescription, type DescriptionLocation } from "./inline-description";
import { useDraftFiles } from "./draft-files";
import { fileDropOutline, useFileDrop } from "./use-file-drop";
import { useFlowRevision, watchFlowQuery } from "./flow-updates";
import { IssueChat } from "./issue-chat";
import type { IssueActivityPage, TrackerIssueSyncResult } from "@spectron/shared";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { canLeave } from "../../../lib/leave-guard";
import type {
  IssueFields,
  IssueHistoryEntry,
  IssueSettings,
  IssueSummary,
  ProjectMemberSummary,
} from "@spectron/shared";
import { Button, IconButton } from "../../ui/button";
import { Dialog, DialogFooter } from "../../ui/dialog";
import { Icon } from "../../ui/icon";
import { Segmented } from "../../ui/segmented";
import { Avatar } from "../../ui/avatar";
import { Pill } from "../../ui/pill";
import { cn } from "../../ui/cn";
import { statusColor } from "../../ui/status";
import { IssueFiles, type IssueFileActions } from "./issue-files";
import { IssueWorklogs, type WorklogActions } from "./issue-worklogs";
import { formatWorklogDuration } from "@spectron/shared";
import type { CommentActions } from "./issue-comments";
import { SnoozeMenu, SnoozeSheet, type SnoozeActions } from "./snooze";
import { IssueLinks, type IssueLinkActions } from "./issue-links";
import { ParentIssuePicker } from "./issue-parent";
import { IssueForm } from "./issue-form";
import { identityName } from "./people";
import { PeekControls, PeekFrame, ResizeHandle } from "../../ui/peek";
import { issueSnoozed, linkHistoryText } from "@spectron/shared";
import { usePhone } from "../../../hooks/use-phone";
import { commentText, type CommentBody } from "@spectron/shared";

export type IssuePanelActions = {
  markRead?: (projectId: string, id: string, seenThrough: string) => Promise<void>;
  snooze?: SnoozeActions;
  links?: IssueLinkActions;
  handoffs?: import('@spectron/shared').LocalHandoffActions;
  runs?: import('@spectron/shared').AgentRunActions;
  gitWorkflow?: import('@spectron/shared').GitWorkflowActions;
  canCreateTag?: (projectId: string) => boolean;
  createTag?: (projectId: string, name: string) => Promise<string>;
  canPublishTracker?: (projectId: string) => boolean;
  /** Brings in Tracker's changes to the issue, then sends this side's. */
  syncTracker?: (projectId: string, id: string, keep?: "mine" | "tracker") => Promise<TrackerIssueSyncResult>;
  canPublish?: (projectId: string) => boolean;
  pushJira?: (
    projectId: string,
    id: string,
    overwriteRemote?: boolean,
  ) => Promise<{ key: string }>;
  reimportJira?: (projectId: string, id: string, expectedUpdatedAt: string) => Promise<{ key: string }>;
  activity: (input: {
    projectId: string;
    issueId: string;
    cursor?: string;
  }) => Promise<IssueActivityPage>;
  files: IssueFileActions;
  comments: CommentActions;
  worklogs: WorklogActions;
  members: (projectId: string) => Promise<ProjectMemberSummary[]>;
  history: (
    projectId: string,
    id: string,
    offset: number,
  ) => Promise<IssueHistoryEntry[]>;
  save: (issue: IssueSummary, fields: Partial<IssueFields>, projectFileIds?: string[]) => Promise<void>;
  setDeleted: (issue: IssueSummary, deleted: boolean) => Promise<void>;
};
/** The details panel's width, remembered per browser. */
const detailsWidthKey = "spectron:issue-details-width";
const detailsWidth = { default: 304, min: 264, max: 560 };
function readDetailsWidth() {
  try {
    const width = Number(localStorage.getItem(detailsWidthKey));
    return width >= detailsWidth.min && width <= detailsWidth.max ? width : detailsWidth.default;
  } catch {
    return detailsWidth.default;
  }
}
export function IssuePanel({
  issue,
  live,
  settings,
  issues,
  actions,
  onBack,
  onClose,
  onCopy,
  onSelect,
  onActivityChange,
}: {
  /** Shown over another view (the board): adds a close control at every width. */
  onClose?: (() => void) | undefined;
  issue: IssueSummary;
  live?: import("@spectron/shared").SubscribeToFlow;
  settings: IssueSettings;
  issues: IssueSummary[];
  actions: IssuePanelActions;
  onActivityChange?: () => void;
  onBack: () => void;
  onCopy: () => void;
  onSelect: (id: string, projectId: string) => void;
}) {
  const [titleDraft, setTitleDraft] = useState(issue.title);
  const [titleError, setTitleError] = useState("");
  const [titleSaving, setTitleSaving] = useState(false);
  const titleCancelled = useRef(false);
  useEffect(() => setTitleDraft(issue.title), [issue.id, issue.title]);
  const issueType = settings.issueTypes?.find(type => type.id === issue.issueTypeId);
  const typeColor = issueType?.color ?? ({ epic: "#a855f7", story: "#22c55e", bug: "#ef4444", task: "#3b82f6" }[issueType?.name.toLowerCase() ?? ""] ?? "#64748b");
  const [typeSaving, setTypeSaving] = useState(false);
  const [keyCopied, setKeyCopied] = useState(false);
  const [detail, setDetailState] = useState<"simple" | "dev">(() => {
    try {
      return localStorage.getItem("flow-view") === "dev" ? "dev" : "simple";
    } catch {
      return "simple";
    }
  });
  const setDetail = (value: "simple" | "dev") => {
    setDetailState(value);
    try {
      localStorage.setItem("flow-view", value);
    } catch {}
  };
  const [drawer, setDrawer] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem("issue-drawer") === "open";
    } catch {
      return false;
    }
  });
  const toggleDrawer = (open: boolean) => {
    setDrawer(open);
    try {
      sessionStorage.setItem("issue-drawer", open ? "open" : "closed");
    } catch {}
  };
  const phone = usePhone();
  // On a phone the details cover the conversation, so each issue starts on its conversation.
  const [phoneDetails, setPhoneDetails] = useState(false);
  useEffect(() => setPhoneDetails(false), [issue.id]);
  const [descriptionEditor, setDescriptionEditor] = useState<DescriptionLocation | null>(null);
  const detailsOpen = (phone ? phoneDetails : drawer) || descriptionEditor === "details";
  const showDetails = (open: boolean) => {
    const toggle = () => {
      if (!open && descriptionEditor === "details") setDescriptionEditor(null);
      if (phone) setPhoneDetails(open);
      else toggleDrawer(open);
    };
    if (open || descriptionEditor !== "details" || canLeave(toggle)) toggle();
  };
  // The page takes focus when it opens and hands it back to the header when it closes.
  const detailsPage = useRef<HTMLElement>(null);
  const detailsOpener = useRef<HTMLButtonElement>(null);
  const detailsWereOpen = useRef(false);
  useEffect(() => {
    if (!phone) return;
    if (phoneDetails) detailsPage.current?.focus();
    else if (detailsWereOpen.current) detailsOpener.current?.focus();
    detailsWereOpen.current = phoneDetails;
  }, [phone, phoneDetails]);
  const [snoozeSheet, setSnoozeSheet] = useState(false);
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  useEffect(() => { if (!keyCopied) return; const timer = window.setTimeout(() => setKeyCopied(false), 2000); return () => window.clearTimeout(timer); }, [keyCopied]);
  const [chatTool, setChatTool] = useState<"files" | "worklog" | null>(null);
  const [jiraFeedback, setJiraFeedback] = useState("");
  const [jiraError, setJiraError] = useState("");
  /** The Tracker key of an issue that changed on both sides, until a side is picked. */
  const [trackerConflict, setTrackerConflict] = useState<{ key: string; canKeepMine: boolean } | null>(null);
  // Kept apart from `error`: reloading the issue after a sync clears that one.
  const [trackerError, setTrackerError] = useState("");
  const [reimportVersion, setReimportVersion] = useState<string | null>(null);
  const [reimportError, setReimportError] = useState("");
  const [editing, setEditing] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const commentDrop = useRef<((files: File[]) => void) | null>(null);
  const { dragging, dropHandlers } = useFileDrop(
    () => !editing && !!commentDrop.current,
    (files) => commentDrop.current?.(files),
  );
  const draftFiles = useDraftFiles(actions.files);
  const [editStatus, setEditStatus] = useState("");
  // The issue as it was when the form opened: a save names that version, so a change made meanwhile is not overwritten.
  const editBaseline = useRef(issue);
  const startEdit = () => {
    // Asked again while the form is open (it can float over the conversation): the form keeps the version it started from.
    if (editing) return;
    const open = () => {
      setDescriptionEditor(null);
      draftFiles.reset();
      editBaseline.current = issue;
      setEditing(true);
    };
    if (!descriptionEditor || canLeave(open)) open();
  };
  const [drawerWidth, setDrawerWidth] = useState(readDetailsWidth);
  const clampDrawer = (width: number) => Math.round(Math.max(detailsWidth.min, Math.min(detailsWidth.max, width)));
  const [entries, setEntries] = useState<IssueHistoryEntry[]>([]);
  const [members, setMembers] = useState<ProjectMemberSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  const [localRevision, setReload] = useState(0);
  const issueRevision = useFlowRevision(live, issue.id, "issue");
  const reload = localRevision + issueRevision;
  const [attachments, setAttachments] = useState<IssueAttachmentSummary[]>([]);
  const [attachmentError, setAttachmentError] = useState("");
  useEffect(() => watchFlowQuery(live, issue.id, "issue",
    () => actions.files.list(issue.projectId, issue.id),
    files => {
      setAttachments(previous => equalJson(previous, files) ? previous : files);
      setAttachmentError("");
    },
    cause => setAttachmentError(cause instanceof Error ? cause.message : "Could not load attachments."),
  ), [actions.files, issue.projectId, issue.id, localRevision, live]);
  const descriptionFiles = attachments.filter((file) => file.inDescription);
  const focusDescription = useRef<DescriptionLocation | null>(null);
  const renderDescription = (location: DescriptionLocation) => {
    if (descriptionEditor === location) return (
      <InlineDescription issue={issue} files={descriptionFiles} actions={actions}
        onClose={restoreFocus => {
          focusDescription.current = restoreFocus ? location : null;
          setDescriptionEditor(null);
        }}
        onUploaded={() => setReload(n => n + 1)}
      />
    );
    const edit = () => {
      const open = () => setDescriptionEditor(location);
      if (!descriptionEditor || canLeave(open)) open();
    };
    return (
      <DescriptionText issue={issue} files={descriptionFiles} onEdit={issue.deletedAt || editing ? undefined : edit}
        focusRef={element => {
          if (!element || focusDescription.current !== location) return;
          focusDescription.current = null;
          element.focus({ preventScroll: true });
        }}
      />
    );
  };
  const state = settings.states.find((s) => s.id === issue.stateId);
  const priority = settings.priorities.find((s) => s.id === issue.priorityId);
  const parent = issues.find((i) => i.id === issue.parentId);
  const children = issues.filter(
    (i) => i.parentId === issue.id && !i.deletedAt,
  );
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    Promise.all([
      actions.members(issue.projectId),
      actions.history(issue.projectId, issue.id, 0),
    ])
      .then(([people, history]) => {
        if (active) {
          setMembers(people);
          setEntries(history);
          setMore(history.length === 100);
        }
      })
      .catch((cause) => {
        if (active)
          setError(
            cause instanceof Error ? cause.message : "Could not load history.",
          );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [issue.id, issue.projectId, issue.updatedAt, issue.readState?.activityAt, actions, reload]);
  const identityPeople = (settings.externalIdentities ?? []).map((i) => ({
    id: i.id,
    name: identityName(i, members),
  }));
  const person = (id: string | null) =>
    id
      ? (members.find((m) => m.id === id)?.name ??
        identityPeople.find((i) => i.id === id)?.name ??
        "Former member")
      : "Unassigned";
  // Imported issues may point at an external identity; select the mapped
  // member when there is one, otherwise offer the identity itself as an option.
  const assigneeValue = (() => {
    const id = issue.assigneeId;
    if (!id || members.some((m) => m.id === id)) return id ?? "";
    const identity = (settings.externalIdentities ?? []).find((i) => i.id === id);
    return identity?.localUserId && members.some((m) => m.id === identity.localUserId)
      ? identity.localUserId
      : id;
  })();
  const assigneeOptions = (
    <>
      <option value="">Unassigned</option>
      {assigneeValue && !members.some((m) => m.id === assigneeValue) && (
        <option value={assigneeValue}>{person(assigneeValue)}</option>
      )}
      {members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
    </>
  );
  const valueLabel = (field: string, value: unknown): string => {
    if (value == null || value === "") return "None";
    if (field.startsWith("fieldValues.")) {
      const definition = settings.fields?.find((f) => f.id === field.slice(12));
      if (definition?.type === "json") return JSON.stringify(value);
      return definition?.type === "user"
        ? person(String(value))
        : String(value);
    }
    if (field === "estimateTime") return formatWorklogDuration(Number(value));
    if (field === "startAt" || field === "finishAt")
      return `${new Date(String(value)).toLocaleString(undefined, { timeZone: "UTC" })} UTC`;
    if (field === "durationSeconds")
      return formatWorklogDuration(Number(value));
    if (field === "workerUserId" || field === "recordedBy")
      return person(String(value));
    if (field === "body" && Array.isArray(value))
      return commentText(value as CommentBody);
    if (field === "files" && Array.isArray(value))
      return value.map((f) => f.filename).join(", ") || "None";
    if (
      field === "attachment" &&
      typeof value === "object" &&
      "filename" in value
    )
      return String(value.filename);
    if (field === "stateId")
      return settings.states.find((s) => s.id === value)?.name ?? String(value);
    if (field === "issueTypeId") return settings.issueTypes?.find(type => type.id === value)?.name ?? String(value);
    if (field === "tagIds" && Array.isArray(value)) return value.map(id => settings.tags?.find(tag => tag.id === id)?.name ?? id).join(", ") || "None";
    if (field === "sprintIds" && Array.isArray(value)) return value.map(id => settings.sprints?.find(sprint => sprint.id === id)?.name ?? id).join(", ") || "None";
    if (field === "priorityId")
      return (
        settings.priorities.find((s) => s.id === value)?.name ?? String(value)
      );
    if (field === "assigneeId" || field === "authorId")
      return person(String(value));
    if (field === "parentId")
      return issues.find((i) => i.id === value)?.key ?? String(value);
    if (field.endsWith("At")) return new Date(String(value)).toLocaleString();
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  const labels: Record<string, string> = {
    workerUserId: "Worker",
    recordedBy: "Recorded by",
    startedAt: "Started at",
    estimateTime: "Estimate time",
    startAt: "Start at",
    finishAt: "Finish at",
    durationSeconds: "Duration",
    body: "Comment",
    files: "Files",
    attachment: "File",
    title: "Title",
    description: "Description",
    stateId: "State",
    priorityId: "Priority",
    issueTypeId: "Issue type",
    tagIds: "Tags",
    sprintIds: "Sprints",
    assigneeId: "Assignee",
    authorId: "Author",
    parentId: "Parent",
    deletedAt: "Deleted at",
  };
  const fieldSelect =
    "h-6 max-w-full rounded-md bg-transparent px-1.5 text-sm font-medium text-ink hover:bg-surface-2 focus:bg-surface-2 focus:outline-none disabled:opacity-60";
  const saveField = async (fields: Partial<IssueFields>, failure: string) => {
    setBusy(true);
    setError("");
    try {
      await actions.save(issue, fields);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : failure);
    } finally {
      setBusy(false);
    }
  };
  const stateFill = state?.color ?? statusColor(state?.trigger ?? "opened");
  const canSyncJira = !issue.deletedAt && actions.canPublish?.(issue.projectId);
  const reimportJira = canSyncJira && issue.externalId ? actions.reimportJira : undefined;
  const reimportStale = reimportVersion !== null && reimportVersion !== issue.updatedAt;
  const jiraConflict = jiraError.includes("Jira changed since");
  const openReimport = () => {
    setReimportError("");
    setReimportVersion(issue.updatedAt);
  };
  const pushJira = async (overwriteRemote = false) => {
    if (busy || !actions.pushJira) return;
    setBusy(true);
    setError("");
    setJiraError("");
    setJiraFeedback("");
    try {
      const result = await actions.pushJira(issue.projectId, issue.id, overwriteRemote);
      setJiraFeedback(overwriteRemote ? `Replaced Jira values: ${result.key}` : `Saved to Jira: ${result.key}`);
    } catch (cause) {
      setJiraError(cause instanceof Error ? cause.message : "Could not send to Jira.");
      showDetails(true);
    } finally {
      setBusy(false);
    }
  };
  const syncTracker = async (keep?: "mine" | "tracker") => {
    if (busy || !actions.syncTracker) return;
    setBusy(true); setTrackerError(""); setJiraFeedback("");
    // A failed choice leaves the question open, so it can be tried again.
    if (!keep) setTrackerConflict(null);
    try {
      const { key, created, conflict, canKeepMine, waitingWorklogs } = await actions.syncTracker(issue.projectId, issue.id, keep);
      if (conflict) { setTrackerConflict({ key: key ?? "Yandex Tracker", canKeepMine }); showDetails(true); }
      else {
        setTrackerConflict(null);
        const done = created ? `Created ${key} in Yandex Tracker.`
          : keep === "mine" ? `Sent your version to ${key}.`
          : keep === "tracker" ? `Took ${key}’s version from Tracker.`
          : `Synced with ${key ?? "Yandex Tracker"}.`;
        setJiraFeedback(waitingWorklogs
          ? `${done} ${waitingWorklogs === 1 ? "1 worklog waits" : `${waitingWorklogs} worklogs wait`} for confirmation in the export log.`
          : done);
      }
    }
    catch (e) { setTrackerError(e instanceof Error ? e.message : "Could not sync with Yandex Tracker."); showDetails(true); }
    finally {
      setBusy(false);
      // Even a sync that stopped brings in what only Tracker changed.
      setReload((n) => n + 1);
    }
  };
  const confirmReimport = async () => {
    if (busy || !reimportJira || !reimportVersion || reimportStale) return;
    setBusy(true);
    setReimportError("");
    setJiraFeedback("");
    try {
      const result = await reimportJira(issue.projectId, issue.id, reimportVersion);
      setEditing(false);
      setJiraError("");
      setReimportVersion(null);
      setJiraFeedback(`Re-imported ${result.key} from Jira.`);
      setReload((n) => n + 1);
    } catch (cause) {
      setReimportError(cause instanceof Error ? cause.message : "Could not re-import from Jira.");
    } finally {
      setBusy(false);
    }
  };
  const toggleDeleted = async () => {
    setDescriptionEditor(null);
    setBusy(true);
    setError("");
    try { await actions.setDeleted(issue, !issue.deletedAt); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save issue."); }
    finally { setBusy(false); }
  };
  const menuItems = [
    { label: "Refresh chat", icon: "refresh" as const, onSelect: () => setReload((n) => n + 1) },
    { label: "Copy issue link", icon: "link" as const, onSelect: onCopy },
    ...(!issue.deletedAt
      ? [
          { label: "Files", icon: "files" as const, onSelect: () => setChatTool("files") },
          { label: "Log work", icon: "clock" as const, onSelect: () => setChatTool("worklog") },
          { label: "Edit issue", icon: "edit" as const, onSelect: startEdit },
        ]
      : []),
    ...(canSyncJira && actions.pushJira
      ? [{ label: issue.externalId ? "Sync to Jira" : "Create in Jira", icon: "jira" as const, onSelect: () => void pushJira() }]
      : []),
    ...(reimportJira
      ? [{ label: "Re-import from Jira", icon: "refresh" as const, onSelect: openReimport }]
      : []),
    ...(!issue.deletedAt && actions.syncTracker && actions.canPublishTracker?.(issue.projectId)
      ? [{ label: issue.trackerKey ? "Sync with Yandex Tracker" : "Create in Yandex Tracker", icon: "external" as const, onSelect: () => void syncTracker() }]
      : []),
    { label: issue.deletedAt ? "Restore issue" : "Delete issue", icon: "trash" as const, danger: !issue.deletedAt, onSelect: () => {
        if (!descriptionEditor || canLeave(toggleDeleted)) void toggleDeleted();
      } },
  ];
  const snoozed = issue.snooze && issueSnoozed(issue) ? issue.snooze : null;
  /** Copies the bare key ("SPC-12"); true when it reached the clipboard. */
  const copyKey = async () => {
    try {
      await navigator.clipboard.writeText(issue.key);
      setKeyCopied(true);
      return true;
    } catch {
      setError("Could not copy issue key.");
      return false;
    }
  };
  // What the desktop header shows as controls of their own.
  const phoneItems = [
    { label: "Details", icon: "panel" as const, onSelect: () => showDetails(true) },
    { label: "Developer view", icon: "terminal" as const, checked: detail === "dev", onSelect: () => setDetail(detail === "dev" ? "simple" : "dev") },
    ...(actions.snooze && !issue.deletedAt
      ? [{ label: snoozed ? "Snoozed…" : "Snooze…", icon: "clock" as const, onSelect: () => setSnoozeSheet(true) }]
      : []),
    // The key in the header opens the details here, so copying it is a row of its own; a short notice says it worked.
    { label: "Copy issue key", icon: "copy" as const, onSelect: () => void copyKey() },
  ];
  const statusSelect = (
    <select aria-label="Status" className="absolute inset-0 cursor-pointer opacity-0" value={issue.stateId} disabled={!!issue.deletedAt || busy} onChange={(e) => void saveField({ stateId: e.target.value }, "Could not update status.")}>
      {settings.states.filter((s) => !s.deletedAt || s.id === issue.stateId).map((s) => <option key={s.id} value={s.id} disabled={!!s.deletedAt}>{s.name}</option>)}
    </select>
  );
  const stopEditing = () => {
    const stop = () => setEditing(false);
    if (canLeave(stop)) stop();
  };
  const editForm = editing && !issue.deletedAt && (
    <IssueForm
      issue={issue}
      projectId={issue.projectId}
      settings={settings}
      issues={issues}
      members={members}
      draftFiles={draftFiles}
      descriptionFiles={descriptionFiles}
      status={editStatus}
      heading={
        <>
          <span className="mono shrink-0 text-xs text-ink-3">{issue.key}</span>
          <Icon name="chevron-right" size={12} className="shrink-0 text-ink-3" />
          <span className="shrink-0">Edit</span>
        </>
      }
      submitLabel="Save"
      busyLabel="Saving…"
      onSubmit={async (fields) => {
        try {
          const prepared = await draftFiles.prepare(issue.projectId, fields.description ?? "", setEditStatus);
          setEditStatus("Saving issue…");
          const changed = fields.description === undefined ? fields : { ...fields, description: prepared.description };
          await actions.save(editBaseline.current, changed, prepared.projectFileIds);
          if (prepared.projectFileIds.length) setReload((n) => n + 1);
          setEditing(false);
        } finally {
          setEditStatus("");
        }
      }}
      onCancel={() => setEditing(false)}
      // Over a board the window's Close closes the issue; in the conversation it closes the form.
      onClose={onClose ?? stopEditing}
      createTag={actions.createTag && actions.canCreateTag?.(issue.projectId) ? (name) => actions.createTag!(issue.projectId, name) : undefined}
    />
  );
  /**
   * In the conversation column the form opens in its own issue window over
   * the conversation. An issue already shown in a window (over a board or a
   * chart) keeps to that one window instead.
   */
  const frame = (content: ReactNode) =>
    onClose ? (
      <div inert={!!editForm} className="contents">{content}</div>
    ) : (
      <PeekFrame peek={editForm || undefined} peekKey={issue.id} label={`Edit ${issue.key}`} onClose={stopEditing}>
        {content}
      </PeekFrame>
    );
  const kv = "grid grid-cols-[84px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-2 text-sm";
  const dt = "text-ink-3";
  const bannerError = titleError || (detailsOpen ? "" : jiraError || trackerError || error);
  // The desktop header says "Copied" on the key itself; a phone has no key button to say it on.
  const copiedNotice = phone && keyCopied;
  return (
    <AttachmentGallery projectId={issue.projectId} issueId={issue.id} actions={actions.files}>
    <main ref={panel} data-open-issue
      className={cn("chat-column @container/issue relative flex min-w-0 bg-surface", dragging && fileDropOutline)}
      aria-label={`${issue.key} issue`} {...dropHandlers}>
      {frame(<>
      {/* Under the phone's details page the conversation is out of reach, for a keyboard too. */}
      <div inert={phone && detailsOpen} className="@container/chat relative flex min-w-0 flex-1 flex-col" data-view={detail}>
        <header data-peek-drag className="absolute inset-x-0 top-0 z-10 flex min-h-14 items-center gap-2.5 py-2.5 pr-3.5 pl-5 glass max-[700px]:gap-1 max-[700px]:py-1.5 max-[700px]:pr-1.5 max-[700px]:pl-3">
          {onClose
            ? <PeekControls onClose={onClose} closeLabel="Close issue" />
            : <span className="hidden max-[700px]:contents"><IconButton icon="back" label="Back to tasks" className="-ml-2" onClick={onBack} /></span>}
          {phone ? (
            <>
              {/* Like a messenger: who and what on the left (a tap opens the details), the rest behind the menu. */}
              <button ref={detailsOpener} type="button" className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md px-1.5 py-1 text-left active:bg-surface-3" aria-label={`${issue.title}. Show issue details`} onClick={() => showDetails(true)}>
                <span className="block w-full truncate text-base font-semibold tracking-[-0.012em]">{issue.title}</span>
                <span className="block w-full truncate text-xs text-ink-3">
                  {state?.name ?? "Unknown"} · <span className="mono">{issue.key}</span> · {issue.assigneeId ? (issue.assignee?.name ?? person(issue.assigneeId)).split(" ")[0] : "Unassigned"}
                </span>
              </button>
              <label className="relative flex h-9 shrink-0 cursor-pointer items-center px-2" title={`Status: ${state?.name ?? "Unknown"}`}>
                <span aria-hidden="true" className="h-[11px] w-[22px] rounded-md" style={{ background: stateFill }} />
                {statusSelect}
              </label>
              <Menu label="Issue actions" items={[...phoneItems, ...menuItems.map((item, index) => (index === 0 ? { ...item, separator: true } : item))]} align="end" disabled={busy} />
            </>
          ) : (
            <>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <button type="button" className="mono shrink-0 text-xs text-ink-3 hover:text-ink" title={keyCopied ? "Copied!" : "Click to copy key"} aria-label={keyCopied ? "Issue key copied" : `Copy issue key ${issue.key}`} onClick={() => void copyKey()}>{keyCopied ? "Copied" : issue.key}</button>
              <span className="text-line-2">/</span>
              <h2 className="min-w-0 flex-1 text-base font-semibold tracking-[-0.012em]">
                {issue.deletedAt ? <span className="block truncate">{issue.title}</span> : <input className="w-full truncate bg-transparent text-ink outline-none placeholder:text-ink-3" aria-label="Issue title" value={titleDraft} maxLength={ISSUE_TITLE_MAX_LENGTH} disabled={titleSaving} onChange={e => setTitleDraft(e.target.value)} onKeyDown={e => {
                  if (e.key === "Enter") e.currentTarget.blur();
                  if (e.key === "Escape") { titleCancelled.current = true; setTitleDraft(issue.title); e.currentTarget.blur(); }
                }} onBlur={async () => {
                  if (titleCancelled.current) { titleCancelled.current = false; return; }
                  const title = titleDraft.trim();
                  if (!title) { setTitleDraft(issue.title); return; }
                  if (title === issue.title || titleSaving) return;
                  setTitleError("");
                  setTitleSaving(true);
                  try { await actions.save(issue, { title }); setTitleDraft(title); }
                  catch (cause) { setTitleError(cause instanceof Error ? cause.message : "Could not save title."); setTitleDraft(issue.title); }
                  finally { setTitleSaving(false); }
                }} />}
              </h2>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <label className="group/status relative flex h-[26px] cursor-pointer items-center gap-0 rounded-md px-1.5 transition-[padding,gap] hover:gap-1.5 hover:bg-surface hover:px-2 hover:hairline focus-within:gap-1.5 focus-within:bg-surface focus-within:px-2 focus-within:hairline" title={`Status: ${state?.name ?? "Unknown"}`}>
                <span aria-hidden="true" className="h-[11px] w-[22px] rounded-md transition-all group-hover/status:size-[7px] group-hover/status:rounded-full group-focus-within/status:size-[7px] group-focus-within/status:rounded-full" style={{ background: stateFill }} />
                <span className="hidden text-sm font-medium text-ink-2 group-hover/status:inline group-focus-within/status:inline">{state?.name}{state?.deletedAt ? " (deleted)" : ""}</span>
                <Icon name="chevron" size={12} className="hidden text-ink-3 group-hover/status:inline group-focus-within/status:inline" />
                {statusSelect}
              </label>
              <label className="relative flex h-[26px] max-w-40 cursor-pointer items-center gap-1.5 rounded-md px-2 text-sm font-medium text-ink-2 hairline hover:bg-surface-2 @max-[700px]/chat:hidden" title={`Assignee: ${issue.assignee?.name ?? person(issue.assigneeId)}`}>
                {issue.assigneeId ? <Avatar name={issue.assignee?.name ?? person(issue.assigneeId)} image={issue.assignee?.image} size="xs" /> : <Icon name="user" size={13} className="text-ink-3" />}
                <span className="truncate">{issue.assigneeId ? (issue.assignee?.name ?? person(issue.assigneeId)).split(" ")[0] : "Unassigned"}</span>
                <select aria-label="Assignee" className="absolute inset-0 cursor-pointer opacity-0" value={assigneeValue} disabled={!!issue.deletedAt || busy} onChange={(e) => void saveField({ assigneeId: e.target.value || null }, "Could not update assignee.")}>
                  {assigneeOptions}
                </select>
              </label>
              <span className="mx-1 h-[18px] w-px bg-line @max-[700px]/chat:hidden" />
              <Segmented label="Conversation detail" size="sm" value={detail} onChange={setDetail} options={[{ value: "simple", label: "Simple", title: "People and agent summaries" }, { value: "dev", label: "Developer", title: "Requests, checks, branches and logs" }]} />
              {actions.snooze && !issue.deletedAt && (
                <SnoozeMenu
                  snooze={snoozed}
                  onSnooze={(until) => void actions.snooze!.snooze(issue.projectId, issue.id, until)}
                  onUnsnooze={() => void actions.snooze!.unsnooze(issue.projectId, issue.id)}
                />
              )}
              <IconButton icon="panel" label={drawer ? "Hide issue details" : "Show issue details"} active={drawer} onClick={() => showDetails(!detailsOpen)} />
              <Menu compact label="Issue actions" items={menuItems} align="end" disabled={busy} />
            </div>
            </>
          )}
        </header>
        <IssueChat
          issue={issue}
          settings={settings}
          issues={issues}
          members={members}
          actions={actions}
          attachments={attachments}
          attachmentError={attachmentError}
          renderDescription={renderDescription}
          descriptionEditor={descriptionEditor}
          panelDropRef={commentDrop}
          revealComposer={editing || (phone && descriptionEditor === "details") || chatTool === "worklog" ? undefined : () => {
            if (!panel.current?.getClientRects().length) return false;
            setChatTool(null);
            if (phone) setPhoneDetails(false);
            return true;
          }}
          active
          showHistory={detail === "dev"}
          tool={chatTool}
          setTool={setChatTool}
          live={live}
          revision={localRevision}
          onChange={() => { setReload((n) => n + 1); onActivityChange?.(); }}
          onSelect={onSelect}
          valueLabel={valueLabel}
          notice={(bannerError || jiraFeedback || copiedNotice) && (
            <div className="flex flex-col items-center gap-2">
              {(bannerError || jiraFeedback) && (
                <p role={bannerError ? "alert" : "status"} className={cn("rounded-lg px-3 py-1.5 text-sm shadow-soft hairline", bannerError ? "bg-bad-soft text-bad" : "bg-surface text-ink-2")}>{bannerError || jiraFeedback}</p>
              )}
              {/* Its own line, so an error already showing does not hide that the copy worked. Spoken by the live region below. */}
              {copiedNotice && <p className="rounded-lg bg-surface px-3 py-1.5 text-sm text-ink-2 shadow-soft hairline">Copied {issue.key}.</p>}
            </div>
          )}
        />
      </div>
      {detailsOpen && (
        <div
          className={phone
            // On a phone the details are a page of their own over the conversation.
            ? "absolute inset-0 z-20 flex"
            : "relative flex max-w-full shrink-0 @min-[720px]/issue:max-w-[calc(100%-360px)] @max-[720px]/issue:absolute @max-[720px]/issue:inset-y-0 @max-[720px]/issue:right-0 @max-[720px]/issue:z-20 @max-[720px]/issue:shadow-pop"}
          style={phone ? undefined : { width: drawerWidth }}
        >
        {!phone && <ResizeHandle
          label="Resize issue details"
          width={drawerWidth}
          min={detailsWidth.min}
          max={detailsWidth.max}
          onResize={(width) => setDrawerWidth(clampDrawer(width))}
          onCommit={(width) => {
            const next = width === null ? readDetailsWidth() : clampDrawer(width);
            setDrawerWidth(next);
            try { localStorage.setItem(detailsWidthKey, String(next)); } catch { /* Storage may be disabled. */ }
          }}
          onReset={() => {
            setDrawerWidth(detailsWidth.default);
            try { localStorage.removeItem(detailsWidthKey); } catch { /* Storage may be disabled. */ }
          }}
        />}
        <aside ref={detailsPage} tabIndex={phone ? -1 : undefined} className="flex min-w-0 flex-1 flex-col overflow-y-auto border-l border-line bg-surface outline-none max-[700px]:border-l-0" aria-label="Issue details">
          <div className="sticky top-0 z-10 flex min-h-14 items-center justify-between py-2.5 pr-2.5 pl-4 glass max-[700px]:pl-3">
            {phone && <IconButton icon="back" label="Back to the conversation" className="-ml-2 mr-1" onClick={() => showDetails(false)} />}
            <h3 className="mr-auto text-base font-semibold">Issue</h3>
            <div className="flex gap-0.5">
              {!issue.deletedAt && <IconButton icon="edit" label="Edit issue" onClick={startEdit} />}
              {!phone && <IconButton icon="close" label="Close details" onClick={() => showDetails(false)} />}
            </div>
          </div>
          {jiraError && (
            <div className="mx-4 mb-4 rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">
              <p role="alert">{jiraError}</p>
              <div className="mt-1 flex flex-wrap gap-1">
                {jiraConflict && reimportJira && (
                  <Button variant="secondary" size="sm" disabled={busy} onClick={openReimport}>
                    Re-import from Jira
                  </Button>
                )}
                {jiraConflict && canSyncJira && actions.pushJira && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => void pushJira(true)}>
                    Replace Jira values with local values
                  </Button>
                )}
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
                  setJiraError("");
                  setReload((n) => n + 1);
                }}>Reload</Button>
              </div>
            </div>
          )}
          {trackerError && (
            <div className="mx-4 mb-4 rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">
              <p role="alert" className="whitespace-pre-wrap">{trackerError}</p>
              <div className="mt-1 flex flex-wrap gap-1">
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => setTrackerError("")}>Dismiss</Button>
              </div>
            </div>
          )}
          {trackerConflict && (
            <div className="mx-4 mb-4 rounded-lg bg-warn-soft px-3 py-2 text-sm text-ink">
              <p role="alert">
                This issue and {trackerConflict.key} both changed since the last sync. Which version should stay?
                {!trackerConflict.canKeepMine && " Worklogs changed on both sides, so only Tracker’s version can be kept."}
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1">
                {trackerConflict.canKeepMine && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void syncTracker("mine")}>Keep mine</Button>}
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => void syncTracker("tracker")}>Keep Tracker’s</Button>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => setTrackerConflict(null)}>Not now</Button>
              </div>
            </div>
          )}
          {issue.deletedAt && (
            <div className="mx-4 mb-3 rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad" role="status">
              Deleted {formatDateTime(issue.deletedAt)}. History is retained.
            </div>
          )}
              <section className="px-4 pb-4">
                <dl className={kv}>
                  <dt className={dt}>Status</dt>
                  <dd className="min-w-0">
                    <span className="inline-flex max-w-full items-center gap-1.5">
                      <span className="size-[7px] shrink-0 rounded-full" style={{ background: stateFill }} />
                      <select aria-label="Status" className={fieldSelect} value={issue.stateId} disabled={!!issue.deletedAt || busy} onChange={(e) => void saveField({ stateId: e.target.value }, "Could not update status.")}>
                        {settings.states.filter((s) => !s.deletedAt || s.id === issue.stateId).map((s) => <option key={s.id} value={s.id} disabled={!!s.deletedAt}>{s.name}</option>)}
                      </select>
                    </span>
                  </dd>
                  <dt className={dt}>Parent</dt>
                  <dd className="min-w-0">
                    {issue.deletedAt ? <span className="text-ink-2">{parent ? `${parent.key} ${parent.title}` : "None"}</span> : (
                      <ParentIssuePicker issue={issue} issues={issues} settings={settings} busy={busy} onOpen={p => onSelect(p.id, p.projectId)} onChange={async parentId => {
                        // Errors show inside the picker, next to the choice that failed.
                        setBusy(true);
                        try { await actions.save(issue, { parentId }); } finally { setBusy(false); }
                      }} />
                    )}
                  </dd>
                  <dt className={dt}>Assignee</dt>
                  <dd className="min-w-0">
                    <span className="inline-flex max-w-full items-center gap-1.5">
                      {issue.assigneeId && <Avatar name={issue.assignee?.name ?? person(issue.assigneeId)} image={issue.assignee?.image} size="xs" />}
                      <select aria-label="Assignee" className={fieldSelect} value={assigneeValue} disabled={!!issue.deletedAt || busy} onChange={(e) => void saveField({ assigneeId: e.target.value || null }, "Could not update assignee.")}>
                        {assigneeOptions}
                      </select>
                    </span>
                  </dd>
                  <dt className={dt}>Type</dt>
                  <dd className="min-w-0">
                    <span className="inline-flex max-w-full items-center gap-1.5">
                      {issueType?.icon ? <OptionMark kind="type" option={issueType} size={13} /> : <span className="size-[7px] shrink-0 rounded-sm" style={{ background: typeColor }} />}
                      <select aria-label="Issue type" className={fieldSelect} value={issue.issueTypeId ?? ""} disabled={!!issue.deletedAt || typeSaving} onChange={async event => {
                        const issueTypeId = event.target.value || null;
                        setTypeSaving(true); setError("");
                        try { await actions.save(issue, { issueTypeId }); }
                        catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update issue type."); }
                        finally { setTypeSaving(false); }
                      }}>
                        <option value="">No type</option>
                        {(settings.issueTypes ?? []).filter(type => !type.deletedAt || type.id === issue.issueTypeId).map(type => <option key={type.id} value={type.id} disabled={!!type.deletedAt}>{type.name}</option>)}
                      </select>
                    </span>
                  </dd>
                  <dt className={dt}>Priority</dt>
                  <dd className="min-w-0">
                    <span className="inline-flex max-w-full items-center gap-1.5">
                      {priority && <OptionMark kind="priority" option={priority} size={13} />}
                      <select aria-label="Priority" className={fieldSelect} value={issue.priorityId ?? ""} disabled={!!issue.deletedAt || busy} onChange={(e) => void saveField({ priorityId: e.target.value || null }, "Could not update priority.")}>
                        <option value="">No priority</option>
                        {settings.priorities.filter((p) => !p.deletedAt || p.id === issue.priorityId).map((p) => <option key={p.id} value={p.id} disabled={!!p.deletedAt}>{p.name}</option>)}
                      </select>
                    </span>
                  </dd>
                  <dt className={cn(dt, "self-start pt-1")}>Tags</dt>
                  <dd className="min-w-0">
                    <IssueHeaderTags key={issue.id} tags={settings.tags ?? []} selected={issue.tagIds ?? []} disabled={!!issue.deletedAt} onChange={tagIds => actions.save(issue, { tagIds })} onCreate={actions.createTag && actions.canCreateTag?.(issue.projectId) ? name => actions.createTag!(issue.projectId, name) : undefined} />
                  </dd>
                  {(settings.sprints ?? []).some(sprint => !sprint.deletedAt) && (<>
                    <dt className={cn(dt, "self-start pt-1")}>Sprints</dt>
                    <dd className="min-w-0">
                      <IssueSprints key={issue.id} sprints={settings.sprints ?? []} selected={issue.sprintIds ?? []} disabled={!!issue.deletedAt} onChange={sprintIds => actions.save(issue, { sprintIds })} />
                    </dd>
                  </>)}
                  <dt className={dt}>Author</dt>
                  <dd className="flex min-w-0 items-center gap-1.5 text-ink-2"><Avatar name={issue.author?.name ?? person(issue.authorId)} image={issue.author?.image} size="xs" /><span className="truncate">{issue.author?.name ?? person(issue.authorId)}</span><span className="text-ink-3">· {formatDateTime(issue.createdAt)}</span></dd>
                  <dt className={dt}>Estimate</dt>
                  <dd className="text-ink-2">{issue.estimateTime == null ? "Not set" : formatWorklogDuration(issue.estimateTime)}</dd>
                  {(issue.startAt || issue.finishAt) && (<><dt className={dt}>Dates</dt><dd className="text-ink-2">{issue.startAt ? new Date(issue.startAt).toLocaleDateString(undefined, { timeZone: "UTC" }) : "…"} → {issue.finishAt ? new Date(issue.finishAt).toLocaleDateString(undefined, { timeZone: "UTC" }) : "…"}</dd></>)}
                  {(settings.fields ?? []).map((field) => (
                    <div key={field.id} className="contents">
                      <dt className={dt}>{field.name}</dt>
                      <dd className="truncate text-ink-2">{field.type === "user" ? person(String(issue.fieldValues?.[field.id] ?? "") || null) : field.type === "json" && issue.fieldValues?.[field.id] != null ? JSON.stringify(issue.fieldValues[field.id]) : String(issue.fieldValues?.[field.id] ?? "Not set")}</dd>
                    </div>
                  ))}
                </dl>
              </section>
              <section className="px-4 py-4 hairline-t">
                <div className="label-caps mb-2.5 flex items-center justify-between">Description
                  {descriptionEditor !== "details" && issue.description.length > 240 && <button type="button" className="text-xs font-medium normal-case tracking-normal text-ink-3 hover:text-ink" onClick={() => setDescriptionOpen((v) => !v)}>{descriptionOpen ? "Collapse" : "Expand"}</button>}
                </div>
                <div className={cn("text-base text-ink-2", descriptionEditor !== "details" && !descriptionOpen && issue.description.length > 240 && "max-h-28 overflow-hidden [mask-image:linear-gradient(#000_60%,transparent)]")}>
                  {renderDescription("details")}
                </div>
              </section>
              {!!children.length && (
                <section className="px-4 py-4 hairline-t">
                  <div className="label-caps mb-2.5">Child issues <span className="normal-case tracking-normal">· {children.length}</span></div>
                  <ul className="flex flex-col gap-1">
                    {children.map((child) => (
                      <li key={child.id}><button type="button" className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left text-sm hover:bg-surface-2" onClick={() => onSelect(child.id, child.projectId)}><span className="mono text-xs text-ink-3">{child.key}</span><span className="truncate">{child.title}</span></button></li>
                    ))}
                  </ul>
                </section>
              )}
              <IssueLinks issue={issue} issues={issues} settings={settings} actions={actions.links} onSelect={onSelect} />
              {(issue.externalKey || issue.trackerKey) && (
                <section className="px-4 py-4 hairline-t">
                  <div className="label-caps mb-2.5">Synced</div>
                  {settings.jiraBaseUrl && issue.externalKey && (
                    <a className="-mx-2 flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm hover:bg-surface-2" href={`${settings.jiraBaseUrl.replace(/\/$/, "")}/browse/${encodeURIComponent(issue.externalKey)}`} target="_blank" rel="noreferrer">
                      <span className="grid size-[26px] place-items-center rounded-md bg-surface-3"><img src="/assets/integrations/jira.svg" alt="" className="size-4" /></span>
                      <span className="min-w-0 flex-1"><b className="block font-semibold">Jira · {issue.externalKey}</b></span>
                      <Icon name="external" size={13} className="text-ink-3" />
                    </a>
                  )}
                  {issue.trackerKey && (
                    <a className="-mx-2 flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm hover:bg-surface-2" href={`https://tracker.yandex.ru/${encodeURIComponent(issue.trackerKey)}`} target="_blank" rel="noreferrer">
                      <span className="grid size-[26px] place-items-center rounded-md bg-surface-3"><img src="/assets/integrations/yandex.svg" alt="" className="size-4" /></span>
                      <span className="min-w-0 flex-1"><b className="block font-semibold">Yandex Tracker · {issue.trackerKey}</b></span>
                      <Icon name="external" size={13} className="text-ink-3" />
                    </a>
                  )}
                </section>
              )}
              <section className="px-4 py-4 hairline-t">
                <div className="label-caps mb-2.5">Attachments</div>
                <IssueFiles refreshKey={reload} projectId={issue.projectId} issueId={issue.id} deleted={!!issue.deletedAt} actions={actions.files} onChange={() => { setReload((n) => n + 1); onActivityChange?.(); }} />
              </section>
              <section className="px-4 py-4 hairline-t">
                <div className="label-caps mb-2.5">Time</div>
                <IssueWorklogs refreshKey={reload} key={`worklogs:${issue.id}`} projectId={issue.projectId} issueId={issue.id} deleted={!!issue.deletedAt} members={members} actions={actions.worklogs} estimateSeconds={issue.estimateTime} onChange={() => { setReload((n) => n + 1); onActivityChange?.(); }} />
              </section>
              <section className="px-4 py-4 hairline-t">
                <div className="label-caps mb-2.5">History</div>
                {loading ? <p role="status" className="text-sm text-ink-3">Loading history…</p> : (
                  <ol className="flex flex-col gap-2.5 text-sm">
                    {entries.map((entry) => (
                      <li key={entry.id}>
                        <div className="text-ink-2"><b className="font-semibold text-ink">{entry.entityType === "issue" && entry.action === "created" ? (issue.author?.name ?? entry.actorName) : entry.actorName}</b> {entry.entityType === "link" ? linkHistoryText(entry) : <>{entry.action} {entry.entityType === "worklog" ? "a worklog" : entry.entityType === "comment" ? "a comment" : entry.entityType === "attachment" ? "an attachment" : "this issue"}</>} <time className="text-xs text-ink-3">{formatDateTime(entry.createdAt)}</time></div>
                        {entry.action === "created" && entry.entityType === "issue" ? (
                          <p className="text-ink-3">{valueLabel("title", entry.changes.title?.after)}</p>
                        ) : entry.entityType === "link" ? null : (
                          <dl className="mt-0.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-xs text-ink-3">
                            {Object.entries(entry.changes).filter(([field]) => !(entry.entityType === "comment" && field === "parentId")).map(([field, change]) => (
                              <div key={field} className="contents">
                                <dt>{field.startsWith("fieldValues.") ? (settings.fields?.find((f) => f.id === field.slice(12))?.name ?? "Custom field") : (labels[field] ?? field)}</dt>
                                <dd className="break-words"><span className="line-through">{valueLabel(field, change.before)}</span> → <span className="text-ink-2">{valueLabel(field, change.after)}</span></dd>
                              </div>
                            ))}
                          </dl>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
                {more && !loading && (
                  <Button variant="ghost" size="sm" className="mt-2" disabled={busy} onClick={async () => {
                    setBusy(true);
                    try { const next = await actions.history(issue.projectId, issue.id, entries.length); setEntries((p) => [...p, ...next]); setMore(next.length === 100); }
                    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not load history."); }
                    finally { setBusy(false); }
                  }}>Load more history</Button>
                )}
              </section>
          {error && (
            <p className="mx-4 mb-4 rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad" role="alert">
              {error}{" "}
              <Button variant="ghost" size="sm" onClick={() => setReload((n) => n + 1)}>Reload</Button>
            </p>
          )}
        </aside>
        </div>
      )}
      </>)}
      {/* On the page before the copy, and filled by it: a screen reader skips a status that arrives with its text. */}
      {phone && <p role="status" className="sr-only">{keyCopied ? `Copied ${issue.key}.` : ""}</p>}
      {snoozeSheet && actions.snooze && (
        <SnoozeSheet
          snooze={snoozed}
          onSnooze={(until) => void actions.snooze!.snooze(issue.projectId, issue.id, until)}
          onUnsnooze={() => void actions.snooze!.unsnooze(issue.projectId, issue.id)}
          onClose={() => setSnoozeSheet(false)}
        />
      )}
      {/* In a window the form takes the window over; the conversation stays mounted under it. */}
      {onClose && editForm && <div className="absolute inset-0 z-30 flex bg-surface [&>*]:min-w-0 [&>*]:flex-1">{editForm}</div>}
      {reimportVersion && reimportJira && (
        <Dialog title="Re-import from Jira" size="sm" onClose={() => { if (!busy) setReimportVersion(null); }}>
          <p className="text-sm text-ink-2">
            Import the latest Jira fields for {issue.externalKey ?? issue.key}. Jira values will replace local edits to synced fields.
          </p>
          {editing && <p className="mt-2 text-sm text-ink-2">Re-importing also discards any unsaved changes in the issue editor.</p>}
          {reimportStale ? (
            <p className="mt-2 text-sm text-bad" role="alert">The issue changed. Close this dialog and review the latest version before re-importing.</p>
          ) : reimportError && <p className="mt-2 text-sm text-bad" role="alert">{reimportError}</p>}
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setReimportVersion(null)}>Cancel</Button>
            <Button variant="danger" disabled={busy || reimportStale} onClick={() => void confirmReimport()}>
              {busy ? "Re-importing…" : "Re-import"}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </main>
    </AttachmentGallery>
  );
}
