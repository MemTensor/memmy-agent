function textFromContentBlock(block: any): string {
  if (block && typeof block === "object" && typeof block.text === "string") return block.text;
  return String(block);
}

export type McpContentMode = "text" | "structured" | "auto";

function inlineImageUrl(block: any): string | null {
  if (block?.type !== "image_url") return null;
  const value = typeof block.image_url === "string" ? block.image_url : block.image_url?.url;
  return typeof value === "string" &&
    /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
    ? value
    : null;
}

function hasImageContent(content: any[]): boolean {
  return content.some(
    (block) =>
      (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") ||
      inlineImageUrl(block) !== null,
  );
}

function sanitizeStructuredContent(value: any, textContent: string, key = ""): any {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeStructuredContent(item, textContent));
  }
  if (!value || typeof value !== "object") {
    if (
      typeof value === "string" &&
      value.length > 1024 &&
      /(base64|blob|image_data|screenshot_data)/i.test(key)
    ) {
      return `[omitted ${value.length} character binary payload]`;
    }
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([childKey, childValue]) => {
        return !(
          childKey === "tree_markdown" &&
          typeof childValue === "string" &&
          textContent.includes(childValue)
        );
      })
      .map(([childKey, childValue]) => [
        childKey,
        sanitizeStructuredContent(childValue, textContent, childKey),
      ]),
  );
}

export function convertMcpToolContent(
  result: any,
  mode: McpContentMode = "text",
): string | Array<Record<string, any>> {
  const content = Array.isArray(result?.content) ? result.content : [];
  const effectiveMode = mode === "auto" ? (hasImageContent(content) ? "structured" : "text") : mode;
  if (effectiveMode === "text") {
    return content.map(textFromContentBlock).join("\n") || "(no output)";
  }
  const converted: Array<Record<string, any>> = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      converted.push({ type: "text", text: block.text });
      continue;
    }
    if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      // The SideDive observation is transient. Keep the original image in memory only.
      converted.push({
        type: "image_url",
        image_url: { url: "data:" + block.mimeType + ";base64," + block.data, detail: "auto" },
      });
      continue;
    }
    const imageUrl = inlineImageUrl(block);
    if (imageUrl) {
      converted.push({
        type: "image_url",
        image_url: { url: imageUrl, detail: block.image_url?.detail ?? "auto" },
      });
      continue;
    }
    converted.push({
      type: "text",
      text: `[unsupported MCP content: ${String(block?.type ?? typeof block)}]`,
    });
  }
  if (result?.structuredContent != null) {
    try {
      const textContent = content
        .filter((block: any) => block?.type === "text" && typeof block.text === "string")
        .map((block: any) => block.text)
        .join("\n");
      const structured = sanitizeStructuredContent(result.structuredContent, textContent);
      converted.push({
        type: "text",
        text: `[structuredContent]\n${JSON.stringify(structured)}`,
      });
    } catch (error) {
      converted.push({
        type: "text",
        text: `[structured MCP content unavailable: ${error instanceof Error ? error.message : "invalid content"}]`,
      });
    }
  }
  const output = converted.length ? converted : [{ type: "text", text: "(no output)" }];
  if (result?.isError === true) Object.assign(output, { isError: true });
  return output;
}
