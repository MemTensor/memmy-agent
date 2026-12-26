/** Includes the Base64 data, message text and JSON envelope. */
export const PROJECT_MEMORY_MAX_REQUEST_BYTES = 10 * 1024 * 1024;

/** Reserve room for the desktop Add envelope and image_url wrappers. If the
 * batch cannot fit, send the text with its original image numbers intact. */
export function withProjectImages<T extends object>(request: T, images?: string[]): T & { projectImages?: string[] } {
  if (!images?.length) return request;
  const bytes = images.reduce((sum, url) => sum + url.length + 64, 0);
  const budget = PROJECT_MEMORY_MAX_REQUEST_BYTES - 64 * 1024;
  if (bytes > budget || bytes + Buffer.byteLength(JSON.stringify(request)) > budget) return request;
  return { ...request, projectImages: images };
}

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

/** The number is the one-based position in this user's ordered image_url parts. */
export function projectImageMarker(value: string, images: string[] = []): string {
  const url = normalizeProjectImageUrl(value);
  if (!url) return "[image]";
  const index = images.indexOf(url);
  const number = index < 0 ? images.push(url) : index + 1;
  return `[image ${number}]`;
}

/** Match a data URL before its payload. For bare Base64 require a recognizable
 * image header and a token boundary, never arbitrary encoded prose or a URL path. */
export function extractInlineProjectImages(text: string, images: string[] = []): string {
  // Use one pass so a bare image preceding a data URL is also first on the wire.
  return text.replace(
    /(?:data:image\/[a-z0-9.+-]+;base64,|(?<![a-z0-9+/_-])(iVBORw0KGgo|\/9j\/|R0lGOD[ld]h|UklGR[a-z0-9+/]{6}XRUJQ))[a-z0-9+/]+={0,2}/giu,
    (value, header?: string) => {
      if (!header) return projectImageMarker(value, images);
      // URL metadata is case-insensitive, Base64 signatures are case-sensitive.
      const mime = header === "iVBORw0KGgo" ? "png" : header === "/9j/" ? "jpeg"
        : /^R0lGOD[ld]h$/.test(header) ? "gif" : /^UklGR.{6}XRUJQ$/.test(header) ? "webp" : undefined;
      return mime ? projectImageMarker(`data:image/${mime};base64,${value}`, images) : value;
    });
}

export function projectUserContent(text: string, images?: readonly string[]) {
  if (!images?.length) return text;
  return [
    { type: "text" as const, text },
    ...images.map(url => ({ type: "image_url" as const, image_url: { url } }))
  ];
}
