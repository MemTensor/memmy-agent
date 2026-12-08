export interface KnowledgeBase {
  id: string;
  name: string;
  selected: boolean;
  shared?: boolean;
  sharedByMe?: boolean;
  ownerName?: string;
  memberCount?: number;
  /**
   * Visible only because the collaboration project it lives in links this base: shown as a shared base and
   * read-only, while recall follows the project, and personal recall never touches it.
   */
  viaProject?: boolean;
}
export interface KnowledgeMember { userId: string; name: string; status: string; contact?: string; }
export interface KnowledgeSettings {
  authenticated: boolean;
  enabled: boolean;
  bases: KnowledgeBase[];
  serviceAvailable: boolean;
  maxBases?: number;
  currentPlanCode?: "FREE" | "PRO";
  limits?: { baseLimit: number; storageBytes: number; membersPerBase: number };
  usage?: { baseCount: number; storageBytes: number; reservedUploadBytes: number; reconciled: boolean };
  accountVersion?: number;
}
export interface KnowledgeFile {
  id: string;
  name: string;
  status: string;
  message: string;
  folderId?: string;
  /** ISO time; an empty string when the upstream did not return it. */
  createdAt?: string;
}
export interface KnowledgeFolder {
  id: string;
  /** Parent folder id; an empty string means the knowledge base root. */
  parentId: string;
  name: string;
  /** ISO time; an empty string when the upstream did not return it. */
  createdAt?: string;
}
export interface KnowledgeFiles {
  files: KnowledgeFile[];
  total: number;
  page: number;
}
export interface KnowledgeEvidence {
  id: string;
  content: string;
  title: string;
  url?: string;
}
/** Matches MemOS knowledge-base documents: 100 MiB. */
export const MAX_UPLOAD_MB = 100;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
export const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_BYTES + 64 * 1024;
export const UPLOAD_TIMEOUT_MS = 300_000;
export const FILES_PAGE_SIZE = 20;
/** Sidebar labels stay readable; 20 CJK chars also fits bilingual titles. */
export const MAX_BASE_NAME_LENGTH = 20;
export class KnowledgeError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400,
    public readonly code?: string,
  ) {
    super(message);
  }
}
export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
/**
 * Reads the creation time out of an upstream object and normalizes it to an ISO string; answers an empty string when
 * it is missing or cannot be parsed.
 */
export function createdAtText(value: Record<string, unknown>): string {
  const raw =
    value.createdAt ??
    value.created_at ??
    value.createTime ??
    value.createdTime ??
    value.gmtCreate;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
  }
  if (typeof raw !== "string" || !raw.trim()) return "";
  const parsed = Date.parse(raw.trim());
  return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString();
}
export function requiredText(value: unknown, label: string, max = 500): string {
  const result = text(value).trim();
  if (!result || result.length > max)
    throw new KnowledgeError(`${label}不能为空，且最多 ${max} 个字符`);
  return result;
}
