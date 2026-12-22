const protocolBlock = /<(oai-mem-citation|memmy_memory_context|memmy_memory_status|memos_context|memory_context|project_memory_context|memmy_project_quote|memmy_internal_prompt)\b[^>]*>[\s\S]*?<\/\1\s*>/giu;
const browserCompletion = /::browser-complete\{\s*title="(?:[^"\\]|\\.)*"\s*\}/gu;
const redactedUrl = /https?:\/\/[\w.~:/?#@!$&'*+,;=%-]*\[REDACTED:[\w-]+\](?:[\w.~:/?#@!$&'*+,;=%-]|\[REDACTED:[\w-]+\])*/gu;
const protectedMarkdown = /(`+)[\s\S]*?\1|\[[^\]\n]+\]\([^\n)]*\)|\\\|/gu;
const tableDivider = /\|(?:[ \t]*:?-{3,}:?[ \t]*\|){2,}/gu;

/** Rebuild a table only when its separator identifies the number of columns. */
function restoreTables(text: string) {
  let result = "";
  let offset = 0;
  for (const divider of text.matchAll(tableDivider)) {
    const start = divider.index;
    if (start < offset) continue;
    const columns = divider[0].split("|").length - 2;
    const headerEnd = text.lastIndexOf("|", start - 1);
    if (headerEnd < offset || text.slice(headerEnd + 1, start).trim()) continue;
    let header = headerEnd;
    for (let column = 0; column < columns && header >= offset; column++) {
      header = header > 0 ? text.lastIndexOf("|", header - 1) : -1;
    }
    if (header < offset || text.slice(header, headerEnd).includes("\n")) continue;
    const rowPattern = new RegExp(`^[ \\t]*\\|(?:[^|\\n]*\\|){${columns}}`, "u");
    const rows = [text.slice(header, headerEnd + 1), divider[0]];
    let end = start + divider[0].length;
    for (let row = rowPattern.exec(text.slice(end)); row; row = rowPattern.exec(text.slice(end))) {
      rows.push(row[0].trim());
      end += row[0].length;
    }
    if (rows.length === 2) continue;
    result += text.slice(offset, header).trimEnd() + "\n\n" + rows.join("\n") + "\n\n";
    offset = end;
  }
  return offset ? (result + text.slice(offset).trimStart()).trim() : text;
}

function restoreFoldedMarkdown(text: string) {
  if (text.includes("\n")) return text;
  return restoreTables(text)
    .replace(/[ \t]+(?=#{2,6}[ \t]+\S)/gu, "\n\n")
    // In a folded CJK heading a short title and the following prose can still
    // be separated by the original line break, which is now a space.
    .replace(/^(#{2,6}[ \t]+(?:\d+[.、][ \t]+)?[^\s。！？]{3,30})[ \t]+(?=\p{Script=Han})/gmu, "$1\n\n")
    .replace(/(?<=[。！？!?：:]|\.)[ \t]+(?=(?:[-+*]|\d{1,2}\.)[ \t]+(?!\d))/gu, "\n\n");
}

export function sourceDialogueText(text: string, role: "user" | "assistant", redactedLink: string) {
  const protectedParts: string[] = [];
  const token = (part: string) => `\u0000${protectedParts.push(part) - 1}\u0000`;
  const redactLink = (url: string) => redactedLink + (/[.,;!?]+$/u.exec(url)?.[0] ?? "");
  const plain = text.replace(protectedMarkdown, part => {
    if (!part.startsWith("[")) return token(part);
    const linkStart = part.indexOf("](");
    const url = part.slice(linkStart + 2, -1);
    return token(url.includes("[REDACTED:") ? part.slice(1, linkStart) + " " + redactedLink : part);
  }).replace(protocolBlock, "").replace(redactedUrl, redactLink).trim();
  const formatted = role === "assistant" ? restoreFoldedMarkdown(plain.replace(browserCompletion, "").trim()) : plain;
  return formatted.replace(/\u0000(\d+)\u0000/gu, (match, index: string) => protectedParts[Number(index)] ?? match).trim();
}
