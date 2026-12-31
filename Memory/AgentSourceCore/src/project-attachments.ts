import { isRecord, text } from "./source-turn.js";
import { extractInlineProjectImages, normalizeProjectImageUrl, projectImageMarker, projectUserContent } from "./project-image.js";

export function cleanProjectMessage(text: string, packet?: { open?: string }) {
  // Only host-visible dialogue is eligible. Also strip packets quoted by an assistant.
  if (packet?.open) text = `<${packet.open}>` + text;
  return text.replace(/<(memmy_memory_context|memmy_memory_status|memos_context|memory_context|project_memory_context|memmy_project_quote|memmy_internal_prompt)\b[^>]*>[\s\S]*?(?:(<\/\1\s*>)|$)/gi,
    (_, tag, close) => {
      if (packet) packet.open = close ? undefined : tag;
      return "";
    })
    .replace(/<memmy_(?:runtime_context|memory_ref)\b[^>]*\/?>/gi, "")
    .replace(/<\/?current_user_request\b[^>]*>/gi, "").trim();
}

function fileReference(path: string): string {
  if (/^data:/iu.test(path.trim()) || path.length > 8192) return "[文件]";
  return path.trim() ? `[文件 ${path.trim()}]` : "[文件]";
}

/** Remove a named attachment before looking for embedded images in the question.
 * Unmarked prose, including pasted code, remains ordinary user text. */
export function projectQuestionText(value: string, images?: string[], packet?: { open?: string }): string {
  // Discard quoted context before moving an image out of its original text block.
  const referenced = cleanProjectMessage(value, packet).replace(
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
  return extractInlineProjectImages(referenced.replace(
    /data:(?:application|text)\/[a-z0-9.+-]+(?:;charset=[\w-]+)?;base64,[a-z0-9+/]+={0,2}/giu, "[文件]"), images);
}

/** Number inline references in reading order. Append any other host
 * attachments afterwards so they cannot shift an existing reference. */
export function prepareProjectQuery(query: string, attachments?: readonly string[]) {
  const images: string[] = [];
  const text = projectQuestionText(query, images);
  for (const attachment of attachments ?? []) {
    const url = normalizeProjectImageUrl(attachment);
    if (url && !images.includes(url)) images.push(url);
  }
  return { text, images };
}

export function projectQueryContent(query: string, attachments?: readonly string[]) {
  const { text, images } = prepareProjectQuery(query, attachments);
  return projectUserContent(text, images);
}

/** Leave ordinary turn text alone. Only the project copy needs file references
 * and prompt cleanup when there are no images to number. */
export function prepareTurnQuery(query: string) {
  const prepared = prepareProjectQuery(query);
  if (!prepared.images.length) prepared.text = extractInlineProjectImages(query);
  return prepared;
}

/** Codex, OpenAI and Claude user blocks. Only a project-memory read supplies
 * the output array. Ordinary scans receive human-readable markers only. */
export function projectUserBlocks(parts: readonly unknown[], images: string[] = []): string {
  const lines: string[] = [];
  const packet: { open?: string } = {};
  for (const part of parts) {
    if (!isRecord(part)) continue;
    const source = isRecord(part.source) ? part.source : {};
    const kind = text(part.type);
    if (packet.open && kind && kind !== "input_text" && kind !== "text") continue;
    if (kind === "input_image" || kind === "image_url" || kind === "image") {
      const url = isRecord(part.image_url) ? text(part.image_url.url) : text(part.image_url);
      lines.push(projectImageMarker(url || `data:${text(source.media_type)};base64,${text(source.data)}`, images));
    } else if (kind === "input_file" || kind === "file" || kind === "document") {
      const file = isRecord(part.file) ? part.file : part;
      const meta = isRecord(part.meta) ? part.meta : {};
      lines.push(fileReference(text(file.path) || text(file.file_path) || text(source.path) || text(meta.path)
        || text(file.filename) || text(file.name) || text(part.title) || text(file.file_id)));
    } else if (!kind || kind === "input_text" || kind === "text") {
      const value = projectQuestionText(text(part.text), images, packet);
      if (value) lines.push(value);
    }
  }
  return lines.join("\n");
}
