import { useCallback, useEffect, useState } from "react";
import { compareVersions, isReleaseVersion, unseenReleaseNotes, type ReleaseNote } from "@spectron/shared";
import { appVersion, isLocalBuild, notesVersion, releasedNotes } from "../lib/release-notes";

const seenKey = (userId: string) => `spectron-release-seen:${userId}`;

function readSeen(userId: string) {
  try {
    return localStorage.getItem(seenKey(userId));
  } catch {
    return null;
  }
}

/** Only ever moves forward: a rollback must not replay notes already dismissed. */
function writeSeen(userId: string) {
  // A build with no released notes (an untagged 0.0.0-<sha> deploy) has shown
  // nothing: recording it would make the next real release look like history.
  if (!releasedNotes.length) return;
  try {
    const seen = localStorage.getItem(seenKey(userId));
    if (seen && isReleaseVersion(seen) && compareVersions(seen, notesVersion) >= 0) return;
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
    const unseen = unseenReleaseNotes(releasedNotes, {
      current: notesVersion,
      seen: readSeen(user.id),
      signedUpAt: user.createdAt,
    });
    if (unseen.length) setDialog({ mode: "new", notes: unseen });
    else writeSeen(user.id);
    // Once per signed-in user; the notes are fixed for the life of the bundle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id]);

  // Dismissed in another tab: close this tab's on-load dialog too. History
  // opened by hand stays open.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== seenKey(user.id) || !event.newValue || !isReleaseVersion(event.newValue)) return;
      const seen = event.newValue;
      setDialog((open) =>
        open?.mode === "new" && open.notes.every((note) => compareVersions(note.version, seen) <= 0) ? null : open,
      );
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [user.id]);

  const close = useCallback(() => {
    writeSeen(user.id);
    setDialog(null);
  }, [user.id]);
  const showAll = useCallback(() => {
    writeSeen(user.id);
    setDialog({ mode: "all", notes: releasedNotes });
  }, [user.id]);

  return { dialog, close, showAll };
}

const CHECK_EVERY = 5 * 60_000;
const MIN_GAP = 30_000;

/**
 * The version the server is serving when it is not this tab's build, or null.
 * Asks /version.json every few minutes and whenever the tab comes back into
 * view or online, and keeps asking: a later deploy updates the target, and a
 * rollback to this build clears the notice. A local build has no such file,
 * so it never asks.
 */
export function useAvailableUpdate() {
  const [update, setUpdate] = useState<string | null>(null);
  useEffect(() => {
    if (isLocalBuild) return;
    let last = 0;
    // Only the newest request may set the notice: an older one answering late
    // must not bring back a notice a newer answer (say, a rollback) cleared.
    let latest = 0;
    let cancelled = false;
    const check = async () => {
      if (Date.now() - last < MIN_GAP || document.visibilityState === "hidden") return;
      last = Date.now();
      const request = ++latest;
      try {
        const response = await fetch("/version.json", { cache: "no-store" });
        // Anything but the file (a 404, the app shell) is no answer.
        if (!response.ok || !response.headers.get("content-type")?.includes("json")) return;
        const { version } = (await response.json()) as { version?: unknown };
        if (cancelled || request !== latest || typeof version !== "string" || !isReleaseVersion(version)) return;
        setUpdate(version === appVersion ? null : version);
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
  }, []);
  return update;
}
