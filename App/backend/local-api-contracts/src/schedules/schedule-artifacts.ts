/** File types a scheduled run may list as output. Text writes and image tools can produce these. */
const DOCUMENT_EXTENSIONS = new Set([
  "md", "markdown", "txt", "html", "htm", "csv", "tsv",
  "pdf", "doc", "docx", "rtf", "odt",
  "xls", "xlsx", "xlsm", "ods", "numbers",
  "ppt", "pptx", "odp", "key"
]);

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

const PERSIST_TOOL_NAME = /(?:^|[_:/.-])(write_file|edit_file|create_file|save_file|new_file|apply_patch|str_replace|str_replace_editor|write|edit)$/iu;
const IMAGE_TOOL_NAME = /(?:^|[_:/.-])(generate_image|image_generate)$/iu;

export interface ScheduleArtifactTool {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  output: string;
}

export function deliverableArtifactKind(fileName: string): "file" | "image" | null {
  const base = fileName.split(/[/\\]/u).pop() ?? fileName;
  const extension = /\.([a-z0-9]{1,12})$/iu.exec(base)?.[1]?.toLowerCase();
  if (!extension) return null;
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (DOCUMENT_EXTENSIONS.has(extension)) return "file";
  return null;
}

/** Paths a successful tool call claims to have written. Relative paths stay unresolved. */
export function pathsFromScheduleTool(tool: ScheduleArtifactTool): string[] {
  if (!tool.ok || !tool.output) return [];
  if (PERSIST_TOOL_NAME.test(tool.name)) {
    const wrote = /^Successfully (?:wrote|created) ([^\r\n]+)/u.exec(tool.output)?.[1]?.trim();
    if (wrote) return [wrote];
    if (tool.output.trimStart().startsWith("File written.")) {
      const target = tool.args.path;
      return typeof target === "string" && target.trim() ? [target.trim()] : [];
    }
    // Resource-backed writes return an opaque artifact receipt. Its id is not
    // a user file path; the successful call's original path names the output.
    try {
      const receipt = JSON.parse(tool.output) as { artifact?: { artifactId?: unknown; id?: unknown }; error?: unknown; isError?: unknown };
      const target = tool.args.path;
      const artifactId = receipt.artifact?.artifactId ?? receipt.artifact?.id;
      if (!receipt.error && receipt.isError !== true && typeof artifactId === "string" && artifactId.trim()
        && typeof target === "string" && target.trim()) return [target.trim()];
    } catch { /* Other tools retain their existing text receipts. */ }
  }
  if (!IMAGE_TOOL_NAME.test(tool.name)) return [];
  try {
    const parsed = JSON.parse(tool.output) as { artifacts?: Array<{ path?: unknown }> };
    if (!Array.isArray(parsed.artifacts)) return [];
    return parsed.artifacts.flatMap((item) => typeof item?.path === "string" && item.path.trim() ? [item.path.trim()] : []);
  } catch {
    return [];
  }
}
