import { useMemo, useState } from "react";
import type { IssueFields, IssueSettings, IssueSummary, ProjectFileSummary, ProjectMemberSummary } from "@spectron/shared";
import { canLeave } from "../../../lib/leave-guard";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { PeekFrame } from "../../ui/peek";
import { StatusDot } from "../../ui/status";
import { IssueForm } from "../task/issue-form";
import { IssuePanel, type IssuePanelActions } from "../task/issue-panel";
import { NewIssue } from "../task/new-issue";
import type { Project } from "../task/types";

const option = (id: string, name: string, extra: object = {}) => ({ id, projectId: "demo", name, position: 0, color: null, deletedAt: null, ...extra });
export const demoSettings = {
  states: [
    option("s1", "Backlog", { trigger: "opened", isDefault: true }),
    option("s2", "In progress", { trigger: "in_progress", isDefault: false }),
    option("s3", "In review", { trigger: "in_progress", isDefault: false, color: "#8b5cf6" }),
    option("s4", "Done", { trigger: "finished", isDefault: false }),
  ],
  priorities: [
    option("p4", "Urgent", { icon: "bars-4", color: "#e5484d" }),
    option("p3", "High", { icon: "bars-3", color: "#f07c2e" }),
    option("p2", "Medium", { icon: "bars-2", color: "#e5b31a" }),
    option("p1", "Low", { icon: "bars-1" }),
  ],
  issueTypes: [
    option("t1", "Task", { icon: "check-circle", color: "#3b82f6", isDefault: true }),
    option("t2", "Bug", { icon: "bug", color: "#ef4444", isDefault: false }),
    option("t3", "Feature", { icon: "sparkle", color: "#22c55e", isDefault: false }),
    option("t4", "Epic", { icon: "layers", color: "#a855f7", isDefault: false }),
  ],
  tags: [option("g1", "frontend", { color: "#3b82f6" }), option("g2", "design", { color: "#ec4899" }), option("g3", "customer", { color: "#f59e0b" })],
  fields: [
    { id: "f1", name: "Customer", type: "text", externalId: null },
    { id: "f2", name: "Story points", type: "number", externalId: null },
    { id: "f3", name: "Reviewer", type: "user", externalId: null },
    { id: "f4", name: "Release day", type: "date", externalId: null },
  ],
} as unknown as IssueSettings;

const member = (id: string, name: string): ProjectMemberSummary => ({ id, name, email: `${id}@example.com`, role: "member", joinedAt: "2026-01-01T00:00:00Z" });
const members = [member("u1", "Nikita"), member("u2", "Marina Petrova"), member("u3", "Ilya Kuznetsov"), member("u4", "Dana Lee")];

const issueOf = (number: number, title: string, stateId: string, extra: Partial<IssueSummary> = {}): IssueSummary => ({
  id: `w${number}`, projectId: "demo", parentId: null, number, key: `SPC-${number}`, title, description: "",
  authorId: "u1", assigneeId: null, stateId, priorityId: null, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-12-01T12:00:00Z", deletedAt: null, ...extra,
});
const firstIssues = [
  issueOf(142, "Issue window: sidebar, modal, maximize", "s2", {
    description:
      "People open issues differently. Some want a **sidebar**, some a **modal**, some a modal that takes the whole screen.\n\n- Switch between sidebar and modal from the header\n- Maximize for small screens\n- Drag the modal by its header, resize from any side",
    assigneeId: "u2", priorityId: "p3", issueTypeId: "t3", tagIds: ["g1", "g2"], estimateTime: 9000,
    startAt: "2026-12-03T00:00:00.000Z", finishAt: "2026-12-10T00:00:00.000Z", fieldValues: { f1: "Acme", f2: 5 },
  }),
  issueOf(138, "Redesign the issue form", "s2", { assigneeId: "u1", priorityId: "p4", issueTypeId: "t3" }),
  issueOf(131, "Kanban board", "s4", { assigneeId: "u3" }),
  issueOf(127, "Magic link sign-in", "s4"),
  issueOf(118, "Board card covers", "s1", { priorityId: "p1" }),
];
const projects: Project[] = [{ role: "owner", id: "demo", name: "Spectron", key: "SPC", initial: "S", logo: null, url: null }];
const fileActions = {
  limits: async () => ({ maxBytes: 50 * 1024 * 1024 }),
  upload: async (_projectId: string, file: File) => ({ projectFileId: `${file.name}:${file.size}` }) as ProjectFileSummary,
};
const loadMembers = async () => members;
const wait = () => new Promise((resolve) => setTimeout(resolve, 350));

/** Issue actions that answer with nothing and save into the demo's own list. */
function useDemoActions(setIssues: (update: (issues: IssueSummary[]) => IssueSummary[]) => void, setNote: (note: string) => void) {
  return useMemo(
    () =>
      ({
        activity: async () => ({ events: [], nextCursor: null }),
        files: { ...fileActions, list: async () => [], library: async () => ({ files: [], total: 0 }), link: async () => {}, unlink: async () => {} },
        comments: { list: async () => ({ comments: [], nextCursor: null }), create: async () => ({ id: "c" }), update: async () => ({ id: "c" }), delete: async () => {} },
        worklogs: { currentUserId: "u1", list: async () => ({ entries: [], nextCursor: null }), create: async () => ({ id: "l" }), update: async () => ({ id: "l" }), setDeleted: async () => {} },
        members: loadMembers,
        history: async () => [],
        save: async (issue: IssueSummary, fields: Partial<IssueFields>) => {
          await wait();
          setIssues((issues) => issues.map((row) => (row.id === issue.id ? { ...row, ...fields, updatedAt: new Date().toISOString() } : row)));
          setNote(`Saved ${issue.key}: ${JSON.stringify(fields)}`);
        },
        setDeleted: async () => {},
      }) as unknown as IssuePanelActions,
    [setIssues, setNote],
  );
}

