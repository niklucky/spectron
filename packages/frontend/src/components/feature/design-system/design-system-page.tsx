import { useState, type ReactNode } from "react";
import { useTheme } from "../../../hooks/use-theme";
import { Avatar } from "../../ui/avatar";
import { UserInfo } from "../../ui/avatar/user-info";
import { Button, IconButton } from "../../ui/button";
import { Icon, type IconName } from "../../ui/icon";
import { PasswordInput, PasswordStrength } from "../../ui/input";
import { Menu } from "../../ui/menu";
import { Pill, Badge, Chip } from "../../ui/pill";
import { Segmented } from "../../ui/segmented";
import { Switch } from "../../ui/switch";
import { StatusDot, Spinner, ProgressLine } from "../../ui/status";
import { ProjectMark } from "../project/project-mark";
import { OptionStylePicker, type OptionStyle } from "../project/option-style-picker";
import { PriorityIcon, TypeIcon } from "../../ui/option";
import { SortAnnouncer, SortHandle, useSortable } from "../../ui/sortable";
import { Table, TableHead, Td, Th, Tr } from "../../ui/table";
import { compareBoardRank, issueTypeIcons, priorityColors, priorityIcons, sprintBurndown } from "@spectron/shared";
import { IssueRow, ListGroup } from "../../ui/list";
import { Breadcrumbs, EmptyState, PageTabs, PageToolbar, WidgetSlot } from "../../ui/page-shell";
import { CommandTrigger } from "../../ui/command";
import { ParentIssuePicker } from "../task/issue-parent";
import { IssueBoard } from "../board";
import { IssueGantt } from "../gantt";
import { SprintsPage } from "../sprint";
import { IssueSprints } from "../task/issue-sprints";
import { defaultGanttFilters, defaultTaskFilters, type TaskFilters } from "../task/task-filters";
import type { TaskListItem } from "../task/types";
import { matchesDatePeriod } from "../task/date-period";
import { ReleaseNotesDialog, VersionSlot } from "../releases";
import { TrackerSettingsDemo } from "./tracker-settings-demo";
import { JiraSettingsDemo } from "./jira-settings-demo";
import { IssueColumnDemo, IssueFormDemo, IssueWindowDemo } from "./issue-window-demo";
import { IssueCardsDemo } from "./issue-cards-demo";
import { Sidebar } from "../workspace/sidebar";
import { AccountMenu } from "../account";
import type { ReleaseNote } from "@spectron/shared";
import type { IssueSettings, IssueSummary, Sprint } from "@spectron/shared";
import {
  DaySeparator,
  EventLine,
  MessageRow,
  MessageText,
  Mention,
  Command,
  ResultCard,
  ResultRequest,
  ResultState,
  ResultSummary,
  ResultFacts,
  Fact,
  ResultFooter,
  Disclosure,
  Tabs,
  LogBlock,
  CheckRow,
  PullCard,
  ReviewThread,
  LiveLine,
  ResultReason,
  Choices,
  Choice,
  ComposerShell,
  SendButton,
} from "../../ui/chat";
import { cn } from "../../ui/cn";

/* ---------- page scaffolding ---------- */

