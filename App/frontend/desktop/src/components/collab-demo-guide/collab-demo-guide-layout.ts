/**
 * Geometry of the guide overlay: which anchor the highlight lands on, how the mask is split, and which side
 * the card attaches to.
 *
 * Pure computation only; DOM reads and rendering live in the components. That keeps cases such as a narrow
 * window or a card colliding with the highlight covered by ordinary unit tests.
 */
import type { DemoGuidePhase } from "../../app/collab-demo-guide-store.js";

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Viewport {
  width: number;
  height: number;
}

/** Highlight of one sub-state: `region` frames the whole area to look at and `stroke` is the only
 * clickable control. */
export interface DemoGuideTarget {
  region: string;
  stroke: string | null;
  /** true: nothing in the highlight except the outlined control takes clicks, for places with several
   * buttons of their own such as the read panel and dialogs. */
  blockRest: boolean;
  /**
   * true: even the outlined control takes no clicks.
   *
   * For screens that only explain and let nobody act: the pre-project screens talk about settings on the
   * new-project dialog, where
   * the outline only marks the item being discussed, so the switch must not be flipped along the way and
   * buttons must not be pressed,
   * and moving on requires the card's next button. The last screen is the exception: its create button has to
   * be clicked for real.
   */
  blockStroke?: boolean;
  /** Used when the main anchor is not on this page, as when the running assist bar is on the task page while
   * the user is on the board. */
  fallback?: string;
  /**
   * Height to leave free below the card: the line reporting who received the result at the bottom of the task
   * page, together with the input box, is what this step is about,
   * so the card must not cover them.
   */
  cardBottomReserve?: number;
  /** Corner radius of the highlight and its outline in px, taken from the shape of the highlighted control;
   * defaults to 12. */
  radius?: number;
  /** Padding inside the highlight in px; defaults to DEMO_GUIDE_HOLE_PADDING, which is 6. */
  padding?: number;
  /** Dim only, no outline: used by the entrance step of the isDev guide. */
  clean?: boolean;
  /** Preferred side for the card; when omitted the original candidate order applies: right, then left, then
   * below, then above. */
  prefer?: "left" | "right" | "top" | "bottom";
}

