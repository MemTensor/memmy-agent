/** File types a scheduled run may list as output. Text writes and image tools can produce these. */
const DOCUMENT_EXTENSIONS = new Set([
  "md", "markdown", "txt", "html", "htm", "csv", "tsv",
  "pdf", "doc", "docx", "rtf", "odt",
  "xls", "xlsx", "xlsm", "ods", "numbers",
  "ppt", "pptx", "odp", "key"
]);

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

export function deliverableArtifactKind(fileName: string): "file" | "image" | null {
  const base = fileName.split(/[/\\]/u).pop() ?? fileName;
  const extension = /\.([a-z0-9]{1,12})$/iu.exec(base)?.[1]?.toLowerCase();
  if (!extension) return null;
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (DOCUMENT_EXTENSIONS.has(extension)) return "file";
  return null;
}
