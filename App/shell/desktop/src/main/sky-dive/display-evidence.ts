import type { observedChanges } from "./display-journal.js";

type Frames = NonNullable<ReturnType<typeof observedChanges>>;
type Line = readonly [number, number, string];
type Sighting = { words: string[]; frames: number[] };
type Point = readonly [number, number];
type Group = [number, number[], ...string[]];
export interface ReadingEvidence {
  evidence?: Frames;
  observedControls?: Group[];
  nearbyText?: Group[];
}

// Estimate translation from unique words in two adjacent observations.
// Ignore stationary chrome, off-axis movement, and ambiguous readings.
// When no native bar is available, only a coherent set of moving
// landmarks can establish a direction. Never derive an input from it.
function translation(previous: readonly Line[], next: readonly Line[], bounds?: readonly number[]) {
  const [left, top, right, bottom] = bounds ?? [0, 0, 100, 100];
  const points = (lines: readonly Line[]) => {
    const unique = new Map<string, Point | undefined>();
    for (const [x, y, literal] of lines) {
      if (x < left || x > right || y < top || y > bottom) continue;
      unique.set(literal, unique.has(literal) ? undefined : [x, y]);
    }
    return unique;
  };
  const old = points(previous);
  const candidates: { literal: string; axis: 0 | 1; delta: number }[] = [];
  for (const [literal, point] of points(next)) {
    const before = old.get(literal);
    if (!point || !before) continue;
    const dx = before[0] - point[0], dy = before[1] - point[1];
    if (Math.abs(dx) <= 1 && Math.abs(dy) > 1) candidates.push({ literal, axis: 1, delta: dy });
    if (Math.abs(dy) <= 1 && Math.abs(dx) > 1) candidates.push({ literal, axis: 0, delta: dx });
  }
  if (!candidates.length) return;
  const anchor = candidates.sort((a, b) => a.delta - b.delta)[Math.floor(candidates.length / 2)];
  const coherent = candidates.filter(item => item.axis === anchor.axis && Math.abs(item.delta - anchor.delta) <= 1);
  if (coherent.length <= candidates.length / 2) return;
  return { axis: anchor.axis, delta: anchor.delta, words: new Set(coherent.map(item => item.literal)) };
}

// Whitespace can reveal nearby text without accessibility controls.
// A band is layout evidence only. Keep these sightings separate from
// native groups and preserve the full, unmodified page for lookup.
function nearby(lines: readonly Line[], bounds: readonly number[], lineHeight: number) {
  const [left, top, right, bottom] = bounds;
  const scan = lines.filter(([x, y]) => x >= left && x <= right && y >= top && y <= bottom)
    .sort(([a, b], [x, y]) => b - y || a - x);
  const bands: Line[][] = [];
  for (const line of scan) {
    const band = bands.at(-1);
    if (!band || line[1] - band.at(-1)![1] > lineHeight * 1.35) bands.push([line]);
    else band.push(line);
  }
  if (bands.length < 2) return;
  return bands.filter(band => band.length > 1).map(band =>
    band.sort(([a, b], [x, y]) => a - x || b - y).map(line => line[2]));
}

function layoutGroups(frames: Frames) {
  const groups = new Map<number, string[][]>();
  for (const [i, frame] of frames.entries()) {
    const previous = frames[i - 1];
    if (!frame.scroll || !previous || frame.scroll.prior !== previous.id || frame.sameControl || previous.sameControl ||
        !("visible" in frame) || !("visible" in previous) || !frame.scroll.lineHeightPercent) continue;
    const { lineHeightPercent: height, panePercent } = frame.scroll;
    let bounds = panePercent;
    if (!bounds) {
      const movement = translation(previous.visible, frame.visible);
      if (!movement || movement.words.size < 2) continue;
      const both = [previous.visible, frame.visible];
      const varied = both.flatMap((lines, j) => lines.filter(([x, y, word]) =>
        !both[1 - j].some(([a, b, text]) => text === word && Math.abs(x - a) <= 1 && Math.abs(y - b) <= 1)));
      if (!varied.length) continue;
      const xs = varied.map(item => item[0]), ys = varied.map(item => item[1]);
      bounds = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    for (const row of [previous, frame]) {
      const bands = nearby(row.visible, bounds, height);
      // One neighbour may share every word in a column. Keep the more
      // complete view of this same frame, never borrow a neighbour's text.
      const known = groups.get(row.id);
      if (bands?.length && (!known || bands.flat().length > known.flat().length)) groups.set(row.id, bands);
    }
  }
  return groups;
}

function occurrences(groups: readonly string[][]) {
  const counts = new Map<string, number>();
  for (const group of groups) {
    const key = JSON.stringify(group);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

// The compact projection is for reading only. No coordinates or handles
// from a prior frame can be used to dispatch an input on the live desktop.
export function readingEvidence(changes: Frames | undefined): ReadingEvidence {
  if (!changes?.length) return { evidence: changes };
  const bands = layoutGroups(changes);
  if (!bands.size && !changes.some(row => row.sameControl?.length)) return { evidence: changes };
  let prior: { id: number; native: boolean; lines: readonly Line[]; sightings: Map<string, Sighting> } | undefined;
  const controls: Sighting[] = [], regions: Sighting[] = [];
  const evidence = changes.map(row => {
    const group = row.sameControl ?? bands.get(row.id);
    if (!group || !("visible" in row)) {
      prior = undefined;
      return row;
    }
    const { id, sameControl, visible, ...rest } = row;
    const native = !!sameControl;
    const records = native ? controls : regions;
    const { scroll } = row;
    const bar = row.following?.scrollPosition;
    const movement = prior && native === prior.native && scroll?.prior === prior.id
      ? translation(prior.lines, visible, scroll.panePercent) : undefined;
    const moved = movement && (bar ? movement.axis === (bar.axis === "x" ? 0 : 1) &&
      Math.sign(movement.delta) === Math.sign(bar.after - bar.before) : movement.words.size >= 2) ? movement.words : undefined;
    const unique = occurrences(group);
    const residual = new Map<string, number>();
    const sightings = new Map<string, Sighting>();
    for (const words of group) {
      const key = JSON.stringify(words);
      const unambiguous = unique.get(key) === 1;
      const last = unambiguous && moved && words.some(word => moved.has(word)) ? prior?.sightings.get(key) : undefined;
      const record = last ?? { words, frames: [] };
      if (!last) records.push(record);
      record.frames.push(id);
      if (unambiguous) sightings.set(key, record);
      for (const word of words) residual.set(word, (residual.get(word) ?? 0) + 1);
    }
    prior = { id, native, lines: visible, sightings };
    for (const [, , text] of visible) residual.set(text, (residual.get(text) ?? 0) - 1);
    // Ambiguous occurrences outside a control stay in the full readings.
    return { id, ...rest, visible: visible.filter(([, , text]) => residual.get(text) !== 0) };
  });
  const rows = (items: Sighting[]) => items.map<Group>(({ words, frames }, i) => [i + 1, frames, ...words]);
  return { evidence, ...(controls.length && { observedControls: rows(controls) }),
    ...(regions.length && { nearbyText: rows(regions) }) };
}