const TARGETS: Record<DemoGuidePhase, DemoGuideTarget> = {
  // The six pre-project screens all sit on the new-project dialog, one highlight each, with radii from the
  // controls themselves.
  // This stretch only explains and lets nobody act: the whole dialog (`intro`) and every setting take no clicks,
  // so only the card's next button works.
  // The entrance step dims the dialog without an outline, so it is looked at first.
  intro: { region: "create-dialog", stroke: null, blockRest: true, radius: 18, padding: 8, clean: true, prefer: "right" },
  // The project name row: the outline marks the item being discussed, and the input cannot be focused, since
  // renaming waits for the guide to end.
  name: { region: "create-name", stroke: "create-name", blockRest: true, blockStroke: true, radius: 13, padding: 6, prefer: "bottom" },
  // The folder block is display only too, and its add button cannot be pressed.
  folder: { region: "create-folder", stroke: "create-folder", blockRest: true, blockStroke: true, radius: 14, padding: 6, prefer: "bottom" },
  // The whole collaboration switch row explains what on and off mean and the switch cannot be flipped; the card
  // attaches above so the buttons below stay clear.
  collab: { region: "create-collab", stroke: "create-collab", blockRest: true, blockStroke: true, radius: 13, padding: 6, prefer: "top" },
  // The join-project entry at the bottom left is explained without being clickable, and the card attaches above.
  "join-entry": { region: "create-join", stroke: "create-join", blockRest: true, blockStroke: true, radius: 10, padding: 6, prefer: "top" },
  // Create project is the only clickable control: this screen has no next, so the user creates the project.
  "create-project": { region: "create-project-submit", stroke: "create-project-submit", blockRest: false, radius: 10, padding: 7, prefer: "right" },
  // The joined screen: the highlight frames the member badge on the board, with no outline and no click blocking.
  joined: { region: "board-members", stroke: null, blockRest: false, radius: 10, padding: 7, prefer: "right" },
  // The board tour is introduction only: it highlights regions, draws no outline and takes no clicks, with
  // `blockRest` making the highlight itself inert.
  // The first stop frames only the task list, since the board header and toolbar are not part of this step.
  "tour-board": { region: "board-list", stroke: null, blockRest: true, radius: 14, padding: 6, prefer: "right" },
  // The second stop covers asking members for help: the highlight lands on the request-assist button at the head
  // of the member section.
  // That button normally appears only on hover, and the board keeps it visible during this stop; otherwise the
  // highlight would frame an empty spot and the point would be lost.
  "tour-tabs": { region: "board-member-ask", stroke: null, blockRest: true, radius: 8, padding: 6, prefer: "right", fallback: "board-list" },
  // The linking-tasks step is shown only: no outline, no dialog on click and no data written.
  "tour-associate": { region: "board-associate", stroke: null, blockRest: true, radius: 10, padding: 6, prefer: "bottom" },
  // Linked sessions: the whole dialog is the highlight and no control inside it is clickable, with `blockRest`
  // and no outline;
  // the card attaches to the left of the dialog, keeping the scanned list whole on the right.
  "tour-associate-pick": { region: "associate-pick", stroke: null, blockRest: true, radius: 16, padding: 6, prefer: "left" },
  // New task on the right of the toolbar is highlighted and equally unclickable.
  // The board button is used rather than the plus at the end of a sidebar project row: this is the one people
  // actually watch and it stands out more.
  "tour-new-task": { region: "board-new-task", stroke: null, blockRest: true, radius: 9, padding: 6, prefer: "bottom", fallback: "board-list" },
  // The three hands-on steps keep the default radius and padding, 12 / 6, as before.
  "task-row": { region: "board-task-row", stroke: "board-task-row", blockRest: false },
  // The read panel scrolls for reading, and only the continue-task button at its head is clickable.
  reader: { region: "reader-panel", stroke: "reader-continue", blockRest: true },
  compose: { region: "composer", stroke: "composer-send", blockRest: true },
  "reply-waiting": { region: "conversation", stroke: null, blockRest: true },
  "reply-done": { region: "conversation", stroke: null, blockRest: true },
  "ask-compose": { region: "composer", stroke: "composer-send", blockRest: true },
  "ask-waiting": { region: "conversation", stroke: null, blockRest: true },
  "ask-done": { region: "conversation", stroke: null, blockRest: true },
  "help-waiting": { region: "board-main", stroke: null, blockRest: true },
  "help-dialog": { region: "assist-dialog", stroke: "assist-allow", blockRest: true },
  // After allowing, the user stands in that Memmy task: the whole task page is highlighted, with the assist bar,
  // the run and the result inside; if the user stays on the board, that assist is highlighted instead.
  // This step is already running and only needs watching: the whole highlight takes no clicks (`blockRest`), or a
  // stray click on stop or the input box would interrupt it.
  // Something has to stay clear at the bottom: the line reporting who received the result sits at the very bottom
  // of the task page and is exactly what this step is about.
  // After allowing the user is inside that Memmy task: the whole page is highlighted, with the assist bar, the run
  // and the result inside.
  // This step is already running and only needs watching: the whole highlight takes no clicks, so a stray click
  // on stop or the input box cannot interrupt it.
  // Something has to stay clear at the bottom: the line reporting who received the result sits at the very bottom
  // of the task page and is exactly what this step is about.
  "help-running": { region: "assist-task", stroke: null, blockRest: true, fallback: "board-main", cardBottomReserve: 150 },
  "help-done": { region: "assist-task", stroke: null, blockRest: true, fallback: "board-main", cardBottomReserve: 150 },
  // After a rejection there is no task to watch, so the user stays on the board, the whole board is highlighted
  // and the card says the request has ended.
  "help-rejected": { region: "board-main", stroke: null, blockRest: true },
  complete: { region: "board-main", stroke: null, blockRest: false }
};

