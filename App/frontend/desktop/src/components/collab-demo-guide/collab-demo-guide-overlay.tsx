/**
 * Overlay and explanation card of the demo member's walkthrough.
 *
 * Only one highlighted area exists at a time: the dimming is cast by the area itself through a 9999px shadow,
 * and the single clickable control inside it carries a pulsing outline;
 * nothing outside it, nor inside it except that control, triggers any action, and the outline and card give a
 * short shake instead.
 * The area is positioned through `data-demo-guide` anchors and no coordinates are written in business
 * components; window resizes, scrolling and dialogs appearing or closing all trigger a recomputation through
 * ResizeObserver and rAF.
 *
 * The card itself only explains: its top row holds the badge and the step name and takes no space when
 * neither exists, the mascot peeks out at the top right,
 * and the bottom has exit on the left and back plus the primary button on the right, while skipping this step
 * is secondary and sits on a row of its own below the body.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Memmy, type MemmyPose } from "../mascot/memmy.js";
import {
  DEMO_GUIDE_COPY_FALLBACK,
  demoGuideBackTarget,
  demoGuideIsBeforeProjectPhase,
  demoGuideIsTourPhase,
  demoGuideStartsExperience,
  demoGuideStepNumberOf,
  demoGuideTourIndex,
  type DemoGuidePhase,
  type DemoGuideState
} from "../../app/collab-demo-guide-store.js";
import type { MessageKey } from "../../i18n/messages.js";
import { useTranslation } from "../../i18n/use-translation.js";
import {
  blockerRects,
  cardPlacement,
  clickHintBounds,
  clickHintPlacement,
  unionRect,
  DEMO_GUIDE_CARD_WIDTH,
  DEMO_GUIDE_CARD_WIDTH_WIDE,
  DEMO_GUIDE_HOLE_PADDING,
  demoGuideClickTarget,
  demoGuideTarget,
  maskRects,
  padRect,
  rectsIntersect,
  rectVisible,
  type CardPlacement,
  type Rect,
  type Viewport
} from "./collab-demo-guide-layout.js";
import styles from "./collab-demo-guide.module.css";

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

/** One run of the body: `strong` selects heavier type, everything else is set as ordinary text. */
export interface DemoGuideBodyPart {
  text: string;
  strong?: boolean;
}

export interface DemoGuideCard {
  /** Which hands-on step this is, written as the 1 / 3 progress; null during the tour and before the project. */
  step: 1 | 2 | 3 | null;
  /** Badge at the left of the head row, either the step counter or the label for an introduction. Without a
   * badge the row holds only the step name, and with neither the row is absent. */
  badge: string | null;
  /** Step name at the right of the head row. */
  stepName: string | null;
  /** Pose of the mascot peeking over the top right of the card. */
  pose: MemmyPose;
  /** Widens the card by one step for a conversation or task illustration. */
  wide: boolean;
  title: string | null;
  body: string;
  /**
   * The body with emphasised phrases: when present, `body` is no longer printed and the body is rendered run by
   * run, with `strong` marking the emphasised words.
   *
   * `body` still has to hold the whole text, since tests and accessibility read that one; `bodyParts` only splits
   * it for styling.
   */
  bodyParts?: DemoGuideBodyPart[];
  status: string | null;
  /** `grant`: this screen needs authorization first, since linked sessions are not authorized yet, and the primary
   * button offers to authorize and look. */
  action: "next" | "start" | "done" | "grant" | null;
  /** Whether this screen has a back: screens whose work is done do not, and the button is then absent from the card. */
  canGoBack: boolean;
  /** Label of the primary button, taken from `action` as next, start collaborating or finish; only the joined
   * screen writes continue. */
  actionLabel?: string;
  /**
   * The primary button is disabled for now, while linked sessions are still scanning: it is greyed out and clicks
   * do not advance.
   *
   * Disabled rather than hidden, so the user can see what comes next and only has to wait for the scan.
   */
  actionDisabled?: boolean;
}

/** How many steps the hands-on part has; the progress badge and the heartbeat both derive from it. */
export const DEMO_GUIDE_STEPS = [1, 2, 3] as const;

/**
 * The pose peeking out at each step: the gesture says the same thing as the card.
 * A partial map rather than a full one, so the tour and phases added later fall back to the neutral pose.
 */
const POSES: Partial<Record<DemoGuidePhase, MemmyPose>> = {
  intro: "wave",
  name: "peek",
  folder: "peek",
  collab: "chat",
  "join-entry": "hum",
  "create-project": "hum",
  joined: "celebrate",
  "task-row": "point",
  reader: "read",
  compose: "chat",
  "reply-waiting": "think",
  "reply-done": "celebrate",
  "ask-compose": "chat",
  "ask-waiting": "think",
  "ask-done": "celebrate",
  "help-waiting": "peek",
  "help-dialog": "shield",
  "help-running": "work",
  "help-done": "celebrate",
  "help-rejected": "sad"
};

/** Pose used by each tour step, in the order given by {@link demoGuideTourIndex}. */
const TOUR_POSES: MemmyPose[] = ["point", "peek", "connect", "read", "chat"];

/**
 * What each sub-state's card says: the copy is the final product wording, with `{name}` replaced by the demo
 * member's nickname for this run.
 *
 * A sentence containing a placeholder has to be passed its value, since `formatMessage` does not clear
 * placeholders that were not supplied,
 * which once printed the raw placeholder onto the card. Every sentence here is checked one by one by tests, in
 * the copy tests.
 */
