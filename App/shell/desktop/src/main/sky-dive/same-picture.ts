type Picture = { width: number; height: number; bgra: Uint8Array };
export type DecodePicture = (uri: string) => Picture | undefined;

// Inspect local differences. A small warning or badge is easy to miss when
// averaging a full window. The only ignored shape is a single narrow caret
// in an otherwise unchanged editor. This never grants permission for input.
export function samePicture(a: Picture, b: Picture, editor: boolean): boolean {
  const { width, height } = a;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
      width !== b.width || height !== b.height || a.bgra.length !== width * height * 4 ||
      b.bgra.length !== a.bgra.length) return false;
  let minX = width, maxX = -1, minY = height, maxY = -1, count = 0;
  for (let p = 0; p < a.bgra.length; p += 4) {
    if (Math.abs(a.bgra[p] - b.bgra[p]) <= 8 && Math.abs(a.bgra[p + 1] - b.bgra[p + 1]) <= 8 &&
        Math.abs(a.bgra[p + 2] - b.bgra[p + 2]) <= 8 && a.bgra[p + 3] === b.bgra[p + 3]) continue;
    if (!editor) return false;
    const x = (p / 4) % width, y = Math.floor(p / 4 / width);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    if (maxX - minX >= 3 || maxY - minY >= 64) return false;
    count++;
  }
  return !count || (maxY - minY >= 7 && count === (maxX - minX + 1) * (maxY - minY + 1));
}