export function demoGuideTarget(phase: DemoGuidePhase): DemoGuideTarget {
  return TARGETS[phase];
}

/** Grows the highlight a little so the element's own radii and shadow are not clipped. */
export const DEMO_GUIDE_HOLE_PADDING = 6;

/**
 * Whether this screen shows a pulsing click hint on the highlight.
 *
 * The test is simply whether the highlight holds a control that really takes clicks: `stroke` present and
 * neither `blockStroke`, used by explain-only screens,
 * nor `clean`, which only dims. The tour, the joined screen and the waiting screens have nothing clickable,
 * so no hint appears.
 */
export function demoGuideClickTarget(target: DemoGuideTarget | undefined): string | null {
  // An unregistered phase, where `demoGuideTarget` returns undefined, counts as having nothing clickable: no
  // hint is drawn,
  // and the overlay must not fall apart because of it.
  if (!target?.stroke || target.blockStroke === true || target.clean === true) return null;
  return target.stroke;
}

/** Visual size of the arrow: about 18px from tip to tail and 24px between the shoulders, drawn in a 48×48
 * SVG box with the tip centred. */
export const DEMO_GUIDE_HINT_LENGTH = 18;
export const DEMO_GUIDE_HINT_SPAN = 24;

/**
 * The side of the control the arrow hugs: the tip lands on the midpoint of that side and the arrow points at
 * the control.
 *
 * The meaning is that the arrow sits on this side and points at the control, not that it points at this side.
 */
export type DemoGuideHintSide = "bottom" | "top" | "left" | "right";

export interface ClickHintPlacement {
  /** The tip, pinned to the midpoint of one edge of the control rather than to its centre. */
  left: number;
  top: number;
  side: DemoGuideHintSide;
}

/** Room the arrow needs, with a little margin: a side only gets the arrow when it has at least this much space. */
const HINT_ROOM = DEMO_GUIDE_HINT_LENGTH + 8;

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(value, high));
}

/**
 * Where the pulsing arrow sits: **the tip is pinned to the midpoint of one edge of the control, while the
 * whole arrow stays outside it and points at it**.
 *
 * Two earlier attempts went wrong and that is how these rules were settled:
 *
 * - the tip first sat outside the bottom-right corner, with separate constants for the tip position, the
 *   element offset and the scale origin, so it floated on the corner without lining up;
 * - then it became a dot glued to an edge everywhere, but the dot for a whole task row escaped the row and
 *   ended up wedged between the timestamp and the card, still not showing which row it meant.
 *
 * There is now a single construction: **tip on the midpoint of one edge, arrow on that side**. It therefore
 * always points at the control from its centre,
 * the tip and the pulse centre are the same point and that is also the scale origin, so the breath moves only
 * the shaft and never shifts the tip.
 *
 * Which side: try below first, where the arrow collides least with the dialog's own buttons and the card, then
 * above, right and left;
 * when no edge has room, because the control is bigger than the window, take the side with the most space and
 * clamp the whole arrow back inside the window.
 */
export function clickHintPlacement(rect: Rect, viewport: Viewport): ClickHintPlacement {
  const space: Record<DemoGuideHintSide, number> = {
    bottom: viewport.height - (rect.top + rect.height),
    top: rect.top,
    right: viewport.width - (rect.left + rect.width),
    left: rect.left
  };
  const order: DemoGuideHintSide[] = ["bottom", "top", "right", "left"];
  const side = order.find((candidate) => space[candidate] >= HINT_ROOM)
    ?? order.reduce((best, candidate) => (space[candidate] > space[best] ? candidate : best));
  const point = side === "bottom"
    ? { left: rect.left + rect.width / 2, top: rect.top + rect.height }
    : side === "top"
      ? { left: rect.left + rect.width / 2, top: rect.top }
      : side === "right"
        ? { left: rect.left + rect.width, top: rect.top + rect.height / 2 }
        : { left: rect.left, top: rect.top + rect.height / 2 };
  // An arrow on a control at the window edge would be clipped, so the tip is clamped back inside with room for
  // the shaft, leaving only half a shoulder along that dimension.
  const halfSpan = DEMO_GUIDE_HINT_SPAN / 2 + 2;
  const room = DEMO_GUIDE_HINT_LENGTH + 4;
  const along = side === "bottom" || side === "top"
    ? { left: clamp(point.left, halfSpan, viewport.width - halfSpan), top: point.top }
    : { left: point.left, top: clamp(point.top, halfSpan, viewport.height - halfSpan) };
  return {
    side,
    left: along.left,
    top: side === "bottom"
      ? Math.min(along.top, viewport.height - room)
      : side === "top"
        ? Math.max(along.top, room)
        : along.top
  };
}

