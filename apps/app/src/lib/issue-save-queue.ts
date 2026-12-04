/**
 * Runs issue saves one after another per issue. A save made from a copy the
 * queue started from or produced (a type and a priority picked in a row, a
 * card dragged right after) follows the last one with the revision it
 * returned, instead of conflicting on a stale `updatedAt`. A copy from
 * anywhere else keeps its own revision, so real conflicts still fail.
 */
export function createIssueSaveQueue() {
  // The last save queued on each issue, the newest revision once it settles
  // (its own, or the one before it if it fails; null if none succeeded), and
  // every revision this run of the queue started from or produced.
  const pending = new Map<string, { own: Set<string>; result: Promise<string | null> }>();
  return async function save<Saved extends { updatedAt: string }>(
    row: { id: string; updatedAt: string },
    send: (expectedUpdatedAt: string) => Promise<Saved>,
  ): Promise<Saved> {
    const previous = pending.get(row.id);
    const own = previous?.own ?? new Set<string>();
    // Checked before this copy joins: an outside copy must not vouch for itself.
    const fromQueue = own.has(row.updatedAt);
    own.add(row.updatedAt);
    const result = (async () => {
      const after = previous ? await previous.result : null;
      const saved = await send(after && fromQueue ? after : row.updatedAt);
      own.add(saved.updatedAt);
      return saved;
    })();
    const entry = { own, result: result.then((saved) => saved.updatedAt, () => previous?.result ?? null) };
    pending.set(row.id, entry);
    try {
      return await result;
    } finally {
      if (pending.get(row.id) === entry) pending.delete(row.id);
    }
  };
}