export function demoGuideCard(state: DemoGuideState, t: Translate): DemoGuideCard {
  const name = state.memberName;
  // Script content — the task title, the work to continue, what the other side is asked to do — always uses the
  // lines sent by the cloud:
  // the card only says which step of project collaboration this is and never retells the content itself.
  // The default script is the fallback: better stale wording than a broken card.
  const copy = state.copy ?? DEMO_GUIDE_COPY_FALLBACK;
  const base = (step: 1 | 2 | 3 | null, body: string, extra: Partial<DemoGuideCard> = {}): DemoGuideCard => ({
    step,
    badge: step === null
      ? null
      : t("collab.demo.progress", { step: String(step), total: String(DEMO_GUIDE_STEPS.length) }),
    stepName: step === null ? null : t(("collab.demo.stepName." + String(step)) as MessageKey),
    pose: POSES[state.phase] ?? "hum",
    wide: false,
    title: null,
    body,
    status: null,
    action: null,
    // Each screen decides whether it can go back, and screens whose work is done, with a reply, a result or a run
    // already started, offer none.
    canGoBack: demoGuideBackTarget(state) !== null,
    ...extra
  });
  // The board tour is introduction only: its head shows the introduction badge and the last step's button starts
  // collaboration.
  if (demoGuideIsTourPhase(state.phase)) {
    const tour = demoGuideTourCard(demoGuideTourIndex(state.phase), t);
    const action: DemoGuideCard["action"] = demoGuideStartsExperience(state.phase) ? "start" : "next";
    // Every tour stop can go back to the one before, except the first, which the caller computes by phase.
    const canGoBack = demoGuideBackTarget(state) !== null;
    // Linked sessions: without authorization the dialog only explains and the primary button becomes authorize and
    // look; after authorization a real scan runs and next stays unavailable until it finishes.
    if (state.phase !== "tour-associate-pick") return { ...tour, action, canGoBack };
    const locked = state.scan.status === "locked";
    return {
      ...tour,
      action: locked ? "grant" : action,
      canGoBack,
      actionDisabled: !locked && state.scan.status !== "done",
      status: locked
        ? t("collab.demo.scan.locked")
        : state.scan.status === "granting"
          ? t("collab.demo.scan.granting")
          : state.scan.status === "done"
            ? (state.scan.count > 0
              ? t("collab.demo.scan.done", { count: String(state.scan.count) })
              : t("collab.demo.scan.empty"))
            : t("collab.demo.scan.scanning")
    };
  }
  switch (state.phase) {
    // The six pre-project screens only talk about the dialog, and only the entrance screen carries the demo member's
    // badge and name on the head row.
    case "intro":
      return base(null, t("collab.demo.intro.body"), {
        badge: t("collab.demo.intro.badge"),
        stepName: t("collab.demo.intro.name"),
        action: "next"
      });
    case "name":
      return base(null, t("collab.demo.name.body"), { action: "next" });
    case "folder":
      return base(null, t("collab.demo.folder.body"), { action: "next" });
    case "collab":
      return base(null, t("collab.demo.collab.body"), { action: "next" });
    case "join-entry":
      return base(null, t("collab.demo.joinEntry.body"), { action: "next" });
    case "create-project":
      // This screen has no primary button: the user clicks the real create button in the dialog, not one on the card.
      return base(null, t("collab.demo.submit.body"));
    case "joined":
      // The joined screen uses an ordinary card too, highlighting the member badge with continue as the primary
      // button.
      return base(null, t("collab.demo.joined.body"), {
        action: "next",
        actionLabel: t("collab.demo.joined.continue")
      });
    case "task-row":
      return base(1, t("collab.demo.taskRow.body", { name, task: copy.taskTitle }));
    case "reader":
      return base(1, t("collab.demo.reader.body", { next: copy.taskNext }));
    case "compose":
      return base(1, t("collab.demo.compose.body", { name }));
    case "reply-waiting":
      return base(1, "", { status: t("collab.demo.reply.waiting", { name }) });
    case "reply-done":
      return base(1, t("collab.demo.reply.body", { name, next: copy.taskNext }), { title: t("collab.demo.reply.title"), action: "next" });
    case "ask-compose":
      return base(2, t("collab.demo.ask.compose", { name, ask: copy.askSentence }));
    case "ask-waiting":
      // Nothing reads as sent before the request exists in the cloud: while the Agent is still preparing the call,
      // saying sent would make the user think the other side is running.
      return base(2, "", {
        status: state.askDelivered
          ? t("collab.demo.ask.returned", { name })
          : state.askSeen
            ? t("collab.demo.ask.sent", { name })
            : t("collab.demo.ask.sending", { name })
      });
    case "ask-done":
      return base(2, t("collab.demo.ask.body", { name }), { title: t("collab.demo.ask.title"), action: "next" });
    case "help-waiting":
      return base(3, "", { status: t("collab.demo.help.incoming", { name }) });
    case "help-dialog":
      // The authorization dialog step: the title names who sent the request and the body says what they want this
      // computer to do.
      return base(3, t("collab.demo.dialog.body", { help: copy.helpSentence }), { title: t("collab.demo.dialog.title") });
    case "help-running":
      return base(3, "", { status: t("collab.demo.running", { name }) });
    case "help-done":
      return base(3, t("collab.demo.help.body", { name, help: copy.helpSentence }), { title: t("collab.demo.help.title"), action: "done" });
    case "help-rejected":
      // No title after a rejection: the final wording for this screen is one line saying the request was declined,
      // plus finish.
      return base(3, t("collab.demo.rejected.body"), { action: "done" });
    case "complete":
    default:
      return base(3, "");
  }
}

