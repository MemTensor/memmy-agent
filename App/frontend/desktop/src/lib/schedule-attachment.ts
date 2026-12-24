import { agentImageExtensionForMime, isAgentImageMime, type AgentImageMime } from "./agent-image-encode.js";

export const AGENT_FILE_TARGET_MAX_BYTES = 10 * 1024 * 1024;
/** Short video and audio clips need more room than images and documents. */
export const AGENT_MEDIA_TARGET_MAX_BYTES = 50 * 1024 * 1024;

const AGENT_ATTACHMENT_UNSAFE_FILENAME_CHARS = /[<>:"\/\\|?*\x00-\x1F]/g;

export const AGENT_DOCUMENT_MIME_BY_EXTENSION = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;

// Video and audio reach Engine Host as file attachments; it samples frames or transcribes them.
export const AGENT_MEDIA_MIME_BY_EXTENSION = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4v": "video/x-m4v",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
} as const;

export const AGENT_TEXT_MIME_BY_EXTENSION = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".log": "text/plain",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".ini": "text/plain",
  ".cfg": "text/plain",
} as const;

/** Known office, text, audio and video types. Anything else is still a file attachment. */
export type AgentFileMime = string;

const RASTER_IMAGE_MIME_BY_EXTENSION = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
} as const satisfies Record<string, AgentImageMime>;

export type AgentUploadMime = AgentImageMime | AgentFileMime;
export type AgentAttachmentKind = "image" | "file";

export interface AgentAttachmentClassification {
  kind: AgentAttachmentKind;
  mime: AgentUploadMime;
  extension: string;
}

/**
 * Count gate shared by the composer file button, drag and paste, and schedule uploads.
 * Attachment count is unlimited. Callers still enforce per-file size and type.
 */
export function exceedsAttachmentCount(_currentCount: number, _incomingCount: number): boolean {
  return false;
}

/** The picker stays open to every file. Raster images are recognized after selection. */
export function agentAttachmentAccept(): string {
  return "*/*";
}

export function classifyAgentAttachmentFile(file: Pick<File, "name" | "type">): AgentAttachmentClassification | null {
  const declaredMime = String(file.type ?? "").toLowerCase();
  const extension = fileExtension(file.name);
  if (isAgentImageMime(declaredMime)) {
    return {
      kind: "image",
      mime: declaredMime,
      extension: agentImageExtensionForMime(declaredMime),
    };
  }

  const rasterMime = RASTER_IMAGE_MIME_BY_EXTENSION[extension as keyof typeof RASTER_IMAGE_MIME_BY_EXTENSION];
  if (rasterMime && (!declaredMime || declaredMime === "application/octet-stream")) {
    return {
      kind: "image",
      mime: rasterMime,
      extension: agentImageExtensionForMime(rasterMime),
    };
  }

  const knownMime = knownAttachmentMime(extension);
  if (knownMime) {
    return { kind: "file", mime: knownMime, extension };
  }

  // SVG and other files are staged on disk. The engine reads them with file tools
  // instead of the raster image encoder.
  return {
    kind: "file",
    mime: genericAttachmentMime(extension, declaredMime),
    extension,
  };
}

function knownAttachmentMime(extension: string): string | undefined {
  return AGENT_MEDIA_MIME_BY_EXTENSION[extension as keyof typeof AGENT_MEDIA_MIME_BY_EXTENSION]
    ?? AGENT_DOCUMENT_MIME_BY_EXTENSION[extension as keyof typeof AGENT_DOCUMENT_MIME_BY_EXTENSION]
    ?? AGENT_TEXT_MIME_BY_EXTENSION[extension as keyof typeof AGENT_TEXT_MIME_BY_EXTENSION];
}

function genericAttachmentMime(extension: string, declaredMime: string): string {
  if (extension === ".svg") return "image/svg+xml";
  if (/^[\w.+-]+\/[\w.+-]+$/u.test(declaredMime)) return declaredMime;
  return "application/octet-stream";
}

/** Size limit for one classified attachment: video and audio get the larger media budget. */
export function agentAttachmentMaxBytes(classification: AgentAttachmentClassification): number {
  return /^(?:audio|video)\//u.test(classification.mime) ? AGENT_MEDIA_TARGET_MAX_BYTES : AGENT_FILE_TARGET_MAX_BYTES;
}

export function safeAgentAttachmentFilename(name: string, classification: AgentAttachmentClassification): string {
  const fallback = classification.kind === "image"
    ? `image${agentImageExtensionForMime(classification.mime as AgentImageMime)}`
    : `attachment${classification.extension}`;
  const safe = safeAgentAttachmentBaseName(name, fallback);
  const ext = classification.kind === "image"
    ? agentImageExtensionForMime(classification.mime as AgentImageMime)
    : classification.extension;
  return safe.replace(/\.[^.]*$/, "") + ext;
}

function safeAgentAttachmentBaseName(name: string, fallback: string): string {
  const base = (name || fallback).split(/[\\/]/).pop()?.replace(AGENT_ATTACHMENT_UNSAFE_FILENAME_CHARS, "_").trim() || fallback;
  return base && base !== "." && base !== ".." ? base : fallback;
}

function fileExtension(name: string): string {
  const base = (name || "").split(/[\\/]/).pop() ?? "";
  const index = base.lastIndexOf(".");
  return index > 0 ? base.slice(index).toLowerCase() : "";
}