/**
 * The space the arrow really occupies, 18px along its direction and 24px across: the card must not overlap it,
 * or the arrow would look like it points at the card.
 * Used for avoidance only and never for rendering.
 */
export function clickHintBounds(placement: ClickHintPlacement): Rect {
  const span = DEMO_GUIDE_HINT_SPAN;
  const length = DEMO_GUIDE_HINT_LENGTH + 4;
  const { left, top, side } = placement;
  if (side === "bottom") return { left: left - span / 2, top, width: span, height: length };
  if (side === "top") return { left: left - span / 2, top: top - length, width: span, height: length };
  if (side === "right") return { left, top: top - span / 2, width: length, height: span };
  return { left: left - length, top: top - span / 2, width: length, height: span };
}

/** Union of two rectangles: the card has to avoid both the only clickable control and the arrow pointing at it. */
export function unionRect(a: Rect, b: Rect): Rect {
  const left = Math.min(a.left, b.left);
  const top = Math.min(a.top, b.top);
  const right = Math.max(a.left + a.width, b.left + b.width);
  const bottom = Math.max(a.top + a.height, b.top + b.height);
  return { left, top, width: right - left, height: bottom - top };
}

/** The highlight may not sit on the window edge: at least this much distance has to remain for the card to fit. */
const EDGE_MARGIN = 8;

