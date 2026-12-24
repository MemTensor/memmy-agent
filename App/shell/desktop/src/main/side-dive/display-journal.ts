import { pointerObservation } from "./desktop-picture.js";
import { detailPage, observationIDs, type HistoryPage, type HistoryQuery, type ReadingIndex } from "./display-context.js";
import { setTimeout as delay } from "node:timers/promises";
import type { DisplayHistory } from "./display-command.js";
import type { DesktopObservation } from "./desktop-vision.js";
import type { VisibleLine } from "./watch.js";

// A retained frame is a read-only attachment. Deliberately omit the display
// layout, native handles, comparison closures, coordinates and input boundary.
export type RecalledFrame = { id: number; image: string };
type Picture = RecalledFrame & {
  displayID: number;
  generation: number;
  lines?: readonly VisibleLine[];
  reading?: Promise<void>;
  prior?: number;
  afterScroll?: true;
  pane?: readonly [number, number, number, number];
  sameControl?: string[][];
};
export type ObservationCause = "wait" | "inspect" | "observe" | "peek" | "resume";
type ReadingLine = { x: number; y: number; text: string };
export type PictureReading = {
  id: number; visible?: ReadingLine[]; newlyVisible?: ReadingLine[]; sameControl?: string[][];
  scroll?: {
    display: number; prior: number; panePercent?: number[]; sharedMovingLines?: number;
    lineHeightPercent?: number;
    textShift?: { axis: "x" | "y"; percentOfPane: number; matchingLines: number };
  };
};

// Keep text that shares a single observed control together. Use only
// the geometry for this frame, never labels or task-specific heuristics.
// Overlapping controls are not evidence of a common container.
export function byControl(view: DesktopObservation, lines: readonly VisibleLine[]) {
  if (!view.controlHints?.length) return;
  const main = view.layout.displays.find(tile => tile.available && tile.role === "main");
  if (!main || main.displayID !== view.layout.activeDisplayID) return;
  const [left, top, width, height] = main.imageRect;
  const groups = new Map<number, string[]>();
  for (const { text, box: [x, y, w, h] } of lines) {
    const u = left + (x + w / 2) * width, v = top + (y + h / 2) * height;
    let owner: number | undefined;
    for (const [index, [, cx, cy, dx, dy]] of view.controlHints.entries()) {
      if (Math.abs(cx - u) * 2 >= dx || Math.abs(cy - v) * 2 >= dy) continue;
      if (owner != null) { owner = undefined; break; }
      owner = index;
    }
    if (owner == null) continue;
    const group = groups.get(owner);
    if (group) group.push(text);
    else groups.set(owner, [text]);
  }
  return groups;
}
function controlText(view: DesktopObservation, lines: readonly VisibleLine[]) {
  const groups = byControl(view, lines);
  if (!groups) return;
  const rows = [...groups.values()].filter(group => group.length > 1);
  if (rows.length) return rows;
}
// A scroll receipt can bound the moving area. Report overlap only for
// unique literals that moved within that pane on two adjacent frames.
// A common toolbar, repeated amount or status is no proof of coverage.
function fullReading(picture: Picture, lines: readonly VisibleLine[], earlier?: Picture): PictureReading {
  const { id, sameControl, pane, displayID } = picture;
  const result: PictureReading = { id, visible: readingLines(lines), ...(sameControl && { sameControl }) };
  if (!picture.afterScroll || !earlier || earlier.displayID !== displayID || earlier.generation !== picture.generation) return result;
  const heights = lines.map(line => line.box[3]).filter(h => h > 0).sort((a, b) => a - b);
  result.scroll = { display: displayID, prior: earlier.id,
    ...(heights.length && { lineHeightPercent: Math.round(1000 * heights[Math.floor(heights.length / 2)]) / 10 }) };
  if (!pane) return result;
  result.scroll.panePercent = pane.map(v => Math.round(100 * v));
  if (!earlier.lines?.length) return result;
  const unique = (rows: readonly VisibleLine[]) => {
    const map = new Map<string, readonly number[] | undefined>();
    for (const { text, box: [x, y, w, h] } of rows) {
      const u = x + w / 2, v = y + h / 2;
      if (u < pane[0] || u > pane[2] || v < pane[1] || v > pane[3]) continue;
      map.set(text, map.has(text) ? undefined : [u, v]);
    }
    return map;
  };
  const before = unique(earlier.lines);
  let overlap = 0;
  const offsets: [number[], number[]] = [[], []];
  for (const [text, current] of unique(lines)) {
    const old = before.get(text);
    if (!current || !old) continue;
    const dx = current[0] - old[0], dy = current[1] - old[1];
    if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) continue;
    overlap++;
    if (Math.abs(dx) < 0.01) offsets[1].push(dy);
    if (Math.abs(dy) < 0.01) offsets[0].push(dx);
  }
  result.scroll.sharedMovingLines = overlap;
  // Compare unrounded centres inside the same measured region. A wheel
  // delta, a normalised scrollbar value and an observed displacement are
  // independent facts. Never infer one unit from another or scale input.
  const axis = offsets[0].length > offsets[1].length ? 0 : 1;
  const values = offsets[axis].sort((a, b) => a - b);
  const extent = pane[axis + 2] - pane[axis];
  if (extent > 0 && values.length > 1 && values.length * 2 > overlap) {
    const delta = values[Math.floor(values.length / 2)];
    const matchingLines = values.filter(offset => Math.abs(offset - delta) < 0.01).length;
    if (matchingLines > 1 && matchingLines * 2 > overlap) result.scroll.textShift = {
      axis: axis ? "y" : "x", percentOfPane: Math.round(100 * delta / extent), matchingLines,
    };
  }
  return result;
}

