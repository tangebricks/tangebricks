// Story 9.10 (R11; EXPERIENCE.md Accessibility Floor "step order has menu actions", WCAG 2.5.7): a workflow's steps in
// the canvas's reading order, top to bottom and then left to right. What runs next is decided by the wires, so a step's
// order on the canvas is where it sits: Tab follows it (the canvas renders the steps in this order), and Move step up or
// down swaps a step's place with its neighbour's, as one layout change (the keyboard's way to move a card).

export interface Point {
  x: number;
  y: number;
}

/** A step whose top is within this of its row's first (highest) step is on that row; rows read left to right. */
const ROW_TOLERANCE = 24;

/**
 * The ids in reading order. Steps are grouped into rows first (by top; a step more than the tolerance below its row's
 * first step starts the next row), then each row is read left to right. Grouping before sorting keeps the order the
 * same whatever order the ids come in (a pairwise "close enough" compare is not transitive). A step with no position
 * keeps its place after the placed ones.
 */
export function readingOrder(ids: readonly string[], positions: Readonly<Record<string, Point | undefined>>): string[] {
  const placed: Array<{ id: string; at: Point }> = [];
  const unplaced: string[] = [];
  for (const id of ids) {
    const at = positions[id];
    if (at) placed.push({ id, at });
    else unplaced.push(id);
  }
  const byTop = (a: { id: string; at: Point }, b: { id: string; at: Point }) => a.at.y - b.at.y || a.at.x - b.at.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  placed.sort(byTop);
  const rows: Array<Array<{ id: string; at: Point }>> = [];
  for (const entry of placed) {
    const row = rows[rows.length - 1];
    if (row && entry.at.y - row[0]!.at.y <= ROW_TOLERANCE) row.push(entry);
    else rows.push([entry]);
  }
  const ordered = rows.flatMap((row) => row.sort((a, b) => a.at.x - b.at.x || byTop(a, b)).map((entry) => entry.id));
  return [...ordered, ...unplaced];
}

/** The step a move swaps places with: the one before (up) or after (down) in reading order, or null at either end. */
export function moveNeighbour(order: readonly string[], stepId: string, direction: "up" | "down"): string | null {
  const at = order.indexOf(stepId);
  if (at === -1) return null;
  const other = direction === "up" ? at - 1 : at + 1;
  return order[other] ?? null;
}

/** The layout after `a` and `b` swap places (every other position kept). */
export function swappedLayout(layout: Readonly<Record<string, Point>>, a: string, b: string): Record<string, Point> {
  const next = { ...layout };
  const pa = layout[a];
  const pb = layout[b];
  if (!pa || !pb) return next;
  next[a] = { ...pb };
  next[b] = { ...pa };
  return next;
}

export interface Size {
  width: number;
  height: number;
}

/** How far apart a nudge leaves two cards. */
const CLEAR_GAP = 24;

/**
 * Cards differ in height (a summary, an issue, more outputs), so two swapped top-left corners can leave a card over
 * a third one, or over each other. This nudges until nothing overlaps: of two overlapping cards, the later one in
 * reading order moves, sideways when they overlap less across than down, else down, so the swap's order holds. Only
 * cards with a known size take part; others keep their place. Every nudge moves a card right or down, so it ends.
 */
export function clearOverlaps(
  layout: Readonly<Record<string, Point>>,
  moved: readonly string[],
  sizes: Readonly<Record<string, Size | undefined>>,
): Record<string, Point> {
  const next: Record<string, Point> = { ...layout };
  const touched = new Set(moved);
  const ids = Object.keys(next).filter((id) => sizes[id]);
  const box = (id: string) => {
    const at = next[id]!;
    const size = sizes[id]!;
    return { left: at.x, top: at.y, right: at.x + size.width, bottom: at.y + size.height };
  };
  for (let guard = 0; guard < 200; guard += 1) {
    let nudged = false;
    for (const a of ids) {
      if (!touched.has(a)) continue;
      for (const b of ids) {
        if (a === b) continue;
        const ba = box(a);
        const bb = box(b);
        if (!(ba.left < bb.right && ba.right > bb.left && ba.top < bb.bottom && ba.bottom > bb.top)) continue;
        // Out along the shorter overlap: side by side cards part sideways, stacked ones part downwards.
        const across = Math.min(ba.right, bb.right) - Math.max(ba.left, bb.left);
        const down = Math.min(ba.bottom, bb.bottom) - Math.max(ba.top, bb.top);
        const sideways = across < down;
        const aFirst = sideways ? ba.left < bb.left || (ba.left === bb.left && a < b) : ba.top < bb.top || (ba.top === bb.top && a < b);
        const [first, later] = aFirst ? [a, b] : [b, a];
        const fb = box(first);
        next[later] = sideways ? { ...next[later]!, x: fb.right + CLEAR_GAP } : { ...next[later]!, y: fb.bottom + CLEAR_GAP };
        touched.add(later);
        nudged = true;
      }
    }
    if (!nudged) break;
  }
  return next;
}
