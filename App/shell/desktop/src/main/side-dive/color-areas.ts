// Geometry of nearly uniform coloured areas visible on a single desktop
// tile. These are image measurements, not control identities, hit regions
// or actions. In particular, a centre may contain text or an overlay.
export type ColorArea = readonly [rgb: string, centerX: number, centerY: number, width: number, height: number];

const surfaceTolerance = 14;

export function colorAreas(bgra: Buffer, tile: readonly [number, number, number, number],
    purpose: "landmark" | "surface" = "landmark"): ColorArea[] | undefined {
  return components(bgra, tile, purpose);
}

function components(bgra: Buffer, tile: readonly [number, number, number, number],
    purpose: "landmark" | "surface" | "sample"): ColorArea[] | undefined {
  // A narrow tolerance keeps near-white fills apart in surface readings.
  const surface = purpose === "surface", sample = purpose === "sample";
  const tolerance = sample ? 17 : surface ? surfaceTolerance : 44;
  const [left, top, width, height] = tile;
  if (!tile.every(Number.isSafeInteger) || width <= 0 || height <= 0 || bgra.length !== width * height * 4) return;
  // Work on a bounded grid. Store indices rather than per-pixel objects.
  // One sample covers a few desktop pixels even on a Retina inspection.
  const scale = Math.max(width, height);
  const step = Math.max(1, sample ? Math.round(scale / 900) : Math.ceil(scale / 420));
  const columns = Math.floor(width / step), rows = Math.floor(height / step);
  const size = columns * rows;
  const seen = new Uint8Array(size);
  const cells = new Uint32Array(size);
  const half = Math.floor(step / 2);
  const offset = (i: number) => 4 * ((Math.floor(i / columns) * step + half) * width + (i % columns) * step + half);
  const found: ColorArea[] = [];
  for (let seed = 0; seed < size; seed++) {
    if (seen[seed]) continue;
    const pixel = offset(seed);
    const red = bgra[pixel + 2], green = bgra[pixel + 1], blue = bgra[pixel];
    if ((purpose === "landmark" && Math.max(red, green, blue) - Math.min(red, green, blue) < 35) || bgra[pixel + 3] < 220) continue;
    let head = 0, count = 1;
    let xmin = columns, xmax = 0, ymin = rows, ymax = 0;
    cells[0] = seed;
    seen[seed] = 1;
    // Compare to the seed, not to the last pixel. This prevents the
    // foreground from leaking across a long gradient into the background.
    const add = (i: number) => {
      if (seen[i]) return;
      const p = offset(i);
      if (bgra[p + 3] < 220 || Math.abs(red - bgra[p + 2]) + Math.abs(green - bgra[p + 1]) +
          Math.abs(blue - bgra[p]) > tolerance) return;
      cells[count++] = i;
      seen[i] = 1;
    };
    while (head < count) {
      const i = cells[head++];
      const x = i % columns, y = Math.floor(i / columns);
      xmin = Math.min(xmin, x); xmax = Math.max(xmax, x);
      ymin = Math.min(ymin, y); ymax = Math.max(ymax, y);
      if (x) add(i - 1);
      if (x + 1 < columns) add(i + 1);
      if (y) add(i - columns);
      if (y + 1 < rows) add(i + columns);
    }
    const w = xmax - xmin + 1, h = ymax - ymin + 1;
    if (sample) {
      if (Math.min(w, h) < 4 || Math.max(w, h) > 48 || count < w * h * .52 ||
          Math.min(w, h) < .62 * Math.max(w, h)) continue;
      const x = xmin + Math.floor(w / 2), y = ymin + Math.floor(h / 2);
      const p = offset(y * columns + x);
      if (bgra[p + 3] < 220 || Math.abs(red - bgra[p + 2]) + Math.abs(green - bgra[p + 1]) +
          Math.abs(blue - bgra[p]) > tolerance) continue;
      const hex = "#" + [bgra[p + 2], bgra[p + 1], bgra[p]].map(v => v.toString(16).padStart(2, "0")).join("");
      found.push([hex, left + x * step + half, top + y * step + half, w * step, h * step]);
      continue;
    }
    // A small glyph, a frame or the wallpaper is a poor landmark.
    if (Math.min(w, h) < 5 || w * h < 70 || count < w * h * 0.69 ||
        count > size * (surface ? 0.85 : 0.55)) continue;
    const hex = "#" + [red, green, blue].map(v => v.toString(16).padStart(2, "0")).join("");
    found.push([hex, left + xmin * step + Math.floor(w * step / 2),
      top + ymin * step + Math.floor(h * step / 2), w * step, h * step]);
  }
  if (!found.length) return;
  if (sample) return found;
  return found.sort((a, b) => b[3] * b[4] - a[3] * a[4]).slice(0, 24);
}

