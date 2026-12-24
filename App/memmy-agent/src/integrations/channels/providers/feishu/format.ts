import { hasMarkdownFormatting } from "../../transport/text.js";

export class FeishuMessageFormat {
  static stripMarkdownFormatting(text: string): string {
    return text
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/__(.+?)__/g, "$1")
      .replace(/\*(.+?)\*/g, "$1")
      .replace(/~~(.+?)~~/g, "$1")
      .replace(/`([^`]+)`/g, "$1");
  }
  static detectMessageFormat(content: string): string {
    const stripped = content.trim();
    if (/```|^\s*#{1,6}\s+|^\s*\|.+\|\s*\n\s*\|[-:\s|]+\|/m.test(stripped)) return "interactive";
    if (stripped.length > 2000) return "interactive";
    if (/\*\*.+?\*\*|__.+?__|(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)|~~.+?~~/s.test(stripped))
      return "interactive";
    if (/^[\s]*[-*+]\s+|^[\s]*\d+\.\s+/m.test(stripped)) return "interactive";
    if (hasMarkdownFormatting(content)) return "post";
    if (stripped.length > 200) return "post";
    return "text";
  }
  static buildPostContent(content: string) {
    return {
      zh_cn: {
        content: hasMarkdownFormatting(content)
          ? [[{ tag: "md", text: content }]]
          : content.split(/\r?\n/).map((text) => [{ tag: "text", text }]),
      },
    };
  }
  static parseMarkdownTable(tableText: string): Record<string, any> | null {
    const rows = tableText
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (rows.length < 3) return null;
    const split = (line: string) =>
      line
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => this.stripMarkdownFormatting(cell.trim()));
    const headers = split(rows[0]);
    if (!split(rows[1]).every((cell) => /^:?-+:?$/.test(cell))) return null;
    return {
      tag: "table",
      columns: headers.map((name, index) => ({
        data_type: "text",
        name: `col_${index}`,
        display_name: name,
      })),
      rows: rows
        .slice(2)
        .map((line) =>
          Object.fromEntries(split(line).map((cell, index) => [`col_${index}`, cell])),
        ),
    };
  }
  static splitElementsByTableLimit(
    elements: Record<string, any>[],
    maxTables = 1,
  ): Record<string, any>[][] {
    if (!elements.length) return [[]];
    const groups: Record<string, any>[][] = [[]];
    let tables = 0;
    for (const element of elements) {
      if (element.tag === "table" && tables >= maxTables) {
        groups.push([]);
        tables = 0;
      }
      groups[groups.length - 1].push(element);
      if (element.tag === "table") tables += 1;
    }
    return groups;
  }
  buildCardElements(content: string): Record<string, any>[] {
    const tableRe =
      /((?:^[ \t]*\|.+\|[ \t]*\n)(?:^[ \t]*\|[-:\s|]+\|[ \t]*\n)(?:^[ \t]*\|.+\|[ \t]*\n?)+)/gm;
    const elements: Record<string, any>[] = [];
    let lastEnd = 0;
    for (const match of content.matchAll(tableRe)) {
      const before = content.slice(lastEnd, match.index).trim();
      if (before) elements.push(...this.splitHeadings(before));
      elements.push(
        FeishuMessageFormat.parseMarkdownTable(match[1]) ?? {
          tag: "markdown",
          content: match[1],
        },
      );
      lastEnd = (match.index ?? 0) + match[0].length;
    }
    const remaining = content.slice(lastEnd).trim();
    if (remaining) elements.push(...this.splitHeadings(remaining));
    return elements.length
      ? elements
      : [
          {
            tag: "markdown",
            content,
          },
        ];
  }
  splitHeadings(content: string): Record<string, any>[] {
    const codeBlocks: string[] = [];
    let protectedText = content.replace(/```[\s\S]*?```/g, (block) => {
      codeBlocks.push(block);
      return `\0CODE${codeBlocks.length - 1}\0`;
    });
    const elements: Record<string, any>[] = [];
    let lastEnd = 0;
    for (const match of protectedText.matchAll(/^(#{1,6})\s+(.+)$/gm)) {
      const before = protectedText.slice(lastEnd, match.index).trim();
      if (before)
        elements.push({
          tag: "markdown",
          content: before,
        });
      const text = FeishuMessageFormat.stripMarkdownFormatting(match[2].trim());
      elements.push({
        tag: "div",
        text: {
          tag: "lark_md",
          content: text ? `**${text}**` : "",
        },
      });
      lastEnd = (match.index ?? 0) + match[0].length;
    }
    const remaining = protectedText.slice(lastEnd).trim();
    if (remaining)
      elements.push({
        tag: "markdown",
        content: remaining,
      });
    for (const [idx, block] of codeBlocks.entries()) {
      protectedText = `\0CODE${idx}\0`;
      for (const element of elements) {
        if (element.tag === "markdown")
          element.content = String(element.content).replace(protectedText, block);
      }
    }
    return elements.length
      ? elements
      : [
          {
            tag: "markdown",
            content,
          },
        ];
  }
}
