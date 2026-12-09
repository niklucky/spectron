import { useState, type DragEvent } from "react";

export const fileDropOutline = "outline-2 -outline-offset-4 outline-dashed outline-accent";

export function useFileDrop(canDrop: () => boolean, onFiles: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false);

  function isFileDrag(event: DragEvent) {
    // Events from a React portal can bubble here from outside the drop area.
    return event.currentTarget.contains(event.target as Node) && event.dataTransfer.types.includes("Files");
  }

  function canDropHere(event: DragEvent) {
    const layer = event.target instanceof Element
      ? event.target.closest("dialog[open], [aria-modal='true']:not([data-peek-panel]), :popover-open")
      : null;
    return (!layer || !event.currentTarget.contains(layer)) && canDrop();
  }

  return {
    dragging,
    dropHandlers: {
      onDragOver(event: DragEvent) {
        if (!isFileDrag(event)) return;
        const claimed = event.defaultPrevented;
        const allowed = canDropHere(event);
        if (!claimed) {
          event.preventDefault();
          event.dataTransfer.dropEffect = allowed ? "copy" : "none";
        }
        setDragging(!claimed && allowed);
      },
      onDragLeave(event: DragEvent) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      },
      onDrop(event: DragEvent) {
        if (!isFileDrag(event)) return;
        const handled = event.defaultPrevented;
        event.preventDefault();
        setDragging(false);
        if (handled || !canDropHere(event)) return;
        const files = Array.from(event.dataTransfer.files);
        if (files.length) onFiles(files);
      },
    },
  };
}
