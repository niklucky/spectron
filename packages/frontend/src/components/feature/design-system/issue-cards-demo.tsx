import { useState } from "react";
import { BoardCard } from "../board";
import { TaskItem, type IssueMarkFields } from "../task/task-item";
import type { Project, TaskListItem } from "../task/types";
import { demoSettings } from "./issue-window-demo";

const project: Project = { role: "owner", id: "demo", name: "Spectron", key: "SPC", initial: "S", logo: null, url: null };
const now = Date.parse("2026-12-04T12:00:00Z");

const card = (number: number, title: string, extra: Partial<TaskListItem> = {}): TaskListItem =>
  ({
    id: `c${number}`, projectId: "demo", project: "demo", parentId: null, number, key: `SPC-${number}`, title, description: "",
    authorId: "u1", assigneeId: null, assignee: null, stateId: "s2", status: "In progress", statusTrigger: "in_progress", stateColor: null,
    priorityId: null, issueTypeId: "t1", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-12-04T09:47:00Z", deletedAt: null,
    readState: null, ...extra,
  }) as unknown as TaskListItem;

const firstCards = [
  card(142, "Issue window: sidebar, modal, maximize", {
    issueTypeId: "t3", priorityId: "p3", tagIds: ["g1", "g2"], finishAt: "2026-12-10T00:00:00.000Z", attachmentCount: 2,
    assignee: { id: "u2", name: "Marina Petrova", image: null },
    lastActivity: { actorName: "Marina Petrova", actorImage: null, preview: "Pushed the resize handles, ready for a look", createdAt: "2026-12-04T11:04:00Z" },
  } as Partial<TaskListItem>),
  card(139, "Jira sync: comments published twice after reconnect", {
    issueTypeId: "t2", priorityId: "p4", assignee: { id: "u3", name: "Ilya Kuznetsov", image: null },
    lastActivity: { actorName: "Ilya Kuznetsov", actorImage: null, preview: "Reproduced on staging", createdAt: "2026-12-04T10:52:00Z" },
  } as Partial<TaskListItem>),
  card(131, "Board card covers from the first image attachment", { issueTypeId: "t1", parentId: "c120", description: "Show the first image attachment as the card cover." }),
];
/** The parent of the last card: not a card itself, as on a board that filters epics out. */
const epic = { id: "c120", key: "SPC-120", title: "Kanban board", issueTypeId: "t4" };

function useCards() {
  const [cards, setCards] = useState(firstCards);
  const update = (item: TaskListItem, fields: IssueMarkFields) =>
    new Promise<void>((resolve) =>
      setTimeout(() => {
        setCards((rows) => rows.map((row) => (row.id === item.id ? { ...row, ...fields } : row)));
        resolve();
      }, 300),
    );
  return [cards, update] as const;
}

// Snooze is only shown here: its button covers the time on hover, next to the priority.
const snoozeActions = { snooze: async () => {}, unsnooze: async () => {} };

/** Board cards and list rows on sample data; type and priority change on click. */
export function IssueCardsDemo() {
  const [cards, update] = useCards();
  return (
    <div className="grid gap-6 md:grid-cols-[288px_340px]">
      <div className="flex flex-col gap-2 rounded-xl bg-surface-2 p-2" data-demo="board">
        {cards.map((item) => (
          <BoardCard key={item.id} item={item} settings={demoSettings} parent={item.parentId === epic.id ? epic : undefined} onOpenParent={() => {}} draggable={false} onOpen={() => {}} onUpdate={(fields) => update(item, fields)} />
        ))}
      </div>
      <div className="rounded-xl bg-surface p-2 hairline" data-demo="flow">
        {cards.map((item) => (
          <TaskItem
            key={item.id}
            item={item}
            project={project}
            isFlow
            selectedId={cards[0]!.id}
            onSelect={() => {}}
            now={now}
            settings={demoSettings}
            onUpdate={(fields) => update(item, fields)}
            snoozeActions={snoozeActions}
          />
        ))}
      </div>
    </div>
  );
}
