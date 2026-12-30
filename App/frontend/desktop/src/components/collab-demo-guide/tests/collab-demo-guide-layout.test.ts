/**
 * The geometry of the guide overlay: the four mask panels, the parts of the lit area that must block clicks besides
 * the control, which side the explanation card sits on, and no overflow in a narrow window.
 */
import { describe, expect, it } from "vitest";
import type { DemoGuidePhase } from "../../../app/collab-demo-guide-store.js";
import {
  blockerRects,
  cardPlacement,
  clickHintBounds,
  clickHintPlacement,
  DEMO_GUIDE_CARD_WIDTH,
  DEMO_GUIDE_HINT_LENGTH,
  demoGuideClickTarget,
  demoGuideTarget,
  maskRects,
  padRect,
  rectVisible,
  rectsIntersect,
  unionRect,
  type DemoGuideTarget,
  type Rect
} from "../collab-demo-guide-layout.js";

const viewport = { width: 1200, height: 800 };

describe("demo guide layout", () => {
  it("leaves a hole in the mask and covers the rest", () => {
    const hole = { left: 200, top: 300, width: 400, height: 120 };
    const rects = maskRects(hole, viewport);
    expect(rects).toHaveLength(4);
    const covered = rects.reduce((sum, rect) => sum + rect.width * rect.height, 0);
    expect(covered).toBe(viewport.width * viewport.height - hole.width * hole.height);
    // The top panel stops at the lit area's upper edge, and the bottom one starts at its lower edge.
    expect(rects[0]).toEqual({ left: 0, top: 0, width: 1200, height: 300 });
    expect(rects[1]).toEqual({ left: 0, top: 420, width: 1200, height: 380 });
  });

  it("blocks everything in the lit area except the control, or all of it when nothing is clickable", () => {
    const hole = { left: 100, top: 100, width: 300, height: 200 };
    const stroke = { left: 130, top: 110, width: 80, height: 30 };
    const blockers = blockerRects(hole, stroke, true);
    expect(blockers).toHaveLength(4);
    // The block holding the stroked control is not among the blockers.
    expect(blockers.some((rect) => (
      rect.left <= stroke.left && rect.left + rect.width >= stroke.left + stroke.width
      && rect.top <= stroke.top && rect.top + rect.height >= stroke.top + stroke.height
    ))).toBe(false);
    expect(blockerRects(hole, null, true)).toEqual([hole]);
    expect(blockerRects(hole, stroke, false)).toEqual([]);
  });

  it("puts the card beside the lit area and keeps it inside the window", () => {
    const hole = { left: 200, top: 300, width: 400, height: 120 };
    const placement = cardPlacement(hole, viewport, 180);
    expect(placement.left).toBe(hole.left + hole.width + 14);
    expect(placement.arrow.side).toBe("left");
    expect(placement.top).toBeGreaterThanOrEqual(8);
    expect(placement.top + 180).toBeLessThanOrEqual(viewport.height - 8);
  });

  it("flips to the left or below when the right side has no room", () => {
    const rightEdge = { left: 900, top: 300, width: 280, height: 120 };
    // When the right side has no room it sits on the left, with the arrow turned to point at the lit area.
    const beside = cardPlacement(rightEdge, viewport, 180);
    expect(beside.arrow.side).toBe("right");
    expect(beside.left + DEMO_GUIDE_CARD_WIDTH).toBeLessThanOrEqual(rightEdge.left);
    const wide = { left: 100, top: 300, width: 1000, height: 120 };
    const below = cardPlacement(wide, { width: 1200, height: 900 }, 180);
    expect(below.arrow.side).toBe("top");
    expect(below.top).toBe(300 + 120 + 14);
  });

  it("puts the card inside a large lit area that has no control to point at", () => {
    const conversation = { left: 0, top: 0, width: 1200, height: 620 };
    const placement = cardPlacement(conversation, viewport, 180, { hasStroke: false });
    expect(placement.top).toBe(620 - 180 - 20);
    expect(placement.left).toBe(20);
    expect(placement.top + 180).toBeLessThanOrEqual(conversation.top + conversation.height);
  });

  it("keeps the card on screen in a narrow window", () => {
    const narrow = { width: 420, height: 720 };
    const hole = { left: 12, top: 200, width: 396, height: 160 };
    const placement = cardPlacement(hole, narrow, 200);
    expect(placement.left).toBeGreaterThanOrEqual(8);
    expect(placement.left + DEMO_GUIDE_CARD_WIDTH).toBeLessThanOrEqual(narrow.width - 8);
    expect(placement.top).toBeGreaterThanOrEqual(8);
    expect(placement.top + 200).toBeLessThanOrEqual(narrow.height - 8);
  });

  it("keeps the card off the only clickable control", () => {
    // The authorization dialog: the dialog barely fits in the window (520 wide, tall enough), and "Allow" sits
    // towards the right at its bottom. With no room on any side the card can only sit on the dialog, so it has to
    // land in the corner that does not intersect "Allow".
    const viewportNarrow = { width: 600, height: 520 };
    const dialog = { left: 40, top: 40, width: 520, height: 440 };
    const allow = { left: 330, top: 440, width: 220, height: 34 };
    const cardHeight = 180;
    const placement = cardPlacement(dialog, viewportNarrow, cardHeight, {
      hasStroke: true,
      avoid: allow
    });
    const cardRect: Rect = { left: placement.left, top: placement.top, width: DEMO_GUIDE_CARD_WIDTH, height: cardHeight };
    expect(rectsIntersect(cardRect, allow)).toBe(false);
    // It must not leave the window either: being pushed out by the avoidance would make it meaningless.
    expect(cardRect.left).toBeGreaterThanOrEqual(8);
    expect(cardRect.top).toBeGreaterThanOrEqual(8);
    expect(cardRect.left + cardRect.width).toBeLessThanOrEqual(viewportNarrow.width - 8);
    expect(cardRect.top + cardRect.height).toBeLessThanOrEqual(viewportNarrow.height - 8);
  });

  it("goes to the side of the authorize dialog before sitting on top of it", () => {
    // The window is wide enough and the dialog has room on both sides, so the card sits outside it instead of on top
    // of the "Allow" inside the dialog.
    const dialog = { left: 380, top: 70, width: 520, height: 570 };
    const allow = { left: 640, top: 590, width: 232, height: 34 };
    const beside = cardPlacement(dialog, viewport, 200, { hasStroke: true, avoid: allow });
    const cardRect: Rect = { left: beside.left, top: beside.top, width: DEMO_GUIDE_CARD_WIDTH, height: 200 };
    // Outside the dialog on its left or right, never on top of the dialog itself.
    expect(["left", "right"]).toContain(beside.arrow.side);
    expect(rectsIntersect(cardRect, dialog)).toBe(false);
    expect(rectsIntersect(cardRect, allow)).toBe(false);
  });

  it("returns to the previous placement when nothing has to be avoided", () => {
    // With no avoid passed the behaviour is as before: right first, then left, then below.
    const hole = { left: 200, top: 300, width: 400, height: 120 };
    expect(cardPlacement(hole, viewport, 180)).toEqual(cardPlacement(hole, viewport, 180, { avoid: null }));
    expect(rectsIntersect(hole, { left: 10, top: 10, width: 4, height: 4 })).toBe(false);
    expect(rectsIntersect(hole, { left: 300, top: 350, width: 4, height: 4 })).toBe(true);
  });

  it("names the anchor and the control for each phase", () => {
    // Before the project: only the last screen's "Create project" is clickable, and the earlier screens only explain.
    expect(demoGuideTarget("create-project")).toMatchObject({ region: "create-project-submit", stroke: "create-project-submit", blockRest: false });
    expect(demoGuideTarget("task-row")).toEqual({ region: "board-task-row", stroke: "board-task-row", blockRest: false });
    expect(demoGuideTarget("reader").stroke).toBe("reader-continue");
    expect(demoGuideTarget("compose").stroke).toBe("composer-send");
    expect(demoGuideTarget("help-dialog").stroke).toBe("assist-allow");
  });

  it("does not let the settings intro screens be clicked", () => {
    // The intro screens before the project only explain and show nothing to touch: the whole lit area blocks clicks,
    // the stroked control included.
    const hole = { left: 100, top: 100, width: 300, height: 200 };
    const stroke = { left: 130, top: 110, width: 80, height: 30 };
    for (const phase of ["intro", "name", "folder", "collab", "join-entry"] as const) {
      const target = demoGuideTarget(phase);
      expect(target.blockRest, phase).toBe(true);
      // An empty stroke: the whole lit area blocks, so switches, inputs and buttons are all unreachable (`intro` has
      // no stroke to begin with).
      const clickable = target.blockStroke || target.stroke === null ? null : stroke;
      expect(blockerRects(hole, clickable, target.blockRest), phase).toEqual([hole]);
    }
    // The screens that do have a stroke also have to say so separately: the stroked control blocks clicks itself too.
    for (const phase of ["name", "folder", "collab", "join-entry"] as const) {
      expect(demoGuideTarget(phase).blockStroke, phase).toBe(true);
    }
    // The "create project" screen is the other way round: it needs the real button pressed, so nothing may block.
    const submit = demoGuideTarget("create-project");
    expect(blockerRects(hole, submit.blockStroke || submit.stroke === null ? null : stroke, submit.blockRest)).toEqual([]);
  });

  it("gives each phase the radius, padding and card side the spec asks for", () => {
    // The table in section four of the sixth edition, line by line: anchor, radius, padding, and which side the
    // explanation card prefers.
    const table: Array<[DemoGuidePhase, { region: string; stroke: string | null; blockRest: boolean; blockStroke?: boolean; radius: number; padding: number; prefer?: DemoGuideTarget["prefer"]; clean?: boolean }]> = [
      ["intro", { region: "create-dialog", stroke: null, blockRest: true, radius: 18, padding: 8, prefer: "right", clean: true }],
      ["name", { region: "create-name", stroke: "create-name", blockRest: true, blockStroke: true, radius: 13, padding: 6, prefer: "bottom" }],
      ["folder", { region: "create-folder", stroke: "create-folder", blockRest: true, blockStroke: true, radius: 14, padding: 6, prefer: "bottom" }],
      ["collab", { region: "create-collab", stroke: "create-collab", blockRest: true, blockStroke: true, radius: 13, padding: 6, prefer: "top" }],
      ["join-entry", { region: "create-join", stroke: "create-join", blockRest: true, blockStroke: true, radius: 10, padding: 6, prefer: "top" }],
      ["create-project", { region: "create-project-submit", stroke: "create-project-submit", blockRest: false, radius: 10, padding: 7, prefer: "right" }],
      ["joined", { region: "board-members", stroke: null, blockRest: false, radius: 10, padding: 7, prefer: "right" }],
      ["tour-board", { region: "board-list", stroke: null, blockRest: true, radius: 14, padding: 6, prefer: "right" }],
      // The "Request help" stop: the lit area falls on the button at the head of the member row, and the board keeps
      // that button permanently visible during this stop.
      ["tour-tabs", { region: "board-member-ask", stroke: null, blockRest: true, radius: 8, padding: 6, prefer: "right", fallback: "board-list" }],
      ["tour-associate", { region: "board-associate", stroke: null, blockRest: true, radius: 10, padding: 6, prefer: "bottom" }],
      ["tour-associate-pick", { region: "associate-pick", stroke: null, blockRest: true, radius: 16, padding: 6, prefer: "left" }],
      // The new-task stop lights up the "New task" button on the board's toolbar, not the "+" of the sidebar's project row.
      ["tour-new-task", { region: "board-new-task", stroke: null, blockRest: true, radius: 9, padding: 6, prefer: "bottom", fallback: "board-list" }]
    ];
    for (const [phase, expected] of table) {
      expect(demoGuideTarget(phase), phase).toEqual(expected);
    }
    // The three hands-on steps are as before: no radius or padding written, the defaults 12 / 6 apply, and no card
    // side is specified.
    for (const phase of ["task-row", "reader", "compose", "reply-done", "ask-compose", "help-dialog", "complete"] as const) {
      const target = demoGuideTarget(phase);
      expect(target.radius).toBeUndefined();
      expect(target.padding).toBeUndefined();
      expect(target.prefer).toBeUndefined();
      expect(target.clean).toBeUndefined();
    }
  });

  it("does not blow up on a phase nobody registered", () => {
    // Only that it does not throw: with a gap in the phase table the interface merely draws no overlay.
    expect(() => demoGuideTarget("not-a-phase" as DemoGuidePhase)).not.toThrow();
    expect(demoGuideTarget("not-a-phase" as DemoGuidePhase)).toBeUndefined();
  });

  it("points a breathing arrow at the control each screen asks people to click", () => {
    // One construction: the tip is pinned to the midpoint of one edge of the control, with the arrow on that side
    // pointing inwards, so it never covers the text or the icon.
    // The default points upwards from below (below is least likely to collide with the dialog's own buttons and the
    // explanation card).
    const button = { left: 900, top: 600, width: 96, height: 32 };
    expect(clickHintPlacement(button, viewport)).toEqual({
      side: "bottom",
      left: button.left + button.width / 2,
      top: button.top + button.height
    });
    // With the button hugging the window's bottom (no room for the arrow below) it points downwards from above, the
    // tip still at the edge midpoint.
    const low = { left: 900, top: 760, width: 96, height: 32 };
    expect(clickHintPlacement(low, viewport)).toEqual({
      side: "top",
      left: low.left + low.width / 2,
      top: low.top
    });
    // A whole task row follows the same rule: it points at the midpoint of its lower edge from below, not out past
    // the row's right end.
    const row = { left: 100, top: 300, width: 900, height: 76 };
    expect(clickHintPlacement(row, viewport)).toEqual({
      side: "bottom",
      left: row.left + row.width / 2,
      top: row.top + row.height
    });
    // A tall control touching the window at both top and bottom switches to pointing from the right, tip at the
    // midpoint of the right edge.
    const tall = { left: 100, top: 4, width: 300, height: 792 };
    expect(clickHintPlacement(tall, viewport)).toEqual({
      side: "right",
      left: tall.left + tall.width,
      top: tall.top + tall.height / 2
    });
    // A full-screen control flush with the window on top, bottom and right (a dialog, say) can only be pointed at
    // from the left.
    const flush = { left: 60, top: 4, width: 1130, height: 792 };
    expect(clickHintPlacement(flush, viewport)).toEqual({ side: "left", left: flush.left, top: flush.top + flush.height / 2 });

    // The arrow's avoidance box follows the direction: pointing up from below it occupies "22px below the tip, 24px
    // across", so the card cannot cover it.
    const down = clickHintBounds({ side: "bottom", left: 500, top: 400 });
    expect(down).toEqual({ left: 488, top: 400, width: 24, height: DEMO_GUIDE_HINT_LENGTH + 4 });
    const up = clickHintBounds({ side: "top", left: 500, top: 400 });
    expect(up.top).toBe(400 - (DEMO_GUIDE_HINT_LENGTH + 4));
    const fromRight = clickHintBounds({ side: "right", left: 500, top: 400 });
    expect(fromRight).toEqual({ left: 500, top: 388, width: DEMO_GUIDE_HINT_LENGTH + 4, height: 24 });
    // Union: the card has to avoid the control and the arrow both, so the two are merged into one box.
    expect(unionRect({ left: 10, top: 10, width: 10, height: 10 }, { left: 30, top: 5, width: 10, height: 30 }))
      .toEqual({ left: 10, top: 5, width: 30, height: 30 });

    // The screens that really want the person to click all get an arrow: the create button, the task row, the
    // continued task, send, the gear, the receiving switch, allow.
    for (const phase of [
      "create-project",
      "task-row",
      "reader",
      "compose",
      "ask-compose",
      "help-dialog"
    ] as const) {
      expect(demoGuideClickTarget(demoGuideTarget(phase)), phase).toBe(demoGuideTarget(phase).stroke);
    }
    // Screens that only explain or only wait get none: with no clickable control the arrow would only point at the
    // wrong place.
    for (const phase of [
      "intro",
      "name",
      "folder",
      "collab",
      "join-entry",
      "joined",
      "tour-board",
      "tour-tabs",
      "tour-associate",
      "tour-associate-pick",
      "tour-new-task",
      "reply-waiting",
      "reply-done",
      "ask-waiting",
      "ask-done",
      "help-waiting",
      "help-running",
      "help-done",
      "help-rejected",
      "complete"
    ] as const) {
      expect(demoGuideClickTarget(demoGuideTarget(phase)), phase).toBeNull();
    }
    // A phase nobody registered must not crash either: simply draw no arrow.
    expect(demoGuideClickTarget(undefined)).toBeNull();
  });

  it("pads the hole without running past the window edge", () => {
    expect(padRect({ left: 2, top: 2, width: 10, height: 10 }, 6, viewport)).toEqual({ left: 0, top: 0, width: 18, height: 18 });
    expect(rectVisible({ left: -50, top: 10, width: 40, height: 40 }, viewport)).toBe(false);
    expect(rectVisible({ left: 10, top: 10, width: 40, height: 40 }, viewport)).toBe(true);
  });
});
