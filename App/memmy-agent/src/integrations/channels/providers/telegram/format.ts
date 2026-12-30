export function escapeTelegramHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function toolHintToTelegramBlockquote(text: string): string {
  return text ? `<blockquote expandable>${escapeTelegramHtml(text)}</blockquote>` : "";
}

export function stripMd(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

export function stripMdBlock(text: string): string {
  return text
    .replace(/```[\w]*\n?([\s\S]*?)```/g, "$1")
    .replace(/^#{1,6}\s+(.+)$/gm, "$1")
    .replace(/^>\s*(.*)$/gm, "$1")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/(?<![a-zA-Z0-9])_([^_]+)_(?![a-zA-Z0-9])/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/^[-*]\s+/gm, "• ")
    .replace(/^(\d+)\.\s+/gm, "$1. ");
}

function displayWidth(text: string): number {
  let width = 0;
  for (const char of text)
    width += /[\u1100-\u115f\u2e80-\ua4cf\uf900-\ufaff\uff00-\uff60\uffe0-\uffe6]/.test(char)
      ? 2
      : 1;
  return width;
}

export function renderTableBox(tableLines: string[]): string {
  const rows: string[][] = [];
  let hasSep = false;
  for (const line of tableLines) {
    const cells = line
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => stripMd(c.trim()));
    if (cells.every((c) => !c || /^:?-+:?$/.test(c))) {
      hasSep = true;
      continue;
    }
    rows.push(cells);
  }
  if (!rows.length || !hasSep) return tableLines.join("\n");
  const cols = Math.max(...rows.map((r) => r.length));
  for (const row of rows) while (row.length < cols) row.push("");
  const widths = [...Array(cols).keys()].map((i) =>
    Math.max(...rows.map((r) => displayWidth(r[i]))),
  );
  const draw = (row: string[]) =>
    row.map((c, i) => c + " ".repeat(widths[i] - displayWidth(c))).join("  ");
  return [
    draw(rows[0]),
    widths.map((w) => "─".repeat(w)).join("  "),
    ...rows.slice(1).map(draw),
  ].join("\n");
}

export function markdownToTelegramHtml(markdown: string): string {
  if (!markdown) return "";
  const codeBlocks: string[] = [];
  let text = markdown.replace(/```[\w]*\n?([\s\S]*?)```/g, (fullMatch, code) => {
    void fullMatch;
    codeBlocks.push(code);
    return `\0CB${codeBlocks.length - 1}\0`;
  });

  const lines = text.split("\n");
  const rebuilt: string[] = [];
  for (let i = 0; i < lines.length; ) {
    if (/^\s*\|.+\|/.test(lines[i])) {
      const table: string[] = [];
      while (i < lines.length && /^\s*\|.+\|/.test(lines[i])) table.push(lines[i++]);
      const box = renderTableBox(table);
      if (box !== table.join("\n")) {
        codeBlocks.push(box);
        rebuilt.push(`\0CB${codeBlocks.length - 1}\0`);
      } else {
        rebuilt.push(...table);
      }
    } else {
      rebuilt.push(lines[i++]);
    }
  }
  text = rebuilt.join("\n");

  const inline: string[] = [];
  text = text.replace(/`([^`]+)`/g, (fullMatch, code) => {
    void fullMatch;
    inline.push(code);
    return `\0IC${inline.length - 1}\0`;
  });
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "⟪B⟫$1⟪/B⟫").replace(/^>\s*(.*)$/gm, "$1");
  text = escapeTelegramHtml(text)
    .replace(/\[([^\]]+)]\(([^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/__(.+?)__/g, "<b>$1</b>")
    .replace(/(?<![a-zA-Z0-9])_([^_]+)_(?![a-zA-Z0-9])/g, "<i>$1</i>")
    .replace(/~~(.+?)~~/g, "<s>$1</s>")
    .replace(/^[-*]\s+/gm, "• ")
    .replace(/^(\d+)\.\s+/gm, "$1. ");
  inline.forEach((code, i) => {
    text = text.replace(`\0IC${i}\0`, `<code>${escapeTelegramHtml(code)}</code>`);
  });
  codeBlocks.forEach((code, i) => {
    text = text.replace(`\0CB${i}\0`, `<pre><code>${escapeTelegramHtml(code)}</code></pre>`);
  });
  return text.replaceAll("⟪B⟫", "<b>").replaceAll("⟪/B⟫", "</b>");
}
