// Several images appended to a single short audio item need not be
// sampled independently. For read-only comparisons keep the order and
// boundaries explicit in a single picture. This is never an input grid.
type Images = typeof import("electron").nativeImage;
export type PictureSheet = { jpeg: string; columns: number; rows: number };
export function evidencePicture(native: Images, urls: readonly string[]): PictureSheet | undefined {
  if (urls.length < 2 || urls.length > 6) return;
  const parts = urls.map(url => native.createFromDataURL(url));
  if (parts.some(image => image.isEmpty())) return;
  const sizes = parts.map(image => image.getSize());
  if (sizes.some(({width, height}) => width < 1 || width > 4096 || height < 1 || height > 4096)) return;
  const columns = urls.length <= 2 ? (sizes.every(v => v.width < v.height) ? 2 : 1) : 2;
  const rows = Math.ceil(urls.length / columns);
  const gap = 12;
  const w = Math.min(Math.floor(2048 / columns) - gap, Math.max(...sizes.map(v => v.width)));
  const h = Math.min(Math.floor(2048 / rows) - gap, Math.max(...sizes.map(v => v.height)));
  const width = (w + gap) * columns - gap, height = (h + gap) * rows - gap;
  const bitmap = Buffer.alloc(width * height * 4, Buffer.from([54, 52, 50, 255]));
  for (const [i, original] of parts.entries()) {
    const source = sizes[i];
    const ratio = Math.min(w / source.width, h / source.height, 1);
    const part = ratio === 1 ? original : original.resize({
      width: Math.max(1, Math.floor(source.width * ratio)),
      height: Math.max(1, Math.floor(source.height * ratio)), quality: "best",
    });
    const actual = part.getSize();
    const left = Math.floor((w - actual.width) / 2) + (i % columns) * (w + gap);
    const top = Math.floor((h - actual.height) / 2) + Math.floor(i / columns) * (h + gap);
    const src = part.toBitmap({ scaleFactor: 1 });
    const stride = actual.width * 4;
    if (actual.width > w || actual.height > h || src.length !== stride * actual.height) return;
    for (let row = 0; row < actual.height; row++) {
      src.copy(bitmap, ((top + row) * width + left) * 4, row * stride, (row + 1) * stride);
    }
  }
  const sheet = native.createFromBitmap(bitmap, { width, height });
  for (const quality of [82, 68, 52, 38, 25]) {
    const data = sheet.toJPEG(quality);
    if (data.length && data.length <= 192000) return { jpeg: data.toString("base64"), columns, rows };
  }
}
