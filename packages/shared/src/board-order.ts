/**
 * Order of cards within a board column, set by hand.
 *
 * Each issue has a `boardRank`: a number, lower is higher up. Placing a card
 * between two others gives it the number halfway between theirs, so a move
 * writes one issue. Placing it at an end steps a whole `BOARD_RANK_STEP` past
 * the first or last card. Halving runs out of room after some fifty moves into
 * the same gap; the server then spaces that column out again
 * (`boardRankBetween` returns null to say so).
 *
 * Done and cancelled columns don't use it: they show their latest issues first.
 */
export const BOARD_RANK_STEP = 1024;

export type BoardRanked = { boardRank?: number | undefined; number: number };

/** Column order: by rank, and the newer issue first when two ranks are equal. */
export function compareBoardRank(a: BoardRanked, b: BoardRanked) {
  return (a.boardRank ?? 0) - (b.boardRank ?? 0) || b.number - a.number;
}

/**
 * A rank strictly between `above` and `below` (either may be missing for an
 * end of the column), or null when the two are too close to split.
 */
export function boardRankBetween(above: number | null | undefined, below: number | null | undefined): number | null {
  if (above == null && below == null) return 0;
  if (above == null) return below! - BOARD_RANK_STEP;
  if (below == null) return above + BOARD_RANK_STEP;
  const middle = above + (below - above) / 2;
  return above < middle && middle < below ? middle : null;
}

/** Ends of the column where a card can be sent without naming a neighbour. */
export const boardEdges = ["top", "bottom"] as const;
export type BoardEdge = (typeof boardEdges)[number];

/**
 * Where to put a card: right below `after`, right above `before` (both, when
 * dropped between two cards), or at an `edge` of its column. Ids of issues in
 * the same column.
 */
export type BoardPlace = { after?: string | null | undefined; before?: string | null | undefined; edge?: BoardEdge | undefined };
