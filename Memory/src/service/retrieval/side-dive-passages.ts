// Offsets are UTF-16 units in the whitespace-normalized source. Keep each
// passage below the bundled tokenizer's 512-position window, including CJK.
export const passageWidth = 320;
const overlap = 48;
export const referenceLimit = 1024;

function boundary(text: string, at: number): number {
  const code = text.charCodeAt(at);
  return code >= 0xdc00 && code <= 0xdfff ? at - 1 : at;
}

export function passages(text: string) {
  const ranges: { start: number; end: number }[] = [];
  let start = 0;
  while (start < text.length) {
    const end = boundary(text, Math.min(text.length, start + passageWidth));
    ranges.push({ start, end });
    if (end === text.length) break;
    start = boundary(text, end - overlap);
  }
  return ranges;
}

// Use the whole record for subject eligibility. A name in the heading and
// the answer near the end are often in different passages.
export function referenceWindow(text: string, terms: string[], similarities?: number[]) {
  // Keep filenames searchable but spend the response budget on the actual
  // request when Codex supplied a standard attachment envelope.
  const marker = "## My request:";
  const header = text.startsWith("# Files mentioned by the user:") ? text.indexOf(marker) : -1;
  const body = header < 0 ? 0 : header + marker.length;
  const offset = body && text.slice(body).trim() ? body + (text[body] === " " ? 1 : 0) : 0;
  let start = offset;
  let end = text.length;
  if (end - start > referenceLimit) {
    let best = -Infinity;
    let center = offset;
    for (const [i, span] of passages(text).entries()) {
      if (span.end <= offset) continue;
      const from = Math.max(offset, span.start);
      const chunk = text.slice(from, span.end).toLowerCase();
      const matches = terms.filter(term => chunk.includes(term)).length;
      const score = matches / Math.max(1, terms.length) + 0.5 * Math.max(0, similarities?.[i] ?? 0);
      if (score > best) {
        best = score;
        center = Math.floor((from + span.end) / 2);
      }
    }
    const width = referenceLimit - 2;
    start = boundary(text, Math.max(offset, Math.min(center - width / 2, text.length - width)));
    end = boundary(text, Math.min(text.length, start + width));
  }
  return { start, end, text: (start > offset ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "") };
}
