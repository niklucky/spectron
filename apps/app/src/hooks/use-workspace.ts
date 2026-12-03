import { equalJson, firstMessageFields } from "@spectron/shared";
import { canLeave } from "@spectron/frontend/lib/leave-guard";
import {
  defaultGanttFilters,
  defaultTaskFiltersForView,
  matchesResolvedDatePeriod,
  refreshDateClock,
  resolveDatePeriod,
  type TaskFilters,
  type NewIssueFields,
  snoozeUntilLabel,
} from "@spectron/frontend/components/feature/task";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  IssueFields,
  IssueSettings,
  IssueSummary,
} from "@spectron/shared";
import { useTheme } from "@spectron/frontend/hooks/use-theme";
import type { WorkspaceDialogName } from "@spectron/frontend/components/feature/workspace";
import type { Task, Project } from "@spectron/frontend/components/feature/task";
import { defaultProjectSection, isProjectSection, type ProjectSection } from "@spectron/frontend/components/feature/project";
import { trpc } from "../lib/trpc";

export type WorkspaceView = "flow" | "overview" | "project";
type Route = {
  view: WorkspaceView;
  isFlow: boolean;
  project: string;
  section: ProjectSection;
  id: string;
  /** The state a new issue starts in, when it is created from a board column. */
  stateId: string;
};

/**
 * Hash routes:
 *   #flow                          inbox across projects
 *   #flow/:project/:issue          issue opened from the inbox
 *   #overview                      personal dashboard
 *   #project/:id                   project home (the default section, board)
 *   #project/:id/:section          board | issues | settings | overview | wiki | gantt
 *   #project/:id/issues/:issue     issue inside the project
 *   #project/:id/board/:issue      issue opened over the board
 *   #project/:id/board/new/:state  new issue started from a board column
 *   #project/:id/gantt/:issue      issue opened over the Gantt chart
 *   #project/:id/:issue            legacy issue link, treated as issues/:issue
 */
/** Sections that keep their view and open an issue over its right side. */
type PeekSection = "board" | "gantt";
const isPeekSection = (section: ProjectSection): section is PeekSection => section === "board" || section === "gantt";

/**
 * The app numbers the history entries it makes, in order. When Back or Forward
 * lands on one, the difference says how far the browser moved, so the move can
 * be undone exactly (a form with unsaved changes objected) or repeated (the
 * person chose to discard them). An entry without a number was made by the
 * browser: a typed address, a plain link.
 */
const entryStamp = (state: unknown): number | null => {
  const stamp = state && typeof state === "object" ? (state as { spectron?: unknown }).spectron : null;
  return typeof stamp === "number" ? stamp : null;
};

/** The current entry's place in the browser's history list, where the Navigation API is there to tell it. */
const entryIndex = (): number | null => {
  const at = (window as { navigation?: { currentEntry?: { index?: number } | null } }).navigation?.currentEntry?.index;
  return typeof at === "number" && at >= 0 ? at : null;
};

function readRoute(projects: Project[]): Route {
  const parts = window.location.hash.slice(1).split("/");
  const project =
    projects.find((p) => p.id === parts[1])?.id || projects[0]?.id || "";
  if (parts[0] === "overview" && projects.length)
    return { view: "overview", isFlow: false, project, section: "overview", id: "", stateId: "" };
  if (parts[0] === "project" && projects.length) {
    const section: ProjectSection = isProjectSection(parts[2]) ? parts[2] : parts[2] ? "issues" : defaultProjectSection;
    const id = isProjectSection(parts[2]) ? (section === "issues" || isPeekSection(section) ? parts[3] ?? "" : "") : parts[2] ?? "";
    const stateId = section === "board" && id === "new" ? parts[4] ?? "" : "";
    return { view: "project", isFlow: false, project, section, id, stateId };
  }
  return { view: "flow", isFlow: true, project, section: "issues", id: parts[0] === "flow" ? parts[2] ?? "" : "", stateId: "" };
}
const taskHash = (project: string, id: string, flow: boolean) =>
  flow
    ? id
      ? `#flow/${project}/${id}`
      : "#flow"
    : `#project/${project}/issues${id ? `/${id}` : ""}`;