/**
 * The issue window over a small board, on sample data. Nothing is sent: a
 * created or saved issue only changes this demo.
 */
export function IssueWindowDemo() {
  const [issues, setIssues] = useState(firstIssues);
  const [open, setOpen] = useState<"new" | string | null>(null);
  const [note, setNote] = useState("");
  const opened = issues.find((issue) => issue.id === open);
  const actions = useDemoActions(setIssues, setNote);
  const show = (next: "new" | string | null) => {
    const step = () => setOpen(next);
    if (canLeave(step)) step();
  };
  const close = () => show(null);
  const peek =
    open === "new" ? (
      <NewIssue
        project="demo"
        projects={projects}
        isFlow={false}
        settings={{ demo: demoSettings }}
        issues={issues}
        fileActions={fileActions}
        loadMembers={loadMembers}
        onCreate={async (_projectId, fields, files) => {
          await wait();
          const number = Math.max(...issues.map((issue) => issue.number)) + 1;
          setIssues([issueOf(number, fields.title, fields.stateId ?? "s1", fields as Partial<IssueSummary>), ...issues]);
          setNote(`Created SPC-${number}${files.length ? ` with ${files.length} ${files.length === 1 ? "file" : "files"}` : ""}: ${JSON.stringify(fields)}`);
          setOpen(null);
        }}
        onCancel={() => setOpen(null)}
        onBack={close}
        onClose={close}
        canCreateTag={() => false}
      />
    ) : opened ? (
      <IssuePanel
        key={opened.id}
        issue={opened}
        settings={demoSettings}
        issues={issues}
        actions={actions}
        onBack={close}
        onClose={close}
        onCopy={() => {}}
        onSelect={show}
      />
    ) : undefined;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex h-[620px] flex-col overflow-hidden rounded-xl bg-surface hairline">
        <div className="flex h-11 shrink-0 items-center gap-2 px-4 hairline-b">
          <span className="text-sm font-medium">Board</span>
          <span className="flex-1" />
          <Button variant="primary" icon="plus" onClick={() => show("new")}>New issue</Button>
        </div>
        <PeekFrame peek={peek} peekKey={open ?? undefined} label={opened ? opened.key : "New issue"} onClose={close}>
          <div className="mr-[var(--peek-beside)] flex min-w-0 flex-1 gap-3 overflow-auto p-3">
            {demoSettings.states.map((state) => (
              <div key={state.id} className="flex w-56 shrink-0 flex-col gap-2">
                <div className="flex items-center gap-1.5 px-1 text-sm font-medium text-ink-2">
                  <StatusDot trigger={state.trigger} color={state.color} size={7} />
                  {state.name}
                </div>
                {issues.filter((issue) => issue.stateId === state.id).map((issue) => (
                  <button key={issue.id} type="button" className="rounded-lg bg-surface p-2.5 text-left text-sm shadow-soft hairline hover:border-line" onClick={() => show(issue.id)}>
                    <span className="mono block text-xs text-ink-3">{issue.key}</span>
                    {issue.title}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </PeekFrame>
      </div>
      <p role="status" className="min-h-4 text-xs break-all text-ink-3">{note || "A card opens the issue's conversation in the window, and Edit (in the ⋯ menu or the details panel) turns it into the form. New issue opens the window in its Chat or Form view."}</p>
    </div>
  );
}

/** The conversation column as in Flow: Edit opens the form in its own issue window over the conversation. */
export function IssueColumnDemo() {
  const [issues, setIssues] = useState(firstIssues);
  const [note, setNote] = useState("");
  const actions = useDemoActions(setIssues, setNote);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex h-[560px] overflow-hidden rounded-xl bg-surface hairline [&>*]:min-w-0 [&>*]:flex-1">
        <IssuePanel issue={issues[0]!} settings={demoSettings} issues={issues} actions={actions} onBack={() => {}} onCopy={() => {}} onSelect={() => {}} />
      </div>
      <p role="status" className="min-h-4 text-xs break-all text-ink-3">{note || "The conversation column, as in Flow. Edit opens the form in the issue window over it."}</p>
    </div>
  );
}

/** The form on its own at two widths: properties move beside the description when there is room. */
export function IssueFormDemo({ wide }: { wide: boolean }) {
  const issue = firstIssues[0]!;
  return (
    <div className={`flex overflow-hidden rounded-xl bg-surface hairline ${wide ? "h-[520px] w-full" : "h-[720px] w-[520px] max-w-full"}`}>
      <IssueForm
        autoFocus={false}
        issue={issue}
        projectId="demo"
        settings={demoSettings}
        issues={firstIssues}
        members={members}
        heading={
          <>
            <span className="mono shrink-0 text-xs text-ink-3">{issue.key}</span>
            <Icon name="chevron-right" size={12} className="shrink-0 text-ink-3" />
            <span className="shrink-0">Edit</span>
          </>
        }
        submitLabel="Save"
        busyLabel="Saving…"
        onSubmit={wait as () => Promise<void>}
        onCancel={() => {}}
      />
    </div>
  );
}