// The ratios are for a hypothetical pure black or pure white mark on the
// measured colour. They are not measurements of the artwork's actual text.
export type Swatch = readonly [colour: string, x: number, y: number, contrastBlack: number, contrastWhite: number, gradient?: readonly [darkest: string, lightest: string]];
const linear = Array.from({ length: 256 }, (_, n) => {
  const x = n / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
});

export function paletteSamples(bgra: Buffer, tile: readonly [number, number, number, number]): Swatch[] | undefined {
  const solids = components(bgra, tile, "sample");
  const [left, top, width, height] = tile;
  if (!tile.every(Number.isSafeInteger) || width <= 0 || height <= 0 || bgra.length !== width * height * 4) return;
  const patches = ramps(bgra, tile);
  const gradients = new Set(patches);
  const chips = [...patches, ...(solids ?? []).filter(([, x, y]) =>
    !patches.some(([, cx, cy, w, h]) => Math.abs(cx - x) < w / 2 && Math.abs(cy - y) < h / 2))];
  // Look for neighbouring, similarly sized squares. Never interpolate
  // across a gap or issue a click. Icons can also resemble swatches.
  const rows = new Map<number, ColorArea[]>();
  for (const item of chips) {
    const y = item[2];
    if (!rows.has(y)) rows.set(y, []);
    rows.get(y)!.push(item);
  }
  const result = new Set<ColorArea>();
  for (const chip of chips) {
    const span = Math.max(chip[3], chip[4]), radius = Math.max(1, Math.floor(span * .22));
    const neighbours: ColorArea[] = [];
    for (let y = chip[2] - radius; y <= chip[2] + radius; y++) {
      for (const c of rows.get(y) ?? []) {
        const size = Math.max(c[3], c[4]);
        if (c[1] > chip[1] && c[1] <= chip[1] + span * 16 &&
            Math.min(size, span) >= Math.max(size, span) * .55) neighbours.push(c);
      }
    }
    if (neighbours.length < 3) continue;
    const row = [chip];
    for (const c of neighbours.sort((a, b) => a[1] - b[1])) {
      const d = c[1] - row.at(-1)![1];
      if (d >= span * .8 && d <= span * 3) row.push(c);
    }
    if (row.length >= 4 && new Set(row.map(c => c[0])).size >= 4)
      for (const c of row) result.add(c);
  }
  if (!result.size) return;
  return [...result].sort((a, b) => a[2] - b[2] || a[1] - b[1]).map(chip => {
    const [hex, x, y, w, h] = chip;
    const ramp = gradients.has(chip);
    let dark = hex, light = hex, min = luminance(hex), max = min;
    if (ramp) {
      // Give the lowest contrast observed within the patch for each
      // hypothetical ink. The centre alone can conceal a dark/light edge.
      for (const a of [-.34, 0, .34]) for (const b of [-.34, 0, .34]) {
        const col = x - left + Math.round(a * w), row = y - top + Math.round(b * h);
        if (col < 0 || col >= width || row < 0 || row >= height) continue;
        const at = (row * width + col) * 4;
        if (bgra[at + 3] < 220) continue;
        const sample = colour(bgra, at), l = luminance(sample);
        if (l < min) { min = l; dark = sample; }
        if (l > max) { max = l; light = sample; }
      }
    }
    const black = Math.round((min + .05) * 200) / 10, white = Math.round(10.5 / (max + .05)) / 10;
    const row: Swatch = ramp ? [hex, x, y, black, white, [dark, light]] : [hex, x, y, black, white];
    sampled.set(row, chip);
    return row;
  });
}

const sampled = new WeakMap<Swatch, ColorArea>();
export function sampledAt(rows: readonly Swatch[] | undefined, x: number, y: number) {
  const hits = rows?.filter(row => {
    const chip = sampled.get(row);
    return chip && Math.abs(chip[1] - x) < chip[3] / 2 && Math.abs(chip[2] - y) < chip[4] / 2;
  });
  if (hits?.length === 1) return hits[0];
}

function luminance(hex: string) {
  const rgb = parseInt(hex.slice(1), 16);
  return .2126 * linear[rgb >> 16] + .7152 * linear[(rgb >> 8) & 255] + .0722 * linear[rgb & 255];
}