function SortableTableDemo() {
  const [rows, setRows] = useState<{ id: string; name: string; style: OptionStyle }[]>([
    { id: "urgent", name: "Urgent", style: { icon: "bars-4", color: "#e5484d" } },
    { id: "high", name: "High", style: { icon: "bars-3", color: "#f07c2e" } },
    { id: "medium", name: "Medium", style: { icon: "bars-2", color: "#e5b31a" } },
    { id: "low", name: "Low", style: { icon: "bars-1", color: null } },
  ]);
  const sortable = useSortable({
    items: rows,
    getId: (row) => row.id,
    getLabel: (row) => row.name,
    onMove: ({ ids }) => setRows(ids.map((id) => rows.find((row) => row.id === id)!)),
  });
  return (
    <div className="max-w-[480px]">
      <Table label="Priorities">
        <TableHead>
          <Th hidden kind="control">Order</Th>
          <Th hidden kind="control">Urgency</Th>
          <Th className="pl-1!">Name</Th>
        </TableHead>
        <tbody>
          {sortable.items.map((row) => (
            <Tr key={row.id} data-sortable-row {...sortable.rowProps(row.id)}>
              <Td kind="control"><SortHandle {...sortable.handleProps(row.id)} actions={sortable.actions(row.id)} /></Td>
              <Td kind="control">
                <OptionStylePicker kind="priority" name={row.name} value={row.style}
                  onChange={(style) => setRows((all) => all.map((item) => (item.id === row.id ? { ...item, style: { ...item.style, ...style } } : item)))} />
              </Td>
              <Td className="pl-1! font-medium">{row.name}</Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      <SortAnnouncer message={sortable.announcement} />
    </div>
  );
}

function Section({
  id,
  title,
  lead,
  children,
}: {
  id: string;
  title: string;
  lead?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-20 border-b border-line py-10 last:border-0">
      <div className="mb-6">
        <h2 className="text-xl font-semibold tracking-[-0.015em]">{title}</h2>
        {lead && <p className="mt-1 max-w-[62ch] text-md text-ink-2">{lead}</p>}
      </div>
      {children}
    </section>
  );
}
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[140px_minmax(0,1fr)] items-start gap-6 py-3 hairline-t first:border-0">
      <div className="pt-1 text-sm text-ink-3">{label}</div>
      <div className="flex min-w-0 flex-wrap items-center gap-3">{children}</div>
    </div>
  );
}
function Swatch({ name, token }: { name: string; token: string }) {
  return (
    <div className="flex items-center gap-2.5">
      <span
        className="size-9 rounded-lg hairline"
        style={{ background: `var(${token})` }}
      />
      <span className="leading-tight">
        <span className="block text-sm font-medium">{name}</span>
        <span className="mono block text-xs text-ink-3">{token}</span>
      </span>
    </div>
  );
}

const nav: { id: string; label: string }[] = [
  { id: "color", label: "Color" },
  { id: "type", label: "Typography" },
  { id: "avatars", label: "Avatars" },
  { id: "buttons", label: "Buttons" },
  { id: "labels", label: "Pills & chips" },
  { id: "controls", label: "Controls" },
  { id: "tables", label: "Tables" },
  { id: "parent", label: "Parent issue" },
  { id: "window", label: "Issue window" },
  { id: "gantt", label: "Gantt" },
  { id: "sprints", label: "Sprints" },
  { id: "tracker", label: "Tracker settings" },
  { id: "jira", label: "Jira settings" },
  { id: "releases", label: "Release notes" },
  { id: "icons", label: "Icons" },
  { id: "page", label: "Page anatomy" },
  { id: "list", label: "Issue list" },
  { id: "cards", label: "Issue cards" },
  { id: "messages", label: "Messages" },
  { id: "results", label: "Agent results" },
  { id: "pull", label: "Pull requests" },
  { id: "composer", label: "Composer" },
];

const people = {
  nikita: { name: "Nikita", role: "Owner" },
  marina: { name: "Marina Petrova", role: "Frontend" },
  ilya: { name: "Ilya Kuznetsov", role: "Backend" },
};
const agents = {
  dev: { name: "Dev senior", role: "Developer", kind: "agent" as const },
  reviewer: { name: "Reviewer", role: "Reviewer", kind: "agent" as const },
};
const project = { name: "Spectron", initial: "S", logo: null };

/* ---------- page ---------- */

export function DesignSystemPage({
  releases,
}: {
  /** The app's real notes from releases/, so the preview shows what ships. */
  releases?: { notes: ReleaseNote[]; resolveImage: (path: string) => string } | undefined;
} = {}) {
  const { theme, setTheme, palette, setPalette } = useTheme();
  const [view, setView] = useState<"simple" | "dev">("dev");
  const [seg, setSeg] = useState<"all" | "mine" | "unread">("all");
  const [switched, setSwitched] = useState(true);
  const [pw, setPw] = useState("");
  const [tab, setTab] = useState<"checks" | "changes" | "activity">("checks");
  const [section, setSection] = useState<"overview" | "wiki" | "issues" | "board" | "gantt" | "settings">("issues");
  const iconNames: IconName[] = [
    "pulse", "inbox", "overview", "book", "board", "gantt", "widget", "command", "chats", "chat", "issues", "settings", "users", "plus", "search",
    "filter", "chevron", "chevron-right", "back", "arrow", "more", "paperclip", "mic", "play",
    "pause", "stop", "file", "files", "image", "download", "close", "check", "check-circle",
    "branch", "pr", "merge", "diff", "github", "gitlab", "jira", "link", "external", "sparkle",
    "at", "slash", "pin", "clock", "bug", "info", "alert", "edit", "trash", "refresh", "copy",
    "reply", "history", "sun", "moon", "user", "globe", "logout", "sidebar", "panel", "eye",
    "eye-off", "terminal", "hash", "volume", "bookmark", "zap", "wrench", "flask", "flag", "layers",
    "question", "grip", "window", "dock-right", "maximize", "minimize", "calendar", "tag",
  ];
  return (
    <div className="min-h-dvh bg-bg text-ink">
      <header className="sticky top-0 z-10 flex h-14 items-center gap-4 px-6 glass hairline-b">
        <span className="flex items-center gap-2 text-base font-semibold">
          <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"><path d="M6 15 9 5M11 19l3-14M16 15l3-10"/></svg>
          spectron <span className="font-normal text-ink-3">/ design system</span>
        </span>
        <nav className="ml-4 hidden gap-1 whitespace-nowrap xl:flex">
          {nav.map((n) => (
            <a key={n.id} href={`#design/${n.id}`} onClick={(e) => { e.preventDefault(); document.getElementById(n.id)?.scrollIntoView({ behavior: "smooth" }); }}
              className="rounded-md px-2 py-1 text-sm text-ink-2 hover:bg-surface-3 hover:text-ink">
              {n.label}
            </a>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <Segmented label="Palette" size="sm" value={palette} onChange={setPalette}
            options={[{ value: "warm", label: "Warm" }, { value: "slate", label: "Slate" }]} />
          <Segmented label="Theme" size="sm" value={theme} onChange={setTheme}
            options={[{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }, { value: "system", label: "System" }]} />
          <a href="#flow" className="ml-2 text-sm text-accent-ink">Back to app</a>
        </div>
      </header>

      <main className="mx-auto max-w-[1080px] px-6 pb-24">
        <div className="pt-12 pb-4">
          <h1 className="text-2xl font-semibold tracking-[-0.02em]">Components</h1>
          <p className="mt-2 max-w-[64ch] text-md text-ink-2">
            Every building block of the Flow screen on one page, rendered with the live tokens.
            Switch palette and theme above; toggle Simple and Developer in the conversation
            sections to see how technical detail is hidden.
          </p>
        </div>

        <Section id="color" title="Color" lead="Semantic tokens only. Components never reference raw hex values, so the warm and slate palettes and both themes come from the same markup.">
          <Row label="Grounds"><Swatch name="Background" token="--sp-bg" /><Swatch name="Surface" token="--sp-surface" /><Swatch name="Surface 2" token="--sp-surface-2" /><Swatch name="Surface 3" token="--sp-surface-3" /><Swatch name="Code" token="--sp-code" /></Row>
          <Row label="Ink"><Swatch name="Ink" token="--sp-ink" /><Swatch name="Ink 2" token="--sp-ink-2" /><Swatch name="Ink 3" token="--sp-ink-3" /><Swatch name="Ink faint" token="--sp-ink-faint" /><Swatch name="Line" token="--sp-line" /><Swatch name="Line 2" token="--sp-line-2" /></Row>
          <Row label="Accent"><Swatch name="Accent" token="--sp-accent" /><Swatch name="Accent ink" token="--sp-accent-ink" /><Swatch name="Accent soft" token="--sp-accent-soft" /><Swatch name="Accent soft 2" token="--sp-accent-soft-2" /><Swatch name="Own message" token="--sp-own" /></Row>
          <Row label="Semantic"><Swatch name="OK" token="--sp-ok" /><Swatch name="Warn" token="--sp-warn" /><Swatch name="Bad" token="--sp-bad" /><Swatch name="Merged" token="--sp-merged" /></Row>
          <Row label="Soft"><Swatch name="OK soft" token="--sp-ok-soft" /><Swatch name="Warn soft" token="--sp-warn-soft" /><Swatch name="Bad soft" token="--sp-bad-soft" /><Swatch name="Merged soft" token="--sp-merged-soft" /></Row>
          <Row label="Elevation">
            <div className="size-16 rounded-xl bg-surface hairline" />
            <div className="size-16 rounded-xl bg-surface shadow-soft hairline" />
            <div className="size-16 rounded-xl bg-surface shadow-pop hairline" />
            <span className="text-sm text-ink-3">hairline · soft · pop</span>
          </Row>
        </Section>

        <Section id="type" title="Typography" lead="Inter for everything people read. JetBrains Mono only for the technical layer: keys, branches, checks, logs. Seeing mono means detail.">
          <Row label="Sizes">
            <div className="flex flex-col gap-2">
              {([["2xl", "Agent runs: retries duplicate draft PRs", "text-2xl font-semibold tracking-[-0.02em]"], ["xl", "Section title", "text-xl font-semibold tracking-[-0.015em]"], ["lg", "Message text reads at this size", "text-lg"], ["md", "Agent summary text", "text-md"], ["base", "Interface text, buttons, list previews", "text-base"], ["sm", "Secondary labels and metadata", "text-sm text-ink-2"], ["xs", "Timestamps and counters", "text-xs text-ink-3"]] as const).map(([k, t, c]) => (
                <div key={k} className="flex items-baseline gap-4"><span className="mono w-8 text-xs text-ink-3">{k}</span><span className={c}>{t}</span></div>
              ))}
            </div>
          </Row>
          <Row label="Mono">
            <span className="mono text-sm">SPC-142 · spectron/SPC-142-idempotent-publish → main · 9f2c1e0</span>
          </Row>
          <Row label="Label caps"><span className="label-caps">Agents working</span><span className="label-caps">Participants</span></Row>
        </Section>

        <Section id="avatars" title="Avatars" lead="People are circles, agents are rounded squares with a small AI mark. The hue is derived from the name so it is stable everywhere. A working agent shows a spinning ring.">
          <Row label="People">{(["xs", "sm", "md", "lg", "xl"] as const).map((s) => <Avatar key={s} name={people.marina.name} size={s} />)}<Avatar name={people.ilya.name} size="lg" /><Avatar name={people.nikita.name} size="lg" /></Row>
          <Row label="Agents">{(["xs", "sm", "md", "lg", "xl"] as const).map((s) => <Avatar key={s} name={agents.dev.name} kind="agent" size={s} />)}<Avatar name={agents.reviewer.name} kind="agent" size="lg" working /><span className="text-sm text-ink-3">working</span></Row>
          <Row label="With name"><UserInfo name={people.marina.name} /><UserInfo name={agents.dev.name} kind="agent" /><UserInfo name={people.ilya.name} label="Assignee" size="md" /></Row>
          <Row label="Stack">
            <span className="flex items-center [&>*+*]:-ml-2 [&>*]:ring-2 [&>*]:ring-surface"><Avatar name="Nikita" size="sm" /><Avatar name="Ilya Kuznetsov" size="sm" /><Avatar name="Dev senior" kind="agent" size="sm" /><Avatar name="Reviewer" kind="agent" size="sm" /></span><span className="text-xs text-ink-3">+1</span>
          </Row>
        </Section>

        <Section id="buttons" title="Buttons" lead="Secondary is the default. Primary is reserved for the one action that moves work forward: Retry, Implement this plan, Send.">
          <Row label="Variants"><Button variant="primary">Retry</Button><Button variant="secondary">Implement this plan</Button><Button variant="ghost">Ask a question</Button><Button variant="danger">Close PR</Button></Row>
          <Row label="With icon"><Button variant="primary" icon="arrow">Send</Button><Button variant="secondary" icon="sparkle">Review with Reviewer</Button><Button variant="ghost" icon="stop">Stop</Button><Button variant="ghost" icon="reply">Reply</Button></Row>
          <Row label="Small"><Button variant="secondary" size="sm">Mark ready</Button><Button size="sm" variant="ghost" icon="check">Resolve</Button><Button size="sm" variant="ghost" icon="sparkle">Ask Dev senior to address</Button></Row>
          <Row label="Disabled"><Button variant="primary" disabled>Retry</Button><Button variant="secondary" disabled>Secondary</Button><Button variant="ghost" disabled>Ghost</Button></Row>
          <Row label="Icon buttons"><IconButton icon="search" label="Search" /><IconButton icon="panel" label="Issue details" active /><IconButton icon="more" label="More" /><IconButton icon="plus" label="New issue" className="bg-ink text-surface hover:bg-ink hover:text-surface" /><IconButton icon="close" label="Close" size="sm" /></Row>
        </Section>

        <Section id="labels" title="Pills, badges and chips" lead="Pills label state. Badges count. Chips are editable tokens above the composer.">
          <Row label="Pills"><Pill>Draft</Pill><Pill tone="ok">Open</Pill><Pill tone="merged">Merged</Pill><Pill tone="bad">Closed</Pill><Pill tone="warn">Needs input</Pill><Pill tone="accent">AI</Pill><Pill tone="ink">3 runs</Pill></Row>
          <Row label="Mono pills"><Pill mono>#218</Pill><Pill mono tone="ok">3 checks passed</Pill><Pill mono tone="warn">needs input</Pill></Row>
          <Row label="Badges"><Badge>3</Badge><Badge>12</Badge><Badge quiet>2</Badge></Row>
          <Row label="Chips"><Chip onRemove={() => {}}>Dev senior</Chip><Chip mono onRemove={() => {}}>/implement</Chip><Chip tone="neutral" mono><Icon name="branch" size={12} /> spectron-prototype · main</Chip></Row>
          <Row label="Inline"><span className="text-lg">Ask <Mention>Dev senior</Mention> to <Command>create-plan</Command> for this issue.</span></Row>
        </Section>

        <Section id="controls" title="Controls" lead="Status is color first, text on hover. Segmented controls switch between a few equal choices; a switch turns one thing on or off at once.">
          <Row label="Status">{([["opened", "To do"], ["started", "In progress"], ["review", "In review"], ["finished", "Done"], ["blocked", "Blocked"]] as const).map(([t, l]) => <span key={t} className="inline-flex items-center gap-1.5 text-sm"><StatusDot trigger={t} />{l}</span>)}<span className="inline-flex items-center gap-1.5 text-sm"><StatusDot trigger="started" color="#7c5cbf" />Custom color</span></Row>
          <Row label="Segmented"><Segmented label="Filter" value={seg} onChange={setSeg} options={[{ value: "all", label: "All" }, { value: "mine", label: "Mine" }, { value: "unread", label: "Unread" }]} /><Segmented label="View" size="sm" value={view} onChange={setView} options={[{ value: "simple", label: "Simple" }, { value: "dev", label: "Developer" }]} /></Row>
          <Row label="Switch"><Switch label="Notifications" checked={switched} onChange={setSwitched} /><Switch label="Unavailable" checked={false} onChange={() => {}} disabled /></Row>
          <Row label="Progress"><Spinner /><Spinner size={16} /><div className="w-60"><ProgressLine /></div></Row>
          <Row label="Project marks"><ProjectMark project={project} size="xs" /><ProjectMark project={project} size="sm" /><ProjectMark project={project} size="md" /><ProjectMark project={project} size="lg" /><ProjectMark project={{ name: "Website", initial: "W", logo: null }} size="md" /><ProjectMark project={{ name: "Mobile app", initial: "M", logo: null }} size="md" /></Row>
          <Row label="Menu"><Menu label="Conversation actions" items={[{ label: "Refresh chat", icon: "refresh", onSelect: () => {} }, { label: "Files", icon: "files", onSelect: () => {} }, { label: "Log work", icon: "clock", onSelect: () => {} }, { label: "Delete issue", icon: "trash", danger: true, onSelect: () => {} }]} /><Menu label="Attach" icon="paperclip" items={[{ label: "Upload files", icon: "paperclip", hint: "⌘U", onSelect: () => {} }, { label: "Files from this issue", icon: "files", onSelect: () => {} }]} /></Row>
          <Row label="Fields">
            <input className="h-8 w-64 rounded-md bg-surface px-2.5 text-base text-ink hairline placeholder:text-ink-3 focus:border-line focus:outline-none" placeholder="Search issues" />
            <select className="h-8 rounded-md bg-surface px-2 text-base text-ink hairline focus:outline-none"><option>In progress</option><option>Done</option></select>
            <label className="inline-flex items-center gap-2 text-base"><input type="checkbox" defaultChecked className="accent-accent" />Include deleted</label>
          </Row>
          <Row label="Password">
            <div className="flex w-64 flex-col gap-1.5"><PasswordInput inputSize="lg" placeholder="New password" value={pw} onChange={(e) => setPw(e.currentTarget.value)} /><PasswordStrength password={pw} min={8} /></div>
            <PasswordInput placeholder="Current password" className="w-56" />
          </Row>
        </Section>

        <Section id="tables" title="Settings tables" lead="Lists people configure share one table. Rows reorder by the handle that appears on hover, or with the arrow keys on it. The first column is the option's mark; clicking it opens the choices that suit the kind.">
          <Row label="Priority icons">{priorityIcons.map((icon, i) => <PriorityIcon key={icon} icon={icon} color={priorityColors[i]?.value} size={16} />)}<span className="w-3" />{priorityIcons.map((icon) => <PriorityIcon key={icon} icon={icon} size={16} />)}</Row>
          <Row label="Type icons">{issueTypeIcons.map((icon) => <TypeIcon key={icon} icon={icon} size={16} />)}<TypeIcon icon="🧪" size={16} /><TypeIcon icon="🚀" size={16} /></Row>
          <SortableTableDemo />
        </Section>

        <Section id="parent" title="Parent issue" lead="The Parent property shows the parent by its type, key and title and opens a search over the project's issues. Before anything is typed it lists the likely parents (issues that already have sub-issues, others of their types, and the type named Epic), then the issues active last. Typing matches the key, title or description, likely parents first. The issue itself and its descendants are left out. Enter or a click saves.">
          <ParentPickerDemo />
        </Section>

        <Section id="window" title="Issue window and form" lead="An issue opened over a board or a chart sits in a window the person arranges: docked to the side or floating as a modal, and maximized when the screen is small. The docked window resizes from its left edge; the modal drags by its header and resizes from every side and corner. The choice is remembered. One form creates and edits: title, description, then properties. Creating starts with three chips and opens the rest on demand; editing shows every field, beside the description when there is room.">
          <IssueWindowDemo />
          <div className="mt-6 flex flex-col gap-6">
            <IssueColumnDemo />
            <IssueFormDemo wide />
            <IssueFormDemo wide={false} />
          </div>
        </Section>

        <Section id="gantt" title="Gantt" lead="Issues as a tree by parent, their dates as bars. A click on an empty lane gives the issue a week from that day; a bar moves by its body and resizes by either edge. Rows keep their order when dates change. A parent carries a thin line for the days its sub-issues cover.">
          <GanttDemo />
        </Section>

        <Section id="sprints" title="Sprints" lead="A project's iterations as a planning view: the running sprint, what is planned, the closed ones as history, and the open issues that are in no sprint. A sprint's row shows its people, its estimate and its progress; opened, it shows how many issues and how much of the estimate are done, the burndown, and its issues as a list, one line each; a sub-issue names its parent after the title, and a click on that opens the parent. Issues are dragged between sprints and in from “No sprint”; on a page wider than 1500px those stand in a second column. One sprint runs at a time. Closing shows what was finished and can add the unfinished issues to the next sprint; an issue can be in several sprints, so carried-over work keeps its trail. A closed sprint is a record: it counts what was done when it closed, and lists what was not at the bottom, stepped back, with the sprint each issue went on to. On an issue, sprints are chips with a search to add another.">
          <SprintsDemo />
          <p className="mt-8 mb-3 max-w-[640px] text-sm text-ink-2">On the board a switch narrows the columns to the running sprint. Cards name the sprint an issue is planned in, the running one with a filled dot; with the switch on, the name would repeat on every card and is left out. A sub-issue's card sits on a plate that names its parent: type, key and title.</p>
          <SprintBoardDemo />
        </Section>

        <Section id="tracker" title="Tracker settings" lead="An integration page is a column of settings sections: connect, map, sync, export, activity. A switch at the top turns the integration off without disconnecting it. Only the connection waits for Edit; the rest is always editable, Save appears once something changed, and each section reports its outcome beside its own controls. Mapping rows share one searchable picker with Jira. This demo runs on sample data and sends nothing.">
          <TrackerSettingsDemo />
        </Section>

        <Section id="jira" title="Jira settings" lead="The Jira page over sample data. Nothing is sent anywhere: the switch, the mapping, the schedule and a full import all run in memory.">
          <JiraSettingsDemo />
        </Section>

        <Section id="releases" title="Release notes" lead="Written once in releases/<version>.md. After an update the app opens What’s new with the releases this browser has not seen. The running version sits muted at the bottom of the sidebar and opens every release; when a newer build is deployed, the same spot offers a reload.">
          <ReleaseNotesDemo releases={releases} />
        </Section>

        <Section id="icons" title="Icons" lead="Stroke icons at 1.75px, 16px default. Play and stop are filled so they read at small sizes.">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-2">
            {iconNames.map((n) => (
              <div key={n} className="flex flex-col items-center gap-1.5 rounded-lg py-3 hover:bg-surface-2"><Icon name={n} size={18} /><span className="mono text-2xs text-ink-3">{n}</span></div>
            ))}
          </div>
        </Section>

        <Section id="page" title="Page anatomy" lead="Every full-width page shares one quiet frame: a 44px header row with breadcrumbs, section tabs and right-aligned actions (search and commands on Mod+K, then one primary button); an optional toolbar for filters and display; then the body. No page titles in large type, and the current tab is never repeated in the breadcrumbs.">
          <div className="overflow-hidden rounded-xl bg-surface hairline">
            <header className="flex h-11 items-center gap-2 px-3 hairline-b">
              <Breadcrumbs items={[{ label: "Spectron", mark: <ProjectMark project={project} size="sm" />, onClick: () => {} }]} />
              <div className="ml-2 hidden md:flex">
                <PageTabs label="Sections" value={section} onChange={setSection} tabs={[
                  { value: "overview", label: "Overview", icon: "overview" },
                  { value: "wiki", label: "Wiki", icon: "book" },
                  { value: "issues", label: "Issues", icon: "issues" },
                  { value: "board", label: "Board", icon: "board" },
                  { value: "gantt", label: "Gantt", icon: "gantt" },
                  { value: "settings", label: "Settings", icon: "settings" },
                ]} />
              </div>
              <div className="ml-auto flex items-center gap-1">
                <CommandTrigger onClick={() => {}} />
                <Button variant="primary" icon="plus">New issue</Button>
              </div>
            </header>
            <PageToolbar trailing={<span className="text-sm text-ink-3 tabular-nums">142</span>}>
              <Button variant="ghost" size="sm" icon="filter">Filter</Button>
              <Chip>Open</Chip>
              <Chip>Assigned to me</Chip>
            </PageToolbar>
            <div className="grid gap-4 p-6 sm:grid-cols-2">
              <EmptyState icon="widget" title="Section is empty" description="Empty sections say what will live here and offer one action, nothing else." className="py-8" />
              <WidgetSlot disabled hint="Widgets are coming next" />
            </div>
          </div>
          <div className="mt-4 grid gap-3 text-sm text-ink-2 sm:grid-cols-3">
            <div><b className="text-ink">Header.</b> Breadcrumbs (mark, project, section) on the left, tabs next, actions on the right: search, view options, one primary button.</div>
            <div><b className="text-ink">Toolbar.</b> Only when a page has filters or display options. Filter chips on the left, counts and sort on the right.</div>
            <div><b className="text-ink">Body.</b> Scrolls on its own. Dashboards use a widget grid, lists use a split with the conversation on the right.</div>
          </div>
        </Section>

        <Section id="list" title="Issue list" lead="Each row is a conversation: who started it and where, then the key line, the title, and who spoke last. Unread rows are bold.">
          <div className="max-w-[340px] rounded-xl bg-surface p-2 hairline">
            <ListGroup>Agents working</ListGroup>
            <IssueRow active unread={3} assignee={people.nikita} project={project} statusTrigger="started" issueKey="SPC-142" time="11:04" title="Agent runs: retries duplicate draft PRs when push times out" preview={<><Avatar name={agents.reviewer.name} kind="agent" size="sm" working /><span className="truncate"><b>Reviewer</b> is reviewing PR #218</span></>} />
            <IssueRow unread={1} assignee={people.marina} project={{ name: "Website", initial: "W", logo: null }} statusTrigger="started" issueKey="WEB-31" time="10:52" title="Pricing page: annual toggle resets on locale switch" preview={<><Avatar name={agents.dev.name} kind="agent" size="sm" /><span className="truncate"><b>Dev senior</b> <span className="font-medium text-warn">needs your input</span></span></>} />
            <ListGroup>Today</ListGroup>
            <IssueRow assignee={null} project={project} statusTrigger="review" issueKey="SPC-139" time="09:47" title="Jira sync: comments published twice after reconnect" preview={<><Avatar name={people.marina.name} size="sm" /><span className="truncate"><b>Marina:</b> Merged. Closing once the nightly passes.</span></>} />
            <IssueRow assignee={people.ilya} project={project} statusTrigger="finished" issueKey="SPC-133" time="Tue" title="Stop button leaves container running after cancel" preview={<><Avatar name={agents.dev.name} kind="agent" size="sm" /><span className="truncate"><b>Dev senior:</b> Fixed and merged in #209.</span></>} />
          </div>
        </Section>

        <Section id="cards" title="Issue cards" lead="A board card and a Flow row show the issue's type before the key and its priority as bars: on the card among the properties, on the row before the time. Both are bare icons; a click opens the list to change them. An empty one shows only on hover.">
          <IssueCardsDemo />
        </Section>

        <div data-view={view} className="contents">
          <div className="sticky top-14 z-10 my-2 flex items-center justify-end gap-2 rounded-lg px-3 py-2 glass">
            <span className="text-sm text-ink-2">Conversation detail</span>
            <Segmented label="View" size="sm" value={view} onChange={setView} options={[{ value: "simple", label: "Simple" }, { value: "dev", label: "Developer" }]} />
          </div>

          <Section id="messages" title="Messages" lead="People and agents share one anatomy. Your own messages appear in muted bubbles on the right. Quiet event lines record status changes.">
            <div className="max-w-[760px] rounded-xl bg-surface px-6 py-2 hairline">
              <DaySeparator>Yesterday</DaySeparator>
              <MessageRow author={people.nikita} time="17:20" actions={<><IconButton icon="reply" label="Reply" size="sm" /><IconButton icon="edit" label="Edit" size="sm" /><IconButton icon="more" label="More" size="sm" /></>}>
                <MessageText><p>When <code>git push</code> times out during <Command>implement</Command>, the retry creates a second draft PR from the same branch instead of updating the first one.</p><p>Expected: one PR per repository per run, retries update it.</p></MessageText>
              </MessageRow>
              <MessageRow author={people.marina} time="17:48"><MessageText><p>Reproduced. The second PR appears about 40 s after the first, both pointing at the same branch.</p></MessageText></MessageRow>
              <MessageRow author={people.marina} time="17:49" continued><MessageText><p>Screens attached to the issue.</p></MessageText></MessageRow>
              <MessageRow own author={people.nikita} time="17:56"><MessageText><p><Mention>Dev senior</Mention> <Command>create-plan</Command> Keep it small. One PR per repo per run, retries must be idempotent.</p></MessageText></MessageRow>
              <EventLine icon="check-circle"><b>Marina</b> moved the issue to In progress · 18:10</EventLine>
              <EventLine icon="pr" className="hidden dev:flex">Draft PR <a href="#">#218</a> opened on GitHub · 09:40</EventLine>
            </div>
          </Section>

          <Section id="results" title="Agent results" lead="A plain-language summary first. In Developer view the card grows a request line, fact chips, actions and Details tabs. In Simple view only the summary and human decisions remain.">
            <div className="flex max-w-[760px] flex-col gap-6 rounded-xl bg-surface px-6 py-4 hairline">
              <MessageRow author={{ ...agents.dev, role: "Developer" }} time="09:41">
                <ResultCard>
                  <ResultRequest command={<Command>implement</Command>} requester="Nikita" repo={<><Icon name="branch" size={12} /> spectron-prototype · main</>} state={<ResultState tone="done" icon="check">Done · 26 min</ResultState>} />
                  <ResultSummary><p>Implemented the plan and opened a draft PR. Retries now find the existing PR by branch, and each publish step is recorded on its own, so a late callback can't create a second PR.</p><p>Typecheck and the agent-run tests pass, including the new timeout-then-retry case.</p></ResultSummary>
                  <ResultFacts><Fact tone="ok" icon="check">3 checks passed</Fact><Fact tone="warn" icon="clock">1 skipped</Fact><Fact icon="diff"><span className="mono">+142 −37</span> in 4 files</Fact><Fact icon="branch">3 commits</Fact></ResultFacts>
                  <ResultFooter>
                    <Disclosure label="Details">
                      <Tabs value={tab} onChange={setTab} tabs={[{ value: "checks", label: "Checks" }, { value: "changes", label: "Changes" }, { value: "activity", label: "Activity · 48" }]} />
                      <div className="px-3.5 pt-3 pb-3.5">
                        {tab === "checks" && <div className="flex flex-col gap-1.5"><CheckRow outcome="passed" command="pnpm typecheck" duration="41 s" /><CheckRow outcome="passed" command="pnpm test:agent-runs" duration="1 m 08 s" /><CheckRow outcome="not_run" command="docker compose config --quiet" note="skipped on request" /></div>}
                        {tab === "changes" && <div className="flex flex-col gap-1.5"><CheckRow outcome="passed" command="packages/backend/src/agents/agent-publication.ts" duration="+74 −12" /><CheckRow outcome="passed" command="packages/db/migrations/0031_publication_key.sql" duration="+4 −0" /></div>}
                        {tab === "activity" && <LogBlock lines={[{ time: "09:15:02", text: "Container ready · node 24 · pnpm 9.15" }, { time: "09:24:10", text: <>Run <b>pnpm typecheck</b> · ok</> }, { time: "09:39:30", text: <>Push <b>spectron/SPC-142-idempotent-publish</b> · 3 commits</> }, { time: "09:40:12", text: <>Open draft PR <b>#218</b></> }]} />}
                      </div>
                    </Disclosure>
                    <span className="flex-1" />
                    <Button variant="ghost">Continue</Button>
                    <Button variant="secondary" icon="sparkle">Review with Reviewer</Button>
                  </ResultFooter>
                </ResultCard>
              </MessageRow>

              <MessageRow author={{ ...agents.reviewer, working: true }} time="11:02">
                <ResultCard>
                  <ResultRequest command={<Command>review-code</Command>} requester="Nikita" repo={<><Icon name="pr" size={12} /> #218 @ 9f2c1e0</>} state={<ResultState tone="working" spinning>Working</ResultState>} />
                  <LiveLine simple="Reviewing the pull request against the issue…" detail="Reading agent-publication.ts" elapsed="2:14" />
                  <ResultFooter>
                    <Disclosure label="Activity" count={9}><div className="p-3.5"><LogBlock lines={[{ time: "11:02:10", text: "Container ready · checkout PR #218 @ 9f2c1e0" }, { time: "11:03:40", text: <>Read <span className="path">agent-publication.ts</span></> }]} /></div></Disclosure>
                    <span className="flex-1" />
                    <Button variant="ghost" icon="stop">Stop</Button>
                    <Button variant="secondary">Send instructions</Button>
                  </ResultFooter>
                </ResultCard>
              </MessageRow>

              <MessageRow author={{ ...agents.dev, role: "Developer" }} time="10:40" state={<Pill tone="warn" className="simple:inline-flex dev:hidden"><Icon name="chat" size={11} />Needs your input</Pill>}>
                <ResultCard tone="needs">
                  <ResultRequest command={<Command>implement</Command>} requester="Nikita" state={<ResultState tone="needs" icon="chat">Needs input · waiting 22 min</ResultState>} />
                  <ResultSummary><p>Ilya suggests adding the target branch to the publication key. That is a schema change, so the migration in this PR would need to be rewritten and existing rows backfilled.</p><p>How do you want to handle it?</p></ResultSummary>
                  <Choices><Choice index={1}>Include it in this PR</Choice><Choice index={2}>Open a follow-up issue</Choice><Choice more>Reply with details…</Choice></Choices>
                  <ResultFooter><Disclosure label="Details"><div className="p-3.5 text-sm text-ink-2">Paused · waiting for input. Workspace kept.</div></Disclosure><span className="flex-1" /><span className="text-sm text-ink-3">Workspace kept · resumes when you answer</span></ResultFooter>
                </ResultCard>
              </MessageRow>

              <MessageRow author={{ ...agents.dev, role: "Developer" }} time="09:22" state={<Pill tone="bad" className="simple:inline-flex dev:hidden"><Icon name="close" size={11} />Failed</Pill>}>
                <ResultCard tone="failed">
                  <ResultRequest command={<Command>implement</Command>} requester="Nikita" state={<ResultState tone="failed" icon="close">Failed · 4 min</ResultState>} />
                  <ResultSummary><p>I couldn't finish. Installing dependencies failed three times because the container lost its network connection, so I stopped before touching any code.</p><p>Nothing was pushed and no PR was created. The plan is unchanged, so retrying is safe.</p></ResultSummary>
                  <ResultReason><code>pnpm install</code> exited with <code>ERR_PNPM_FETCH_502</code> after 3 attempts · container <code>run-7f2a</code> stopped</ResultReason>
                  <ResultFooter keep><Disclosure label="Details" panelClassName="hidden dev:block"><div className="p-3.5"><LogBlock lines={[{ time: "09:18:40", text: <>Run <b>pnpm install --frozen-lockfile</b> · fetch failed (502)</> }, { time: "09:22:01", text: "Stopped · no files changed · nothing pushed" }]} /></div></Disclosure><span className="flex-1" /><Button variant="ghost">Continue with instructions</Button><Button variant="primary">Retry</Button></ResultFooter>
                </ResultCard>
              </MessageRow>
            </div>
          </Section>

          <Section id="pull" title="Pull requests" lead="One card per repository. The footer carries checks, reviewers and the comments toggle; review threads expand beneath with Reply, Resolve and Ask agent to address.">
            <div className="max-w-[760px] rounded-xl bg-surface py-4 hairline">
              <PullCard title="Make implementation publication idempotent across retries" number={218} state="draft" branch="spectron/SPC-142-idempotent-publish" target="main" additions={142} deletions={37} url="#"
                actions={<Button variant="secondary" size="sm">Mark ready</Button>}
                footer={<><span className="inline-flex items-center gap-1.5 text-ok"><Icon name="check-circle" size={13} />Checks passing</span><span className="inline-flex items-center gap-1.5"><Avatar name={people.ilya.name} size="xs" />Ilya reviewing</span><Disclosure label="2 comments, 1 open" defaultOpen panelClassName="border-0 bg-transparent">
                  <ReviewThread author={people.ilya} time="on GitHub · 10:22" location="agent-publication.ts:88" actions={<><Button size="sm" variant="ghost" icon="reply">Reply</Button><Button size="sm" variant="ghost" icon="check">Resolve</Button><Button size="sm" variant="ghost" icon="sparkle">Ask Dev senior to address</Button></>}
                    replies={<div className="mt-2 grid grid-cols-[20px_minmax(0,1fr)] gap-2 rounded-lg bg-surface-2 px-2.5 py-2 text-sm text-ink-2"><Avatar name="Nikita" size="xs" /><span><b className="font-semibold text-ink">You</b> <Pill tone="warn" className="mx-1.5 h-4 text-2xs">Draft</Pill> Good catch, one PR per target makes sense.</span></div>}>
                    <p>Should the publication key include the target branch? Two runs against different targets from the same branch would collide.</p>
                  </ReviewThread>
                  <ReviewThread author={people.ilya} time="on GitHub · 10:25" location="agent-runs.test.ts:212" resolved><p>Nit: the fake timeout could use <code>AbortSignal.timeout</code> instead of a manual timer.</p></ReviewThread>
                </Disclosure></>} />
              <PullCard title="Fix stop leaving container running" number={209} state="merged" branch="spectron/SPC-133-stop-container" target="main" additions={31} deletions={8} url="#" footer={<span className="inline-flex items-center gap-1.5 text-merged"><Icon name="merge" size={13} />Merged by Nikita · Tue</span>} />
            </div>
          </Section>

          <Section id="composer" title="Composer" lead="Mention, command and repository become chips above the text. The @ and / menus anchor to the caret in the product; here they are shown open.">
            <div className="max-w-[760px] rounded-xl bg-surface-2 p-6 hairline">
              <ComposerShell
                onSubmit={(e) => e.preventDefault()}
                pending={<div className="relative flex h-[46px] max-w-60 items-center gap-2 rounded-lg bg-surface-2 pr-3 pl-1.5 hairline"><span className="size-9 rounded-md bg-[linear-gradient(160deg,#EAF0F3,#B9CBD4)]" /><span className="min-w-0 leading-tight"><b className="block truncate text-sm font-semibold">retry-after-fix.png</b><span className="mono block text-xs text-ink-3">PNG · 840 KB · <span className="text-accent-ink">62%</span></span></span><button type="button" className="absolute -top-2 -right-2 grid size-[18px] place-items-center rounded-full bg-ink text-surface ring-2 ring-surface" aria-label="Remove"><Icon name="close" size={10} strokeWidth={2.5} /></button><span className="absolute inset-x-1.5 bottom-[3px] h-0.5 overflow-hidden rounded-full bg-surface-3"><span className="block h-full w-[62%] bg-accent" /></span></div>}
                chips={<><Chip onRemove={() => {}}>Dev senior</Chip><Chip mono onRemove={() => {}}>/implement</Chip><Chip tone="neutral" mono className="hidden dev:inline-flex"><Icon name="branch" size={12} />spectron-prototype · SPC-142</Chip></>}
                hint="answers Dev senior · continues PR #218"
                tools={<><IconButton icon="paperclip" label="Attach" className="text-ink-3" /><IconButton icon="at" label="Mention" className="text-ink-3" /><IconButton icon="slash" label="Command" className="text-ink-3" /><IconButton icon="mic" label="Record voice" className="text-ink-3" /><span className="ml-auto mr-1.5 text-xs text-ink-3"><kbd className="mono rounded-sm border border-line-soft bg-surface-2 px-1 text-2xs">↵</kbd> send · <kbd className="mono rounded-sm border border-line-soft bg-surface-2 px-1 text-2xs">⇧↵</kbd> newline</span><SendButton /></>}
              >
                <textarea rows={1} defaultValue="Address Ilya's comment: include the target branch in the publication key and update the test." className="block w-full resize-none bg-transparent px-3.5 pt-2.5 pb-1 text-lg text-ink outline-none placeholder:text-ink-3" placeholder="Message, @ to mention, / for a command" />
              </ComposerShell>
              <div className="mt-6 grid gap-4 md:grid-cols-2">
                <div className="rounded-xl bg-surface p-1.5 shadow-pop hairline">
                  <div className="label-caps flex items-center justify-between px-2.5 pt-2 pb-1"><span>Mention</span><span className="mono rounded-sm bg-accent-soft px-1.5 text-xs font-medium normal-case text-accent-ink">@de</span></div>
                  {[agents.dev, agents.reviewer].map((a, i) => <button key={a.name} type="button" className={cn("grid w-full grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-surface-2", i === 0 && "bg-surface-2")}><Avatar name={a.name} kind="agent" size="md" /><span className="min-w-0"><b className="block text-base font-semibold">{a.name}</b><span className="block text-sm text-ink-3">{a.role} · shared with project</span></span><span className="mono text-xs text-ink-3">@{a.name.split(" ")[0]!.toLowerCase()}</span></button>)}
                  <div className="label-caps px-2.5 pt-2 pb-1">People</div>
                  {[people.marina, people.ilya].map((p) => <button key={p.name} type="button" className="grid w-full grid-cols-[28px_minmax(0,1fr)] items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-surface-2"><Avatar name={p.name} size="md" /><span className="min-w-0"><b className="block text-base font-semibold">{p.name}</b><span className="block text-sm text-ink-3">{p.role}</span></span></button>)}
                </div>
                <div className="rounded-xl bg-surface p-1.5 shadow-pop hairline">
                  <div className="label-caps flex items-center justify-between px-2.5 pt-2 pb-1"><span>Command for Dev senior</span><span className="mono rounded-sm bg-accent-soft px-1.5 text-xs font-medium normal-case text-accent-ink">/</span></div>
                  {([["review-issue", "Find unclear requirements, missing cases, open questions", "chat", false], ["rewrite-issue", "Propose a better title, description and fields", "edit", false], ["create-plan", "Implementation plan and how to verify it", "files", false], ["implement", "Write the code, run checks, push a branch, open a draft PR", "pr", true], ["review-code", "Review the PR against the issue, findings stay as drafts", "check-circle", false]] as const).map(([c, d, ic, w], i) => (
                    <button key={c} type="button" className={cn("grid w-full grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-surface-2", i === 0 && "bg-surface-2")}><span className="grid size-7 place-items-center rounded-md bg-surface-3 text-ink-2"><Icon name={ic} size={14} /></span><span className="min-w-0"><b className="mono block text-sm font-medium text-accent-ink">/{c}</b><span className="block text-sm text-ink-3">{d}</span></span><Pill tone={w ? "warn" : "neutral"}>{w ? "writes code" : "reads code"}</Pill></button>
                  ))}
                </div>
              </div>
            </div>
          </Section>
        </div>
      </main>
    </div>
  );
}

const demoSettings: IssueSettings = {
  states: [
    { id: "s1", name: "Backlog", trigger: "opened", color: null },
    { id: "s2", name: "In progress", trigger: "in_progress", color: null },
    { id: "s3", name: "Done", trigger: "finished", color: null },
  ],
  priorities: [],
  issueTypes: [
    { id: "t1", name: "Task", icon: "check-circle", color: "#3b82f6" },
    { id: "t2", name: "Bug", icon: "bug", color: "#ef4444" },
    { id: "t4", name: "Epic", icon: "layers", color: "#8e5cf0" },
  ],
} as unknown as IssueSettings;
const demoIssue = (number: number, title: string, stateId: string, hoursAgo: number, extra: Partial<IssueSummary> = {}): IssueSummary => ({
  id: `d${number}`, projectId: "demo", parentId: null, number, key: `SPC-${number}`, title, description: "",
  authorId: "u", assigneeId: null, stateId, priorityId: null, createdAt: "2026-11-01T00:00:00Z",
  updatedAt: new Date(Date.UTC(2026, 11, 1, 12) - hoursAgo * 3600_000).toISOString(), deletedAt: null, ...extra,
});
const demoIssues = [
  demoIssue(142, "Parent issues", "s2", 1, { issueTypeId: "t4" }),
  demoIssue(138, "Issue links across projects", "s3", 3, { issueTypeId: "t1", description: "Untyped Related links between Spectron issues, sent to Jira when export is on." }),
  demoIssue(131, "Kanban board", "s2", 5, { issueTypeId: "t4" }),
  demoIssue(127, "Magic link sign-in", "s3", 26, { issueTypeId: "t1", description: "Login starts with a magic link; password one click away." }),
  demoIssue(120, "Command palette", "s3", 50),
  demoIssue(118, "Board card covers", "s1", 70, { issueTypeId: "t1", parentId: "d131", description: "Show the first image attachment as the card cover on the kanban board." }),
  demoIssue(104, "Sprints and planning", "s1", 90, { issueTypeId: "t4" }),
  demoIssue(96, "Sign-in", "s3", 200, { issueTypeId: "t4" }),
  demoIssue(153, "Parent picker loses focus after a failed save", "s2", 2, { issueTypeId: "t2" }),
  demoIssue(151, "Sub-issue list in the issue card", "s1", 0.5, { issueTypeId: "t1", parentId: "d142" }),
];

const ganttDay = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();
const ganttIssue = (number: number, title: string, stateId: string, parent: number | null, start?: number, finish?: number) =>
  demoIssue(number, title, stateId, 1, {
    parentId: parent ? `d${parent}` : null,
    startAt: start === undefined ? null : ganttDay(start),
    finishAt: finish === undefined ? null : ganttDay(finish),
  });
/** Day numbers are days of December 2026; the demo's today is the 9th. */
const demoGanttIssues = [
  ganttIssue(160, "Gantt chart", "s2", null),
  ganttIssue(161, "Timeline with week, month, quarter and year steps", "s3", 160, -6, 2),
  ganttIssue(162, "Issue tree by parent", "s3", 160, -2, 4),
  ganttIssue(163, "Set dates by clicking a lane", "s2", 160, 3, 11),
  ganttIssue(164, "Move and resize bars", "s2", 160, 8, 16),
  ganttIssue(165, "Dependency arrows", "s1", 160),
  ganttIssue(170, "Public API", "s2", null, -10, 24),
  ganttIssue(171, "Issue links in the API", "s3", 170, -10, 1),
  ganttIssue(172, "Webhooks", "s1", 170, 14, 24),
  ganttIssue(173, "Rate limits", "s4", 170, 1, 6),
  ganttIssue(180, "Import parents from Jira", "s1", null, undefined, 19),
  ganttIssue(181, "Wiki editor", "s1", null),
  ganttIssue(182, "Overview widgets", "s1", null, 22),
];
const demoGanttSettings = {
  ...demoSettings,
  states: [...demoSettings.states, { id: "s4", name: "Blocked", trigger: "blocked", color: null }],
} as unknown as IssueSettings;

function GanttDemo() {
  const [issues, setIssues] = useState(demoGanttIssues);
  const [filter, setFilter] = useState<TaskFilters>({ ...defaultGanttFilters, values: [] });
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState("");
  const triggers = new Map(demoGanttSettings.states.map((state) => [state.id, state.trigger]));
  const tasks = issues.filter(
    (issue) =>
      (!filter.values.length || filter.values.includes(triggers.get(issue.stateId) ?? "")) &&
      matchesDatePeriod(issue, filter, new Date(2026, 11, 9)) &&
      `${issue.key} ${issue.title}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex h-[440px] flex-col overflow-hidden rounded-xl bg-surface hairline">
        <IssueGantt
          project={{ id: "demo", name: "Spectron", key: "SPC", initial: "S", logo: null, url: null, role: "owner" }}
          tasks={tasks}
          issues={issues}
          settings={demoGanttSettings}
          selectedId=""
          query={query}
          filter={filter}
          filterDefaults={defaultGanttFilters}
          onQueryChange={setQuery}
          onFilterChange={setFilter}
          onClearFilters={() => { setQuery(""); setFilter({ ...defaultGanttFilters, values: [] }); }}
          onOpen={(id) => setMessage(`A click on the row or the bar opens ${issues.find((issue) => issue.id === id)?.key} over the chart.`)}
          onSchedule={async (issue, dates) => {
            await new Promise((resolve) => setTimeout(resolve, 400));
            // SPC-173 fails, to show a bar returning to its place.
            if (issue.id === "d173") throw new Error("Could not save: SPC-173 was changed by someone else.");
            setIssues((list) => list.map((item) => (item.id === issue.id ? { ...item, ...dates } : item)));
          }}
          onError={setMessage}
          today={Date.UTC(2026, 11, 9) / 86_400_000}
        />
      </div>
      <p role="status" className="min-h-4 text-xs text-ink-3">{message}</p>
    </div>
  );
}

const demoSprint = (id: string, name: string, state: Sprint["state"], start: number | null, end: number | null, goal = ""): Sprint => ({
  id, projectId: "demo", name, goal, state, externalId: null, deletedAt: null,
  startAt: start === null ? null : ganttDay(start),
  // A sprint ends at the end of its last day.
  endAt: end === null ? null : new Date(Date.parse(ganttDay(end + 1)) - 1000).toISOString(),
  completedAt: state === "closed" && end !== null ? new Date(Date.parse(ganttDay(end + 1)) - 1000).toISOString() : null,
});
/** Day numbers are days of December 2026, as in the Gantt demo. */
const demoSprints = [
  demoSprint("w50", "Week 50", "active", 7, 11, "Sprints: planning, the issue picker, and the Jira import"),
  demoSprint("w51", "Week 51", "planned", 14, 18, "Sprint reports"),
  demoSprint("w52", "Week 52", "planned", 21, 25),
  demoSprint("later", "Hardening", "planned", null, null),
  ...[49, 48, 47, 46, 45, 44, 43, 42, 41, 40].map((week, index) =>
    demoSprint(`w${week}`, `Week ${week}`, "closed", -index * 7, 4 - index * 7, index === 0 ? "Paste attachments, Tracker worklogs" : "")),
];
const demoSprintSettings = {
  ...demoSettings,
  priorities: [
    { id: "p4", name: "Urgent", icon: "bars-4", color: "#e5484d", position: 0 },
    { id: "p3", name: "High", icon: "bars-3", color: "#f07c2e", position: 1 },
    { id: "p2", name: "Medium", icon: "bars-2", color: "#e5b31a", position: 2 },
    { id: "p1", name: "Low", icon: "bars-1", color: null, position: 3 },
  ],
  tags: [{ id: "g1", name: "frontend", color: "#3b82f6" }, { id: "g2", name: "api", color: "#22c55e" }, { id: "g3", name: "jira", color: "#f59e0b" }],
} as unknown as IssueSettings;
const demoPeople = [
  { id: "u1", name: "Nikita Orlov" }, { id: "u2", name: "Marina Petrova" }, { id: "u3", name: "Ilya Kuznetsov" }, { id: "u4", name: "Dana Lee" },
];
let demoSprintNumber = 300;
/** `who` is a person's number in `demoPeople`, or 0 for nobody; `hours` is the estimate. */
const sprintIssue = (title: string, stateId: string, sprintIds: string[], who = 0, hours = 0, priorityId: string | null = null, tagIds: string[] = []) => {
  const number = ++demoSprintNumber;
  const person = demoPeople[who - 1];
  return demoIssue(number, title, stateId, number % 9, {
    sprintIds, priorityId, tagIds, estimateTime: hours ? hours * 3600 : null,
    assigneeId: person?.id ?? null, assignee: person ? { name: person.name, image: null } : null,
  });
};
/** Epics the sample issues belong to; a story stands in for a parent of another type. */
const demoEpics = [
  demoIssue(280, "Sprints: plan, run and close iterations", "s2", 4, { issueTypeId: "t4", sprintIds: [] }),
  demoIssue(281, "Sprints for agents", "s2", 6, { issueTypeId: "t4", sprintIds: [] }),
  demoIssue(282, "Reports", "s1", 30, { issueTypeId: "t1", sprintIds: [] }),
];
const sub = (parent: number, issue: IssueSummary): IssueSummary => ({ ...issue, parentId: `d${parent}`, issueTypeId: "t1" });
/** Title, hours, person, then for unfinished work the sprint it went on to ("" for none) and its status now. */
const demoWeek49: [string, number, number, string?, string?][] = [
  ["Paste a screenshot into a comment", 1, 1], ["Attachment previews in the peek", 1, 2], ["Worklogs from Tracker", 2, 3],
  ["Retry a failed upload", 1, 1], ["Keep the draft when the network drops", 1, 4], ["Name pasted files by date", 0.5, 2],
  ["Limit the size of a pasted image", 0.5, 2], ["Tracker worklog authors", 1, 3], ["Copy an issue link", 1, 4], ["Hide deleted attachments", 1, 1],
  ["Paste several files at once", 3, 1, "w50", "s3"], ["Edit a worklog from Tracker", 4, 3, "w50", "s3"], ["Upload progress in the list", 2, 2, "w50", "s2"],
  ["Preview for office files", 6, 2, "w50"], ["Worklog totals by person", 3, 4, "w51"], ["Drag files onto a card", 3, 1, "w51"],
  ["Compress large images", 2, 4, ""], ["Search in attachments", 4, 3, ""], ["Attachment captions", 1, 0, ""], ["Worklog report export", 2, 4, ""],
];
const demoSprintIssues = [
  sub(280, sprintIssue("Sprint picker on the issue", "s3", ["w50"], 2, 2, "p3", ["g1"])),
  sub(280, sprintIssue("Sprints from the Jira import", "s3", ["w50"], 3, 3, "p3", ["g3"])),
  sub(280, sprintIssue("Filter issues by sprint", "s3", ["w50"], 2, 1, "p2", ["g1"])),
  sub(280, sprintIssue("Burndown chart", "s2", ["w50"], 1, 0, "p3", ["g1"])),
  sub(281, sprintIssue("Sprint endpoints for agents", "s2", ["w50"], 4, 0, "p2", ["g2"])),
  sub(280, sprintIssue("Close a sprint and carry work over", "s1", ["w50"], 3, 5.5, "p2", ["g1", "g2", "g3"])),
  sub(281, sprintIssue("Sprint events in webhooks", "s1", ["w50"], 4, 0, "p1", ["g2"])),
  sub(282, sprintIssue("Sprint reports", "s1", ["w51"], 1, 16, "p2")),
  sub(282, sprintIssue("Velocity across sprints", "s1", ["w51"], 2, 8, "p1")),
  sprintIssue("Default sprint length", "s1", ["w51"], 0, 3),
  sub(282, sprintIssue("Estimates in the burndown", "s1", [], 0, 6, "p3", ["g1"])),
  sprintIssue("Dependency arrows on the Gantt chart", "s1", [], 2, 12, "p2", ["g1"]),
  sprintIssue("Wiki editor", "s2", [], 1, 20, "p2"),
  sub(281, sprintIssue("Rate limits for API tokens", "s1", [], 4, 4, "p2", ["g2"])),
  sprintIssue("Import parents from Jira", "s1", [], 3, 0, "p1", ["g3"]),
  sprintIssue("Overview widgets", "s1", [], 0, 0),
  ...demoEpics,
  // Week 49 closed with half of its twenty issues done. What was carried over went on: some of it is done by now.
  ...demoWeek49.map(([title, hours, who, next, stateNow]) => {
    const done = next === undefined;
    const issue = sprintIssue(title, stateNow ?? (done ? "s3" : "s1"), ["w49", ...(next ? [next] : [])], who, hours, done ? "p2" : "p1");
    return { ...issue, sprintResults: { w49: { outcome: done ? "done" as const : "open" as const, estimate: hours * 3600 } } };
  }),
  ...[48, 47, 46, 45, 44, 43, 42, 41, 40].flatMap((week) =>
    Array.from({ length: 6 + (week % 4) }, (_, index) =>
      sprintIssue(`Week ${week} work, part ${index + 1}`, index < 5 + (week % 3) ? "s3" : "s1", [`w${week}`], 1 + ((week + index) % 4), 2 + (index % 5), index < 5 + (week % 3) ? (index % 3 ? "p2" : "p3") : "p1"))),
];

function SprintsDemo() {
  const [query, setQuery] = useState("");
  const [sprints, setSprints] = useState(demoSprints);
  const [issues, setIssues] = useState(demoSprintIssues);
  const [selected, setSelected] = useState(["w49", "w50"]);
  const [message, setMessage] = useState("");
  const [opened, setOpened] = useState("");
  const wait = () => new Promise((resolve) => setTimeout(resolve, 300));
  return (
    <div className="flex flex-col gap-4">
      <div className="flex h-[720px] flex-col overflow-hidden rounded-xl bg-surface hairline" data-demo="sprints">
        <SprintsPage
          query={query}
          onQueryChange={setQuery}
          sprints={sprints}
          issues={issues}
          settings={demoSprintSettings}
          loading={false}
          selectedId={opened}
          onOpen={(sprint) => setMessage(`“Open in Issues” shows the Issues tab filtered to ${sprint.name}.`)}
          onOpenIssue={(id) => {
            setOpened(id);
            setMessage(`A click on a line opens ${issues.find((issue) => issue.id === id)?.key} over the page.`);
          }}
          onMoveIssue={async (issue, sprintIds) => {
            await wait();
            setIssues((list) => list.map((item) => (item.id === issue.id ? { ...item, sprintIds } : item)));
          }}
          onNotice={setMessage}
          onClosePeek={() => setOpened("")}
          peek={
            // The app shows the issue's conversation here; the sample only marks its place.
            opened ? (
              <div className="flex min-w-0 flex-1 flex-col gap-2 p-4">
                <div className="flex items-center gap-2">
                  <span className="mono text-xs text-ink-3">{issues.find((issue) => issue.id === opened)?.key}</span>
                  <span className="flex-1" />
                  <IconButton icon="close" label="Close issue" onClick={() => setOpened("")} />
                </div>
                <p className="text-base font-medium text-ink">{issues.find((issue) => issue.id === opened)?.title}</p>
                <p className="text-sm text-ink-3">The issue opens over the page, as on the board.</p>
              </div>
            ) : undefined
          }
          actions={{
            save: async (input) => {
              await wait();
              setSprints((list) =>
                input.id
                  ? list.map((sprint) => (sprint.id === input.id ? { ...sprint, ...input, id: sprint.id } : sprint))
                  : [...list, { ...demoSprint(`n${list.length}`, input.name, "planned", null, null, input.goal), startAt: input.startAt, endAt: input.endAt }]);
            },
            start: async (id) => {
              await wait();
              const running = sprints.find((sprint) => sprint.state === "active");
              if (running) throw new Error(`Close “${running.name}” before starting another sprint.`);
              setSprints((list) => list.map((sprint) => (sprint.id === id ? { ...sprint, state: "active" } : sprint)));
            },
            close: async (id, moveOpenTo) => {
              await wait();
              const open = issues.filter((issue) => issue.sprintIds?.includes(id) && issue.stateId !== "s3");
              setIssues((list) => list.map((issue) => {
                if (!issue.sprintIds?.includes(id)) return issue;
                const outcome = open.includes(issue) ? "open" as const : "done" as const;
                return {
                  ...issue,
                  sprintIds: outcome === "open" && moveOpenTo && !issue.sprintIds.includes(moveOpenTo) ? [...issue.sprintIds, moveOpenTo] : issue.sprintIds,
                  sprintResults: { ...issue.sprintResults, [id]: { outcome, estimate: issue.estimateTime ?? null } },
                };
              }));
              setSprints((list) => list.map((sprint) => (sprint.id === id ? { ...sprint, state: "closed", completedAt: ganttDay(9) } : sprint)));
              return moveOpenTo ? open.length : 0;
            },
            remove: async (id) => {
              await wait();
              setSprints((list) => list.filter((sprint) => sprint.id !== id));
            },
            burndown: async (id) => {
              await wait();
              const sprint = sprints.find((item) => item.id === id)!;
              // Sample history: the done issues were finished at a steady pace, and two joined on the second day.
              const mine = issues.filter((issue) => issue.sprintIds?.includes(id));
              const isDone = (issue: IssueSummary) => (issue.sprintResults?.[id] ? issue.sprintResults[id].outcome === "done" : issue.stateId === "s3");
              const pace = Math.min(22, 76 / Math.max(1, mine.filter(isDone).length));
              let finished = 0;
              const result = sprintBurndown(sprint, mine.map((issue, index) => ({
                addedAt: index >= mine.length - 2 && mine.length > 4 ? new Date(Date.parse(sprint.startAt!) + 30 * 3600_000).toISOString() : null,
                closedAt: isDone(issue) ? new Date(Date.parse(sprint.startAt!) + (++finished * pace + 6) * 3600_000).toISOString() : null,
              })), new Date(Date.UTC(2026, 11, 10, 15)));
              return result && { ...result, approximate: false };
            },
          }}
        />
      </div>
      <p role="status" className="min-h-4 text-xs text-ink-3">{message}</p>
      <dl className="grid w-[360px] grid-cols-[84px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-2 rounded-xl p-4 text-sm hairline">
        <dt className="text-ink-3">Sprints</dt>
        <dd className="m-0 min-w-0"><IssueSprints sprints={sprints} selected={selected} disabled={false} onChange={async (ids) => { await wait(); setSelected(ids); }} /></dd>
      </dl>
    </div>
  );
}

const boardIssue = (number: number, title: string, stateId: string, sprintIds: string[], extra: Partial<IssueSummary> = {}) =>
  // Newer issues higher up, as new issues land on top of a real board.
  ({ ...demoIssue(number, title, stateId, number % 7, { sprintIds, boardRank: -number * 1024, ...extra }), project: "demo" }) as unknown as TaskListItem;
const demoBoardIssues = [
  boardIssue(201, "Sprint picker on the issue", "s3", ["w50"], { parentId: "d280", issueTypeId: "t1" }),
  boardIssue(202, "Sprints from the Jira import", "s3", ["w50"], { parentId: "d280", issueTypeId: "t1" }),
  boardIssue(203, "Close a sprint and carry work over", "s2", ["w49", "w50"], { parentId: "d280", issueTypeId: "t1" }),
  boardIssue(204, "Burndown chart", "s2", ["w50"], { parentId: "d280", issueTypeId: "t2" }),
  boardIssue(205, "Sprint switch on the board", "s1", ["w50"], { parentId: "d280" }),
  boardIssue(206, "Sprint reports", "s1", ["w51"], { parentId: "d282", issueTypeId: "t1" }),
  boardIssue(207, "Velocity across sprints", "s1", ["w51"], { parentId: "d282", issueTypeId: "t1" }),
  boardIssue(208, "Dependency arrows on the Gantt chart", "s1", []),
  boardIssue(209, "Wiki editor", "s2", []),
  boardIssue(210, "Paste attachments", "s3", ["w49"]),
];

function SprintBoardDemo() {
  const [issues, setIssues] = useState(demoBoardIssues);
  const [filter, setFilter] = useState<TaskFilters>(defaultTaskFilters);
  const [query, setQuery] = useState("");
  const settings = { ...demoSettings, sprints: demoSprints };
  const tasks = issues.filter(
    (issue) =>
      (filter.sprint !== "active" || !!issue.sprintIds?.includes("w50")) &&
      (!filter.sprint || filter.sprint === "active" || !!issue.sprintIds?.includes(filter.sprint)) &&
      `${issue.key} ${issue.title}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <div className="@container/page flex h-[420px] flex-col overflow-hidden rounded-xl bg-surface hairline" data-demo="sprint-board">
      <IssueBoard
        project={{ id: "demo", name: "Spectron", key: "SPC", initial: "S", logo: null, url: null, role: "owner" }}
        tasks={tasks}
        // The parents are not on the board: a card names its parent all the same.
        issues={[...issues, ...demoEpics]}
        settings={settings}
        doneLimit={10}
        selectedId=""
        query={query}
        filter={filter}
        onQueryChange={setQuery}
        onFilterChange={setFilter}
        onClearFilters={() => { setQuery(""); setFilter(defaultTaskFilters); }}
        onOpen={() => {}}
        onMove={async (item, stateId) => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          setIssues((list) => list.map((issue) => (issue.id === item.id ? { ...issue, stateId } : issue)));
        }}
        onReorder={async (item, place) => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          setIssues((list) => {
            // The demo spaces the whole column out again; the server only writes the moved issue.
            const stateId = list.find((issue) => issue.id === item.id)?.stateId;
            const column = list.filter((issue) => issue.stateId === stateId && issue.id !== item.id).sort(compareBoardRank);
            const index =
              place.edge === "top" ? 0
              : place.edge === "bottom" ? column.length
              : place.after ? column.findIndex((issue) => issue.id === place.after) + 1
              : column.findIndex((issue) => issue.id === place.before);
            const order = [...column.slice(0, index).map((issue) => issue.id), item.id, ...column.slice(index).map((issue) => issue.id)];
            return list.map((issue) => (order.includes(issue.id) ? { ...issue, boardRank: (order.indexOf(issue.id) + 1) * 1024 } : issue));
          });
        }}
        onNewIssue={() => {}}
      />
    </div>
  );
}

function ParentPickerDemo() {
  const [issues, setIssues] = useState(demoIssues);
  const issue = issues.find(i => i.id === "d151")!;
  const [opened, setOpened] = useState("");
  return (
    <div className="flex flex-col gap-2">
    <dl className="grid w-[360px] grid-cols-[84px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-2 rounded-xl p-4 text-sm hairline">
      <dt className="text-ink-3">Status</dt>
      <dd className="flex items-center gap-1.5 text-ink"><StatusDot trigger="opened" size={7} /> Backlog</dd>
      <dt className="text-ink-3">Parent</dt>
      <dd className="min-w-0">
        <ParentIssuePicker issue={issue} issues={issues} settings={demoSettings} onOpen={parent => setOpened(`The arrow opens ${parent.key} in the app.`)} onChange={async parentId => {
          // SPC-118 fails, to show how the picker reports a rejected save.
          if (parentId === "d118") throw new Error("Could not save: SPC-118 was moved to another project.");
          setIssues(list => list.map(i => i.id === issue.id ? { ...i, parentId } : i));
        }} />
      </dd>
      <dt className="text-ink-3">Assignee</dt>
      <dd className="text-ink-2">Unassigned</dd>
    </dl>
    <p role="status" className="min-h-4 text-xs text-ink-3">{opened}</p>
    </div>
  );
}

const demoReleases: ReleaseNote[] = [
  {
    version: "0.9.0",
    date: "2026-12-14",
    title: "Sub-issues and quieter notifications",
    summary: "",
    items: [
      { title: "Break work into sub-issues", body: "Add sub-issues from the issue card. Their progress shows next to the parent in every list." },
      { title: "Smaller improvements", body: "- Flow groups replies from one thread.\n- Board cards show the assignee." },
    ],
  },
  {
    version: "0.8.0",
    date: "2026-12-02",
    title: "Release notes, faster lists and a parent picker",
    summary: "",
    items: [
      { title: "Choose a parent issue by searching", body: "The Parent field opens a search. Type a key or a word from the title and pick with Enter." },
    ],
  },
];

const sidebarProjects = [
  { role: "owner" as const, id: "p1", name: "Spectron", key: "SPC", initial: "S", logo: null, url: null },
  { role: "member" as const, id: "p2", name: "Website", key: "WEB", initial: "W", logo: null, url: null },
  // Enough to overflow the 440px demo: the list scrolls, the footer stays put.
  ...["Mobile app", "Billing", "Design system", "Docs", "Infra", "Growth"].map((name, index) => ({
    role: "member" as const,
    id: `p${index + 3}`,
    name,
    key: name.slice(0, 3).toUpperCase(),
    initial: name.slice(0, 1),
    logo: null,
    url: null,
  })),
];

function DemoSidebar({ collapsed, update, onOpenNotes }: { collapsed: boolean; update?: string; onOpenNotes: () => void }) {
  return (
    <div className={cn("h-[440px] overflow-hidden rounded-xl hairline [&>aside]:h-full", collapsed ? "w-16" : "w-[236px]")}>
      <Sidebar
        collapsed={collapsed}
        project="p1"
        projects={sidebarProjects}
        isFlow
        unreadCount={3}
        onSelectProject={() => {}}
        onSelectFlow={() => {}}
        onCreateProject={() => {}}
        onOpenOverview={() => {}}
        footer={<VersionSlot version="0.8.0" update={update} collapsed={collapsed} onOpenNotes={onOpenNotes} onReload={() => {}} />}
        accountMenu={<AccountMenu name="Nikita" email="nikita@example.com" theme="light" collapsed={collapsed} onThemeChange={() => {}} onAction={() => {}} />}
      />
    </div>
  );
}

function ReleaseNotesDemo({ releases }: { releases?: { notes: ReleaseNote[]; resolveImage: (path: string) => string } | undefined }) {
  const notes = releases?.notes.length ? releases.notes : demoReleases;
  const [dialog, setDialog] = useState<"new" | "all" | null>(null);
  const label = "text-xs text-ink-3";
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start gap-6">
        <figure className="m-0 flex flex-col gap-2">
          <DemoSidebar collapsed={false} onOpenNotes={() => setDialog("all")} />
          <figcaption className={label}>Current version</figcaption>
        </figure>
        <figure className="m-0 flex flex-col gap-2">
          <DemoSidebar collapsed={false} update="0.9.0" onOpenNotes={() => setDialog("all")} />
          <figcaption className={label}>Newer version deployed</figcaption>
        </figure>
        <figure className="m-0 flex flex-col gap-2">
          <DemoSidebar collapsed onOpenNotes={() => setDialog("all")} />
          <figcaption className={label}>Rail</figcaption>
        </figure>
        <figure className="m-0 flex flex-col gap-2">
          <DemoSidebar collapsed update="0.9.0" onOpenNotes={() => setDialog("all")} />
          <figcaption className={label}>Rail, update</figcaption>
        </figure>
      </div>
      <div className="flex gap-2">
        <Button variant="secondary" onClick={() => setDialog("new")}>Open What’s new</Button>
        <Button variant="ghost" onClick={() => setDialog("all")}>Open all release notes</Button>
      </div>
      {dialog && (
        <ReleaseNotesDialog
          key={dialog}
          mode={dialog}
          notes={dialog === "new" ? notes.slice(0, 1) : notes}
          resolveImage={releases?.resolveImage}
          onClose={() => setDialog(null)}
          onShowAll={() => setDialog("all")}
        />
      )}
    </div>
  );
}
