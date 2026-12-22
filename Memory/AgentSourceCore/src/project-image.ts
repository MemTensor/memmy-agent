/** Includes the Base64 data, message text and JSON envelope. */
export const PROJECT_MEMORY_MAX_REQUEST_BYTES = 10 * 1024 * 1024;

/** Only inline images may be sent to project memory. Never resolve a path or remote URL. */
export function normalizeProjectImageUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const match = /^data:image\/(png|jpe?g|gif|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(value);
  if (!match) return;
  const encoded = match[2]!;
  const remainder = encoded.length % 4;
  if (remainder === 1 || (encoded.endsWith("=") && remainder !== 0)) return;
  const mime = match[1]!.toLowerCase().replace(/^jpg$/, "jpeg");
  return `data:image/${mime};base64,${encoded}`;
}

export function projectUserContent(text: string, images?: readonly string[]) {
  if (!images?.length) return text;
  return [
    { type: "text" as const, text },
    ...images.map(url => ({ type: "image_url" as const, image_url: { url } }))
  ];
}
