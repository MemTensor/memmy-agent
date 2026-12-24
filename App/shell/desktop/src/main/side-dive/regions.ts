/**
 * Visual support for charts, diagrams and unlabeled controls. Work only
 * on the authorized, resized image the model is already going to receive.
 * This is positional evidence. It cannot trigger an action, change a
 * coordinate chosen by the model or override the observation binding.
 */
const hues = ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"] as const;
export type Region = { color: (typeof hues)[number]; center: [number, number]; size: [number, number] };
export type RegionReader = (uri: string) => Region[];

function hue(r: number, g: number, b: number) {
  const hi = Math.max(r, g, b),
    lo = Math.min(r, g, b),
    delta = hi - lo;
  if (hi < 70 || delta < 52 || delta < hi * 0.29) return 0;
  let h = hi === r ? (g - b) / delta : hi === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  h = h < 0 ? h * 60 + 360 : h * 60;
  return h < 15 || h >= 347
    ? 1
    : h < 43
      ? 2
      : h < 70
        ? 3
        : h < 162
          ? 4
          : h < 196
            ? 5
            : h < 253
              ? 6
              : h < 294
                ? 7
                : 8;
}

export function colorRegions(bgra: Uint8Array, width: number, height: number): Region[] {
  const n = width * height;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 8 ||
    height < 8 ||
    n > 160000 ||
    bgra.length !== n * 4
  )
    return [];
  const pixels = new Uint8Array(n),
    queue = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const j = i * 4;
    if (bgra[j + 3] >= 180) pixels[i] = hue(bgra[j + 2], bgra[j + 1], bgra[j]);
  }
  const result: { region: Region; size: number }[] = [];
  const min = Math.max(36, Math.ceil(n / 1600));
  for (let i = 0; i < n; i++) {
    const key = pixels[i];
    if (!key) continue;
    let x0 = width,
      y0 = height,
      x1 = 0,
      y1 = 0,
      tail = 1;
    pixels[i] = 0;
    queue[0] = i;
    const add = (k: number) => {
      if (pixels[k] === key) {
        pixels[k] = 0;
        queue[tail++] = k;
      }
    };
    for (let head = 0; head < tail; head++) {
      const p = queue[head],
        x = p % width,
        y = (p / width) | 0;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      if (x > 0) add(p - 1);
      if (x < width - 1) add(p + 1);
      if (y > 0) add(p - width);
      if (y < height - 1) add(p + width);
    }
    const w = x1 - x0 + 1,
      h = y1 - y0 + 1;
    // Skip the page background, thin lines, outlines, text fragments and
    // diffuse components whose box would be an unreliable visual reference.
    if (tail < min || Math.min(w, h) < 5 || w * h > n * 0.7 || tail < w * h * 0.38) continue;
    result.push({
      size: tail,
      region: {
        color: hues[key - 1],
        center: [Math.round(((x0 + w / 2) * 1000) / width), Math.round(((y0 + h / 2) * 1000) / height)],
        size: [Math.round((w * 1000) / width), Math.round((h * 1000) / height)],
      },
    });
  }
  return result
    .sort((a, b) => b.size - a.size)
    .slice(0, 16)
    .map((a) => a.region);
}
