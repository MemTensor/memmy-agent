// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/desktop-message-tool-format.ts
// Formatting and HTML-file archive logic extracted from Memmy 1.2.4 (31e45f3a).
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
    if (!rows.length || !hasSep)
        return tableLines.join("\n");
    const cols = Math.max(...rows.map((r) => r.length));
    for (const row of rows)
        while (row.length < cols)
            row.push("");
    const widths = [...Array(cols).keys()].map((i) => Math.max(...rows.map((r) => displayWidth(r[i]))));
    const draw = (row: string[]) => row.map((c, i) => c + " ".repeat(widths[i] - displayWidth(c))).join("  ");
    return [
        draw(rows[0]),
        widths.map((w) => "─".repeat(w)).join("  "),
        ...rows.slice(1).map(draw),
    ].join("\n");
}
export function markdownToTelegramHtml(markdown: string): string {
    if (!markdown)
        return "";
    const codeBlocks: string[] = [];
    let text = markdown.replace(/```[\w]*\n?([\s\S]*?)```/g, (fullMatch, code) => {
        void fullMatch;
        codeBlocks.push(code);
        return `\0CB${codeBlocks.length - 1}\0`;
    });
    const lines = text.split("\n");
    const rebuilt: string[] = [];
    for (let i = 0; i < lines.length;) {
        if (/^\s*\|.+\|/.test(lines[i])) {
            const table: string[] = [];
            while (i < lines.length && /^\s*\|.+\|/.test(lines[i]))
                table.push(lines[i++]);
            const box = renderTableBox(table);
            if (box !== table.join("\n")) {
                codeBlocks.push(box);
                rebuilt.push(`\0CB${codeBlocks.length - 1}\0`);
            }
            else {
                rebuilt.push(...table);
            }
        }
        else {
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
export function hasMarkdownFormatting(text: string): boolean {
    return /^[ \t]*(?:#{1,6}[ \t]+|[-*+][ \t]+|\d+[.)][ \t]+|>|\`{3,}|~{3,})/m.test(text)
        || /\S[^\r\n]*\r?\n[ \t]*(?:=+|-{2,})[ \t]*$/m.test(text)
        || /\|[^\r\n]+\r?\n[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*\|/.test(text)
        || /(?<!\\)(?:\*{1,3}[^*\s][^*\r\n]*\*{1,3}|(?<!\w)_{1,3}[^_\s][^_\r\n]*_{1,3}(?!\w)|~~\S[^~\r\n]*~~|\`[^\`\r\n]+\`|\[[^\]\r\n]+\]\([^)\r\n]+\))/.test(text);
}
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
        if (/```|^\s*#{1,6}\s+|^\s*\|.+\|\s*\n\s*\|[-:\s|]+\|/m.test(stripped))
            return "interactive";
        if (stripped.length > 2000)
            return "interactive";
        if (/\*\*.+?\*\*|__.+?__|(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)|~~.+?~~/s.test(stripped))
            return "interactive";
        if (/^[\s]*[-*+]\s+|^[\s]*\d+\.\s+/m.test(stripped))
            return "interactive";
        if (hasMarkdownFormatting(content))
            return "post";
        if (stripped.length > 200)
            return "post";
        return "text";
    }
    static buildPostContent(content: string) {
        return {
            zh_cn: {
                content: hasMarkdownFormatting(content)
                    ? [[{ tag: "md", text: content }]]
                    : content.split(/\r?\n/).map(text => [{ tag: "text", text }]),
            },
        };
    }
    static parseMarkdownTable(tableText: string): Record<string, any> | null {
        const rows = tableText
            .trim()
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        if (rows.length < 3)
            return null;
        const split = (line: string) => line
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((cell) => this.stripMarkdownFormatting(cell.trim()));
        const headers = split(rows[0]);
        if (!split(rows[1]).every((cell) => /^:?-+:?$/.test(cell)))
            return null;
        return {
            tag: "table",
            columns: headers.map((name, index) => ({
                data_type: "text",
                name: `col_${index}`,
                display_name: name,
            })),
            rows: rows
                .slice(2)
                .map((line) => Object.fromEntries(split(line).map((cell, index) => [`col_${index}`, cell]))),
        };
    }
    static splitElementsByTableLimit(elements: Record<string, any>[], maxTables = 1): Record<string, any>[][] {
        if (!elements.length)
            return [[]];
        const groups: Record<string, any>[][] = [[]];
        let tables = 0;
        for (const element of elements) {
            if (element.tag === "table" && tables >= maxTables) {
                groups.push([]);
                tables = 0;
            }
            groups[groups.length - 1].push(element);
            if (element.tag === "table")
                tables += 1;
        }
        return groups;
    }
    buildCardElements(content: string): Record<string, any>[] {
        const tableRe = /((?:^[ \t]*\|.+\|[ \t]*\n)(?:^[ \t]*\|[-:\s|]+\|[ \t]*\n)(?:^[ \t]*\|.+\|[ \t]*\n?)+)/gm;
        const elements: Record<string, any>[] = [];
        let lastEnd = 0;
        for (const match of content.matchAll(tableRe)) {
            const before = content.slice(lastEnd, match.index).trim();
            if (before)
                elements.push(...this.splitHeadings(before));
            elements.push(FeishuMessageFormat.parseMarkdownTable(match[1]) ?? {
                tag: "markdown", content: match[1]
            });
            lastEnd = (match.index ?? 0) + match[0].length;
        }
        const remaining = content.slice(lastEnd).trim();
        if (remaining)
            elements.push(...this.splitHeadings(remaining));
        return elements.length ? elements : [{
                tag: "markdown", content
            }];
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
                    tag: "markdown", content: before
                });
            const text = FeishuMessageFormat.stripMarkdownFormatting(match[2].trim());
            elements.push({
                tag: "div", text: {
                    tag: "lark_md", content: text ? `**${text}**` : ""
                }
            });
            lastEnd = (match.index ?? 0) + match[0].length;
        }
        const remaining = protectedText.slice(lastEnd).trim();
        if (remaining)
            elements.push({
                tag: "markdown", content: remaining
            });
        for (const [idx, block] of codeBlocks.entries()) {
            protectedText = `\0CODE${idx}\0`;
            for (const element of elements) {
                if (element.tag === "markdown")
                    element.content = String(element.content).replace(protectedText, block);
            }
        }
        return elements.length ? elements : [{
                tag: "markdown", content
            }];
    }
}
function crc32(input: Buffer): number {
    let crc = 0xffffffff;
    for (const byte of input) {
        crc ^= byte;
        for (let i = 0; i < 8; i += 1)
            crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
}
function u16(value: number): Buffer {
    const buf = Buffer.alloc(2);
    buf.writeUInt16LE(value);
    return buf;
}
function u32(value: number): Buffer {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value >>> 0);
    return buf;
}
export function zipSingleFile(filename: string, data: Buffer): Buffer {
    const name = Buffer.from(filename, "utf8");
    const crc = crc32(data);
    const local = Buffer.concat([
        u32(0x04034b50),
        u16(20),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(crc),
        u32(data.length),
        u32(data.length),
        u16(name.length),
        u16(0),
        name,
        data,
    ]);
    const central = Buffer.concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(crc),
        u32(data.length),
        u32(data.length),
        u16(name.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(0),
        name,
    ]);
    const end = Buffer.concat([
        u32(0x06054b50),
        u16(0),
        u16(0),
        u16(1),
        u16(1),
        u32(central.length),
        u32(local.length),
        u16(0),
    ]);
    return Buffer.concat([local, central, end]);
}