export function padRect(rect: Rect, padding: number, viewport?: Viewport): Rect {
  const left = Math.max(0, rect.left - padding);
  const top = Math.max(0, rect.top - padding);
  const right = viewport ? Math.min(viewport.width, rect.left + rect.width + padding) : rect.left + rect.width + padding;
  const bottom = viewport ? Math.min(viewport.height, rect.top + rect.height + padding) : rect.top + rect.height + padding;
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** The mask splits into four blocks, top, bottom, left and right, leaving the highlight empty in the middle and
 * inert. */
export function maskRects(hole: Rect, viewport: Viewport): Rect[] {
  const { width, height } = viewport;
  const right = hole.left + hole.width;
  const bottom = hole.top + hole.height;
  return [
    { left: 0, top: 0, width, height: Math.max(0, Math.min(hole.top, height)) },
    { left: 0, top: Math.max(0, bottom), width, height: Math.max(0, height - bottom) },
    { left: 0, top: Math.max(0, hole.top), width: Math.max(0, Math.min(hole.left, width)), height: Math.max(0, Math.min(bottom, height) - hole.top) },
    { left: Math.max(0, right), top: Math.max(0, hole.top), width: Math.max(0, width - right), height: Math.max(0, Math.min(bottom, height) - hole.top) }
  ].filter((rect) => rect.width > 0 && rect.height > 0);
}

/**
 * The part of the highlight to block besides the outlined control: the whole hole when `stroke` is null,
 * otherwise the hole minus the outlined block.
 * Overlaps are trimmed, so the four blocks never cover each other.
 */
export function blockerRects(hole: Rect, stroke: Rect | null, blockRest: boolean): Rect[] {
  if (!blockRest) return [];
  if (!stroke) return [hole];
  const sx1 = Math.max(stroke.left, hole.left);
  const sy1 = Math.max(stroke.top, hole.top);
  const sx2 = Math.min(stroke.left + stroke.width, hole.left + hole.width);
  const sy2 = Math.min(stroke.top + stroke.height, hole.top + hole.height);
  const hx2 = hole.left + hole.width;
  const hy2 = hole.top + hole.height;
  return [
    { left: hole.left, top: hole.top, width: hole.width, height: Math.max(0, sy1 - hole.top) },
    { left: hole.left, top: Math.max(sy2, hole.top), width: hole.width, height: Math.max(0, hy2 - Math.max(sy2, hole.top)) },
    { left: hole.left, top: sy1, width: Math.max(0, sx1 - hole.left), height: Math.max(0, sy2 - sy1) },
    { left: sx2, top: sy1, width: Math.max(0, hx2 - sx2), height: Math.max(0, sy2 - sy1) }
  ].filter((rect) => rect.width > 0.5 && rect.height > 0.5);
}

export interface CardPlacement {
  left: number;
  top: number;
  /**
   * Which edge the arrow attaches to, pointing at the highlight. `offset` is the position along that edge,
   * measured from the card top on the left and right edges
   * and from the card left on the top and bottom ones.
   */
  arrow: { side: "left" | "right" | "top" | "bottom"; offset: number };
}

/** Standard card width: one line holds a short title such as the step counter with the task name, instead of
 * wrapping onto two. */
export const DEMO_GUIDE_CARD_WIDTH = 340;
/** One step wider for cards with a conversation or task illustration, so the illustration is not cramped. */
export const DEMO_GUIDE_CARD_WIDTH_WIDE = 400;
const CARD_GAP = 14;
const CARD_MIN_HEIGHT = 150;

/** Minimum distance between the card and the block that must stay visible, so outlines and shadows do not
 * overlap it. */
const AVOID_MARGIN = 6;

/** Whether two rectangles intersect, counting only positive-area overlap and not edges that merely touch. */
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.left < b.left + b.width
    && b.left < a.left + a.width
    && a.top < b.top + b.height
    && b.top < a.top + a.height;
}

/** Area where two rectangles overlap, used to pick the candidate that covers the least. */
function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const height = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return width > 0 && height > 0 ? width * height : 0;
}

/** Rectangle of the card at a given placement. */
function cardRect(placement: CardPlacement, width: number, height: number): Rect {
  return { left: placement.left, top: placement.top, width, height };
}

/**
 * The card attaches beside the highlight, preferring the right and then the left, falling back below or above
 * when neither fits, and landing on a corner of the highlight when all four directions fail.
 *
 * `options.avoid` is the block that must never be covered, namely `stroke`, the only clickable control in the
 * highlight:
 * after computing the candidates in that order, the first one that leaves it clear wins, and when all of them
 * cover it the least covering one is chosen and then pushed out of the way.
 */