// A gradient does not form a connected component of one colour. Group
// parallel, nearly uniform scan lines by their observed endpoints. Keep
// only square patches with a smooth colour change across those lines.
// The subsequent regular-row check also applies to these candidates.
function ramps(bgra: Buffer, [left, top, width, height]: readonly number[]) {
  const found: ColorArea[] = [];
  const step = Math.max(1, Math.round(Math.max(width, height) / 900));
  for (const vertical of [true, false]) {
    const rows = vertical ? height : width, columns = vertical ? width : height;
    const pixel = (x: number, y: number) => 4 * (vertical ? y * width + x : x * width + y);
    const delta = (i: number, j: number) => Math.abs(bgra[i] - bgra[j]) +
      Math.abs(bgra[i + 1] - bgra[j + 1]) + Math.abs(bgra[i + 2] - bgra[j + 2]);
    type Span = { from: number; to: number; start: number; end: number };
    const emit = ({ from, to, start, end }: Span) => {
      const w = to - from, h = end - start;
      if (h < step * 6 || Math.min(h, w) < Math.max(h, w) * .6) return;
      const a = Math.floor((from + to) / 2), b = Math.floor((start + end) / 2);
      const first = pixel(a, start + step), last = pixel(a, end - 2 * step);
      const difference = delta(first, last);
      if (difference < 50) return;
      let travel = 0;
      for (let y = start + 2 * step; y <= end - 2 * step; y += step) {
        const change = delta(pixel(a, y), pixel(a, y - step));
        if (change > difference * .58) return;
        travel += change;
      }
      if (travel > difference * 1.65) return;
      const p = pixel(a, b);
      found.push([colour(bgra, p), left + (vertical ? a : b), top + (vertical ? b : a),
        vertical ? w : h, vertical ? h : w]);
    };
    const tracks = new Map<number, Span>();
    for (let y = 0; y < rows; y += step) {
      let from = 0;
      for (let x = step; x < columns; x += step) {
        const here = pixel(x, y), prev = pixel(x - step, y);
        if (bgra[here + 3] >= 220 && bgra[prev + 3] >= 220 && delta(here, prev) <= 30) continue;
        const w = x - from;
        if (w >= step * 6 && w <= step * 48) {
          const centre = Math.floor((x + from) / (2 * step));
          let key = centre;
          for (let i = centre - 2; i <= centre + 2; i++) {
            const span = tracks.get(i);
            if (span && span.end === y && Math.abs(span.from - from) <= 3 * step &&
                Math.abs(span.to - x) <= 3 * step) { key = i; break; }
          }
          const span = tracks.get(key);
          if (span && span.end === y) span.end = y + step;
          else {
            if (span) emit(span);
            tracks.set(key, { from, to: x, start: y, end: y + step });
          }
        }
        from = x;
      }
    }
    for (const span of tracks.values()) emit(span);
  }
  return found;
}

function colour(bgra: Buffer, p: number) {
  return "#" + [bgra[p + 2], bgra[p + 1], bgra[p]].map(v => v.toString(16).padStart(2, "0")).join("");
}

// Match text boxes to measured flat surfaces. Use contrasting pixels
// inside the actual glyph bounds to avoid inferring ink from the palette
// or from the application theme. No titles, documents or coordinates
// are used as instructions. The model decides which region is relevant.
export type InkSample = { region: number[]; background: string; foreground: string; textCentre: [number, number] };
export function measureInk(bgra: Buffer, tile: readonly [number, number, number, number],
    surfaces: readonly ColorArea[] | undefined, boxes: readonly import("./display-journal.js").VisibleTextBox[]) {
  const [left, top, width, height] = tile;
  if (!tile.every(Number.isSafeInteger) || width <= 0 || height <= 0 ||
      bgra.length !== width * height * 4 || !surfaces?.length) return;
  const readings: InkSample[] = [];
  for (const [, cx, cy, w, h] of boxes) {
    if (![cx, cy, w, h].every(Number.isSafeInteger) || w < 1 || h < 1) continue;
    const area = surfaces.find(([, x, y, a, b]) =>
      2 * Math.abs(cx - x) + w <= a && 2 * Math.abs(cy - y) + h <= b);
    if (!area) continue;
    const x = Math.round(cx - w / 2 - left), y = Math.round(cy - h / 2 - top);
    if (x < 0 || y < 0 || x + w > width || y + h > height) continue;
    const [background, ...region] = area;
    const l = luminance(background);
    const distance = new Uint32Array(256);
    const examples = new Uint32Array(256);
    let count = 0;
    // Bound the sampling cost even for a line spanning a Retina display.
    const step = Math.max(1, Math.floor(Math.sqrt(w * h / 8192)));
    for (let j = y; j < y + h; j += step) for (let i = x; i < x + w; i += step) {
      const p = (j * width + i) * 4;
      if (bgra[p + 3] < 220) continue;
      const ink = .2126 * linear[bgra[p + 2]] + .7152 * linear[bgra[p + 1]] + .0722 * linear[bgra[p]];
      const d = Math.round(Math.abs(ink - l) * 255);
      distance[d]++;
      examples[d] = p;
      count++;
    }
    // An isolated JPEG speck or cursor pixel is a poor reading. Sample
    // the contrasting end of the distribution across the whole line.
    let need = Math.max(2, Math.ceil(count * .015));
    for (let d = distance.length - 1; d > 0; d--) {
      need -= distance[d];
      if (need > 0) continue;
      const foreground = colour(bgra, examples[d]);
      if (foreground !== background) readings.push({ region, background, foreground, textCentre: [cx, cy] });
      break;
    }
  }
  return readings.length ? readings : undefined;
}
