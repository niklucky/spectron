import { useCallback, useEffect, useState } from "react";
import { isReleaseVersion, unseenReleaseNotes, type ReleaseNote } from "@spectron/shared";
import { appVersion, isDevBuild, notesVersion, releaseNotes } from "../lib/release-notes";

const seenKey = (userId: string) => `spectron-release-seen:${userId}`;

function readSeen(userId: string) {
  try {
    return localStorage.getItem(seenKey(userId));
  } catch {
    return null;
  }
}

function writeSeen(userId: string) {
  try {
    localStorage.setItem(seenKey(userId), notesVersion);
  } catch {
    // Private mode or blocked storage: the dialog shows again next load.
  }
}

/**
 * The release notes dialog: opens on load with the releases this browser has
 * not seen for this user, and on demand with the full history. Closing it
 * records the running version as seen.
 */
export function useReleaseNotes(user: { id: string; createdAt?: Date | string | undefined }) {
  const [dialog, setDialog] = useState<{ mode: "new" | "all"; notes: ReleaseNote[] } | null>(null);

  useEffect(() => {
    const unseen = unseenReleaseNotes(releaseNotes, {
      current: notesVersion,
      seen: readSeen(user.id),
      signedUpAt: user.createdAt,
    });
    if (unseen.length) setDialog({ mode: "new", notes: unseen });
    else writeSeen(user.id);
    // Once per signed-in user; the notes are fixed for the life of the bundle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id]);

  const close = useCallback(() => {
    writeSeen(user.id);
    setDialog(null);
  }, [user.id]);
  const showAll = useCallback(() => {
    writeSeen(user.id);
    setDialog({ mode: "all", notes: releaseNotes });
  }, [user.id]);

  return { dialog, close, showAll };
}

const CHECK_EVERY = 5 * 60_000;
const MIN_GAP = 30_000;

/**
 * The version a newer deploy is serving, once this tab is behind it, or null.
 * Asks /version.json every few minutes and whenever the tab comes back into
 * view or online; a dev server has no such file, so it never asks there.
 */
export function useAvailableUpdate() {
  const [update, setUpdate] = useState<string | null>(null);
  useEffect(() => {
    if (isDevBuild || update) return;
    let last = 0;
    let cancelled = false;
    const check = async () => {
      if (Date.now() - last < MIN_GAP || document.visibilityState === "hidden") return;
      last = Date.now();
      try {
        const response = await fetch("/version.json", { cache: "no-store" });
        // Anything but the file (a 404, the app shell) is no answer.
        if (!response.ok || !response.headers.get("content-type")?.includes("json")) return;
        const { version } = (await response.json()) as { version?: unknown };
        if (!cancelled && typeof version === "string" && isReleaseVersion(version) && version !== appVersion)
          setUpdate(version);
      } catch {
        // Offline or mid-deploy: the next check tries again.
      }
    };
    const timer = window.setInterval(() => void check(), CHECK_EVERY);
    const onVisible = () => void check();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [update]);
  return update;
}
