import { useEffect } from "react";

/**
 * While `dirty`, leaving the page (Reload for a new version, closing the tab,
 * a reload by hand) asks the browser's "Leave site?" question first, so text
 * that only lives in React state is not thrown away silently.
 */
export function useUnsavedChanges(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Older Chromium and Safari still need returnValue set.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
}
