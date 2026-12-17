import { jiraImportActivity } from "@spectron/shared";
import { canLeave } from "@spectron/frontend/lib/leave-guard";
import { exportActionsFor } from "./lib/export-actions";
import { GitSettings } from "./git-settings";
import { SentrySettings } from "./sentry-settings";
import type {
  WorklogFields,
  WorklogPage,
  WorklogScope,
} from "@spectron/shared";
import type {
  CommentScope,
  CommentCursor,
  CommentDraft,
} from "@spectron/shared";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { AccountMenu, AISettingsPage } from "@spectron/frontend/components/feature/account";
import { aiActions, apiTokenActions } from "./lib/ai-actions";
import {
  TaskList,
  NewIssue,
  defaultTaskFilters,
  defaultGanttFilters,
  IssuePanel,
  backgroundFilePaste,
} from "@spectron/frontend/components/feature/task";
import {
  Sidebar,
  WorkspaceLayout,
  MobileNav,
  WorkspaceDialogs,
  OverviewPage,
} from "@spectron/frontend/components/feature/workspace";
import { Toast } from "@spectron/frontend/components/ui/toast";
import { Icon } from "@spectron/frontend/components/ui/icon";
import { Button, IconButton } from "@spectron/frontend/components/ui/button";
import { Dialog } from "@spectron/frontend/components/ui/dialog";
import { PageBody } from "@spectron/frontend/components/ui/page-shell";
import { CommandPalette, CommandTrigger, type CommandGroup } from "@spectron/frontend/components/ui/command";
import { HotkeysProvider, useHotkey } from "@tanstack/react-hotkeys";
import { ProjectMark } from "@spectron/frontend/components/feature/project";
import { cn } from "@spectron/frontend/components/ui/cn";
import { previewMedia } from "./fixtures/preview-metadata";
import {
  CreateProjectDialog,
  ProjectSettingsPage,
  LocalAppSettings,
  ProjectEmptyState,
  ProjectPage,
  projectTabs,
  defaultProjectSection,
  type ProjectSection,
} from "@spectron/frontend/components/feature/project";
import { IssueBoard } from "@spectron/frontend/components/feature/board";
import { IssueGantt } from "@spectron/frontend/components/feature/gantt";
import { SprintsPage, type SprintActions } from "@spectron/frontend/components/feature/sprint";
import { InvitationPage } from "./invitation-page";
import {
  AuthPreview,
  DesignSystemPage,
} from "@spectron/frontend/components/feature/design-system";
import { useFlowEvents } from "./hooks/use-flow-events";
import { useProjects } from "./hooks/use-projects";
import { useWorkspace } from "./hooks/use-workspace";
import { AuthGate, type AuthUser } from "./auth-gate";
import { ReleaseNotesDialog, VersionSlot } from "@spectron/frontend/components/feature/releases";
import { useAvailableUpdate, useReleaseNotes } from "./hooks/use-release-notes";
import { appVersion, isLocalBuild, releaseImageURL, releaseNotes } from "./lib/release-notes";
import { authClient } from "./lib/auth-client";
import { trpc } from "./lib/trpc";
import "@spectron/frontend/workspace.css";

export function App() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const change = () => setHash(window.location.hash);
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  if (hash.startsWith("#design/auth")) return <AuthPreview hash={hash} />;
  if (hash.startsWith("#design")) return <DesignSystemPage releases={{ notes: releaseNotes, resolveImage: releaseImageURL }} />;
  return (
    <HotkeysProvider defaultOptions={{ hotkey: { preventDefault: true } }}>
    <AuthGate>
      {(user, sessionId) =>
        hash.startsWith("#invite/") ? (
          <InvitationPage
            key={`${sessionId}:${hash}`}
            token={hash.slice(8)}
            email={user.email}
          />
        ) : (
          <Workspace key={sessionId} user={user} sessionId={sessionId} />
        )
      }
    </AuthGate>
    </HotkeysProvider>
  );
}