function readingLines(lines: readonly VisibleLine[]) {
  return lines.map(({ box: [x, y], text }) => ({
    x: Math.round(x * 100), y: Math.round(y * 100), text,
  }));
}

// Keep each literal from earlier readings once, with
// the first frame on which it was seen. Positions move on every page.
// The originals remain available to recall, review and follow-up turns.
// A repeated line is not evidence that something was entered twice.
export function textIndex(pictures?: readonly PictureReading[]) {
  if (!pictures) return;
  const seen = new Set<string>();
  return pictures.flatMap(picture => {
    const literals: string[] = [];
    for (const line of picture.visible ?? picture.newlyVisible ?? []) {
      if (seen.has(line.text)) continue;
      literals.push(line.text);
      seen.add(line.text);
    }
    return literals.length ? [[picture.id, literals] as const] : [];
  });
}

// Present change over time by location, not as properties of the control
// that was clicked. A changing status in a side panel, for example, can
// describe the whole view. These approximate percentages are read-only.
export function readingTimeline(pictures?: readonly PictureReading[]) {
  if (!pictures) return;
  const locations: { leftPercent: number; topPercent: number; samples: [number, string][] }[] = [];
  for (const picture of pictures) {
    for (const { x, y, text } of picture.visible ?? picture.newlyVisible ?? []) {
      const found = locations.find(place => Math.abs(place.leftPercent - x) <= 1 &&
        Math.abs(place.topPercent - y) <= 1 && place.samples.at(-1)?.[0] !== picture.id);
      if (found) found.samples.push([picture.id, text]);
      else locations.push({ leftPercent: x, topPercent: y, samples: [[picture.id, text]] });
    }
  }
  return locations.sort((a, b) => a.leftPercent - b.leftPercent || a.topPercent - b.topPercent);
}
type Evidence = {
  op: DisplayHistory["command"]["op"];
  attempt?: number;
  receipt?: number;
  aimedAt?: string;
  targetLabel?: string;
  position?: { display: number; leftPercent: number; topPercent: number };
  visibleBefore?: readonly string[];
  pointerAfter?: {
    display: number; leftPercent: number; topPercent: number;
    inside?: string[]; visible?: string[]; withinPercent?: [number, number];
  };
  titleVerified?: true;
  toggle?: DisplayHistory["toggle"];
  scrollPosition?: DisplayHistory["scrollPosition"];
  textEffect?: DisplayHistory["textEffect"];
  // Counts only. Never keep typed content or the contents of an editor.
  insertion?: { breaks: number; method: "literal" | "shift+enter"; followsText?: true };
  after?: number;
};
export type DisplayTurn = {
  taskID?: number;
  request: string;
  operations: Record<string, number>;
  outcome: string;
  observations: string[];
  before?: number;
  views?: { id: number; source: ObservationCause; displayID: number }[];
  delivered: Evidence[];
};