export function cardPlacement(
  hole: Rect,
  viewport: Viewport,
  cardHeight: number = CARD_MIN_HEIGHT,
  options: {
    hasStroke?: boolean;
    reserveBottom?: number;
    cardWidth?: number;
    /** Rectangle that must stay visible: the allow button in the authorization dialog is it. */
    avoid?: Rect | null;
  } = {}
): CardPlacement {
  const height = Math.max(CARD_MIN_HEIGHT, cardHeight);
  // The wider variant passes its own width in, so attaching beside the highlight uses the real width and the
  // card stays inside the window.
  const width = options.cardWidth ?? DEMO_GUIDE_CARD_WIDTH;
  const spaceRight = viewport.width - (hole.left + hole.width) - CARD_GAP - EDGE_MARGIN;
  const spaceLeft = hole.left - CARD_GAP - EDGE_MARGIN;
  const spaceBelow = viewport.height - (hole.top + hole.height) - CARD_GAP - EDGE_MARGIN;
  const spaceAbove = hole.top - CARD_GAP - EDGE_MARGIN;
  const fitsVertically = (top: number) => top + height <= viewport.height - EDGE_MARGIN;

  const centeredTop = (top: number) => Math.max(EDGE_MARGIN, Math.min(top, viewport.height - height - EDGE_MARGIN));
  const centeredLeft = (left: number) => Math.max(EDGE_MARGIN, Math.min(left, viewport.width - width - EDGE_MARGIN));
  /** On the left and right edges the arrow moves vertically to point at the centre of the highlight. */
  const arrowVertical = (top: number) => Math.max(18, Math.min(hole.top + hole.height / 2 - top - 6, height - 30));
  /** On the top and bottom edges the arrow moves horizontally. */
  const arrowHorizontal = (left: number) => Math.max(18, hole.left + hole.width / 2 - left - 6);

  const besideRight = (top: number): CardPlacement => {
    const aligned = centeredTop(top);
    return {
      left: hole.left + hole.width + CARD_GAP,
      top: aligned,
      arrow: { side: "left", offset: arrowVertical(aligned) }
    };
  };
  const besideLeft = (top: number): CardPlacement => {
    const aligned = centeredTop(top);
    return {
      left: hole.left - CARD_GAP - width,
      top: aligned,
      arrow: { side: "right", offset: arrowVertical(aligned) }
    };
  };
  const below = (left: number): CardPlacement => {
    const aligned = centeredLeft(left);
    return {
      left: aligned,
      top: hole.top + hole.height + CARD_GAP,
      arrow: { side: "top", offset: arrowHorizontal(aligned) }
    };
  };
  const above = (left: number): CardPlacement => {
    const aligned = centeredLeft(left);
    return {
      left: aligned,
      top: hole.top - CARD_GAP - height,
      arrow: { side: "bottom", offset: arrowHorizontal(aligned) }
    };
  };
  /** On a corner inside the highlight, for a window too narrow on all sides: the arrow rides the bottom edge and
   * points back into the content there. */
  const inside = (corner: "top" | "bottom", align: "left" | "right", reserveBottom = 0): CardPlacement => {
    const left = align === "left"
      ? Math.max(EDGE_MARGIN, Math.min(hole.left + 20, viewport.width - width - EDGE_MARGIN))
      : Math.max(EDGE_MARGIN, Math.min(hole.left + hole.width - width - 20, viewport.width - width - EDGE_MARGIN));
    // Both ends are clamped to the window: with a tall highlight such as the whole board, the position computed
    // from its bottom edge falls outside the window,
    // cutting off the lower half of the card and its buttons. Sitting high inside the highlight beats leaving the
    // window.
    const rawTop = corner === "bottom"
      ? Math.max(EDGE_MARGIN, hole.top + hole.height - height - 20 - reserveBottom)
      : Math.max(EDGE_MARGIN, hole.top + 20);
    const top = Math.max(EDGE_MARGIN, Math.min(rawTop, viewport.height - height - EDGE_MARGIN));
    return { left, top, arrow: { side: "bottom", offset: arrowHorizontal(left) } };
  };

  // The candidate order runs from ordinary to reluctant: right, left, the bottom-left corner inside the highlight,
  // below, above, then the other three corners of the highlight.
  const candidates: CardPlacement[] = [];
  if (spaceRight >= width) {
    const top = hole.top + hole.height / 2 - height / 2;
    candidates.push(besideRight(top), besideRight(0), besideRight(viewport.height - height));
  }
  if (spaceLeft >= width) {
    const top = hole.top + hole.height / 2 - height / 2;
    candidates.push(besideLeft(top), besideLeft(0), besideLeft(viewport.height - height));
  }
  // The highlight is a large area here, the conversation or the board: the card points at nobody, so the
  // bottom-left corner of that area is steadiest,
  // and unlike edge attachment it is not clipped by the window bottom.
  if (!options.hasStroke && hole.height >= EDGE_MARGIN * 2 + height + 32 && spaceRight < width && spaceLeft < width) {
    // When a row to watch sits at the bottom, such as the who-received-the-result line on the task page, leave
    // extra room above it.
    candidates.push(inside("bottom", "left", options.reserveBottom ?? 0));
  }
  if (spaceBelow >= height && fitsVertically(hole.top + hole.height + CARD_GAP)) {
    candidates.push(below(hole.left + hole.width / 2 - width / 2));
  }
  if (spaceAbove >= height) {
    candidates.push(above(hole.left + hole.width / 2 - width / 2));
  }
  candidates.push(
    inside("bottom", "left", options.reserveBottom ?? 0),
    inside("bottom", "right", options.reserveBottom ?? 0),
    inside("top", "left"),
    inside("top", "right")
  );

  const avoid = options.avoid ?? null;
  if (!avoid) return candidates[0]!;
  // The block that must stay visible is grown a little: touching edges do not intersect, but they should not be
  // snug either.
  const keep = padRect(avoid, AVOID_MARGIN);
  let fallback: { placement: CardPlacement; overlap: number } | null = null;
  for (const candidate of candidates) {
    const overlap = overlapArea(cardRect(candidate, width, height), keep);
    if (overlap === 0) return candidate;
    if (!fallback || overlap < fallback.overlap) fallback = { placement: candidate, overlap };
  }
  // Every candidate covers the button because the window has almost no free space, so offsets are stepped through
  // to find a position that does not intersect it,
  // and when none exists, since it is larger than the window, the least covering one is used and the arrow still
  // points back at the highlight.
  return freePlacement(hole, viewport, width, height, keep) ?? fallback!.placement;
}

