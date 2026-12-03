/**
 * Back, Forward and typed addresses, for an app that may have to refuse them.
 *
 * By the time the app hears of such a move (`hashchange`) the browser has
 * already made it. When a form with unsaved changes objects, the move has to
 * be undone exactly, and repeated exactly if the person then discards the
 * changes, without adding or losing history entries. That takes knowing how
 * far the browser moved.
 *
 * The app numbers the entries it makes (`history.state.spectron`), in order,
 * so the difference between two numbers is a distance. Where the browser
 * tells an entry's place in its own list (the Navigation API), that is used
 * first: it also covers entries the app did not make. An entry with neither
 * (a typed address or a plain link, in a browser without the API) is taken
 * for a new one right after the current entry, which is what it is unless it
 * was made before the app started.
 */

const entryStamp = (state: unknown): number | null => {
  const stamp = state && typeof state === "object" ? (state as { spectron?: unknown }).spectron : null;
  return typeof stamp === "number" ? stamp : null;
};

/** The current entry's place in the browser's history list, where the Navigation API is there to tell it. */
export const browserEntryIndex = (): number | null => {
  const at = (window as { navigation?: { currentEntry?: { index?: number } | null } }).navigation?.currentEntry?.index;
  return typeof at === "number" && at >= 0 ? at : null;
};

export type HistoryMoves = {
  /** A new entry for `url`, made current. */
  push(url: string): void;
  /** Another address for the current entry. */
  replace(url: string): void;
  /**
   * Call on `hashchange`. `apply` shows the address the browser is now on.
   * `canLeave` says whether the app may go there; given a retry, it may run
   * it later to make the same move after all (see `leave-guard`).
   */
  hashChanged(event: { oldURL: string }, canLeave: (retry: () => void) => boolean, apply: () => void): void;
  /** Call on `popstate`: a move between two entries with the same address changes no hash, only the place in history. */
  popped(): void;
};

export function historyMoves(entryIndex: () => number | null = browserEntryIndex): HistoryMoves {
  // The number of the entry the app is on; the entry it starts on gets one if it has none.
  const first = entryStamp(history.state);
  if (first === null) history.replaceState({ spectron: 0 }, "");
  let position = first ?? 0;
  // Where that entry is in the browser's own list, and its address.
  let index = entryIndex();
  let address = location.href;
  // A move the app itself asked for: back to a form that objected, or the same move again after "Discard".
  let stepping: { kind: "back"; url: string } | { kind: "again" } | null = null;

  const push = (url: string) => {
    position += 1;
    history.pushState({ spectron: position }, "", url);
    index = entryIndex();
    address = location.href;
  };
  return {
    push,
    replace(url) {
      history.replaceState(history.state, "", url);
      address = location.href;
    },
    hashChanged(event, canLeave, apply) {
      const stamp = entryStamp(history.state);
      const step = stepping;
      stepping = null;
      if (step?.kind === "back") {
        // Our own step back to the form that objected: nothing changed for the app.
        if (stamp === position) return;
        // It landed somewhere else: the distance was a guess that was wrong. The form's address is put back as a new entry.
        push(step.url);
        return;
      }
      const at = entryIndex();
      const delta = at !== null && index !== null ? at - index : stamp !== null ? stamp - position : 1;
      const arrive = () => {
        position = stamp ?? position + delta;
        index = at;
        address = location.href;
        if (stamp === null) history.replaceState({ spectron: position }, "");
        apply();
      };
      const again = () => {
        stepping = { kind: "again" };
        history.go(delta);
      };
      if (step?.kind === "again" || !delta || canLeave(again)) arrive();
      else {
        stepping = { kind: "back", url: event.oldURL };
        history.go(-delta);
      }
    },
    popped() {
      if (location.href !== address) return;
      const stamp = entryStamp(history.state);
      if (stamp !== null) position = stamp;
      index = entryIndex();
    },
  };
}
