import { useSyncExternalStore } from "react";

/**
 * The width under which the app is laid out for a phone: one column at a
 * time, the bottom bar instead of the sidebar, issues on the whole screen.
 * The same query as Tailwind's `max-[700px]:`, which leaves 700px itself to
 * the wider layout; a stylesheet's own rule for phones must use it too.
 */
const query = "(width < 700px)";
const subscribe = (listener: () => void) => {
  const media = window.matchMedia(query);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
};

/** Whether the window is phone-sized right now. */
export const usePhone = () =>
  useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
