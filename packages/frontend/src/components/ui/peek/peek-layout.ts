/**
 * Where the issue window sits and how big it is, kept free of React so it can
 * be tested.
 *
 * The window is docked to the right side of its view (`sidebar`) or floats
 * over the page (`modal`). Either can be maximized: almost the whole screen,
 * for small displays. What the person chose is remembered per browser.
 */

export type PeekMode = "sidebar" | "modal";
export type Rect = { x: number; y: number; width: number; height: number };
export type Size = { width: number; height: number };
export type PeekLayout = {
  mode: PeekMode;
  maximized: boolean;
  /** Width of the docked window, before it is fitted to its view. */
  sidebarWidth: number;
  /** The floating window; null until it is first moved or resized, when it sits centered. */
  modal: Rect | null;
};

export const peekDefaultWidth = 680;
export const peekMinWidth = 420;
/** The least of the view a docked window leaves visible; narrower than this it takes the whole view. */
export const peekViewRemainder = 160;
export const modalMinSize: Size = { width: 440, height: 360 };
export const modalDefaultSize: Size = { width: 920, height: 760 };
/** Space kept between a maximized or default-sized window and the edges of the screen. */
const screenMargin = 16;
/** How much of the floating window's header always stays on screen, so it can be dragged back. */
const reachable = 160;
const headerHeight = 48;

export const defaultPeekLayout: PeekLayout = { mode: "sidebar", maximized: false, sidebarWidth: peekDefaultWidth, modal: null };

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A stored layout, or the default for anything that is missing or malformed. */
export function parsePeekLayout(raw: string | null | undefined): PeekLayout {
  try {
    const value: unknown = JSON.parse(raw || "null");
    if (!value || typeof value !== "object") return defaultPeekLayout;
    const { mode, maximized, sidebarWidth, modal } = value as Record<string, unknown>;
    const rect = modal as Partial<Rect> | null | undefined;
    return {
      mode: mode === "modal" ? "modal" : "sidebar",
      maximized: maximized === true,
      sidebarWidth: finite(sidebarWidth) && sidebarWidth > 0 ? sidebarWidth : peekDefaultWidth,
      modal:
        rect && finite(rect.x) && finite(rect.y) && finite(rect.width) && finite(rect.height) && rect.width > 0 && rect.height > 0
          ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
          : null,
    };
  } catch {
    return defaultPeekLayout;
  }
}

/**
 * The docked window's width inside a view `container` pixels wide. A view too
 * narrow to show anything beside the window gives all of itself to it.
 */
export function sidebarWidthIn(width: number, container: number): number {
  if (container <= peekMinWidth + peekViewRemainder) return container;
  return Math.round(Math.max(peekMinWidth, Math.min(width, container - peekViewRemainder)));
}

/** Almost the whole screen. */
export function maximizedRect(viewport: Size): Rect {
  const margin = viewport.width < 720 ? 8 : screenMargin;
  return { x: margin, y: margin, width: Math.max(0, viewport.width - margin * 2), height: Math.max(0, viewport.height - margin * 2) };
}

/** The floating window before anyone moved it: centered, a little above the middle. */
export function defaultModalRect(viewport: Size): Rect {
  // A screen too small for the margin gives it up rather than the window's minimum size.
  const width = Math.max(Math.min(modalDefaultSize.width, viewport.width - screenMargin * 2), Math.min(modalMinSize.width, viewport.width));
  const height = Math.max(Math.min(modalDefaultSize.height, viewport.height - screenMargin * 2), Math.min(modalMinSize.height, viewport.height));
  const margin = Math.min(screenMargin, viewport.height - height);
  return fitModalRect({ x: (viewport.width - width) / 2, y: Math.max(margin, (viewport.height - height) * 0.4), width, height }, viewport);
}

/**
 * A floating window that fits the screen: no larger than it, no smaller than
 * the minimum (unless the screen is), and with enough of its header on screen
 * to grab. It may hang over the left, right and bottom edges, as desktop
 * windows do.
 */
export function fitModalRect(rect: Rect, viewport: Size): Rect {
  const width = Math.round(Math.min(Math.max(rect.width, Math.min(modalMinSize.width, viewport.width)), viewport.width));
  const height = Math.round(Math.min(Math.max(rect.height, Math.min(modalMinSize.height, viewport.height)), viewport.height));
  const keep = Math.min(reachable, width);
  const x = Math.round(Math.min(Math.max(rect.x, keep - width), viewport.width - keep));
  const y = Math.round(Math.min(Math.max(rect.y, 0), Math.max(0, viewport.height - headerHeight)));
  return { x, y, width, height };
}

/** Which edges a resize handle moves: "n", "se", "w"… */
export type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export const resizeEdges: ResizeEdge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

/**
 * The floating window after dragging one of its edges or corners by
 * (`dx`, `dy`). The opposite edges stay where they are; an edge stops at the
 * minimum size and at the screen's edge.
 */
export function resizeModalRect(rect: Rect, edge: ResizeEdge, dx: number, dy: number, viewport: Size): Rect {
  const minWidth = Math.min(modalMinSize.width, viewport.width);
  const minHeight = Math.min(modalMinSize.height, viewport.height);
  let left = rect.x, top = rect.y, right = rect.x + rect.width, bottom = rect.y + rect.height;
  if (edge.includes("w")) left = Math.max(Math.min(left + dx, right - minWidth), Math.min(0, left));
  if (edge.includes("e")) right = Math.min(Math.max(right + dx, left + minWidth), Math.max(viewport.width, right));
  if (edge.includes("n")) top = Math.max(Math.min(top + dy, bottom - minHeight), 0);
  if (edge.includes("s")) bottom = Math.min(Math.max(bottom + dy, top + minHeight), Math.max(viewport.height, bottom));
  return { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) };
}

/** The floating window after dragging it by its header. */
export function moveModalRect(rect: Rect, dx: number, dy: number, viewport: Size): Rect {
  return fitModalRect({ ...rect, x: rect.x + dx, y: rect.y + dy }, viewport);
}