// A review needs both the order of events and the provenance of each
// observation. Join by the native receipt's after ID only. Text that
// appears elsewhere in the frame is not a property of the clicked control.
export function observedChanges(
  readings: readonly PictureReading[] | undefined,
  earlier: readonly DisplayTurn[] | undefined,
  live: Pick<DisplayTurn, "delivered"> | undefined,
) {
  if (!readings?.length) return;
  const events = new Map<number, Evidence>();
  for (const turn of [...(earlier ?? []), live]) {
    for (const evidence of turn?.delivered ?? []) {
      if (evidence.after != null) events.set(evidence.after, evidence);
    }
  }
  return readings.map(({ id, visible, newlyVisible, sameControl, scroll }) => {
    const event = events.get(id);
    const lines = (visible ?? newlyVisible ?? []).map(line => [line.x, line.y, line.text] as const);
    return {
      id,
      ...(event && { following: {
        op: event.op, target: event.targetLabel, position: event.position, titleVerified: event.titleVerified,
        textEffect: event.textEffect, insertion: event.insertion, toggle: event.toggle, scrollPosition: event.scrollPosition,
      } }),
      ...(visible ? { visible: lines } : { newlyVisible: lines }),
      ...(sameControl && { sameControl }), ...(scroll && { scroll }),
    };
  });
}

// Project the labels of the current main tile onto its actual image
// grid. Earlier readings remain historical evidence, never destinations.
export type VisibleTextBox = readonly [string, number, number, number, number];
// Only this reader can associate a set of labels with an observation.
// A copied/historical list, even on the same display, has no targets.
const origins = new WeakMap<readonly VisibleTextBox[], DesktopObservation>();
export function uniqueLabel(view: DesktopObservation, rows: readonly VisibleTextBox[], literal: string) {
  if (!literal.trim() || origins.get(rows) !== view || !view.current()) return;
  const matches = rows.filter(([label]) => label === literal);
  if (matches.length === 1) return matches[0];
}
// A model need not pronounce or reconstruct icons, punctuation or mixed
// scripts. Keep the literal contract and all its uniqueness checks. Keys
// exist on this immutable reading only and are not persisted as targets.
let sequence = 0;
const references = new WeakMap<readonly VisibleTextBox[], ReadonlyMap<string, VisibleTextBox>>();
export function liveLabels(view: DesktopObservation, rows?: readonly VisibleTextBox[]) {
  if (!rows || origins.get(rows) !== view || !view.current()) return rows;
  let index = references.get(rows);
  if (!index) {
    const prefix = "L" + (++sequence).toString(36) + "-";
    const entries = new Map<string, VisibleTextBox>();
    const counts = new Map<string, number>();
    for (const [label] of rows) counts.set(label, (counts.get(label) ?? 0) + 1);
    for (const [i, row] of rows.entries()) {
      if (row[0].trim() && counts.get(row[0]) === 1) entries.set(prefix + (i + 1), row);
    }
    references.set(rows, index = entries);
  }
  const ids = new Map([...index].map(([id, row]) => [row, id]));
  return rows.map(row => {
    const id = ids.get(row);
    return id ? [...row, id] as const : row;
  });
}

export function referencedLabel(view: DesktopObservation, rows: readonly VisibleTextBox[], id: string) {
  const row = references.get(rows)?.get(id);
  if (row && uniqueLabel(view, rows, row[0]) === row) return row;
}

