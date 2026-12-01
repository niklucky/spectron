import {
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
  type HTMLAttributes,
  type KeyboardEvent,
} from "react";
import { Icon } from "../icon";
import { cn } from "../cn";
import { popoverPanelClass, useAnchoredPanel } from "../popover";
import { rovingFocus } from "../roving";

const dragType = "application/x-spectron-sortable";

function placed(order: string[], id: string, index: number) {
  const next = order.filter((item) => item !== id);
  next.splice(Math.max(0, Math.min(index, next.length)), 0, id);
  return next;
}

export type SortMove = {
  /** The item that moved. */
  id: string;
  /** The item it now sits before, or null at the end. */
  beforeId: string | null;
  /** The whole new order. */
  ids: string[];
};
export type SortAction = { label: string; disabled: boolean; run: () => void };

/**
 * Reorders a list by dragging a handle, with the arrow keys on the handle, or
 * from the handle's menu. Rows move while dragging; `onMove` gets each move
 * once. It should resolve after `items` show the saved order: until then the
 * shown order is kept and the handles wait, so a reload cannot flicker back.
 */
export function useSortable<T>({
  items,
  getId,
  getLabel,
  onMove,
  disabled = false,
  waiting = false,
}: {
  items: readonly T[];
  getId: (item: T) => string;
  /** Names an item in announcements, e.g. "Moved Bug to position 2 of 5". */
  getLabel: (item: T) => string;
  onMove: (move: SortMove) => void | Promise<void>;
  disabled?: boolean | undefined;
  /** Handles stay visible but wait, e.g. while the shown order may be stale. */
  waiting?: boolean | undefined;
}) {
  const ids = items.map(getId);
  const key = ids.join("\n");
  const [order, setOrder] = useState<string[] | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const dropped = useRef(false);
  const dragStart = useRef<string[]>([]);
  const handles = useRef(new Map<string, HTMLElement>());

  // New data from the server replaces the optimistic order, unless a move is
  // still saving: its own reload settles that.
  useEffect(() => {
    if (!dragId && !busy.current) setOrder(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const byId = new Map(items.map((item) => [getId(item), item]));
  const current = order
    ? [...order.filter((id) => byId.has(id)), ...ids.filter((id) => !order.includes(id))]
    : ids;
  const sorted = current.map((id) => byId.get(id)!);
  const labelOf = (id: string) => (byId.has(id) ? getLabel(byId.get(id)!) : "");

  /** Saves `next` unless it matches `from`, the order the user saw before moving. */
  async function commit(next: string[], id: string, from: string[]) {
    if (next.join("\n") === from.join("\n")) {
      if (!busy.current) setOrder(null);
      return;
    }
    setOrder(next);
    busy.current = true;
    setSaving(true);
    try {
      await onMove({ id, beforeId: next[next.indexOf(id) + 1] ?? null, ids: next });
    } catch {
      // The caller reports the error; show the stored order again.
    } finally {
      busy.current = false;
      setOrder(null);
      setSaving(false);
    }
  }

  function moveTo(id: string, index: number) {
    if (busy.current || waiting) return;
    const from = current.indexOf(id);
    if (from < 0) return;
    const to = Math.max(0, Math.min(index, current.length - 1));
    if (to === from) return;
    setAnnouncement(`Moved ${labelOf(id)} to position ${to + 1} of ${current.length}.`);
    void commit(placed(current, id, to), id, current);
    // The handle re-renders in its new row; keep focus on it.
    requestAnimationFrame(() => handles.current.get(id)?.focus());
  }

  const enabled = !disabled && items.length > 1;
  const ready = enabled && !saving && !waiting;

  return {
    /** Items in the order to render. */
    items: sorted,
    dragId,
    enabled,
    saving,
    announcement,
    /** The handle menu's moves, for people who cannot drag. */
    actions: (id: string): SortAction[] => {
      const index = current.indexOf(id);
      const last = current.length - 1;
      return [
        { label: "Move to top", disabled: !ready || index <= 0, run: () => moveTo(id, 0) },
        { label: "Move up", disabled: !ready || index <= 0, run: () => moveTo(id, index - 1) },
        { label: "Move down", disabled: !ready || index >= last, run: () => moveTo(id, index + 1) },
        { label: "Move to bottom", disabled: !ready || index >= last, run: () => moveTo(id, last) },
      ];
    },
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
        const next = placed(current, dragId, without.indexOf(id) + (after ? 1 : 0));
        if (next.join("\n") !== current.join("\n")) setOrder(next);
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (!dragId || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        dropped.current = true;
        const moved = current.indexOf(dragId);
        setAnnouncement(`Moved ${labelOf(dragId)} to position ${moved + 1} of ${current.length}.`);
        void commit(current, dragId, dragStart.current);
      },
    }),
    /**
     * Spread on the drag handle. It is a focusable span, not a button:
     * Firefox never starts a drag from a button.
     */
    handleProps: (id: string): SortHandleProps => ({
      ref: (node) => {
        if (node) handles.current.set(id, node);
        else handles.current.delete(id);
      },
      role: "button",
      tabIndex: enabled ? 0 : -1,
      draggable: ready,
      "aria-disabled": !ready || undefined,
      "aria-label": `Reorder ${labelOf(id)}`.trim(),
      "aria-keyshortcuts": "ArrowUp ArrowDown",
      title: "Drag to reorder, or click for options",
      onDragStart: (event: DragEvent<HTMLElement>) => {
        if (!ready) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(dragType, id);
        event.dataTransfer.setData("text/plain", labelOf(id) || id);
        // Drag the whole row, not just the handle.
        const row = event.currentTarget.closest<HTMLElement>("[data-sortable-row]");
        if (row) {
          const rect = row.getBoundingClientRect();
          event.dataTransfer.setDragImage(row, event.clientX - rect.left, event.clientY - rect.top);
        }
        dropped.current = false;
        dragStart.current = current;
        setOrder(current);
        setDragId(id);
      },
      onDragEnd: () => {
        setDragId(null);
        // Dropped outside the list, or cancelled with Escape.
        if (!dropped.current && !busy.current) setOrder(null);
      },
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        moveTo(id, current.indexOf(id) + (event.key === "ArrowUp" ? -1 : 1));
      },
    }),
  };
}