/**
 * The tour card is introduction only, with the introduction badge and the step name in its head, no skip, and a
 * last step whose button starts collaboration.
 * Its shape is decided in the component; only which step says what is decided here.
 */
/**
 * Body of the request-assist stop: split into runs, with the request-assist phrase emphasised because it is
 * literally the label on that button.
 *
 * The array form keeps the emphasis in that one place while the whole sentence is still assembled from these
 * runs, without a second copy of the text.
 */
const ASSIST_SENTENCE_PARTS: Array<
  [MessageKey, boolean]
> = [
  ["collab.demo.tour.body.2.beforeAction", false],
  ["collab.demo.tour.body.2.action", true],
  ["collab.demo.tour.body.2.trail", false]
];

export function demoGuideTourCard(index: number, t: Translate): DemoGuideCard {
  const key = String(index + 1) as "1" | "2" | "3" | "4" | "5";
  // The second stop uses the short sentence, saying where to click and what follows instead of four things at once.
  const assistParts = index === 1
    ? ASSIST_SENTENCE_PARTS.map(([messageKey, strong]) => ({ text: t(messageKey), strong }))
    : null;
  return {
    step: null,
    badge: t("collab.demo.tour.label"),
    stepName: t(("collab.demo.tour.stepName." + key) as MessageKey),
    pose: TOUR_POSES[index] ?? "hum",
    wide: false,
    title: null,
    body: assistParts
      ? assistParts.map((part) => part.text).join("")
      : t(("collab.demo.tour.body." + key) as MessageKey),
    ...(assistParts ? { bodyParts: assistParts } : {}),
    status: null,
    action: null,
    // Before the first tour screen there is only the joined notice and nothing to go back to; the caller computes it
    // again by phase.
    canGoBack: false,
    // During the tour only linked sessions becomes unclickable, while authorizing and scanning, and this stop has no
    // skip button other than back.
    actionDisabled: false
  };
}

/** Which sub-states can skip this step: after a result arrives the next action is not a skip. */
export function demoGuideSkippable(phase: DemoGuidePhase): boolean {
  // Nothing can be skipped before the project exists: without it there is no demo, and the joined screen is not a
  // step.
  if (demoGuideIsBeforeProjectPhase(phase) || phase === "joined") return false;
  // Linked sessions is a tour stop rather than a step, and the user has to be able to pass just this stop when
  // authorization cannot be installed, so it gets a skip-this-stop action.
  if (phase === "tour-associate-pick") return true;
  // The other tour stops only explain and keep next and skip guide, with no skip this step.
  if (demoGuideIsTourPhase(phase)) return false;
  return phase !== "reply-done" && phase !== "ask-done" && phase !== "help-done" && phase !== "help-rejected" && phase !== "complete";
}

/**
 * Makes room for custom overlays: a dialog's own backdrop stops dimming, so two layers of dimming do not stack.
 * It applies only to the few overlays the guide uses.
 */
export const DEMO_GUIDE_YIELD_BACKDROP = "data-demo-guide-yield-backdrop";

/** Size of the mascot at the top right of the card. */
const PET_SIZE = 52;

/** Radius used when a phase configures none, matching the 12px hard-coded in CSS before the rework. */
const DEMO_GUIDE_HOLE_RADIUS = 12;

/**
 * Radius of the second outline drawn around the clickable control inside the highlight.
 *
 * The `stroke` in `layout` only names an anchor and says nothing about radii, and these two controls do not
 * share the shape of the block they sit in:
 * the radius follows the control itself, and the send button in the input box is a capsule with a
 * `border-radius: 999px`.
 * Hence the per-phase values written here, while everything else uses {@link INNER_RING_RADIUS_DEFAULT}.
 */
const INNER_RING_RADIUS: Partial<Record<DemoGuidePhase, number>> = {
  compose: 999,
  "ask-compose": 999
};
const INNER_RING_RADIUS_DEFAULT = 999;

/** Spacing used when computing the `prefer` position, matching the same-named constants in the candidate
 * placements of `collab-demo-guide-layout`. */
const PREFER_CARD_GAP = 14;
const PREFER_EDGE_MARGIN = 8;
const PREFER_AVOID_MARGIN = 6;

/**
 * Narrowest width the card may shrink to.
 *
 * A 340px card does not fit beside a 1200px window's dialog, which leaves about 314px on each side, so the
 * card falls back inside the highlight
 * and covers the control being discussed. Twenty-odd pixels narrower fits beside it, which is steadier than
 * moving the card.
 *
 * The bottom row of exit, skip and back measures about 190px, and the narrowest card of 268 leaves about 234
 * inside,
 * so it fits and this width needs no extra height for the buttons.
 */
const CARD_MIN_WIDTH = 268;

/**
 * Duration of the shake when clicking somewhere inert, matching the 320ms of the `shake` animation in CSS.
 *
 * The shake is a one-off hint: it ends after that time and the next screen does not inherit it.
 */
const SHAKE_MS = 320;

