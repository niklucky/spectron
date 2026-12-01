import type { KeyboardEvent } from "react";

/**
 * Arrow-key focus for a set of buttons that share one Tab stop. Call it from
 * the container's `onKeyDown`; the focused button becomes the Tab stop.
 * Returns whether it handled the key.
 */
export function rovingFocus(event: KeyboardEvent<HTMLElement>, selector = "button:not(:disabled)") {
  const keys: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  if (!(event.key in keys) && event.key !== "Home" && event.key !== "End") return false;
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)];
  if (!items.length) return false;
  const from = items.indexOf(document.activeElement as HTMLElement);
  const to =
    event.key === "Home" ? 0
    : event.key === "End" ? items.length - 1
    : from < 0 ? 0
    : (from + keys[event.key]! + items.length) % items.length;
  event.preventDefault();
  for (const item of items) item.tabIndex = item === items[to] ? 0 : -1;
  items[to]!.focus();
  return true;
}

/** Leaves one Tab stop in `container`: the current one, the pressed one or the first. */
export function keepOneTabStop(container: HTMLElement | null, selector = "button:not(:disabled)") {
  if (!container) return;
  const items = [...container.querySelectorAll<HTMLElement>(selector)];
  const stop = items.find((item) => item === document.activeElement)
    ?? items.find((item) => item.getAttribute("aria-pressed") === "true")
    ?? items[0];
  for (const item of items) item.tabIndex = item === stop ? 0 : -1;
}