type SortHandleProps = HTMLAttributes<HTMLElement> & {
  ref?: ((node: HTMLElement | null) => void) | undefined;
  draggable?: boolean | undefined;
};

/**
 * Six-dot handle, shown on hover of the enclosing `group/row`; pass
 * `handleProps(id)` and `actions(id)`. Clicking it, or Enter and Space, opens
 * a menu of moves. Hidden entirely when there is nothing to reorder.
 */
export function SortHandle({
  className = "",
  actions,
  ...props
}: SortHandleProps & { actions: SortAction[] }) {
  const menuId = useId();
  const menu = useAnchoredPanel(168);
  const handleRef = useRef<HTMLElement | null>(null);
  const unavailable = props.tabIndex === -1 || !!props["aria-disabled"];
  const openMenu = (element: HTMLElement) => {
    if (!unavailable && !menu.open) menu.show(element);
  };
  return (
    <>
      <span
        {...props}
        ref={(node) => {
          handleRef.current = node;
          props.ref?.(node);
        }}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        aria-controls={menuId}
        onClick={(event) => openMenu(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openMenu(event.currentTarget);
            return;
          }
          props.onKeyDown?.(event);
        }}
        className={cn(
          "inline-grid size-6 place-items-center rounded-sm text-ink-3 outline-none transition-[opacity,color] focus-visible:ring-2 focus-visible:ring-accent",
          "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100",
          props.tabIndex === -1 ? "invisible" : props["aria-disabled"] ? "cursor-progress" : "cursor-grab hover:text-ink-2 active:cursor-grabbing",
          className,
        )}
      >
        <Icon name="grip" size={14} />
      </span>
      <div
        {...menu.panelProps}
        id={menuId}
        role="menu"
        aria-label={props["aria-label"]}
        className={cn(popoverPanelClass, "p-1")}
        onKeyDown={(event) => {
          menu.panelProps.onKeyDown(event);
          if (event.key === "Tab") {
            // Tab leaves a menu: close it and carry on from the handle.
            event.preventDefault();
            const handle = handleRef.current;
            menu.close();
            if (handle) focusNextTabbable(handle, event.shiftKey ? -1 : 1);
            return;
          }
          rovingFocus(event, "[role=menuitem]:not(:disabled)");
        }}
      >
        {menu.open &&
          actions.map((action) => (
            <button
              key={action.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              disabled={action.disabled}
              className="flex h-8 w-full items-center rounded-md px-2.5 text-left text-sm text-ink hover:not-disabled:bg-surface-3 focus-visible:bg-surface-3 focus-visible:outline-none disabled:text-ink-3"
              onClick={() => {
                menu.close();
                action.run();
              }}
            >
              {action.label}
            </button>
          ))}
      </div>
    </>
  );
}

const tabbableSelector = "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]";

/** Focuses the tabbable element after (or before) `from` in document order. */
function focusNextTabbable(from: HTMLElement, step: 1 | -1) {
  const all = [...document.querySelectorAll<HTMLElement>(tabbableSelector)].filter(
    (element) => element.tabIndex >= 0 && element.getClientRects().length > 0 && !element.closest("[popover]:not(:popover-open)"),
  );
  const index = all.indexOf(from);
  if (index >= 0) all[index + step]?.focus();
}

/** Polite live region for keyboard moves. */
export function SortAnnouncer({ message }: { message: string }) {
  return (
    <span role="status" aria-live="polite" className="sr-only">
      {message}
    </span>
  );
}