/**
 * Finds a position inside the window that intersects neither `avoid` nor the window edges, starting from the
 * rows nearest the highlight and trying row by row and column by column.
 * It only runs when every candidate above covers the control, so a few extra steps do not matter.
 */
function freePlacement(hole: Rect, viewport: Viewport, width: number, height: number, avoid: Rect | null): CardPlacement | null {
  if (!avoid) return null;
  const step = 16;
  const centerX = hole.left + hole.width / 2 - width / 2;
  const centerY = hole.top + hole.height / 2 - height / 2;
  const rows: number[] = [];
  for (let top = EDGE_MARGIN; top + height <= viewport.height - EDGE_MARGIN; top += step) rows.push(top);
  // Rows run outward from the highlight centre, so the dialog's other corners are tried first.
  rows.sort((a, b) => Math.abs(a - centerY) - Math.abs(b - centerY));
  for (const top of rows) {
    const lefts: number[] = [];
    for (let left = EDGE_MARGIN; left + width <= viewport.width - EDGE_MARGIN; left += step) lefts.push(left);
    lefts.sort((a, b) => Math.abs(a - centerX) - Math.abs(b - centerX));
    for (const left of lefts) {
      const rect = { left, top, width, height };
      if (rectsIntersect(rect, avoid)) continue;
      return { left, top, arrow: { side: arrowSideFor(hole, rect), offset: 22 } };
    }
  }
  return null;
}

/** Which edge points the arrow back at the highlight: whichever side of the highlight holds the card, the
 * arrow sits on the opposite edge. */
function arrowSideFor(hole: Rect, rect: Rect): CardPlacement["arrow"]["side"] {
  if (rect.top >= hole.top + hole.height) return "top";
  if (rect.top + rect.height <= hole.top) return "bottom";
  if (rect.left >= hole.left + hole.width) return "left";
  if (rect.left + rect.width <= hole.left) return "right";
  // Inside the highlight: the arrow rides the nearest edge.
  return rect.top + rect.height / 2 < hole.top + hole.height / 2 ? "top" : "bottom";
}

/** Whether the anchor rectangle intersects the viewport: while a page switches the anchor may already be off
 * screen, and no overlay is drawn then. */
export function rectVisible(rect: Rect, viewport: Viewport): boolean {
  return rect.left + rect.width > 0
    && rect.top + rect.height > 0
    && rect.left < viewport.width
    && rect.top < viewport.height
    && rect.width > 0
    && rect.height > 0;
}