const peekHash = (project: string, section: PeekSection, id: string, stateId = "") =>
  `#project/${project}/${section}${id ? `/${id}` : ""}${id === "new" && stateId ? `/${stateId}` : ""}`;
const sectionHash = (project: string, section: ProjectSection) => `#project/${project}/${section}`;

// An older list response or a slower tab must never move a read receipt backwards.
function withReadReceipt(issue: IssueSummary, seenThrough: string | null | undefined): IssueSummary {
  const state = issue.readState;
  if (!state || !seenThrough || (state.seenThrough && state.seenThrough >= seenThrough)) return issue;
  return { ...issue, readState: { ...state, seenThrough } };
}

export function useWorkspace(projects: Project[], userId: string) {
  const [collapsed, setCollapsed] = useState(false);
  const [compactSidebar, setCompactSidebar] = useState(
    () => window.matchMedia("(max-width: 1180px)").matches,
  );
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1180px)");
    const update = () => setCompactSidebar(media.matches);
    media.addEventListener("change", update);
    update();
    return () => media.removeEventListener("change", update);
  }, []);
  const [route, setRoute] = useState(() => readRoute(projects));
  // The number of the history entry the app is on; the entry it starts on gets one if it has none.
  const position = useRef(-1);
  if (position.current < 0) {
    const stamp = entryStamp(history.state);
    if (stamp === null) history.replaceState({ spectron: 0 }, "");
    position.current = stamp ?? 0;
  }
  /** A move through history the app itself asked for: back to a form that objected, or the same move again after "Discard". */
  const stepping = useRef<{ kind: "back"; url: string } | { kind: "again" } | null>(null);
  // Where that entry is in the browser's own list, in browsers that tell.
  const index = useRef(entryIndex());
  const push = (url: string) => {
    position.current += 1;
    history.pushState({ spectron: position.current }, "", url);
    index.current = entryIndex();
  };
  const [mobileChat, setMobileChat] = useState(() => !!route.id);
  const [issues, setIssues] = useState<IssueSummary[]>([]);
  const [settings, setSettings] = useState<Record<string, IssueSettings>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const storageKey = `spectron:issue-filters:v1:${userId}`;
  const [filters, setFilters] = useState<Record<string, TaskFilters>>(() => {
    try {
      const parsed: unknown = JSON.parse(
        localStorage.getItem(storageKey) || "{}",
      );
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return {};
      return Object.fromEntries(
        Object.entries(parsed).map(([key, v]) => [key, v?.field === "type" ? { ...v, field: "trigger", values: [], typeIds: v.values } : { ...v, typeIds: v?.typeIds ?? (v?.typeId ? [v.typeId] : []) }]).filter(
          ([, v]) =>
            v &&
            (v.field === "state" || v.field === "trigger" || v.field === "type") &&
            Array.isArray(v.values) &&
            v.values.every((id: unknown) => typeof id === "string") &&
            typeof v.deleted === "boolean" &&
            Array.isArray(v.typeIds) &&
            v.typeIds.every((id: unknown) => typeof id === "string"),
        ),
      );
    } catch {
      return {};
    }
  });
  /** The board or the Gantt chart, when the route is on one: issues open over it. */
  const peekSection = route.view === "project" && isPeekSection(route.section) ? route.section : null;
  // The board and the Gantt chart keep their own filters: narrowing one must not narrow the issue list.
  const filterScope = route.isFlow ? "flow" : peekSection ? `${peekSection}:${route.project}` : route.project;
  const [filterClock, setFilterClock] = useState(() => new Date());
  useEffect(() => {
    const refresh = () => setFilterClock(previous => refreshDateClock(previous));
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, []);
  const filter = resolveDatePeriod(filters[filterScope] ?? (peekSection === "gantt" ? defaultGanttFilters : defaultTaskFiltersForView(route.isFlow)), filterClock);
  const setFilter = (value: TaskFilters) =>
    setFilters((previous) => ({ ...previous, [filterScope]: value }));
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(filters));
    } catch {
      /* Storage may be disabled. */
    }
  }, [filters, storageKey]);
  const { theme, setTheme, palette, setPalette } = useTheme();
  const [modal, setModal] = useState<WorkspaceDialogName>(null);
  const [notice, setNotice] = useState("");
  const generation = useRef(0);
  const projectIds = projects
    .map((p) => p.id)
    .sort()
    .join(",");
  const refreshSnapshot = useCallback(async () => {
    const request = ++generation.current;
    const ids = projectIds ? projectIds.split(",") : [];
    if (!ids.length) {
      setIssues([]);
      setSettings({});
      setLoading(false);
      return true;
    }
    try {
      const rows = await Promise.all(
        ids.map(async (projectId) => ({
          projectId,
          issues: await trpc.issues.list.query({ projectId }),
          settings: await trpc.issues.settings.query({ projectId }),
        })),
      );
      if (request !== generation.current) return false;
      setIssues(previous => {
        const receipts = new Map(previous.map(i => [i.id, i.readState?.seenThrough]));
        const next = rows.flatMap(r => r.issues.map(i => withReadReceipt(i, receipts.get(i.id))));
        return equalJson(previous, next) ? previous : next;
      });
      const nextSettings = Object.fromEntries(rows.map(r => [r.projectId, r.settings]));
      setSettings(previous => equalJson(previous, nextSettings) ? previous : nextSettings);
      setError("");
      return true;
    } catch {
      if (request === generation.current)
        setError("Couldn’t load issues. Please retry.");
      return false;
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, [projectIds]);
  const refresh = useCallback(async () => { await refreshSnapshot(); }, [refreshSnapshot]);
  useEffect(() => {
    setLoading(true);
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      generation.current++;
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);
  const wasFlow = useRef(route.isFlow);
  useEffect(() => {
    if (route.isFlow && !wasFlow.current) void refresh();
    wasFlow.current = route.isFlow;
  }, [route.isFlow, refresh]);

  // Re-render when the next timed snooze ends so the issue returns to Flow on time.
  const [snoozeClock, setSnoozeClock] = useState(() => Date.now());
  useEffect(() => {
    const now = Date.now();
    const deadlines = issues.map(i => i.snooze?.until ? Date.parse(i.snooze.until) : Infinity);
    // A deadline can pass between the last render clock and this list arriving.
    if (deadlines.some(t => t > snoozeClock && t <= now)) { setSnoozeClock(now); return; }
    const next = Math.min(...deadlines.filter(t => t > now));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setSnoozeClock(Date.now()), Math.min(next - now + 250, 3_600_000));
    return () => window.clearTimeout(timer);
  }, [issues, snoozeClock]);
  useEffect(() => {
    const onFocus = () => setSnoozeClock(Date.now());
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  // Mutations resolve later; refresh with the project set current at that time.
  const latestRefreshSnapshot = useRef(refreshSnapshot);
  latestRefreshSnapshot.current = refreshSnapshot;
  const snooze = useCallback(async (projectId: string, id: string, until: string | null) => {
    try {
      const saved = await trpc.issues.snooze.mutate({ projectId, id, until });
      setIssues(previous => previous.map(i => i.id === id ? { ...i, snooze: saved } : i));
      setSnoozeClock(Date.now());
      setNotice(`Snoozed ${snoozeUntilLabel(saved.until)}`);
      // A new snapshot generation discards any list read before the mutation.
      void latestRefreshSnapshot.current();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : "Could not snooze issue.");
    }
  }, []);
  const unsnooze = useCallback(async (projectId: string, id: string) => {
    try {
      await trpc.issues.unsnooze.mutate({ projectId, id });
      setIssues(previous => previous.map(i => i.id === id ? { ...i, snooze: null } : i));
      setNotice("Back in Flow");
      void latestRefreshSnapshot.current();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : "Could not unsnooze issue.");
    }
  }, []);
  const snoozeActions = useMemo(() => ({ snooze, unsnooze }), [snooze, unsnooze]);

  const markRead = useCallback(async (projectId: string, id: string, seenThrough: string) => {
    const saved = await trpc.issues.markRead.mutate({ projectId, id, seenThrough });
    setIssues(previous => previous.map(i => i.id === id ? withReadReceipt(i, saved) : i));
  }, []);

  useEffect(() => {
    const onHashChange = (event: HashChangeEvent) => {
      const apply = () => {
        const next = readRoute(projects);
        setRoute(next);
        setQuery("");
        setMobileChat(!!next.id);
      };
      const stamp = entryStamp(history.state);
      const step = stepping.current;
      stepping.current = null;
      if (step?.kind === "back") {
        // Our own step back to the form that objected: nothing changed for the app.
        if (stamp === position.current) return;
        // It landed somewhere else: the distance was a guess that was wrong. The form's address is put back as a new entry.
        push(step.url);
        return;
      }
      // How far the browser moved. Entries the app made say so themselves. Any other entry (a typed address,
      // a plain link) is placed by the browser's own count where it has one, and else taken for a new entry
      // right after this one, which is what it is unless it was made before the app started.
      const at = entryIndex();
      const delta = stamp !== null ? stamp - position.current : at !== null && index.current !== null ? at - index.current : 1;
      const arrive = () => {
        position.current += delta;
        index.current = at;
        if (stamp === null) history.replaceState({ spectron: position.current }, "");
        apply();
      };
      // Back, Forward or a typed address would leave a form with unsaved changes. The browser has already
      // moved, so it is moved back to where the form is while the form asks; "Discard" repeats the move.
      const again = () => {
        stepping.current = { kind: "again" };
        history.go(delta);
      };
      if (step?.kind === "again" || !delta || canLeave(again)) arrive();
      else {
        stepping.current = { kind: "back", url: event.oldURL };
        history.go(-delta);
      }
    };
    setRoute(readRoute(projects));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [projects]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  /**
   * `over` keeps the issue over the project's board or Gantt chart instead of
   * the issue list. `stateId` is the board column a new issue was started
   * from; it rides in the URL so Back and Forward restore the draft with its
   * column.
   */
  /** Makes the route current with its own history entry, asking nobody. */
  const enter = (to: Route) => {
    push(isPeekSection(to.section) ? peekHash(to.project, to.section, to.id, to.stateId) : taskHash(to.project, to.id, to.isFlow));
    setRoute(to);
  };
  const routeTo = (project: string, id: string, isFlow: boolean, over: PeekSection | null = null, stateId = ""): Route => {
    const section: ProjectSection = over && !isFlow ? over : "issues";
    return { view: isFlow ? "flow" : "project", isFlow, project, section, id, stateId: section === "board" && id === "new" ? stateId : "" };
  };
  /** Already there (an issue opened by its key is the same issue): nothing to leave, so nothing to ask a form about. */
  const here = (to: Route) =>
    to.view === route.view && to.isFlow === route.isFlow && to.project === route.project && to.section === route.section && to.id === (task?.id ?? route.id) && to.stateId === route.stateId;
  const navigate = (project: string, id: string, isFlow: boolean, over: PeekSection | null = null, stateId = "") => {
    // An issue form with unsaved changes asks about them first.
    if (!canLeave()) return false;
    enter(routeTo(project, id, isFlow, over, stateId));
    return true;
  };
  /**
   * Runs a step that leaves the current view. A form with unsaved changes
   * stops it and asks; "Discard" there runs the step after all.
   */
  const leaving = (step: () => void) => {
    if (canLeave(step)) step();
  };
  /** Where an issue of `project` opens: over the current view when that view shows this project. */
  const over = (project: string) => (project === route.project ? peekSection : null);
  const navigateSection = (project: string, section: ProjectSection) => {
    if (!canLeave()) return false;
    push(sectionHash(project, section));
    setRoute({ view: "project", isFlow: false, project, section, id: "", stateId: "" });
    return true;
  };
  const newIssueStateId =
    route.id === "new" && settings[route.project]?.states.some((state) => state.id === route.stateId && !state.deletedAt)
      ? route.stateId
      : null;
  const allTasks: Task[] = useMemo(
    () =>
      issues
        .filter((i) => projects.some((p) => p.id === i.projectId))
        .map((i) => {
          const state = settings[i.projectId]?.states.find(
            (s) => s.id === i.stateId,
          );
          return {
            ...i,
            status: state?.name ?? "Unknown state",
            statusTrigger: state?.trigger ?? "opened",
            stateColor: state?.color ?? null,
            updated: new Date(i.updatedAt).toLocaleDateString(),
            preview: i.description || "No description",
            initials: "",
            color: "sage",
            time: new Date(i.updatedAt).toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
            }),
          };
        }),
    [issues, settings, projects],
  );
  const task = allTasks.find(
    (i) =>
      i.projectId === route.project &&
      (i.id === route.id || i.key === route.id),
  );
  const matching = allTasks
    .filter(
      (i) =>
        (route.isFlow || i.projectId === route.project) &&
        (!route.isFlow || !filter.projectIds?.length || filter.projectIds.includes(i.projectId)) &&
        (filter.deleted ? !!i.deletedAt : !i.deletedAt) &&
        matchesResolvedDatePeriod(i, filter) &&
        (!filter.typeIds?.length || filter.typeIds.includes(i.issueTypeId ?? "")) &&
        (!filter.values.length ||
          filter.values.includes(
            filter.field === "trigger" ? i.statusTrigger : filter.field === "type" ? (i.issueTypeId ?? "") : i.stateId,
          )) &&
        `${i.key} ${i.title} ${i.description}`
          .toLowerCase()
          .includes(query.toLowerCase()),
    );
  const tasks = matching
    .sort(
      (a, b) =>
        (b.lastActivity?.createdAt && b.lastActivity.createdAt > b.updatedAt
          ? b.lastActivity.createdAt
          : b.updatedAt
        ).localeCompare(
          a.lastActivity?.createdAt && a.lastActivity.createdAt > a.updatedAt
            ? a.lastActivity.createdAt
            : a.updatedAt,
        ) || b.number - a.number,
    )
    .map((i) => ({ ...i, project: i.projectId }));
  const apply = useCallback((row: IssueSummary) => {
    generation.current++;
    setLoading(false);
    setError("");
    // Mutations return the issue without the caller's read and snooze state, its links or its cover.
    setIssues((previous) => {
      const old = previous.find((i) => i.id === row.id);
      return [
        ...previous.filter((i) => i.id !== row.id),
        { ...(old?.readState && { readState: old.readState }), ...(old?.cover && { cover: old.cover }), ...(old?.attachmentCount !== undefined && { attachmentCount: old.attachmentCount }), ...row, snooze: row.snooze ?? old?.snooze ?? null, links: row.links ?? old?.links ?? [] },
      ];
    });
  }, []);
  const saveIssue = useCallback(
    async (row: IssueSummary, fields: Partial<IssueFields>) => {
      const updated = await trpc.issues.update.mutate({
        ...fields,
        id: row.id,
        projectId: row.projectId,
        expectedUpdatedAt: row.updatedAt,
      });
      apply(updated);
      await refresh();
    },
    [apply, refresh],
  );
  const setDeleted = useCallback(
    async (row: IssueSummary, deleted: boolean) => {
      const updated = await trpc.issues.setDeleted.mutate({
        id: row.id,
        projectId: row.projectId,
        expectedUpdatedAt: row.updatedAt,
        deleted,
      });
      if (deleted) {
        const current = readRoute(projects);
        // A deleted issue leaves the board or the Gantt chart it was opened over.
        if (
          current.view === "project" &&
          isPeekSection(current.section) &&
          current.project === row.projectId &&
          (current.id === row.id || current.id === row.key)
        ) {
          history.replaceState(history.state, "", peekHash(current.project, current.section, ""));
          setRoute({ ...current, id: "" });
          setMobileChat(false);
        }
      }
      apply(updated);
      await refresh();
    },
    [apply, projects, refresh],
  );
  /**
   * Creates an issue from what the person set; the server fills in the rest.
   * A type left out means the project's default type.
   */
  const createIssue = async (
    projectId: string,
    fields: NewIssueFields,
    projectFileIds: string[] = [],
  ) => {
    // The column from the draft's link, unless the form chose a state itself. A link
    // can outlive its column: one that is unknown or removed falls back to the
    // project's default state. The states may not have loaded yet when a deep link
    // is submitted at once, so ask for them.
    let stateId: string | null = null;
    if (!fields.stateId && projectId === route.project && route.id === "new" && route.stateId) {
      const { states } = settings[projectId] ?? (await trpc.issues.settings.query({ projectId }));
      if (states.some((state) => state.id === route.stateId && !state.deletedAt)) stateId = route.stateId;
    }
    const row = await trpc.issues.create.mutate({
      projectId,
      ...fields,
      ...(stateId ? { stateId } : {}),
      projectFileIds,
      useDefaultIssueType: fields.issueTypeId === undefined,
    });
    apply(row);
    try {
      sessionStorage.setItem("issue-view", "chat");
    } catch {}
    await refresh();
    // Not through the guard: the form that made this issue holds itself until it is taken away here.
    enter(routeTo(projectId, row.id, route.isFlow, over(projectId)));
    setQuery("");
    setMobileChat(true);
    setModal(null);
  };
  return {
    collapsed: compactSidebar || collapsed,
    setCollapsed,
    canToggleSidebar: !compactSidebar,
    mobileChat,
    setMobileChat,
    project: route.project,
    view: route.view,
    section: route.section,
    isFlow: route.isFlow,
    selectedId: task?.id ?? route.id,
    task,
    creatingIssue: route.id === "new",
    /** `stateId` starts the issue in that state; it is ignored unless it is a string (click handlers pass events). */
    startNewIssue: (stateId?: unknown) => {
      const column = typeof stateId === "string" ? stateId : "";
      // Asked for again while it is open: the draft stays as it is.
      if (here(routeTo(route.project, "new", route.isFlow, peekSection, column))) return setMobileChat(true);
      leaving(() => {
        if (navigate(route.project, "new", route.isFlow, peekSection, column)) setMobileChat(true);
      });
    },
    newIssueStateId,
    /** The column in the draft's link, checked or not: stable for as long as the draft is open. */
    newIssueDraftKey: route.id === "new" ? route.stateId : "",
    /** Puts away the issue opened over the board or the Gantt chart. */
    closePeek: () =>
      leaving(() => {
        if (navigate(route.project, "", false, peekSection)) setMobileChat(false);
      }),
    /** Leaves a new issue that was not created: back to the view it was started from. */
    cancelNewIssue: () =>
      leaving(() => {
        if (navigate(route.project, "", route.isFlow, peekSection)) setMobileChat(false);
      }),
    tasks,
    snoozeActions,
    snoozeClock,
    allIssues: issues,
    settings,
    loading,
    error,
    refresh,
    refreshSnapshot,
    markRead,
    saveIssue,
    setDeleted,
    query,
    setQuery,
    searchOpen,
    setSearchOpen,
    filter,
    setFilter,
    theme,
    setTheme,
    palette,
    setPalette,
    modal,
    setModal,
    notice,
    showNotice: setNotice,
    openModal: setModal,
    createIssue,
    /** A one-line issue, from the quick dialog. */
    createTask: (title: string, projectId: string) => createIssue(projectId, firstMessageFields(title)),
    selectTask: (id: string, project: string) => {
      // The issue that is already open, with a form over it or not, stays as it is.
      if (here(routeTo(project, id, route.isFlow, over(project)))) return setMobileChat(true);
      leaving(() => {
        if (navigate(project, id, route.isFlow, over(project))) setMobileChat(true);
      });
    },
    selectFlow: () => {
      const stay = here(routeTo(route.project, task?.id ?? "", true));
      const show = () => {
        if (!stay && !navigate(route.project, task?.id ?? "", true)) return;
        setQuery("");
        setMobileChat(false);
      };
      if (stay) show();
      else leaving(show);
    },
    selectProject: (id: string, section: ProjectSection = defaultProjectSection) =>
      leaving(() => {
        if (!navigateSection(id, section)) return;
        setQuery("");
        setMobileChat(false);
      }),
    selectSection: (section: ProjectSection) =>
      leaving(() => {
        if (!navigateSection(route.project, section)) return;
        setQuery("");
        setMobileChat(false);
      }),
    selectOverview: () =>
      leaving(() => {
        push("#overview");
        setRoute({ view: "overview", isFlow: false, project: route.project, section: "overview", id: "", stateId: "" });
        setQuery("");
        setMobileChat(false);
      }),
    copyTaskLink: () => {
      if (task)
        void navigator.clipboard
          .writeText(
            `${location.origin}${location.pathname}${taskHash(task.projectId, task.id, false)}`,
          )
          .then(
            () => setNotice("Issue link copied"),
            () => setNotice("Could not copy link"),
          );
    },
  };
}