function Workspace({
  user,
  sessionId,
}: {
  user: AuthUser;
  sessionId: string;
}) {
  const projectState = useProjects(sessionId);
  const projects = useMemo(
    () =>
      projectState.projects
        .filter((item) => item.state === "active")
        .map((item) => ({
          ...item,
          initial: item.name.slice(0, 1).toUpperCase(),
        })),
    [projectState.projects],
  );
  const workspace = useWorkspace(projects, user.id);
  const releases = useReleaseNotes(user);
  const update = useAvailableUpdate();
  const profileImage = user.image ?? null;
  const [integrationBusy, setIntegrationBusy] = useState(false);
  const settingsId =
    workspace.view === "project" && workspace.section === "settings"
      ? workspace.project
      : null;
  const [aiSettings, setAISettings] = useState(false);
  // The page replaces the workspace, so an issue form with unsaved changes is asked first.
  const openAISettings = () => {
    const show = () => setAISettings(true);
    if (!integrationBusy && canLeave(show)) show();
  };
  const settingsProject = projectState.projects.find(
    (item) => item.id === settingsId && item.state === "active",
  );
  const settingsActions = useMemo(
    () => ({
      fields: {
        load: () => trpc.issues.settings.query({ projectId: settingsId! }),
        save: async (input: {
          id?: string;
          name: string;
          type: import("@spectron/shared").ProjectField["type"];
        }) => {
          await trpc.fields.save.mutate({ projectId: settingsId!, ...input });
          await workspace.refresh();
        },
      },
      jira: {
        exports: exportActionsFor(settingsId!, "jira"),
        test: (config: import("@spectron/shared").JiraConfigInput) => trpc.jira.test.mutate({ projectId: settingsId!, config }),
        get: () => trpc.jira.get.query({ projectId: settingsId! }),
        setEnabled: (enabled: boolean) => trpc.jira.setEnabled.mutate({ projectId: settingsId!, enabled }),
        save: async (config: import("@spectron/shared").JiraConfigInput) => {
          const result = await trpc.jira.save.mutate({
            projectId: settingsId!,
            config,
          });
          await workspace.refresh();
          return result;
        },
        discover: (config?: import("@spectron/shared").JiraConfigInput) =>
          trpc.jira.discover.mutate({
            projectId: settingsId!,
            ...(config ? { config } : {}),
          }),
        mappings: async (changes: import("@spectron/shared").JiraMappingChanges) => {
          await trpc.jira.mappings.mutate({ projectId: settingsId!, changes });
          await workspace.refresh();
        },
        schedule: (minutes: 15 | 60 | 1440 | null) =>
          trpc.jira.schedule.mutate({ projectId: settingsId!, minutes }),
        startFullImport: () => trpc.jira.startFullImport.mutate({ projectId: settingsId! }),
        startImport: () =>
          trpc.jira.startImport.mutate({ projectId: settingsId! }),
        stopImport: (runId: string) =>
          trpc.jira.stopImport.mutate({ projectId: settingsId!, runId }),
        finishImport: (runId: string) =>
          trpc.jira.finishImport.mutate({ projectId: settingsId!, runId }),
        import: (externalId: string, overwriteLocal = false, runId?: string) =>
          trpc.jira.import.mutate({
            projectId: settingsId!,
            externalId,
            overwriteLocal,
            ...(runId ? { runId } : {}),
          }),
        settings: () => trpc.issues.settings.query({ projectId: settingsId! }),
        members: () => trpc.projects.members.query({ id: settingsId! }),
        refresh: workspace.refresh,
        pending: () => trpc.jira.pending.query({ projectId: settingsId! }),
        reconcile: (
          kind: "issue" | "comment",
          id: string,
          externalId: string,
        ) =>
          trpc.jira.reconcile.mutate({
            projectId: settingsId!,
            kind,
            id,
            externalId,
          }),
      },
      yandex: {
        exports: exportActionsFor(settingsId!, "tracker"),
        get: () => trpc.tracker.get.query({ projectId: settingsId! }),
        schedule: (minutes: import("@spectron/shared").TrackerImportInterval | null) =>
          trpc.tracker.schedule.mutate({ projectId: settingsId!, minutes }),
        test: (config: import("@spectron/shared").TrackerConfigInput) =>
          trpc.tracker.test.mutate({ projectId: settingsId!, ...config }),
        save: async (
          config: import("@spectron/shared").TrackerConfigInput,
          mappings: import("@spectron/shared").TrackerMappings,
        ) => {
          await trpc.tracker.save.mutate({ projectId: settingsId!, ...config, mappings });
          // Issues offer "Push to Tracker" once the project is connected.
          await workspace.refresh();
        },
        setEnabled: (enabled: boolean) => trpc.tracker.setEnabled.mutate({ projectId: settingsId!, enabled }),
        metadata: () => trpc.tracker.metadata.mutate({ projectId: settingsId! }),
        run: (direction: "import" | "push", overwriteConflicts: boolean) =>
          trpc.tracker.run.mutate({ projectId: settingsId!, direction, overwriteConflicts }),
        settings: () => trpc.issues.settings.query({ projectId: settingsId! }),
        members: () => trpc.projects.members.query({ id: settingsId! }),
        // A field, state or priority created from a mapping row is a project
        // option like any other: the board and issues must see it at once.
        createField: async (input: { name: string; type: "text" | "date" | "number" | "user" }) => {
          const created = await trpc.fields.save.mutate({ projectId: settingsId!, ...input });
          await workspace.refresh();
          return created;
        },
        createOption: async (input: {
          kind: "state" | "priority";
          name: string;
          trigger?: import("@spectron/shared").IssueTrigger | undefined;
        }) => {
          const created = await trpc.issues.saveOption.mutate({
            projectId: settingsId!,
            kind: input.kind,
            name: input.name,
            color: null,
            ...(input.kind === "state" ? { trigger: input.trigger ?? "opened", isDefault: false } : {}),
          });
          await workspace.refresh();
          return created;
        },
        refresh: workspace.refresh,
      },
      issueSettings: {
        load: () => trpc.issues.settings.query({ projectId: settingsId! }),
        save: async (input: import("@spectron/shared").IssueOptionInput) => {
          await trpc.issues.saveOption.mutate(input);
          await workspace.refresh();
        },
        style: async (input: import("@spectron/shared").IssueOptionStyleInput) => {
          await trpc.issues.styleOption.mutate(input);
          await workspace.refresh();
        },
        move: async (input: import("@spectron/shared").IssueOptionMoveInput) => {
          await trpc.issues.moveOption.mutate(input);
          await workspace.refresh();
        },
        remove: async (kind: "state" | "priority" | "type" | "tag", id: string) => {
          await trpc.issues.deleteOption.mutate({
            projectId: settingsId!,
            kind,
            id,
          });
          await workspace.refresh();
        },
      },
      update: (input: import("@spectron/shared").CreateProjectInput) =>
        projectState.update(settingsId!, input),
      setBoardDoneLimit: (limit: number) =>
        projectState.setBoardDoneLimit(settingsId!, limit),
      members: () => trpc.projects.members.query({ id: settingsId! }),
      invitations: () => trpc.projects.invitations.query({ id: settingsId! }),
      invite: (email: string) =>
        trpc.projects.invite.mutate({ id: settingsId!, email }),
      cancel: (invitationId: string) =>
        trpc.projects.cancelInvitation.mutate({
          id: settingsId!,
          invitationId,
        }),
      discoverLogo: (url: string) => trpc.projects.discoverLogo.mutate({ url }),
    }),
    [settingsId, projectState.update, projectState.setBoardDoneLimit, workspace.refresh],
  );
  const project = projects.find((item) => item.id === workspace.project);
  const projectIssues = useMemo(
    () => workspace.allIssues.filter((issue) => issue.projectId === workspace.project && !issue.deletedAt),
    [workspace.allIssues, workspace.project],
  );
  const sprintActions = useMemo<SprintActions>(() => {
    const projectId = workspace.project;
    const done = async <T,>(result: Promise<T>) => {
      const value = await result;
      await workspace.refreshSnapshot();
      return value;
    };
    return {
      save: async (input) => { await done(trpc.sprints.save.mutate({ projectId, ...input })); },
      start: async (id) => { await done(trpc.sprints.start.mutate({ projectId, id })); },
      close: async (id, moveOpenTo) => (await done(trpc.sprints.close.mutate({ projectId, id, moveOpenTo }))).moved,
      remove: async (id) => { await done(trpc.sprints.remove.mutate({ projectId, id })); },
      // Days as this browser shows the sprint's dates.
      burndown: (id) => trpc.sprints.burndown.query({ projectId, id, utcOffsetMinutes: -new Date().getTimezoneOffset() }),
    };
  }, [workspace.project, workspace.refreshSnapshot]);
  const task = workspace.task;
  const live = useFlowEvents(workspace.refreshSnapshot, projectState.refresh);
  const [commandOpen, setCommandOpen] = useState(false);
  const [pastedFiles, setPastedFiles] = useState<File[] | null>(null);
  const closePasteDraft = () => {
    const close = () => setPastedFiles(null);
    if (canLeave(close)) close();
  };
  const pasteNewIssue = useEffectEvent((event: ClipboardEvent) => {
    if (integrationBusy || projectState.loading || !projects.length || commandOpen || workspace.creatingIssue || pastedFiles) return;
    if (!aiSettings && document.querySelector("[data-open-issue]")?.getClientRects().length) return;
    const files = backgroundFilePaste(event);
    if (!files.length) return;
    event.preventDefault();
    setPastedFiles(files);
  });
  useEffect(() => {
    const paste = (event: ClipboardEvent) => pasteNewIssue(event);
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, []);
  const sidebarToggle = useMemo(() => ({
    id: "act:sidebar",
    label: workspace.collapsed ? "Expand sidebar" : "Collapse sidebar",
    icon: "sidebar" as const,
    onSelect: () => workspace.setCollapsed((value) => !value),
  }), [workspace.collapsed, workspace.setCollapsed]);
  const sidebarControl = workspace.canToggleSidebar && (
    <IconButton
      icon={sidebarToggle.icon}
      label={sidebarToggle.label}
      onClick={sidebarToggle.onSelect}
      aria-controls="workspace-sidebar"
      aria-expanded={!workspace.collapsed}
    />
  );
  useHotkey("Mod+K", () => setCommandOpen((open) => !open), { ignoreInputs: false });
  const commandGroups = useMemo<CommandGroup[]>(() => {
    const go = (section: ProjectSection) => () => {
      if (!integrationBusy && project) workspace.selectProject(project.id, section);
    };
    const sections = projectTabs.map((tab) => ({ section: tab.value, label: tab.label, icon: tab.icon! }));
    const recent = [...workspace.allIssues]
      .filter((issue) => !issue.deletedAt)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return [
      {
        id: "navigate",
        label: "Go to",
        items: [
          { id: "nav:flow", label: "Flow", icon: "pulse" as const, keywords: "inbox pulse", onSelect: () => { if (!integrationBusy) { setAISettings(false); workspace.selectFlow(); } } },
          { id: "nav:overview", label: "Overview", icon: "overview" as const, keywords: "dashboard home widgets", onSelect: () => { if (!integrationBusy) { setAISettings(false); workspace.selectOverview(); } } },
          ...(project
            ? sections.map((item) => ({
                id: `nav:project:${item.section}`,
                label: `${project.name} · ${item.label}`,
                icon: item.icon,
                keywords: `project ${item.label}`,
                onSelect: go(item.section),
              }))
            : []),
          { id: "nav:agents", label: "AI connections & agents", icon: "sparkle" as const, onSelect: openAISettings },
        ],
        limit: 4,
      },
      {
        id: "projects",
        label: "Projects",
        items: projects.map((item) => ({
          id: `project:${item.id}`,
          label: item.name,
          mark: <ProjectMark project={item} size="sm" />,
          keywords: "project open",
          onSelect: () => { if (!integrationBusy) { setAISettings(false); workspace.selectProject(item.id); } },
        })),
        limit: 5,
      },
      {
        id: "actions",
        label: "Actions",
        items: [
          { id: "act:new", label: "New issue", icon: "plus" as const, keywords: "create task", onSelect: () => { if (!integrationBusy) { setAISettings(false); workspace.startNewIssue(); } } },
          ...(workspace.canToggleSidebar ? [sidebarToggle] : []),
          { id: "act:light", label: "Theme: light", icon: "sun" as const, keywords: "appearance", onSelect: () => workspace.setTheme("light") },
          { id: "act:dark", label: "Theme: dark", icon: "moon" as const, keywords: "appearance", onSelect: () => workspace.setTheme("dark") },
          { id: "act:system", label: "Theme: system", icon: "globe" as const, keywords: "appearance", onSelect: () => workspace.setTheme("system") },
          { id: "act:profile", label: "Edit profile", icon: "user" as const, onSelect: () => workspace.openModal("profile") },
          { id: "act:releases", label: "What’s new", icon: "sparkle" as const, keywords: "what's new whats new release notes changelog version updates", onSelect: releases.showAll },
        ],
        limit: 2,
      },
      {
        id: "issues",
        label: "Issues",
        items: recent.map((issue) => {
          const owner = projects.find((item) => item.id === issue.projectId);
          return {
            id: `issue:${issue.id}`,
            label: issue.title,
            hint: issue.key,
            mark: owner ? <ProjectMark project={owner} size="xs" /> : undefined,
            keywords: `${issue.key} ${owner?.name ?? ""} ${issue.description}`.slice(0, 400),
            onSelect: () => {
              if (integrationBusy) return;
              setAISettings(false);
              workspace.selectTask(issue.id, issue.projectId);
            },
          };
        }),
        limit: 6,
      },
    ];
  }, [projects, project, workspace, integrationBusy, sidebarToggle, releases.showAll]);
  // On a phone the bottom bar opens the palette and starts an issue; headers keep only the search of their own list.
  const commandTrigger = <CommandTrigger className="max-[700px]:hidden" onClick={() => setCommandOpen(true)} />;
  // The board column in view on a phone: where the bar's New issue puts the issue.
  const boardColumn = useRef<string | null>(null);
  const issueActions = useMemo(
    () => ({
      canCreateTag: (projectId: string) => projects.some(p => p.id === projectId && p.role === "owner"),
      createTag: async (projectId: string, name: string) => {
        const find = async () => (await trpc.issues.settings.query({ projectId })).tags?.find(tag => !tag.deletedAt && tag.name.toLowerCase() === name.toLowerCase());
        let tag = await find();
        if (!tag) {
          try {
            const created = await trpc.issues.saveOption.mutate({ projectId, kind: "tag", name, color: "#6478b8" });
            await workspace.refresh();
            return created.id;
          } catch (error) {
            tag = await find();
            if (!tag) throw error;
          }
        }
        await workspace.refresh();
        return tag.id;
      },
      canPublishTracker: (projectId: string) =>
        projects.some((p) => p.id === projectId && p.role === "owner") &&
        !!workspace.settings[projectId]?.trackerConnected,
      syncTracker: async (projectId: string, id: string, keep?: "mine" | "tracker") => {
        try {
          return await trpc.tracker.syncIssue.mutate({ projectId, id, keep });
        } finally {
          // A failed sync may still have brought part of Tracker's changes in.
          await workspace.refresh();
        }
      },
      canPublish: (projectId: string) =>
        projects.some((p) => p.id === projectId && p.role === "owner") &&
        !!workspace.settings[projectId]?.jiraConnected,
      pushJira: async (
        projectId: string,
        id: string,
        overwriteRemote = false,
      ) => {
        const result = await trpc.jira.pushIssue.mutate({
          projectId,
          id,
          overwriteRemote,
        });
        await workspace.refresh();
        return result;
      },
      reimportJira: async (projectId: string, id: string, expectedUpdatedAt: string) => {
        try {
          return await trpc.jira.reimportIssue.mutate({ projectId, id, expectedUpdatedAt });
        } finally {
          await workspace.refresh();
        }
      },
      gitWorkflow: {
        list: input => trpc.gitWorkflow.list.query(input),
        refresh: input => trpc.gitWorkflow.refresh.mutate(input),
        saveReply: input => trpc.gitWorkflow.saveReply.mutate(input),
        discardReply: input => trpc.gitWorkflow.discardReply.mutate(input),
        publishReply: input => trpc.gitWorkflow.publishReply.mutate(input),
        act: input => trpc.gitWorkflow.act.mutate(input),
        reconcile: input => trpc.gitWorkflow.reconcile.mutate(input),
        address: input => trpc.runs.address.mutate(input),
      } satisfies import('@spectron/shared').GitWorkflowActions,
      handoffs: {
        create: input => trpc.handoffs.create.mutate(input),
        list: input => trpc.handoffs.list.query(input),
        draft: input => trpc.handoffs.draft.query(input),
        markLaunch: input => trpc.handoffs.markLaunch.mutate(input),
        revokeFiles: input => trpc.handoffs.revokeFiles.mutate(input),
      } satisfies import('@spectron/shared').LocalHandoffActions,
      runs: {
        takeover: (input: Parameters<import('@spectron/shared').AgentRunActions['takeover']>[0]) => trpc.runs.takeover.mutate(input),
        address: (input: Parameters<import('@spectron/shared').AgentRunActions['address']>[0]) => trpc.runs.address.mutate(input),
        reviewTargets: (input: import('@spectron/shared').AgentRunScope) => trpc.runs.reviewTargets.query(input),
        editFinding: (input: import('@spectron/shared').FindingEdit) => trpc.runs.editFinding.mutate(input),
        publishFindings: (input: import('@spectron/shared').AgentRunScope & { id: string; findingIds: string[] }) => trpc.runs.publishFindings.mutate(input),
        available: (projectId: string) => trpc.ai.available.query({ projectId }),
        repositories: (projectId: string) => trpc.git.repositories.query({ projectId }),
        list: (input: import('@spectron/shared').AgentRunScope) => trpc.runs.list.query(input),
        invoke: (input: import('@spectron/shared').AgentInvocation) => trpc.runs.invoke.mutate(input),
        stop: (input: import('@spectron/shared').AgentRunScope & { id: string }) => trpc.runs.stop.mutate(input),
        instruct: (input: import('@spectron/shared').AgentRunScope & { id: string; requestId: string; message: string }) => trpc.runs.instruct.mutate(input),
        previewRewrite: (input: import('@spectron/shared').AgentRunScope & { id: string }) => trpc.runs.previewRewrite.query(input),
        apply: async (input: import('@spectron/shared').AgentRunScope & { id: string; expectedUpdatedAt?: string }) => { await trpc.runs.applyRewrite.mutate(input); await workspace.refresh(); },
      },
      activity: (input: {
        projectId: string;
        issueId: string;
        cursor?: string;
      }) => trpc.issues.activity.query(input),
      worklogs: {
        currentUserId: user.id,
        list: (
          input: WorklogScope & {
            includeDeleted: boolean;
            cursor?: NonNullable<WorklogPage["nextCursor"]>;
          },
        ) => trpc.worklogs.list.query(input),
        create: (input: WorklogScope & WorklogFields) =>
          trpc.worklogs.create.mutate(input),
        update: (
          input: WorklogScope &
            WorklogFields & { id: string; expectedUpdatedAt: string },
        ) => trpc.worklogs.update.mutate(input),
        setDeleted: async (
          input: WorklogScope & {
            id: string;
            expectedUpdatedAt: string;
            deleted: boolean;
          },
        ) => {
          await trpc.worklogs.setDeleted.mutate(input);
        },
      },
      comments: {
        canPublish: (projectId: string) =>
          projects.some((p) => p.id === projectId && p.role === "owner") &&
          !!workspace.settings[projectId]?.jiraConnected,
        pushJira: (projectId: string, id: string, overwriteRemote = false) =>
          trpc.jira.pushComment.mutate({ projectId, id, overwriteRemote }),
        list: (
          input: CommentScope & {
            parentId: string | null;
            cursor?: CommentCursor;
          },
        ) => trpc.comments.list.query(input),
        create: (
          input: CommentScope & CommentDraft & { parentId: string | null },
        ) => trpc.comments.create.mutate(input),
        update: (
          input: CommentScope &
            CommentDraft & { id: string; expectedUpdatedAt: string },
        ) => trpc.comments.update.mutate(input),
        delete: async (
          input: CommentScope & { id: string; expectedUpdatedAt: string },
        ) => {
          await trpc.comments.delete.mutate(input);
        },
      },
      files: {
        list: (projectId: string, issueId: string) =>
          trpc.files.attachments.query({ projectId, issueId }),
        limits: () => trpc.files.limits.query(),
        upload: async (
          projectId: string,
          file: File,
        ): Promise<import("@spectron/shared").ProjectFileSummary> => {
          const query = new URLSearchParams({ projectId, filename: file.name });
          const response = await fetch(`/api/files/upload?${query}`, {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/octet-stream" },
            body: file,
          });
          if (!response.ok) {
            const error = (await response.json().catch(() => null)) as {
              error?: string;
            } | null;
            throw new Error(
              error?.error || "Could not upload the file. Please try again.",
            );
          }
          return response.json();
        },
        library: (
          projectId: string | undefined,
          search: string,
          offset: number,
        ) =>
          trpc.files.library.query({
            ...(projectId ? { projectId } : {}),
            search,
            offset,
          }),
        link: async (
          projectId: string,
          issueId: string,
          sourceProjectId: string,
          projectFileId: string,
        ) => {
          await trpc.files.link.mutate({
            projectId,
            issueId,
            sourceProjectId,
            projectFileId,
          });
        },
        unlink: async (
          projectId: string,
          issueId: string,
          attachmentId: string,
        ) => {
          await trpc.files.unlink.mutate({ projectId, issueId, attachmentId });
        },
      },
      members: (projectId: string) =>
        trpc.projects.members.query({ id: projectId }),
      history: (projectId: string, id: string, offset: number) =>
        trpc.issues.history.query({ projectId, id, offset }),
      markRead: workspace.markRead,
      snooze: workspace.snoozeActions,
      links: {
        add: async (projectId: string, id: string, targetId: string) => {
          await trpc.issues.link.mutate({ projectId, id, targetId });
          await workspace.refresh();
        },
        remove: async (projectId: string, linkId: string) => {
          await trpc.issues.unlink.mutate({ projectId, linkId });
          await workspace.refresh();
        },
      },
      save: workspace.saveIssue,
      setDeleted: workspace.setDeleted,
    }),
    [
      workspace.markRead,
      workspace.snoozeActions,
      workspace.saveIssue,
      workspace.setDeleted,
      workspace.refresh,
      projects,
      workspace.settings,
      user.id,
    ],
  );
  const loadIntegrations = useMemo(() => async () => {
    const [jira, tracker, git, sentry] = await Promise.all([
      trpc.jira.get.query({ projectId: settingsId! }),
      trpc.tracker.get.query({ projectId: settingsId! }),
      trpc.git.connections.query({ projectId: settingsId! }),
      trpc.sentry.list.query({ projectId: settingsId! }),
    ]);
    return [
      ...git.map(c => ({ id: c.id, provider: c.provider, name: c.name, key: c.provider === "github" ? "GitHub" : "GitLab", url: c.baseURL, account: c.actor?.login ?? "Not verified", connectedAt: c.createdAt, lastSyncAt: null, status: c.checkStatus === "passed" ? "Identity verified" : c.checkStatus === "failed" ? "Check failed" : "Not checked" })),
      ...(jira ? [{ provider: "jira", name: "Jira Cloud", key: jira.projectKey, url: jira.baseUrl, account: jira.email, connectedAt: jira.createdAt, lastSyncAt: jira.lastImportedAt, activity: jiraImportActivity(jira), importStopping: jira.importCancelled, importProgress: !jira.importRunId || jira.importProgress?.id === jira.importRunId ? jira.importProgress : null , off: !jira.enabled }] : []),
      ...sentry.map(c => ({ id: c.id, provider: c.kind, name: c.kind === "glitchtip" ? "GlitchTip" : "Sentry", key: c.organization, url: c.kind === "glitchtip" ? c.baseUrl : `https://${c.organization}.sentry.io`, account: c.projects.length ? c.projects.join(", ") : "All projects", connectedAt: c.createdAt, lastSyncAt: c.lastDeliveryAt, status: c.connected ? (c.failed.length || c.checkError ? "Sync errors" : "Connected") : c.linkedIssues ? "Disconnected" : "Waiting for token" })),
      ...(tracker ? [{ provider: "yandex", name: "Yandex Tracker", key: tracker.queue, url: `https://tracker.yandex.ru/${encodeURIComponent(tracker.queue)}`, account: `Queue ${tracker.queue}`, connectedAt: tracker.createdAt, lastSyncAt: null, off: !tracker.enabled }] : []),
    ];
  }, [settingsId]);
  const clearFilters = () => {
    workspace.setQuery("");
    workspace.setFilter(defaultTaskFilters);
  };
  /** The open issue. `onClose` is set when it sits over another view (the board, the Gantt chart). */
  const issuePanel = (onClose?: () => void) =>
    task && project ? (
      <IssuePanel
        key={task.id}
        live={live}
        issue={task}
        settings={
          workspace.settings[task.projectId] ?? {
            states: [],
            priorities: [],
          }
        }
        issues={workspace.allIssues}
        actions={issueActions}
        onActivityChange={() => void workspace.refresh()}
        onBack={onClose ?? (() => workspace.setMobileChat(false))}
        onClose={onClose}
        onCopy={workspace.copyTaskLink}
        onSelect={workspace.selectTask}
      />
    ) : null;
  const newIssueState = workspace.settings[workspace.project]?.states.find(
    (state) => state.id === workspace.newIssueStateId,
  );
  const newIssueChat = (onClose?: () => void, initialFiles?: File[]) => (
    <NewIssue
      // Keyed by the link, not the resolved state: a settings refresh must not remount a draft in progress.
      key={`${workspace.isFlow}:${workspace.project}:${workspace.newIssueDraftKey}`}
      project={workspace.project}
      projects={projects}
      isFlow={workspace.isFlow}
      settings={workspace.settings}
      issues={workspace.allIssues}
      stateId={workspace.newIssueStateId}
      stateName={newIssueState && !newIssueState.isDefault ? newIssueState.name : undefined}
      // Started on a board that shows only the current sprint: the issue joins it, or it would not appear there.
      sprintId={
        workspace.section === "board" && workspace.filter.sprint === "active"
          ? workspace.settings[workspace.project]?.sprints?.find((sprint) => sprint.state === "active" && !sprint.deletedAt)?.id
          : undefined
      }
      fileActions={issueActions.files}
      initialFiles={initialFiles}
      loadMembers={issueActions.members}
      canCreateTag={issueActions.canCreateTag}
      createTag={issueActions.createTag}
      onCreate={initialFiles ? async (...args) => {
        await workspace.createIssue(...args);
        setPastedFiles(null);
        setAISettings(false);
      } : workspace.createIssue}
      onCancel={initialFiles ? () => setPastedFiles(null) : workspace.cancelNewIssue}
      onBack={onClose ?? (() => workspace.setMobileChat(false))}
      onClose={onClose}
    />
  );
  /** Issue list plus conversation column, shared by Flow and the project Issues section. */
  const issueColumns = (embedded: boolean) => (
    <>
      <TaskList
        loading={workspace.loading}
        error={workspace.error}
        onRetry={() => void workspace.refresh()}
        project={workspace.project}
        projects={projects}
        isFlow={workspace.isFlow}
        embedded={embedded}
        headerLeading={embedded ? undefined : sidebarControl}
        tasks={workspace.tasks}
        selectedId={workspace.selectedId}
        query={workspace.query}
        searchOpen={workspace.searchOpen}
        filter={workspace.filter}
        settings={workspace.settings}
        onSearchToggle={() => {
          workspace.setSearchOpen((value) => !value);
          workspace.setQuery("");
        }}
        onSearchClear={() => {
          workspace.setSearchOpen(false);
          workspace.setQuery("");
        }}
        onQueryChange={workspace.setQuery}
        onFilterChange={workspace.setFilter}
        onClearFilters={clearFilters}
        onSelectTask={workspace.selectTask}
        onNewTask={workspace.startNewIssue}
        snoozeActions={workspace.snoozeActions}
        onUpdateIssue={(item, fields) =>
          workspace.saveIssue(item, fields).catch((cause: unknown) => {
            workspace.showNotice(cause instanceof Error ? cause.message : "Could not update the issue.");
            throw cause;
          })
        }
        now={workspace.snoozeClock}
      />
      {workspace.creatingIssue ? (
        newIssueChat()
      ) : task && project ? (
        issuePanel()
      ) : (
        <section className="chat-column flex flex-col items-center justify-center gap-3 bg-surface px-6 text-center">
          <button
            type="button"
            className="hidden text-sm text-accent-ink max-[700px]:block"
            onClick={() => workspace.setMobileChat(false)}
          >
            Back to tasks
          </button>
          <Icon name="chats" size={28} className="text-ink-3" />
          <p className="max-w-[36ch] text-base text-ink-2">
            {workspace.loading
              ? "Loading issues…"
              : workspace.selectedId
                ? "Issue not found. Select another issue or create one."
                : "Select an issue to view its details."}
          </p>
        </section>
      )}
    
    </>
  );
  const accountMenu = (place: { collapsed: boolean } | { tab: true }) => (
    <AccountMenu
      {...place}
      name={user.name}
      image={profileImage}
      email={user.email}
      theme={workspace.theme}
      palette={workspace.palette}
      onPaletteChange={workspace.setPalette}
      onThemeChange={workspace.setTheme}
      onAction={(action) => {
        if (action === "ai") {
          openAISettings();
        } else if (action === "signout") {
          void authClient
            .signOut()
            .then(({ error }) => {
              if (error)
                workspace.showNotice(
                  "Could not sign out. Please try again.",
                );
              else window.location.replace("/login");
            })
            .catch(() =>
              workspace.showNotice(
                "Could not sign out. Please try again.",
              ),
            );
        } else workspace.openModal(action);
      }}
    />
  );
  return (
    <WorkspaceLayout
      collapsed={workspace.collapsed}
      mobileChat={workspace.mobileChat}
    >
      <Sidebar
        collapsed={workspace.collapsed}
        project={workspace.project}
        projects={projects}
        isFlow={workspace.isFlow}
        isOverview={workspace.view === "overview"}
        onSelectProject={(id) => { if (!integrationBusy) { setAISettings(false); workspace.selectProject(id); } }}
        onSelectFlow={() => { if (!integrationBusy) { setAISettings(false); workspace.selectFlow(); } }}
        onOpenOverview={() => { if (!integrationBusy) { setAISettings(false); workspace.selectOverview(); } }}
        onCreateProject={projectState.openCreate}
        onOpenAgents={openAISettings}
        footer={
          <VersionSlot
            version={appVersion}
            local={isLocalBuild}
            update={update}
            collapsed={workspace.collapsed}
            onOpenNotes={releases.showAll}
            onReload={() => window.location.reload()}
          />
        }
        accountMenu={accountMenu({ collapsed: workspace.collapsed })}
      />
      {aiSettings ? (
        <AISettingsPage actions={aiActions} tokenActions={apiTokenActions} projects={projects} ownerId={user.id} headerLeading={sidebarControl} onClose={() => setAISettings(false)} />
      ) : projectState.loading || !projects.length ? (
        <ProjectEmptyState
          headerLeading={sidebarControl}
          hasArchived={projectState.projects.some(
            (item) => item.state === "archived",
          )}
          loading={projectState.loading}
          error={projectState.error}
          onRetry={() => void projectState.refresh()}
          onCreate={projectState.openCreate}
        />
      ) : workspace.view === "overview" ? (
        <OverviewPage actions={commandTrigger} headerLeading={sidebarControl} />
      ) : workspace.view === "project" && project ? (
        <ProjectPage
          headerLeading={sidebarControl}
          project={project}
          section={workspace.section}
          onSectionChange={(section) => { if (!integrationBusy) workspace.selectSection(section); }}
          onOpenHome={() => { if (!integrationBusy) workspace.selectSection(defaultProjectSection); }}
          actions={
            <>
              {commandTrigger}
              {workspace.section === "issues" && (
                <IconButton
                  icon="search"
                  label="Search issues"
                  aria-expanded={workspace.searchOpen}
                  active={workspace.searchOpen}
                  onClick={() => { workspace.setSearchOpen((value) => !value); workspace.setQuery(""); }}
                />
              )}
              {/* The board and the Gantt chart have their own search next to the filters. */}
              {(workspace.section === "issues" || workspace.section === "board" || workspace.section === "gantt" || workspace.section === "sprints") && (
                <Button variant="primary" icon="plus" className="max-[700px]:hidden" onClick={workspace.startNewIssue}>New issue</Button>
              )}
            </>
          }
        >
          {workspace.section === "issues" ? (
            <div
              className={cn(
                "grid min-h-0 flex-1 grid-cols-[340px_minmax(0,1fr)] [&>*]:min-h-0 [&>*]:overflow-hidden",
                "max-[1380px]:grid-cols-[316px_minmax(0,1fr)] max-[1180px]:grid-cols-[300px_minmax(0,1fr)] max-[700px]:grid-cols-1",
                workspace.mobileChat ? "max-[700px]:[&>.task-panel]:hidden" : "max-[700px]:[&>.chat-column]:hidden",
              )}
            >
              {issueColumns(true)}
            </div>
          ) : workspace.section === "board" ? (
            <IssueBoard
              project={project}
              tasks={workspace.tasks}
              issues={projectIssues}
              settings={workspace.settings[project.id]}
              doneLimit={project.boardDoneLimit}
              loading={workspace.loading}
              error={workspace.error}
              onRetry={() => void workspace.refresh()}
              selectedId={workspace.selectedId}
              query={workspace.query}
              filter={workspace.filter}
              onQueryChange={workspace.setQuery}
              onFilterChange={workspace.setFilter}
              onClearFilters={clearFilters}
              onOpen={(id) => workspace.selectTask(id, project.id)}
              onMove={(item, stateId) => workspace.saveIssue(item, { stateId })}
              onReorder={workspace.reorderIssue}
              onUpdate={workspace.saveIssue}
              onNewIssue={workspace.startNewIssue}
              onVisibleStateChange={(stateId) => { boardColumn.current = stateId; }}
              onError={workspace.showNotice}
              onClosePeek={workspace.closePeek}
              peek={
                workspace.creatingIssue
                  ? newIssueChat(workspace.closePeek)
                  : issuePanel(workspace.closePeek) ?? undefined
              }
            />
          ) : workspace.section === "gantt" ? (
            <IssueGantt
              // Scroll position and collapsed rows belong to one project.
              key={project.id}
              project={project}
              tasks={workspace.tasks}
              issues={projectIssues}
              settings={workspace.settings[project.id]}
              loading={workspace.loading}
              error={workspace.error}
              onRetry={() => void workspace.refresh()}
              selectedId={workspace.selectedId}
              query={workspace.query}
              filter={workspace.filter}
              filterDefaults={defaultGanttFilters}
              onQueryChange={workspace.setQuery}
              onFilterChange={workspace.setFilter}
              onClearFilters={clearFilters}
              onOpen={(id) => workspace.selectTask(id, project.id)}
              onSchedule={workspace.saveIssue}
              onError={workspace.showNotice}
              onClosePeek={workspace.closePeek}
              peek={
                workspace.creatingIssue
                  ? newIssueChat(workspace.closePeek)
                  : issuePanel(workspace.closePeek) ?? undefined
              }
            />
          ) : workspace.section === "sprints" ? (
            <SprintsPage
              key={project.id}
              sprints={workspace.settings[project.id]?.sprints ?? []}
              issues={projectIssues}
              settings={workspace.settings[project.id]}
              loading={workspace.loading}
              actions={sprintActions}
              selectedId={workspace.selectedId}
              onOpen={(sprint) => workspace.showSprint(sprint.id)}
              onOpenIssue={(id) => workspace.selectTask(id, project.id)}
              onMoveIssue={(issue, sprintIds) => {
                // The page holds a narrow view of the issue; the save needs the row itself.
                const row = projectIssues.find((item) => item.id === issue.id);
                return row ? workspace.saveIssue(row, { sprintIds }) : Promise.reject(new Error("This issue is no longer in the project."));
              }}
              onNotice={workspace.showNotice}
              onClosePeek={workspace.closePeek}
              peek={
                workspace.creatingIssue
                  ? newIssueChat(workspace.closePeek)
                  : issuePanel(workspace.closePeek) ?? undefined
              }
            />
          ) : workspace.section === "settings" && settingsProject ? (
            <PageBody>
            <ProjectSettingsPage
              key={settingsProject.id}
              project={settingsProject}
              actions={settingsActions}
              externalBusy={integrationBusy}
              loadIntegrations={loadIntegrations}
              onArchive={async () => {
                await projectState.archive(settingsProject.id);
                workspace.selectFlow();
                workspace.showNotice("Project archived.");
              }}
              gitSettings={provider => settingsProject.role === "owner" ? <GitSettings key={`${settingsProject.id}:${provider}`} projectId={settingsProject.id} provider={provider} onBusyChange={setIntegrationBusy} /> : <p className="muted">Only the project owner can manage Git connections.</p>}
              localAppSettings={<LocalAppSettings projectId={settingsProject.id} userId={user.id} repositories={issueActions.runs!.repositories} />}
              sentrySettings={kind =>
                settingsProject.role === "owner" ? (
                  <SentrySettings key={`${settingsProject.id}:${kind}`} projectId={settingsProject.id} kind={kind} onBusyChange={setIntegrationBusy} />
                ) : (
                  <p className="muted">Only the project owner can manage {kind === "glitchtip" ? "GlitchTip" : "Sentry"}.</p>
                )
              }
            />
            </PageBody>
          ) : undefined}
        </ProjectPage>
      ) : (
        issueColumns(false)
      )}
      <MobileNav
        hidden={workspace.mobileChat}
        isFlow={workspace.isFlow && !aiSettings}
        inProject={workspace.view === "project" && !aiSettings}
        project={workspace.project}
        projects={projects}
        onSelectFlow={() => { if (!integrationBusy) { setAISettings(false); workspace.selectFlow(); } }}
        onSelectProject={(id) => { if (!integrationBusy) { setAISettings(false); workspace.selectProject(id); } }}
        onOpenOverview={() => { if (!integrationBusy) { setAISettings(false); workspace.selectOverview(); } }}
        onCreateProject={projectState.openCreate}
        onNewIssue={() => { if (!integrationBusy) { setAISettings(false); workspace.startNewIssue(boardColumn.current ?? undefined); } }}
        onSearch={() => setCommandOpen(true)}
        accountMenu={accountMenu({ tab: true })}
        footer={
          <VersionSlot
            version={appVersion}
            local={isLocalBuild}
            update={update}
            collapsed={false}
            onOpenNotes={releases.showAll}
            onReload={() => window.location.reload()}
          />
        }
      />
      <Toast message={workspace.notice || projectState.error} />
      {pastedFiles && projects.length > 0 && (
        <Dialog title="New issue" size="lg" bare className="h-[min(760px,calc(100dvh-48px))]" onClose={closePasteDraft}>
          {newIssueChat(closePasteDraft, pastedFiles)}
        </Dialog>
      )}
      <CommandPalette open={commandOpen} onClose={() => setCommandOpen(false)} groups={commandGroups} />
      {releases.dialog && (
        <ReleaseNotesDialog
          key={releases.dialog.mode}
          mode={releases.dialog.mode}
          notes={releases.dialog.notes}
          resolveImage={releaseImageURL}
          onClose={releases.close}
          onShowAll={releases.showAll}
        />
      )}
      {projectState.showCreate && (
        <CreateProjectDialog
          first={!projectState.projects.length}
          onClose={projectState.closeCreate}
          onDiscoverLogo={(url) => trpc.projects.discoverLogo.mutate({ url })}
          onCreate={async (input) => {
            const created = await projectState.create(input);
            workspace.selectProject(created.id);
          }}
        />
      )}
      <WorkspaceDialogs
        modal={workspace.modal}
        project={workspace.project}
        projects={projects}
        isFlow={workspace.isFlow}
        name={user.name}
        profileImage={profileImage}
        image=""
        media={previewMedia}
        theme={workspace.theme}
        setTheme={workspace.setTheme}
        onProfileSave={async (name, image) => {
          const { error } = await authClient.updateUser({
            name,
            ...(image === undefined ? {} : { image }),
          });
          if (error)
            throw new Error(error.message || "Could not save your profile.");
          if (image !== undefined) void workspace.refresh();
        }}
        onCreateTask={workspace.createTask}
        onClose={() => workspace.setModal(null)}
      />
    </WorkspaceLayout>
  );
}
