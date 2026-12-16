export function textChunks(text: string, size: number) {
  return Array.from(
    {
      length: Math.ceil(text.length / size),
    },
    (_, i) => text.slice(i * size, (i + 1) * size),
  );
}
export function buttonText(buttons?: string[][]) {
  return buttons?.map((row) => row.map((label) => `[${label}]`).join(" ")).join("\n") || "";
}

export function hasMarkdownFormatting(text: string): boolean {
  return (
    /^[ \t]*(?:#{1,6}[ \t]+|[-*+][ \t]+|\d+[.)][ \t]+|>|\`{3,}|~{3,})/m.test(text) ||
    /\S[^\r\n]*\r?\n[ \t]*(?:=+|-{2,})[ \t]*$/m.test(text) ||
    /\|[^\r\n]+\r?\n[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*\|/.test(text) ||
    /(?<!\\)(?:\*{1,3}[^*\s][^*\r\n]*\*{1,3}|(?<!\w)_{1,3}[^_\s][^_\r\n]*_{1,3}(?!\w)|~~\S[^~\r\n]*~~|\`[^\`\r\n]+\`|\[[^\]\r\n]+\]\([^)\r\n]+\))/.test(
      text,
    )
  );
}
