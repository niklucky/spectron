import { useEffect, useRef } from "react";

/**
 * Forms with unsaved text register here; whatever would take the person away
 * from them (closing the issue window, opening another issue, another page)
 * asks `canLeave()` first. A form that objects shows its own "Discard
 * changes?" question, so nothing is thrown away by a stray click and nothing
 * needs a browser dialog.
 */
const guards = new Set<(retry?: () => void) => boolean>();

/**
 * False when a form has unsaved changes; that form is now asking what to do
 * with them. Pass `retry` (the same action again) and a "Discard" answer
 * carries it out, so the person lands where they were going.
 */
export function canLeave(retry?: () => void): boolean {
  let free = true;
  for (const guard of [...guards]) if (!guard(retry)) free = false;
  return free;
}

/**
 * While `dirty`, navigation asks before leaving and `onBlocked` runs so the
 * form can show its question. `discard(leave)` is the "Discard" answer: it
 * finishes the navigation that was stopped, or runs `leave` when the form
 * asked on its own. `keep()` is "Keep editing".
 *
 * While `locked` (a save in flight) the form can't be left at all: nothing is
 * asked and nothing is remembered to finish later. After the save the form is
 * taken away by whoever saved it, without asking here.
 */
export function useLeaveGuard(dirty: boolean, onBlocked: () => void, locked = false) {
  const released = useRef(false);
  const stopped = useRef<(() => void) | undefined>(undefined);
  const blocked = useRef(onBlocked);
  blocked.current = onBlocked;
  const lock = useRef(locked);
  lock.current = locked;
  const guarding = dirty || locked;
  useEffect(() => {
    if (!guarding) return;
    const guard = (retry?: () => void) => {
      if (lock.current) return false;
      if (released.current) return true;
      stopped.current = retry;
      blocked.current();
      return false;
    };
    guards.add(guard);
    return () => void guards.delete(guard);
  }, [guarding]);
  return {
    keep: () => { stopped.current = undefined; },
    discard: (leave: () => void) => {
      const retry = stopped.current;
      stopped.current = undefined;
      released.current = true;
      try {
        if (retry) retry();
        else leave();
      } finally {
        // A form that is still there afterwards (the step was stopped by something else, or led nowhere) guards its text again.
        released.current = false;
      }
    },
  };
}
