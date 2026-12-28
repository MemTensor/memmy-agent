import type { WordPieceTokenizer } from "../../model/embedder.js";

export const referenceLimit = 1024;
export type Span = { start: number; end: number };

function boundary(text: string, at: number): number {
  const code = text.charCodeAt(at);
  return code >= 0xdc00 && code <= 0xdfff ? at - 1 : at;
}

// The pinned BERT tokenizer preserves case and accents. Track WordPiece
// boundaries in the source. A single unknown word is one token, regardless
// of its UTF-16 length. Special tokens bypass the BERT pre-tokenizer.
export function passages(text: string, tokenizer: WordPieceTokenizer) {
  const starts: number[] = [];
  let offset = 0;
  for (const section of text.split(/(\[(?:PAD|UNK|CLS|SEP|MASK)\])/u)) {
    if (!section) continue;
    if (/^\[(?:PAD|UNK|CLS|SEP|MASK)\]$/.test(section)) { starts.push(offset); offset += section.length; continue; }
    const words = tokenizer.pre_tokenizer(tokenizer.normalizer(section));
    let cursor = 0;
    for (const word of words) {
      let at = section.indexOf(word, cursor);
      if (at < 0) at = cursor;
      const parts = tokenizer.model([word]);
      let pos = at;
      for (const part of parts) {
        starts.push(offset + boundary(section, pos));
        pos += part === "[UNK]" ? word.length : part.replace(/^##/u, "").length;
      }
      cursor = at + word.length;
    }
    offset += section.length;
  }
  const ranges: Span[] = [];
  for (let i = 0; i < starts.length;) {
    let j = Math.min(i + 448, starts.length);
    const start = i ? starts[i]! : 0;
    let end = starts[j] ?? text.length;
    // Re-tokenizing a slice that starts inside a word may change its size.
    while (j > i && tokenizer.encode(text.slice(start, end)).length > 512) end = starts[--j]!;
    if (j <= i || end <= start) throw Error("invalid BGE offsets");
    ranges.push({ start, end });
    if (j === starts.length) break;
    i = Math.max(i + 1, j - 32);
  }
  return ranges;
}

export function windowText(text: string, start: number, end: number) {
  const body = bodyStart(text);
  return (start > body ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

// Only accept the display name of a single, unambiguous Codex attachment.
// The directory never participates in date matching or reference metadata.
export function attachmentName(text: string) {
  if (!text.startsWith("# Files mentioned by the user:")) return;
  const end = text.indexOf("## My request:");
  if (end < 0) return;
  const header = text.slice(0, end);
  const match = /^# Files mentioned by the user:\s*##\s+([^:/\\#\r\n]{1,128}):\s+(?:[A-Za-z]:)?[/\\]/u.exec(header);
  if (!match || header.indexOf("##", match[0].length) !== -1) return;
  const name = match[1]!.trim();
  if (name && !/[\p{Cc}\p{Cf}]/u.test(name)) return name;
}

export function bodyStart(text: string) {
  const marker = "## My request:";
  const header = text.startsWith("# Files mentioned by the user:") ? text.indexOf(marker) : -1;
  const body = header < 0 ? 0 : header + marker.length;
  return body && text.slice(body).trim() ? body + (text[body] === " " ? 1 : 0) : 0;
}

export function referenceWindow(text: string, terms: string[], best?: Span) {
  const offset = bodyStart(text);
  let start = offset;
  let end = text.length;
  if (end - start > referenceLimit) {
    const width = referenceLimit - 2;
    let center = best ? (best.start + best.end) / 2 : offset;
    let highest = -1;
    // Score overlapping lexical windows on unencoded fields as well.
    for (let from = offset; from < text.length; from += 192) {
      const to = Math.min(text.length, from + 384);
      const chunk = text.slice(from, to).toLowerCase();
      const matches = terms.filter(term => chunk.includes(term)).length;
      const score = matches + (best && from < best.end && to > best.start ? Math.max(1, terms.length * 0.6) : 0);
      if (score > highest || (score === highest && best && to >= best.end && from < best.end)) {
        highest = score;
        center = (from + to) / 2;
      }
    }
    start = boundary(text, Math.floor(Math.max(offset, Math.min(center - width / 2, text.length - width))));
    end = boundary(text, Math.min(text.length, start + width));
  }
  return { start, end, text: windowText(text, start, end) };
}
