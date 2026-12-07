import { useSyncExternalStore } from "react";

/**
 * The width under which the app is laid out for a phone: one column at a
 * time, the bottom bar instead of the sidebar, issues on the whole screen.
 * Stylesheets use the same number as `max-[700px]:`.
 */
export const phoneMaxWidth = 700;

const query = `(max-width: ${phoneMaxWidth}px)`;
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
