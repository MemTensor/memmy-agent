import { isRecord, text } from "./source-turn.js";

// Only inline user-provided images can be forwarded. Session text must never
// cause Memmy to read a local file or instruct a server to fetch a URL.
function imageData(value: string, images?: string[]): string {
  const match = /^data:image\/(png|jpe?g|gif|webp);base64,([a-z0-9+/]+={0,2})$/iu.exec(value);
  if (images && match) {
    const encoded = match[2]!;
    const remainder = encoded.length % 4;
    if (remainder === 1 || (encoded.endsWith("=") && remainder !== 0)) return "[图片]";
    const mime = match[1]!.toLowerCase().replace(/^jpg$/u, "jpeg");
    images.push(`data:image/${mime};base64,${encoded}`);
  }
  return "[图片]";
}

function fileReference(path: string): string {
  if (/^data:/iu.test(path.trim()) || path.length > 8192) return "[文件]";
  return path.trim() ? `[文件 ${path.trim()}]` : "[文件]";
}

/** Remove a named attachment before looking for embedded images in the question.
 * Unmarked prose, including pasted code, remains ordinary user text. */
export function projectQuestionText(value: string, images?: string[]): string {
  const referenced = value.replace(
    /<(file|file_contents?|attached_file|attachment|document|pasted_content)\b([^>]{0,4096})>([\s\S]*?)<\/\1(?:\s[^>]*)?>/giu,
    (whole: string, tag: string, attrs: string, body: string) => {
      const attributes = new Map<string, string>();
      for (const match of attrs.matchAll(/(?:^|\s)(\w+)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gu)) {
        attributes.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
      }
      for (const key of ["path", "file_path", "filepath", "filename", "file_name", "name", "source"]) {
        const path = attributes.get(key);
        if (path) return fileReference(path);
      }
      if (tag.toLowerCase() !== "pasted_content" && body.length > 4096) return fileReference(attributes.get("id") ?? "");
      return whole;
    }
  );
  // Some clients paste a bare Base64 image with no data URL. Require a
  // recognized file signature so ordinary encoded text stays redacted.
  const bare = /^(iVBORw0KGgo|\/9j\/|R0lGOD[lh]|UklGR)[a-zA-Z0-9+/]+={0,2}$/u.exec(referenced.trim());
  if (bare) {
    const mime = bare[1]!.startsWith("iVB") ? "png" : bare[1] === "/9j/" ? "jpeg"
      : bare[1]!.startsWith("R0l") ? "gif" : "webp";
    return imageData(`data:image/${mime};base64,${bare[0]}`, images);
  }
  return referenced
    .replace(/data:(?:application|text)\/[a-z0-9.+-]+(?:;charset=[\w-]+)?;base64,[a-z0-9+/]+={0,2}/giu, "[文件]")
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}/giu, url => imageData(url, images));
}

/** Codex, OpenAI and Claude user blocks. Only a project-memory read supplies
 * the output array. Ordinary scans receive human-readable markers only. */
export function projectUserBlocks(parts: readonly unknown[], images?: string[]): string {
  const lines: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    const source = isRecord(part.source) ? part.source : {};
    const kind = text(part.type);
    if (kind === "input_image" || kind === "image_url" || kind === "image") {
      const url = isRecord(part.image_url) ? text(part.image_url.url) : text(part.image_url);
      lines.push(imageData(url || `data:${text(source.media_type)};base64,${text(source.data)}`, images));
    } else if (kind === "input_file" || kind === "file" || kind === "document") {
      const file = isRecord(part.file) ? part.file : part;
      const meta = isRecord(part.meta) ? part.meta : {};
      lines.push(fileReference(text(file.path) || text(file.file_path) || text(source.path) || text(meta.path)
        || text(file.filename) || text(file.name) || text(part.title) || text(file.file_id)));
    } else if (!kind || kind === "input_text" || kind === "text") {
      const value = text(part.text);
      if (value) lines.push(projectQuestionText(value, images));
    }
  }
  return lines.join("\n");
}
