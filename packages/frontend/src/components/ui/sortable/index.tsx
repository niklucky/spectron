import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type HTMLAttributes,
  type KeyboardEvent,
} from "react";
import { Icon } from "../icon";
import { cn } from "../cn";

const dragType = "application/x-spectron-sortable";

function moveTo(order: string[], id: string, index: number) {
  const next = order.filter((item) => item !== id);
  next.splice(Math.max(0, Math.min(index, next.length)), 0, id);
  return next;
}

/**
 * Reorders a list by dragging a handle, or with the arrow keys on the
 * handle. Rows move while dragging; `onReorder` receives the new id order
 * once on drop. The shown order is kept until `items` arrive in a new order,
 * so a save followed by a reload does not flicker back.
 */
export function useSortable<T>({
  items,
  getId,
  getLabel,
  onReorder,
  disabled = false,
}: {
  items: readonly T[];
  getId: (item: T) => string;
  /** Names an item in announcements, e.g. "Moved Bug to position 2 of 5". */
  getLabel: (item: T) => string;
  onReorder: (ids: string[]) => void | Promise<void>;
  disabled?: boolean | undefined;
}) {
  const ids = items.map(getId);
  const key = ids.join("\n");
  const [order, setOrder] = useState<string[] | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [saving, setSaving] = useState(false);
  const dropped = useRef(false);
  const handles = useRef(new Map<string, HTMLElement>());

  // New data from the server replaces the optimistic order.
  useEffect(() => {
    if (!dragId) setOrder(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const byId = new Map(items.map((item) => [getId(item), item]));
  const current = order
    ? [...order.filter((id) => byId.has(id)), ...ids.filter((id) => !order.includes(id))]
    : ids;
  const sorted = current.map((id) => byId.get(id)!);

  async function commit(next: string[]) {
    if (next.join("\n") === key) {
      setOrder(null);
      return;
    }
    setOrder(next);
    setSaving(true);
    try {
      await onReorder(next);
    } catch {
      setOrder(null);
    } finally {
      setSaving(false);
    }
  }

  function move(id: string, delta: number) {
    if (saving) return;
    const from = current.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= current.length) return;
    const next = moveTo(current, id, to);
    setAnnouncement(`Moved ${getLabel(byId.get(id)!)} to position ${to + 1} of ${current.length}.`);
    void commit(next);
    // The handle re-renders in its new row; keep focus on it.
    requestAnimationFrame(() => handles.current.get(id)?.focus());
  }

  const enabled = !disabled && items.length > 1;
  const ready = enabled && !saving;

  return {
    /** Items in the order to render. */
    items: sorted,
    dragId,
    enabled,
    saving,
    announcement,
    /** Spread on each row, including rows that are not draggable themselves. */
    rowProps: (id: string): HTMLAttributes<HTMLElement> & { "data-dragging"?: true } => ({
      ...(dragId === id ? { "data-dragging": true as const } : {}),
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!dragId || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (id === dragId) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const after = event.clientY > rect.top + rect.height / 2;
        const without = current.filter((item) => item !== dragId);
        const next = moveTo(current, dragId, without.indexOf(id) + (after ? 1 : 0));
        if (next.join("\n") !== current.join("\n")) setOrder(next);
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (!dragId || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        dropped.current = true;
        void commit(current);
      },
    }),
    /**
     * Spread on the drag handle. It is a focusable span, not a button:
     * Firefox never starts a drag from a button.
     */
    handleProps: (id: string): HTMLAttributes<HTMLElement> & { ref: (node: HTMLElement | null) => void; draggable: boolean } => ({
      ref: (node) => {
        if (node) handles.current.set(id, node);
        else handles.current.delete(id);
      },
      role: "button",
      tabIndex: enabled ? 0 : -1,
      draggable: ready,
      "aria-disabled": !ready || undefined,
      "aria-label": `Reorder ${byId.has(id) ? getLabel(byId.get(id)!) : ""}`.trim(),
      "aria-roledescription": "sortable handle",
      "aria-keyshortcuts": "ArrowUp ArrowDown",
      title: "Drag to reorder, or use the arrow keys",
      onDragStart: (event: DragEvent<HTMLElement>) => {
        if (!ready) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(dragType, id);
        event.dataTransfer.setData("text/plain", byId.has(id) ? getLabel(byId.get(id)!) : id);
        // Drag the whole row, not just the handle.
        const row = event.currentTarget.closest<HTMLElement>("[data-sortable-row]");
        if (row) {
          const rect = row.getBoundingClientRect();
          event.dataTransfer.setDragImage(row, event.clientX - rect.left, event.clientY - rect.top);
        }
        dropped.current = false;
        setOrder(current);
        setDragId(id);
      },
      onDragEnd: () => {
        setDragId(null);
        // Dropped outside the list, or cancelled with Escape.
        if (!dropped.current) setOrder(null);
      },
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        move(id, event.key === "ArrowUp" ? -1 : 1);
      },
    }),
  };
}

/**
 * Six-dot handle, shown on hover of the enclosing `group/row`; pass
 * `handleProps(id)`. Hidden entirely when there is nothing to reorder.
 */
export function SortHandle({
  className = "",
  ...props
}: HTMLAttributes<HTMLElement> & { ref?: ((node: HTMLElement | null) => void) | undefined; draggable?: boolean | undefined }) {
  return (
    <span
      {...props}
      className={cn(
        "inline-grid size-6 place-items-center rounded-sm text-ink-3 outline-none transition-[opacity,color] focus-visible:ring-2 focus-visible:ring-accent",
        "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
        props.tabIndex === -1 ? "invisible" : props["aria-disabled"] ? "cursor-progress" : "cursor-grab hover:text-ink-2 active:cursor-grabbing",
        className,
      )}
    >
      <Icon name="grip" size={14} />
    </span>
  );
}

/** Polite live region for keyboard moves. */
export function SortAnnouncer({ message }: { message: string }) {
  return (
    <span role="status" aria-live="polite" className="sr-only">
      {message}
    </span>
  );
}