/**
 * The side named by `prefer` is tried first.
 *
 * The `prefer` from the spec only changes which side is tried first and leaves the candidate order and the
 * algorithm of `cardPlacement` alone:
 * when that side has room it is used, and when it does not, or would cover the only clickable control, the
 * default result stands.
 */
function preferredPlacement(
  hole: Rect,
  viewport: Viewport,
  cardWidth: number,
  cardHeight: number,
  prefer: "left" | "right" | "top" | "bottom"
): CardPlacement | null {
  const height = cardHeight;
  const clampTop = (top: number) => Math.max(PREFER_EDGE_MARGIN, Math.min(top, viewport.height - height - PREFER_EDGE_MARGIN));
  const clampLeft = (left: number) => Math.max(PREFER_EDGE_MARGIN, Math.min(left, viewport.width - cardWidth - PREFER_EDGE_MARGIN));
  const arrowVertical = (top: number) => Math.max(18, Math.min(hole.top + hole.height / 2 - top - 6, height - 30));
  const arrowHorizontal = (left: number) => Math.max(18, hole.left + hole.width / 2 - left - 6);
  const spaceRight = viewport.width - (hole.left + hole.width) - PREFER_CARD_GAP - PREFER_EDGE_MARGIN;
  const spaceLeft = hole.left - PREFER_CARD_GAP - PREFER_EDGE_MARGIN;
  const spaceBelow = viewport.height - (hole.top + hole.height) - PREFER_CARD_GAP - PREFER_EDGE_MARGIN;
  const spaceAbove = hole.top - PREFER_CARD_GAP - PREFER_EDGE_MARGIN;
  if (prefer === "right") {
    if (spaceRight < cardWidth) return null;
    const top = clampTop(hole.top + hole.height / 2 - height / 2);
    return { left: hole.left + hole.width + PREFER_CARD_GAP, top, arrow: { side: "left", offset: arrowVertical(top) } };
  }
  if (prefer === "left") {
    if (spaceLeft < cardWidth) return null;
    const top = clampTop(hole.top + hole.height / 2 - height / 2);
    return { left: hole.left - PREFER_CARD_GAP - cardWidth, top, arrow: { side: "right", offset: arrowVertical(top) } };
  }
  if (prefer === "bottom") {
    if (spaceBelow < height) return null;
    const left = clampLeft(hole.left + hole.width / 2 - cardWidth / 2);
    return { left, top: hole.top + hole.height + PREFER_CARD_GAP, arrow: { side: "top", offset: arrowHorizontal(left) } };
  }
  if (spaceAbove < height) return null;
  const left = clampLeft(hole.left + hole.width / 2 - cardWidth / 2);
  return { left, top: hole.top - PREFER_CARD_GAP - height, arrow: { side: "bottom", offset: arrowHorizontal(left) } };
}