export function textBoxes(view: DesktopObservation, lines: readonly VisibleLine[]) {
  const main = view.layout.displays.find(d => d.role === "main");
  if (!view.current() || !main?.available || main.displayID !== view.layout.activeDisplayID) return;
  const [left, top, width, height] = main.imageRect;
  const result: VisibleTextBox[] = [];
  // Only live pointing uses the separated regions. Reading and recall
  // keep the original line and its punctuation as a single observation.
  for (const { text, box: [x, y, w, h] } of lines.flatMap(line => line.runs ?? [line])) {
    if (!text || ![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 ||
        x >= 1 || y >= 1 || w <= 0 || h <= 0) continue;
    const dx = Math.min(1 - x, w), dy = Math.min(1 - y, h);
    result.push([text, left + Math.min(width - 1, Math.floor((x + dx / 2) * width)),
      top + Math.min(height - 1, Math.floor((y + dy / 2) * height)),
      Math.max(1, Math.round(dx * width)), Math.max(1, Math.round(dy * height))]);
  }
  if (result.length && Buffer.byteLength(JSON.stringify(result)) <= 16000) {
    for (const row of result) Object.freeze(row);
    origins.set(Object.freeze(result), view);
    return result;
  }
}

// Per-panel, memory only. Task and dialogue lifetimes are independent.
// Limit pictures separately from their lightweight text and receipts.
// A reconnect never expires a task or renumbers an observation.
const retainedTasks = 18;
export class DisplayJournal {
  private seq = 0;
  private pictureBytes = 0;
  private readonly sizes = new Map<number, number>();

  constructor(private readonly pictureBudget = 96 * 1024 * 1024) {}

  private releaseImage(id: number) {
    this.pictureBytes -= this.sizes.get(id) ?? 0;
    this.sizes.delete(id);
    const frame = this.frames.get(id);
    if (frame) frame.image = "";
  }
  private retainImage(picture: Picture) {
    const bytes = Buffer.byteLength(picture.image);
    this.sizes.set(picture.id, bytes);
    this.pictureBytes += bytes;
    for (const id of this.sizes.keys()) {
      if (this.pictureBytes <= this.pictureBudget) break;
      if (id !== picture.id && id !== this.active?.before) this.releaseImage(id);
    }
  }
  private readonly turns = new Map<string, DisplayTurn>();
  private readonly frames = new Map<number, Picture>();
  private active?: DisplayTurn;
  private pending?: Evidence;
  private readonly screenText = new WeakMap<DesktopObservation, Promise<readonly VisibleLine[] | undefined>>();

  // Only interactive labels can be augmented. Never mix recognition
  // variants into the sequence of readings used for recall or reviews.
  private readonly supplements = new WeakMap<DesktopObservation, readonly VisibleLine[]>();
  async readSmallText(view: DesktopObservation, signal: AbortSignal) {
    if (signal.aborted || !view.current() || !view.readSmallText || this.supplements.has(view)) return;
    this.supplements.set(view, []);
    const extra = await view.readSmallText();
    if (extra?.length && !signal.aborted && view.current()) this.supplements.set(view, extra);
  }
  private readonly completed = new WeakMap<DesktopObservation, readonly VisibleLine[]>();
  // This is a projection of already available recognition, not another
  // read. The image and the model's pixel path are always available.
  controlWords(view: DesktopObservation) {
    const lines = this.completed.get(view);
    if (lines && view.current()) return byControl(view, lines);
  }
  recognizedText(view: DesktopObservation, signal: AbortSignal) {
    const lines = this.completed.get(view);
    if (!lines || signal.aborted || !view.current()) return;
    const ordinary = textBoxes(view, lines);
    const extra = this.supplements.get(view);
    if (!extra?.length || !ordinary?.length) return ordinary;
    const enhanced = [...ordinary];
    for (const row of textBoxes(view, extra) ?? []) {
      const [, x, y, w, h] = row;
      // Never replace, split, move or duplicate a primary hit. A naming
      // conflict elsewhere is still subject to normal uniqueness checks.
      if (!enhanced.some(([, u, v, a, b]) => 2 * Math.abs(x - u) < w + a && 2 * Math.abs(y - v) < h + b))
        enhanced.push(row);
    }
    if (enhanced.length === ordinary.length || Buffer.byteLength(JSON.stringify(enhanced)) > 16000) return ordinary;
    origins.set(Object.freeze(enhanced), view);
    return enhanced;
  }
  private reading(view: DesktopObservation) {
    const known = this.screenText.get(view);
    if (known) return known;
    let work: Promise<readonly VisibleLine[] | undefined>;
    try { work = view.readVisible?.() ?? Promise.resolve(undefined); }
    catch { work = Promise.resolve(undefined); }
    void work.then(lines => { if (lines) this.completed.set(view, lines); }, () => {});
    this.screenText.set(view, work);
    return work;
  }

  // During a property review the native reader processes the two
  // resolutions in order. Let the panel reader and the operator share
  // their union. Neither a cold model nor a stalled IPC may hold up input.
  async propertyLabels(view: DesktopObservation, signal: AbortSignal) {
    if (!view.readSmallText || view.inspection) return this.currentText(view, signal);
    if (signal.aborted || !view.current()) return;
    const timer = new AbortController();
    try {
      const first = this.reading(view);
      await Promise.race([Promise.allSettled([first, this.readSmallText(view, signal)]),
        delay(750, undefined, { signal: AbortSignal.any([timer.signal, signal]), ref: false })]);
      return this.recognizedText(view, signal);
    } catch { return; } finally { timer.abort(); }
  }

  async currentText(view: DesktopObservation, signal: AbortSignal) {
    if (!view.readVisible || !view.current() || signal.aborted) return;
    const timer = new AbortController();
    try {
      const lines = await Promise.race([this.reading(view),
        delay(250, undefined, { signal: AbortSignal.any([timer.signal, signal]), ref: false })]);
      if (lines && !signal.aborted) return textBoxes(view, lines);
    } catch { return; } finally { timer.abort(); }
  }

  // Forecast the first request without registering any new task or frame.
  previewTask() {
    return {
      displayTurns: [...this.turns.values()].slice(1 - retainedTasks),
      displayObservations: { before: this.seq + 1, delivered: [] },
      displayReadings: this.readings(),
    };
  }

  // Dialogue has an independent message limit. Corrections and status
  // answers in a single task should not evict unrelated tasks one by one.
  beginTask(request: string, submissionID: string, taskID: number, limit = retainedTasks) {
    const retained = new Set(limit > 1 ? [...this.turns.keys()].slice(1 - limit) : []);
    const next = this.begin(request, submissionID, retained);
    next.current.taskID = taskID;
    return next;
  }

  begin(request: string, submissionID: string, retained: ReadonlySet<string>) {
    for (const [id, record] of this.turns) {
      if (retained.has(id)) continue;
      this.turns.delete(id);
      for (const frame of observationIDs(record)) {
        this.releaseImage(frame);
        this.frames.delete(frame);
      }
    }
    this.pending = undefined;
    const previous = [...this.turns.values()];
    const current: DisplayTurn = { request, observations: [], operations: {}, delivered: [], outcome: "active" };
    this.active = current;
    this.turns.set(submissionID, current);
    return { current, previous };
  }

  finish(outcome: string) {
    if (this.active?.outcome === "active") this.active.outcome = outcome;
    this.pending = undefined;
    this.active = undefined;
  }

  clear() {
    this.finish("stopped");
    this.turns.clear();
    this.frames.clear();
    this.sizes.clear();
    this.pictureBytes = 0;
  }

  // This is OCR of the exact pre-input frame, never a receiver identity,
  // reusable handle or claim about the postcondition. Do not wait for OCR.
  private wordsAt(view: DesktopObservation, x: number, y: number) {
    const lines = this.completed.get(view);
    if (!lines || !view.controlHints?.length) return;
    let owner: number | undefined;
    for (const [i, [kind, cx, cy, width, height]] of view.controlHints.entries()) {
      if (2 * Math.abs(x - cx) >= width || 2 * Math.abs(y - cy) >= height) continue;
      if (kind === "editor" || owner != null) return;
      owner = i;
    }
    if (owner == null) return;
    const labels = byControl(view, lines)?.get(owner);
    if (labels?.length && Buffer.byteLength(JSON.stringify(labels)) <= 256) return labels;
  }

  sent(turn: DisplayTurn, row: DisplayHistory, before?: DesktopObservation) {
    if (turn !== this.active || row.result !== "sent") return;
    const { command, receipt } = row;
    const aimedAt = command.op === "click" ? command.expectedTitle :
      command.op === "open_app" ? command.name : undefined;
    const item: Evidence = {
      op: command.op, attempt: row.attempt, receipt, aimedAt, targetLabel: row.targetLabel, titleVerified: row.titleVerified,
      toggle: row.toggle, scrollPosition: row.scrollPosition, textEffect: row.textEffect,
    };
    if (command.op === "type") item.insertion = {
      breaks: (command.text.match(/\r\n|[\r\n\u2028\u2029]/gu) ?? []).length,
      method: command.lineBreak ?? "literal",
      ...(turn.delivered.at(-1)?.op === "type" && { followsText: true as const }),
    };
    // A confirmed point exists even if the OS could not name the receiver.
    // It identifies the posted gesture in its original picture, not a hit
    // on a particular control, an app outcome or a reusable live target.
    if (command.op === "click" && row.imageSize) {
      const labels = before && this.wordsAt(before, command.x, command.y);
      if (labels) item.visibleBefore = labels;
      const [width, height] = row.imageSize;
      if (width > 0 && height > 0) item.position = {
        display: row.displayID, leftPercent: Math.round(100 * command.x / width),
        topPercent: Math.round(100 * command.y / height),
      };
    }
    turn.delivered.push(item);
    this.pending = item;
  }

  observe(turn: DisplayTurn, view: DesktopObservation, source?: ObservationCause,
      panePixels?: readonly [number, number, number, number]) {
    if (turn !== this.active || !view.current()) return;
    if (turn.before && !this.pending && !source) return;
    const id = ++this.seq;
    const displayID = view.layout.activeDisplayID;
    const prior = turn.before ? id - 1 : undefined;
    const picture: Picture = { id, displayID, generation: view.layout.generation, image: view.image, prior };
    if (this.pending?.op === "scroll") {
      picture.afterScroll = true;
      const main = panePixels && view.layout.displays.find(tile => tile.available && tile.role === "main");
      if (main && panePixels && main.displayID === displayID) {
        const [x, y, w, h] = main.imageRect;
        const [l, t, right, bottom] = panePixels;
        // scrollPanePixels reports the last included pixel, not its far edge.
        picture.pane = [(l - x) / w, (t - y) / h, (right + 1 - x) / w, (bottom + 1 - y) / h];
      }
    }
    this.frames.set(id, picture);
    this.retainImage(picture);
    const event = this.pending;
    if (event) event.after = id;
    else if (!turn.before) turn.before = id;
    else if (source) (turn.views ??= []).push({ id, source, displayID });
    this.pending = undefined;

    // The requested coordinate is not evidence that the pointer arrived.
    // The system may also hide its cursor in the screenshot. Record the
    // observed position on the actual post-input frame, without handles.
    const pointer = event?.op === "move" || event?.op === "drag" || event?.op === "click"
      ? pointerObservation(view) : undefined;
    const inside = pointer?.inside;
    if (event && pointer) {
      const [width, height] = view.layout.size;
      event.pointerAfter = {
        display: displayID, leftPercent: Math.round(pointer.x * 100 / width),
        topPercent: Math.round(pointer.y * 100 / height),
        ...(inside && { inside: inside.map(([kind]) => kind) }),
      };
      if (inside?.length === 1) {
        const [, cx, cy, w, h] = inside[0];
        if (w > 0 && h > 0) event.pointerAfter.withinPercent = [
          Math.round(50 + (pointer.x - cx) * 100 / w), Math.round(50 + (pointer.y - cy) * 100 / h),
        ];
      }
    }

    // Images and input receipts are independent of optional text recognition.
    // Attach a late result only to the original frame, never to its successor.
    if (view.readVisible) {
      picture.reading = this.reading(view).then(lines => {
        if (lines && this.frames.get(id) === picture) {
          picture.lines = lines;
          picture.sameControl = controlText(view, lines);
          // Keep observations even if the next frame arrived before OCR.
          // An overlap alone cannot identify a control. Never attach an
          // editor's contents or select one of several possible owners.
          if (event?.pointerAfter && inside?.length === 1 && inside[0][0] !== "editor") {
            const [, x, y, width, height] = inside[0];
            const labels = (textBoxes(view, lines) ?? []).flatMap(([text, u, v]) =>
              2 * Math.abs(x - u) < width && 2 * Math.abs(y - v) < height ? [text] : []);
            if (labels.length && Buffer.byteLength(JSON.stringify(labels)) <= 512)
              event.pointerAfter.visible = labels;
          }
        }
      }, () => { /* Retain the original picture if recognition failed. */ })
        .finally(() => { picture.reading = undefined; });
    }
  }

  // Supply the original scope of this task to the read-only reviewer.
  // The list or selection can have changed as a consequence of an input.
  // Never resolve an action against an old frame or pass its native handles.
  initialForReview(view: DesktopObservation): RecalledFrame | undefined {
    const turn = this.active;
    // Only observed receivers identify visits.
    if (!turn?.before || !view.current() ||
        !turn.delivered.some(event => event.after != null && event.targetLabel)) return;
    const first = this.frames.get(turn.before);
    if (!first?.image || first.generation !== view.layout.generation ||
        first.displayID !== view.layout.activeDisplayID || first.image === view.image) return;
    return { id: first.id, image: first.image };
  }

  private matchingPicture(view: DesktopObservation) {
    const last = this.frames.get(this.seq);
    if (this.active && last && view.current() &&
        last.generation === view.layout.generation && last.displayID === view.layout.activeDisplayID &&
        last.image === view.image) return last;
  }

  // Only a before/after review benefits from waiting for the current
  // reading. Reuse the work already in flight for these exact pixels.
  // Local Vision can be slow on cold start. Proceed with the images
  // after the usual recognition interval without cancelling later recall.
  async settleReading(view: DesktopObservation, signal: AbortSignal) {
    const frame = this.matchingPicture(view);
    if (!frame?.reading || frame.lines) return;
    const timer = new AbortController();
    try {
      await Promise.race([frame.reading,
        delay(250, undefined, { signal: AbortSignal.any([timer.signal, signal]), ref: false })]);
    } finally { timer.abort(); }
  }

  // The history stores deltas, so an unchanged current frame may have
  // no entry. Reuse completed OCR only for an exact match to its image.
  matchingReading(view: DesktopObservation): PictureReading | undefined {
    const last = this.matchingPicture(view);
    if (!last?.lines?.length) return;
    const entry = fullReading(last, last.lines);
    if (Buffer.byteLength(JSON.stringify(entry)) <= 32000) return entry;
  }

  // OCR resolves once per frame. A delta also depends on whether the
  // preceding frame was retained and its own recognition has finished.
  // Do not pin the previous picture, or give a cached delta to recall.
  private readonly projections = new WeakMap<Picture, {
    full: boolean; prior?: number; ready: boolean; size: number; entry?: PictureReading;
  }>();

  private project(picture: Picture, lines: readonly VisibleLine[], full: boolean) {
    const { id, prior, displayID } = picture;
    const earlier = prior ? this.frames.get(prior) : undefined;
    const ready = !!earlier?.lines;
    const cached = this.projections.get(picture);
    if (cached && cached.full === full && cached.prior === earlier?.id && cached.ready === ready) return cached;
    const before = !full && earlier?.displayID === displayID ? earlier.lines : undefined;
    let entry: PictureReading | undefined;
    if (before) {
      // Group candidates by literal first. The position tolerance still
      // applies to every occurrence, including repeated labels.
      const byText = new Map<string, VisibleLine[]>();
      for (const row of before) {
        const old = byText.get(row.text);
        if (old) old.push(row);
        else byText.set(row.text, [row]);
      }
      const changed = lines.filter(line => !byText.get(line.text)?.some(old =>
        Math.abs(old.box[0] - line.box[0]) < 0.01 && Math.abs(old.box[1] - line.box[1]) < 0.01));
      if (changed.length) entry = { id, newlyVisible: readingLines(changed) };
    } else entry = fullReading(picture, lines, earlier);
    const size = entry ? Buffer.byteLength(JSON.stringify(entry)) : 0;
    const projection = { full, prior: earlier?.id, ready, entry, size };
    this.projections.set(picture, projection);
    return projection;
  }

  // The realtime provider can treat several stills as a single video,
  // collapsing transient text. Preserve each change under its own picture
  // ID. Include the initial state of each acted-on view so the model can
  // distinguish a change in page state from the content of the new item.
  readings(recall?: readonly RecalledFrame[], activeOnly: boolean | "earlier" = false): PictureReading[] | undefined {
    const result: PictureReading[] = [];
    const selected = new Set(recall?.map(frame => frame.id));
    const first = this.active?.before;
    const priority = new Set([this.seq, first]);
    // Requested attachments spend the enlarged budget first. A short
    // combined review can also keep the original and adjacent readings.
    const ids = recall && activeOnly ? [...selected] : [
      ...selected, ...[...priority].filter(id => !id || !selected.has(id)),
      ...[...this.frames.keys()].reverse().filter(id => !priority.has(id) && !selected.has(id)),
    ];
    for (const turn of this.turns.values()) {
      if (turn.before && (turn.delivered.length || turn.views || turn !== this.active)) selected.add(turn.before);
    }
    let bytes = 0;
    for (const id of ids) {
      if (id == null) continue;
      if (!recall && activeOnly) {
        const current = first != null && id >= first;
        if (activeOnly === "earlier" ? current : !current) continue;
      }
      const picture = this.frames.get(id);
      if (!picture?.lines?.length || (!picture.prior && !selected.has(id))) continue;
      // A scrolling viewport can replace a row while repeating its status
      // at exactly the same pixel. Retain the viewport as one observation.
      const { size, entry } = this.project(picture, picture.lines, selected.has(id) || !!picture.afterScroll);
      if (!entry || bytes + size > (recall ? 96000 : 32000)) continue;
      bytes += size;
      result.push(entry);
    }
    return result.length ? result.sort((a, b) => a.id - b.id) : undefined;
  }

  // Only count registered frames. Do not re-read text or hold any
  // pictures while the model reasons about gaps in its evidence.
  readingIndex(earlierOnly = false): ReadingIndex[] {
    const index: ReadingIndex[] = [];
    for (const turn of this.turns.values()) {
      if (turn.taskID == null || (earlierOnly ? turn === this.active : turn !== this.active)) continue;
      // The initial live image is attached directly. At that point
      // there is no earlier observation from this task to look up.
      if (!earlierOnly && !turn.delivered.length && !turn.views?.length) continue;
      const ids = observationIDs(turn);
      if (!ids.length) continue;
      const row: ReadingIndex = { taskID: turn.taskID, ready: [], pending: [], empty: [], unavailable: [] };
      for (const id of ids) {
        const frame = this.frames.get(id);
        const state = frame?.lines ? frame.lines.length ? "ready" : "empty" : frame?.reading ? "pending" : "unavailable";
        row[state].push(id);
      }
      index.push(row);
    }
    return index;
  }

  private select(query: HistoryQuery, earlierOnly: boolean) {
    const { taskID, text, from, section } = query;
    const turns = [...this.turns.values()].filter(turn => !earlierOnly || turn !== this.active);
    const selected = taskID == null ? undefined : turns.find(turn => turn.taskID === taskID);
    if (taskID != null && !selected) return;
    if (section && section !== "screen") return { selected, ids: [] as number[] };
    if (!text?.trim() && !selected) return;
    const ids = selected ? observationIDs(selected) : turns.flatMap(observationIDs);
    if (from == null) return { selected, ids };
    const offset = ids.indexOf(from);
    if (offset >= 0) return { selected, ids: ids.slice(offset) };
  }

  // Join existing recognition for the selected frames only. Never start
  // another capture, or turn a slow reader into an unbounded task stall.
  async readPage(query: HistoryQuery, signal: AbortSignal, written?: readonly string[], earlierOnly = false) {
    signal.throwIfAborted();
    const owner = this.active;
    const selection = this.select(query, earlierOnly);
    if (!selection) return;
    const waiting = selection.ids.flatMap(id => this.frames.get(id)?.reading ?? []);
    if (waiting.length) {
      const timer = new AbortController();
      try {
        await Promise.race([Promise.allSettled(waiting),
          delay(250, undefined, { signal: AbortSignal.any([timer.signal, signal]), ref: false })]);
      } finally { timer.abort(); }
    }
    signal.throwIfAborted();
    if (owner !== this.active) return;
    return this.page(query, written, earlierOnly);
  }

  // A prior-only review cannot see the new desktop even via a literal
  // search, a guessed ID, pagination, or a historical picture request.
  page(query: HistoryQuery, written?: readonly string[], earlierOnly = false): HistoryPage | undefined {
    const { taskID, text, section } = query;
    const selection = this.select(query, earlierOnly);
    if (!selection) return;
    const { selected, ids } = selection;
    if (section && section !== "screen")
      return selected && detailPage(selected, query, selected === this.active ? written : undefined);
    const literal = text?.trim().normalize("NFKC").toLowerCase();
    // The next page cursor can be beyond an unfinished frame. A
    // separate retry cursor prevents a late result becoming invisible.
    const waiting = ids.filter(id => !!this.frames.get(id)?.reading && !this.frames.get(id)?.lines);
    const pending = waiting.length ? { pending: waiting.length, pendingFrom: waiting[0] } : undefined;
    const readings: PictureReading[] = [];
    let size = 0;
    for (const id of ids) {
      const frame = this.frames.get(id);
      if (!frame?.lines?.length || (literal && !frame.lines.some(line =>
          line.text.normalize("NFKC").toLowerCase().includes(literal)))) continue;
      const row = fullReading(frame, frame.lines, frame.prior ? this.frames.get(frame.prior) : undefined);
      size += Buffer.byteLength(JSON.stringify(row));
      if (size > 24_000 && readings.length) return { taskID, text, readings, next: id, ...pending };
      readings.push(row);
    }
    return { taskID, text, readings, ...pending };
  }

  recall(ids: readonly number[], earlierOnly = false): RecalledFrame[] {
    const active = earlierOnly && this.active ? new Set(observationIDs(this.active)) : undefined;
    return [...new Set(ids)].flatMap(id => {
      if (active?.has(id)) return [];
      const frame = this.frames.get(id);
      return frame?.image ? [{ id, image: frame.image }] : [];
    });
  }
}