export function CollabDemoGuideOverlay(props: {
  state: DemoGuideState;
  onNext: () => void;
  /** While linked sessions are unauthorized the primary button offers to authorize and look, with the board
   * granting in place. */
  onGrant?: () => void;
  /** Goes back one screen, the counterpart of next: it returns to the screen just left. */
  onBack: () => void;
  onSkip: () => void;
  onExit: () => void;
  onRetry: () => void;
  onCloseComplete: () => void;
  onInvite: () => void;
  /** The join-project entry that `join-entry` should point at is not on screen at all, since API Key mode has no
   * such button: skip that screen. */
  onSkipJoinEntry?: () => void;
}) {
  const { t } = useTranslation();
  const { state } = props;
  const [layout, setLayout] = useState<{ hole: Rect; stroke: Rect | null; viewport: Viewport } | null>(null);
  /**
   * A shake when clicking somewhere inert: 0 means none, and a positive number identifies one shake.
   *
   * It has to happen exactly once: the value returns to 0 after `SHAKE_MS` and is cleared when the screen changes.
   * Earlier the number lingered,
   * so the outline and card remounted on every change with the `shake` class and each next click shook for no
   * reason.
   */
  const [shake, setShake] = useState(0);
  const shakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [cardHeight, setCardHeight] = useState(150);
  /** Window resizes, scrolling and animation ends bump it, which reruns the measurement with them. */
  const [measureTick, setMeasureTick] = useState(0);
  const cardRef = useRef<HTMLDivElement | null>(null);
  /**
   * The position measured in the latest frame.
   *
   * A new anchor only appears once the page has rendered, since the authorization dialog waits for the cloud to
   * return the request and the task page waits for the session to open,
   * so this copy is reused for those few hundred milliseconds and neither the mask nor the card disappears.
   */
  const lastLayoutRef = useRef<{ hole: Rect; stroke: Rect | null; viewport: Viewport } | null>(null);
  /** When the anchor was last scrolled into view: an anchor out of sight is scrolled again after a while,
   * without competing with the per-frame measurement. */
  const scrolledPhaseRef = useRef(0);
  /** The overlay fills the whole window, so the viewport is measured from it rather than from window, since the
   * two can disagree in screenshots and embedded hosts. */
  const rootRef = useRef<HTMLDivElement | null>(null);
  const target = demoGuideTarget(state.phase);
  const visible = state.status === "active" && state.phase !== "complete";
  /** Phases that draw the highlight and the card: the joined screen uses the mask too, while the wrap-up dialog
   * brings its own backdrop. */
  const masking = visible && state.phase !== "complete";

  /** Measures the highlight and the outline once; `key` tells whether the position changed. */
  const measure = useCallback((): { layout: { hole: Rect; stroke: Rect | null; viewport: Viewport } | null; key: string } => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return { layout: null, key: "none" };
    }
    const rootRect = rootRef.current?.getBoundingClientRect() ?? null;
    const viewport = rootRect && rootRect.width > 0 && rootRect.height > 0
      ? { width: rootRect.width, height: rootRect.height }
      : { width: window.innerWidth, height: window.innerHeight };
    const region = document.querySelector<HTMLElement>(`[data-demo-guide="${target.region}"]`)
      // When the main anchor is not on this page, as when the running assist bar is on the task page while the user
      // is on the board, the anchor that is present is used.
      ?? (target.fallback ? document.querySelector<HTMLElement>(`[data-demo-guide="${target.fallback}"]`) : null);
    if (!region) return { layout: null, key: "none" };
    const regionRect = region.getBoundingClientRect();
    if (!rectVisible(regionRect, viewport)) {
      // An anchor outside the window cannot simply leave things empty: with many sidebar projects the current
      // project's row wraps below the window,
      // no highlight can be measured, the whole guide including the mask, the card and the skip action disappears,
      // and the user can neither see the point nor move on.
      // So it is scrolled into view and the next frame measures it again; a measurement taken while things still move
      // or lay out is retried after a pause.
      const now = Date.now();
      if (now - scrolledPhaseRef.current > 800) {
        scrolledPhaseRef.current = now;
        region.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      return { layout: null, key: "none" };
    }
    // The highlight grows 6px by default, and some phases, the whole dialog and the create button, give their own
    // padding.
    const hole = padRect(regionRect, target.padding ?? DEMO_GUIDE_HOLE_PADDING, viewport);
    const strokeElement = target.stroke ? document.querySelector<HTMLElement>(`[data-demo-guide="${target.stroke}"]`) : null;
    const strokeRect = strokeElement ? padRect(strokeElement.getBoundingClientRect(), 3, viewport) : null;
    // Slide-in and scale animations move every frame, so positions are compared after rounding to 0.5px and small
    // drift does not count as a change.
    const rectKey = (rect: Rect | null) => (rect
      ? [rect.left, rect.top, rect.width, rect.height].map((value) => Math.round(value * 2) / 2).join(",")
      : "-");
    const key = `${rectKey(hole)}|${rectKey(strokeRect)}|${viewport.width}x${viewport.height}`;
    return { layout: { hole, stroke: strokeRect, viewport }, key };
  }, [target.region, target.stroke, target.fallback, target.padding, state.phase]);

  /**
   * Follows the target: slide-ins, scaling and centring change the position every frame, so a single measurement
   * would draw it wrong.
   * The guide therefore measures every frame while it is on screen and redraws only when the position changes,
   * which automatically follows resizes, scrolling, reflow and the end of animations,
   * and an element that appears late is drawn on the next frame.
   */
  /**
   * The first frame is measured synchronously, because the overlay and the dialog appear in the same commit and
   * the dialog DOM is already in the document by then.
   *
   * Relying on the rAF loop below alone makes the first frame one where the dialog is visible and the overlay is
   * still empty, since a null `layout` renders only an empty root,
   * and in that frame the user can see and click a dialog with no dimming. `useLayoutEffect` runs before the
   * browser paints,
   * so its measurement is used for the first paint and the overlay is already in place at first sight.
   */
  useLayoutEffect(() => {
    if (!masking || typeof window === "undefined") return;
    setLayout(measure().layout);
  }, [masking, measure, state.phase]);

  // Remember the last valid position: while the page switches and the anchor is not there yet this fills in, so
  // the mask does not vanish.
  useEffect(() => {
    if (layout) lastLayoutRef.current = layout;
  }, [layout]);

  useEffect(() => {
    if (!masking) {
      setLayout(null);
      return undefined;
    }
    if (typeof window === "undefined") return undefined;
    let frame = 0;
    let appliedKey: string | null = null;
    const step = () => {
      const next = measure();
      if (next.key !== appliedKey) {
        appliedKey = next.key;
        setLayout(next.layout);
      }
      frame = window.requestAnimationFrame(step);
    };
    frame = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(frame);
  }, [masking, measure, state.phase, measureTick]);

  // Scrolling and resizing are already covered by the per-frame measurement; these listeners exist so that
  // something explicit says a re-measure is due,
  // and they become the trigger points if the measurement ever moves to on-demand.
  useEffect(() => {
    if (!masking) return undefined;
    const bump = () => setMeasureTick((tick) => tick + 1);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(bump);
    observer?.observe(document.documentElement);
    document.addEventListener("animationend", bump, true);
    document.addEventListener("transitionend", bump, true);
    window.addEventListener("resize", bump);
    window.addEventListener("scroll", bump, true);
    return () => {
      observer?.disconnect();
      document.removeEventListener("animationend", bump, true);
      document.removeEventListener("transitionend", bump, true);
      window.removeEventListener("resize", bump);
      window.removeEventListener("scroll", bump, true);
    };
  }, [masking]);

  // The card height changes between steps, so it is measured once to keep it off the highlight and inside the
  // window.
  useLayoutEffect(() => {
    const element = cardRef.current;
    if (!element) return;
    const height = element.getBoundingClientRect().height;
    if (height > 0 && Math.abs(height - cardHeight) > 1) setCardHeight(height);
  }, [cardHeight, state.phase, state.error, state.askDelivered, confirming]);

  // The confirmation block folds away on a step change, so the exit question does not follow into the next step.
  useEffect(() => {
    setConfirming(false);
  }, [state.phase]);

  /** `join-entry` already reported its skip: one report per phase, and no repeat on a repaint. */
  const joinEntryReportedRef = useRef<DemoGuidePhase | null>(null);
  useEffect(() => {
    if (state.status !== "active" || state.phase !== "join-entry") {
      joinEntryReportedRef.current = null;
      return;
    }
    if (joinEntryReportedRef.current === "join-entry") return;
    if (typeof document === "undefined") return;
    joinEntryReportedRef.current = "join-entry";
    // The anchor lives in the create dialog and that screen has been open for several steps, so a missing anchor
    // means it never rendered at all, as in API Key mode where there is no join-project entry.
    // A bubble must not be pinned to an element that does not exist, so this screen is skipped.
    if (!document.querySelector('[data-demo-guide="create-join"]')) props.onSkipJoinEntry?.();
  }, [state.status, state.phase, props.onSkipJoinEntry]);

  const bump = useCallback(() => {
    setShake((value) => value + 1);
    if (shakeTimerRef.current) clearTimeout(shakeTimerRef.current);
    shakeTimerRef.current = setTimeout(() => {
      shakeTimerRef.current = null;
      setShake(0);
    }, SHAKE_MS);
  }, []);
  useEffect(() => () => {
    if (shakeTimerRef.current) clearTimeout(shakeTimerRef.current);
  }, []);
  // A screen change ends the shake: shaking means this spot is not clickable, which has nothing to do with the
  // next screen and must not carry over.
  useEffect(() => {
    if (shakeTimerRef.current) {
      clearTimeout(shakeTimerRef.current);
      shakeTimerRef.current = null;
    }
    setShake(0);
  }, [state.phase, state.status]);

  const card = useMemo(() => demoGuideCard(state, t), [state, t]);

  /**
   * The completion dialog keeps a single line about what comes next.
   *
   * Earlier it listed what this step did and added a paragraph about sharing and assist, but the user has just
   * done it by hand, so the list only repeats,
   * and the explanation belongs to the tour before it. Now it only says the next move: invite teammates into the
   * project.
   */
  if (state.status === "complete") {
    return (
      <div className={styles.completeLayer} role="dialog" aria-modal="true" aria-label={t("collab.demo.complete.title")}>
        <div className={styles.complete}>
          <h2 className={styles.completeTitle}>{t("collab.demo.complete.title")}</h2>
          <p className={styles.completeLead}>{t("collab.demo.complete.lead")}</p>
          <div className={styles.completeFoot}>
            <button type="button" className={styles.actionGhost} onClick={props.onInvite}>
              {t("collab.demo.complete.invite")}
            </button>
            <button type="button" className={styles.action} onClick={props.onCloseComplete}>
              {t("collab.demo.complete.finish")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!visible) return null;

  /**
   * At the instant of a page switch the anchor is not rendered yet, since the authorization dialog waits for the
   * cloud to return the request and the task page for the session to open.
   *
   * This used to return an empty container, so for those frames the mask and the card vanished while the page
   * stayed bright and clickable,
   * which read as the guide flashing away. It now reuses the previous frame's position and switches once the
   * anchor arrives;
   * with no previous frame at all, right at the start, at least one dim layer keeps the page from stray clicks.
   */
  const shown = layout ?? lastLayoutRef.current;
  if (!shown) {
    return (
      <div ref={rootRef} className={styles.root}>
        <div className={styles.pendingScrim} onClick={bump} aria-hidden="true" />
      </div>
    );
  }

  const { hole, stroke, viewport } = shown;
  // In a narrow window the card narrows to fit and never overflows horizontally.
  const fullCardWidth = Math.min(card.wide ? DEMO_GUIDE_CARD_WIDTH_WIDE : DEMO_GUIDE_CARD_WIDTH, viewport.width - 24);
  // How much space remains on either side of the highlight: the full width is used when it fits, and the
  // narrowed width when only that fits.
  // Narrowing only happens when the full card fits on neither side, so phases that already attach beside the
  // highlight keep their width and the layout stays steady.
  const spaceBeside = Math.max(
    viewport.width - (hole.left + hole.width) - PREFER_CARD_GAP - PREFER_EDGE_MARGIN,
    hole.left - PREFER_CARD_GAP - PREFER_EDGE_MARGIN
  );
  const cardWidth = fullCardWidth > spaceBeside && spaceBeside >= CARD_MIN_WIDTH
    ? Math.floor(spaceBeside)
    : fullCardWidth;
  // The second outline is drawn only when the control is smaller than the highlight and sits inside it: phases
  // where the highlight and the control share one anchor, step one and the pre-project screens,
  // already have one ring outside, and a second would make two rounded lines side by side.
  const innerRing = stroke && target.stroke !== target.region ? stroke : null;
  // The tip sits on the midpoint of one edge of the control with the whole arrow outside pointing inwards, as
  // `clickHintPlacement` describes, and takes no clicks itself.
  const clickHint = demoGuideClickTarget(target) && stroke ? clickHintPlacement(stroke, viewport) : null;
  // The card avoids both the only clickable control and the arrow pointing at it, since an arrow aimed at the
  // card would be nonsense.
  const avoidRect = stroke && clickHint ? unionRect(stroke, clickHintBounds(clickHint)) : stroke;
  // A phase's `prefer` only changes which side is tried first, and it is used only when that side has room and
  // leaves the only clickable control clear.
  const preferred = target.prefer
    ? preferredPlacement(hole, viewport, cardWidth, cardHeight, target.prefer)
    : null;
  const preferredFits = preferred !== null
    && (!avoidRect || !rectsIntersect(
      { left: preferred.left, top: preferred.top, width: cardWidth, height: cardHeight },
      padRect(avoidRect, PREFER_AVOID_MARGIN)
    ));
  const placement = preferredFits && preferred
    ? preferred
    : cardPlacement(hole, viewport, cardHeight, {
      hasStroke: stroke !== null,
      reserveBottom: target.cardBottomReserve ?? 0,
      cardWidth,
      // The single clickable control must never be covered by the card, which is the allow button in the
      // authorization dialog.
      avoid: avoidRect
    });
  // The highlight radius comes from the phase, with a default when none is set.
  const holeRadius = target.radius ?? DEMO_GUIDE_HOLE_RADIUS;
  const innerRadius = INNER_RING_RADIUS[state.phase] ?? INNER_RING_RADIUS_DEFAULT;
  // The outline ring means this spot is clickable, so the entrance screen (`clean`), phases with nothing
  // clickable such as the tour, the joined screen and the waiting screens,
  // and the explain-only pre-project screens (`blockStroke`) only dim.
  const quietRing = target.clean === true || target.stroke === null || target.blockStroke === true;
  // A pulsing arrow sits beside the control this screen wants clicked, since an outline alone often fails to read
  // as click here.
  // The arrow points at the control, with its tip on an edge midpoint at the SVG centre, turned to four directions
  // as a whole.
  const hintTurn = !clickHint
    ? "0deg"
    : clickHint.side === "bottom"
      ? "180deg"
      : clickHint.side === "right"
        ? "90deg"
        : clickHint.side === "left"
          ? "270deg"
          : "0deg";
  // When the highlight nearly fills the window, as the conversation area does, the card can only sit on top of it,
  // so it is clamped again here to stay inside the window.
  const cardTop = Math.max(8, Math.min(placement.top, viewport.height - cardHeight - 8));
  const cardLeft = Math.max(8, Math.min(placement.left, viewport.width - cardWidth - 8));
  // Explain-only screens (`blockStroke`) block the outlined control too, so an empty stroke is passed and the
  // whole highlight becomes inert.
  const blockers = blockerRects(hole, target.blockStroke ? null : stroke, target.blockRest);
  // The arrow sits on the edge facing the highlight: the left and right edges position it with top, and the top
  // and bottom edges with left.
  const vertical = placement.arrow.side === "left" || placement.arrow.side === "right";
  const arrowStyle: CSSProperties = vertical
    ? {
      top: `${placement.arrow.offset}px`,
      [placement.arrow.side]: "-6px"
    }
    : {
      left: `${placement.arrow.offset}px`,
      [placement.arrow.side]: "-6px"
    };
  // The mascot peeks over the card's top right corner, and moves to the top left when the card sits left of the
  // highlight with the arrow on its right, so it does not cover the control being pointed at.
  const petLeft = placement.arrow.side === "right" ? cardLeft + 2 : cardLeft + cardWidth - PET_SIZE + 4;
  // It rises about half its height above the card top, the same proportion as the memory management guide, and
  // the part that overlaps falls on the card's own white background.
  const petTop = Math.max(0, cardTop - 30);
  const primaryLabel = card.actionLabel ?? (card.action === "next"
    ? t("collab.demo.next")
    : card.action === "start"
      ? t("collab.demo.tour.start")
      : card.action === "grant"
        ? t("collab.demo.scan.grant")
        : t("collab.demo.done"));

  return (
    <div ref={rootRef} className={styles.root}>
      {maskRects(hole, viewport).map((rect, index) => (
        <div
          key={`mask-${index}`}
          className={styles.mask}
          data-demo-mask=""
          style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
          onClick={bump}
          aria-hidden="true"
        />
      ))}
      {blockers.map((rect, index) => (
        <div
          key={`blocker-${index}`}
          className={styles.blocker}
          style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
          onClick={bump}
          aria-hidden="true"
        />
      ))}
      {innerRing ? (
        <div
          key={`stroke2-${state.phase}-${shake}`}
          data-demo-stroke2=""
          className={`${styles.stroke2}${shake ? ` ${styles.shake}` : ""}`}
          style={{
            left: innerRing.left,
            top: innerRing.top,
            width: innerRing.width,
            height: innerRing.height,
            borderRadius: `${innerRadius}px`
          }}
          aria-hidden="true"
        />
      ) : null}
      <div
        key={`stroke-${state.phase}-${shake}`}
        data-demo-stroke=""
        className={`${styles.stroke}${quietRing ? ` ${styles.quiet}` : ""}${shake ? ` ${styles.shake}` : ""}`}
        style={{ left: hole.left, top: hole.top, width: hole.width, height: hole.height, borderRadius: `${holeRadius}px` }}
        aria-hidden="true"
      />
      {clickHint ? (
        <span
          key={`click-${state.phase}`}
          className={styles.clickHint}
          data-demo-click-hint={clickHint.side}
          style={{ left: clickHint.left, top: clickHint.top, ["--hint-turn" as string]: hintTurn }}
          aria-hidden="true"
        >
          <span className={styles.clickRipple} />
          <span className={`${styles.clickRipple} ${styles.clickRippleLate}`} />
          <svg className={styles.clickArrow} viewBox="0 0 48 48" focusable="false" aria-hidden="true">
            <path d="M24 24 L13 15 H19 V6 H29 V15 H35 Z" />
          </svg>
        </span>
      ) : null}
      <div
        ref={cardRef}
        key={`card-${state.phase}`}
        className={styles.card}
        data-shake={shake ? "true" : "false"}
        style={{
          left: cardLeft,
          top: cardTop,
          width: cardWidth,
          maxHeight: Math.max(120, viewport.height - 16),
          overflowY: "auto"
        }}
        role="dialog"
        aria-modal="false"
        aria-label={t("collab.demo.cardLabel")}
      >
        <span
          className={styles.arrow}
          style={{ ...arrowStyle, transform: "rotate(45deg)" }}
          aria-hidden="true"
        />
        {card.badge || card.stepName ? (
          <div className={styles.head}>
            {card.badge ? (
              <span className={`${styles.badge}${card.step === null ? ` ${styles.badgeIntro}` : ""}`}>
                {card.badge}
              </span>
            ) : null}
            {card.stepName ? <span className={styles.stepName}>{card.stepName}</span> : null}
          </div>
        ) : null}
        {state.error ? (
          <>
            <p className={styles.title}>{t("collab.demo.failed.title")}</p>
            <p className={styles.body}>{state.error}</p>
            <div className={styles.foot}>
              <span className={styles.footLeft}>
                <button type="button" className={styles.quiet} onClick={() => setConfirming(true)}>
                  {t("collab.demo.exit")}
                </button>
                {demoGuideSkippable(state.phase) ? (
                  <button type="button" className={styles.quiet} onClick={props.onSkip}>
                    {t("collab.demo.skip")}
                  </button>
                ) : null}
              </span>
              <span className={styles.footRight}>
                {/* Give a way out on failure too: going back one screen to adjust beats retrying in place. */}
                {card.canGoBack ? (
                  <button type="button" className={styles.actionGhost} onClick={props.onBack}>
                    {t("collab.demo.back")}
                  </button>
                ) : null}
                <button type="button" className={styles.action} onClick={props.onRetry}>
                  {t("collab.demo.retry")}
                </button>
              </span>
            </div>
          </>
        ) : (
          <>
            {card.title ? <p className={styles.title}>{card.title}</p> : null}
            {card.body ? (
              <p className={styles.body}>
                {card.bodyParts
                  ? card.bodyParts.map((part, index) => (part.strong
                    ? <strong key={index} className={styles.bodyStrong}>{part.text}</strong>
                    : <span key={index}>{part.text}</span>))
                  : card.body}
              </p>
            ) : null}
            {card.status ? <p className={styles.status}>{card.status}</p> : null}
            {confirming ? (
              <div className={styles.confirm}>
                {demoGuideIsBeforeProjectPhase(state.phase) ? (
                  // Before the project exists there are no members and nobody leaves, and exiting means the project
                  // is never created, so this screen asks a single question.
                  <p className={styles.confirmText}>{t("collab.demo.exit.bodyBeforeProject")}</p>
                ) : (
                  <>
                    <p className={styles.confirmTitle}>{t("collab.demo.exit.title")}</p>
                    <p className={styles.confirmText}>{t("collab.demo.exit.body")}</p>
                  </>
                )}
                <div className={styles.foot}>
                  <span className={styles.grow} />
                  <button type="button" className={styles.actionGhost} onClick={() => setConfirming(false)}>
                    {t("collab.demo.exit.continue")}
                  </button>
                  <button type="button" className={styles.action} onClick={props.onExit}>
                    {t("collab.demo.exit.confirm")}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* One row at the bottom: two quiet actions on the left, where exiting governs the whole run and
                    skipping governs only this screen, and back plus the primary button on the right. Skipping once
                    had a row of its own under the body, which on a narrow card stacked with the right-aligned back
                    button and looked crammed; everything now shares this row. */}
                <div className={styles.foot}>
                  <span className={styles.footLeft}>
                    <button type="button" className={styles.quiet} onClick={() => setConfirming(true)}>
                      {t("collab.demo.exit")}
                    </button>
                    {demoGuideSkippable(state.phase) ? (
                      <button type="button" className={styles.quiet} onClick={props.onSkip}>
                        {t("collab.demo.skip")}
                      </button>
                    ) : null}
                  </span>
                  <span className={styles.footRight}>
                    {card.canGoBack ? (
                      <button type="button" className={styles.actionGhost} onClick={props.onBack}>
                        {t("collab.demo.back")}
                      </button>
                    ) : null}
                    {card.action ? (
                      <button
                        type="button"
                        className={styles.action}
                        onClick={card.action === "grant" ? (props.onGrant ?? props.onNext) : props.onNext}
                        disabled={card.actionDisabled === true}
                      >
                        {primaryLabel}
                      </button>
                    ) : null}
                  </span>
                </div>
              </>
            )}
          </>
        )}
      </div>
      <span className={styles.pet} style={{ left: petLeft, top: petTop }} aria-hidden="true">
        <Memmy pose={card.pose} size={PET_SIZE} />
      </span>
    </div>
  );
}

/** Which step the card should show; the preview page and telemetry both read it from here. */
export { demoGuideStepNumberOf };
