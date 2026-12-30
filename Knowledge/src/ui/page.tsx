import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type KnowledgeBase,
  type KnowledgeFile,
  type KnowledgeFiles,
  type KnowledgeFolder,
  type KnowledgeMember,
  type KnowledgeSettings,
  FILES_PAGE_SIZE,
  MAX_BASE_NAME_LENGTH,
  MAX_UPLOAD_MB,
} from "../types.js";

import { isAbortLike, knowledgeLog } from "../log.js";
import {
  descendantFolderIds as collectDescendantFolderIds,
  folderBreadcrumb,
  folderDepth,
  folderLocationPath,
} from "./folder-path.js";
import { visiblePages } from "./pagination.js";
import {
  DOCUMENT_EXTENSIONS,
  fileRelativePath,
  filesFromDrop,
  folderSegments,
  isAbortError,
  isJunkUpload,
  resolveFolderId,
  summarizeUploads,
  uploadDocuments,
} from "./upload.js";

export interface KnowledgePageProps {
  connection: { baseUrl: string; localToken: string };
  language?: string;
  onSignIn?: () => void;
  request?: (path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>;
  headerNotice?: ReactNode;
  fileNotice?: ReactNode;
  /** Optional presentation data until the service exposes per-base storage usage. */
  storagePreview?: { byBase: Record<string, string>; totalUsed: string; totalLimit: string; exceeded: boolean };
  /** Local presentation examples supplied by the host; omitted in the live page. */
  limitPreview?: { kind: "sharing"; maxMembers?: number };
}

function sharedAccountLabel(member: KnowledgeMember, zh: boolean) {
  const contact = member.contact?.trim() ?? "";
  if (!contact || contact === member.name.trim()) return member.name;
  return zh ? `${member.name}（${contact}）` : `${member.name} (${contact})`;
}

/** 当前编辑能力边界：收到的共享库只读；后续写权限接入时从这里扩展。 */
function canEditKnowledgeBase(base: KnowledgeBase | undefined): boolean {
  return Boolean(base && !base.shared);
}

function encodeLocalBody(body: unknown): {
  payload?: BodyInit;
  headers: Record<string, string>;
  bodyBytes: number;
} {
  if (body === undefined) return { headers: {}, bodyBytes: 0 };
  if (body instanceof FormData) {
    const file = body.get("file");
    return {
      payload: body,
      headers: {},
      bodyBytes: file instanceof Blob ? file.size : 0,
    };
  }
  const payload = JSON.stringify(body);
  return {
    payload,
    headers: { "Content-Type": "application/json" },
    bodyBytes: payload.length,
  };
}

/* ---------- 图标（线性，currentColor） ---------- */
function I({ d, size = 14 }: { d: string; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}
const IC = {
  plus: "M12 5v14M5 12h14",
  search: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM21 21l-4.8-4.8",
  dots: "M5 12h.01M12 12h.01M19 12h.01",
  upload:
    "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6",
  folder:
    "M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z",
  link: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
  note: "M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z",
  mic: "M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3zM19 10v2a7 7 0 0 1-14 0v-2M12 19v4",
  trash:
    "M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6",
  close: "M18 6 6 18M6 6l12 12",
  book: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2zM12 7v6M9 10h6",
  bookPlain: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z",
  lock: "M8 11V8a4 4 0 0 1 8 0v3M6 11h12v10H6z",
  refresh: "M21 12a9 9 0 1 1-2.6-6.3M21 3v6h-6",
  back: "M15 18l-6-6 6-6",
  fwd: "M9 18l6-6-6-6",
  edit: "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z",
  move: "M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20",
  open: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3",
  select: "M3 7l2 2 4-4M3 17l2 2 4-4M13 6h8M13 12h8M13 18h8",
} as const;

/** 列表标记：与侧栏「知识库」相同的线框书本，所有知识库共用。 */
function Cover() {
  return (
    <span className="mk-cover" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 7v14" />
        <path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" />
      </svg>
    </span>
  );
}

function formatCreatedAt(value: string | undefined, zh: boolean): string {
  if (!value) return "—";
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "—";
  const date = new Date(time);
  if (zh) {
    const hour = String(date.getHours()).padStart(2, "0");
    const minute = String(date.getMinutes()).padStart(2, "0");
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hour}:${minute}`;
  }
  return new Intl.DateTimeFormat("en", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function highlightName(name: string, query: string): ReactNode {
  const needle = query.trim();
  if (!needle) return name;
  const lower = name.toLowerCase();
  const token = needle.toLowerCase();
  if (!token) return name;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  const step = Math.max(needle.length, 1);
  while (cursor < name.length) {
    const index = lower.indexOf(token, cursor);
    if (index === -1) {
      nodes.push(name.slice(cursor));
      break;
    }
    if (index > cursor) nodes.push(name.slice(cursor, index));
    nodes.push(
      <mark key={key} className="mk-hit">
        {name.slice(index, index + needle.length)}
      </mark>,
    );
    key += 1;
    const next = index + step;
    if (next <= cursor) break;
    cursor = next;
  }
  return nodes;
}

function FileNameLabel({ name, query }: { name: string; query: string }) {
  return (
    <div className="mk-fname-wrap" aria-label={name}>
      <div className="mk-fname">{highlightName(name, query)}</div>
      <span className="mk-fname-tooltip" role="tooltip">
        {name}
      </span>
    </div>
  );
}

function NameField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <span className="mk-name-field">
      <input
        value={value}
        onChange={(event) =>
          onChange(event.target.value.slice(0, MAX_BASE_NAME_LENGTH))
        }
        maxLength={MAX_BASE_NAME_LENGTH}
        required
        autoFocus
        placeholder={placeholder}
      />
      <span className="mk-name-count" aria-hidden="true">
        {value.length}/{MAX_BASE_NAME_LENGTH}
      </span>
    </span>
  );
}

function fileStatus(status: string, zh: boolean) {
  if (/fail|error|失败|无效/i.test(status))
    return { cls: "mk-dot-fail", label: zh ? "失败" : "Failed" };
  if (/available|可用|success|completed|done/i.test(status))
    return { cls: "mk-dot-ok", label: zh ? "可用" : "Available" };
  if (/处理中|上传中|pending|running|processing|uploading/i.test(status))
    return { cls: "mk-dot-busy", label: zh ? "处理中" : "Processing" };
  return { cls: "", label: status };
}

const KNOWLEDGE_LIST_WIDTH_KEY = "memmy.knowledge.list-width";
const KNOWLEDGE_LIST_DEFAULT_WIDTH = 244;
const KNOWLEDGE_LIST_MIN_WIDTH = 200;
const KNOWLEDGE_LIST_MAX_WIDTH = 420;

function clampKnowledgeListWidth(width: number): number {
  return Math.min(KNOWLEDGE_LIST_MAX_WIDTH, Math.max(KNOWLEDGE_LIST_MIN_WIDTH, Math.round(width)));
}

function readKnowledgeListWidth(): number {
  if (typeof window === "undefined") return KNOWLEDGE_LIST_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(KNOWLEDGE_LIST_WIDTH_KEY);
    const value = raw == null ? Number.NaN : Number.parseInt(raw, 10);
    return Number.isFinite(value) ? clampKnowledgeListWidth(value) : KNOWLEDGE_LIST_DEFAULT_WIDTH;
  } catch {
    return KNOWLEDGE_LIST_DEFAULT_WIDTH;
  }
}

/** 知识库列表栏宽度，交互与主侧边栏拖拽条一致。 */
function useKnowledgeListWidth() {
  const [width, setWidth] = useState(readKnowledgeListWidth);
  const [drag, setDrag] = useState<{ startX: number; startWidth: number } | null>(null);
  const setClampedWidth = useCallback((next: number) => setWidth(clampKnowledgeListWidth(next)), []);
  const beginResize = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    setDrag({ startX: event.clientX, startWidth: width });
  }, [width]);
  const resizeBy = useCallback((delta: number) => setClampedWidth(width + delta), [setClampedWidth, width]);
  const sideStyle = useMemo<CSSProperties>(() => ({
    width,
    minWidth: KNOWLEDGE_LIST_MIN_WIDTH,
    maxWidth: KNOWLEDGE_LIST_MAX_WIDTH,
    flexBasis: width,
  }), [width]);

  useEffect(() => {
    try {
      window.localStorage.setItem(KNOWLEDGE_LIST_WIDTH_KEY, String(width));
    } catch {
      // 存储不可用时，这次拖拽仍然生效。
    }
  }, [width]);

  useEffect(() => {
    if (!drag) return;
    const body = window.document.body;
    const previousCursor = body.style.cursor;
    const previousUserSelect = body.style.userSelect;
    body.style.cursor = "col-resize";
    body.style.userSelect = "none";
    const move = (event: PointerEvent) => setClampedWidth(drag.startWidth + event.clientX - drag.startX);
    const stop = () => setDrag(null);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => {
      body.style.cursor = previousCursor;
      body.style.userSelect = previousUserSelect;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [drag, setClampedWidth]);

  return { width, isResizing: Boolean(drag), sideStyle, beginResize, resizeBy };
}

function Switch({
  on,
  disabled,
  label,
  onChange,
}: {
  on: boolean;
  disabled?: boolean;
  label: string;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      className={`mk-switch${on ? " mk-switch-on" : ""}`}
      onClick={(event) => {
        event.stopPropagation();
        onChange(!on);
      }}
    >
      <span aria-hidden="true" />
    </button>
  );
}

export function KnowledgePage({
  connection,
  language = "zh",
  onSignIn,
  request,
  headerNotice,
  fileNotice,
  storagePreview,
  limitPreview,
}: KnowledgePageProps) {
  const zh = language.startsWith("zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const listWidth = useKnowledgeListWidth();
  const [settings, setSettings] = useState<KnowledgeSettings | null>(null);
  const [name, setName] = useState("");
  const [activeId, setActiveId] = useState("");
  const [kbQuery, setKbQuery] = useState("");
  const [fileQuery, setFileQuery] = useState("");
  const [fileSearchOpen, setFileSearchOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [limitToast, setLimitToast] = useState(0);
  useEffect(() => {
    if (!limitToast) return;
    const timer = setTimeout(() => setLimitToast(0), 4000);
    return () => clearTimeout(timer);
  }, [limitToast]);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [shareOpen, setShareOpen] = useState(limitPreview?.kind === "sharing");
  const [revokeTarget, setRevokeTarget] = useState<KnowledgeMember | null>(null);
  const [fileDeleteTarget, setFileDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [page, setPage] = useState(1);
  const [listing, setListing] = useState<KnowledgeFiles | null>(null);
  const [treeFiles, setTreeFiles] = useState<KnowledgeFile[] | null>(null);
  const [folders, setFolders] = useState<KnowledgeFolder[]>([]);
  const [folderId, setFolderId] = useState(""); // "" 表示知识库根目录
  const [folderBack, setFolderBack] = useState<string[]>([]);
  const [folderFwd, setFolderFwd] = useState<string[]>([]);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [renamingFolder, setRenamingFolder] = useState<KnowledgeFolder | null>(null);
  const [renameFolderName, setRenameFolderName] = useState("");
  const [rowMenu, setRowMenu] = useState<{ x: number; y: number; kind: "folder" | "file"; id: string } | null>(null);
  const [moveTarget, setMoveTarget] = useState<{ kind: "folder" | "file"; id: string; name: string } | null>(null);
  const [moveDest, setMoveDest] = useState("");
  const [folderDeleteTarget, setFolderDeleteTarget] = useState<KnowledgeFolder | null>(null);
  const [folderDeleteMode, setFolderDeleteMode] = useState<"out" | "all">("out");
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [selecting, setSelecting] = useState(false);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uploadNotice, setUploadNotice] = useState<
    | {
        baseId: string;
        kind: "progress";
        current: number;
        total: number;
        name: string;
      }
    | {
        baseId: string;
        kind: "done";
        succeeded: number;
        failed: number;
        format: number;
        size: number;
        storage: number;
        other: number;
        stopped: boolean;
      }
    | null
  >(null);
  const [refresh, setRefresh] = useState(0);
  const uploadInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const fileSearchInput = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const addMenuRef = useRef<HTMLDivElement>(null);
  const uploadAbort = useRef<AbortController | null>(null);
  const uploadingRef = useRef(false);
  const folderIdRef = useRef(folderId);
  folderIdRef.current = folderId;
  const hiddenFileIds = useRef(new Set<string>());
  const hiddenFolderIds = useRef(new Set<string>());
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [shareUserId, setShareUserId] = useState("");
  const [shareFailed, setShareFailed] = useState<string | null>(null);
  const [members, setMembers] = useState<KnowledgeMember[]>([]);
  const api = useMemo(
    () =>
      async <T,>(
        path: string,
        method = "GET",
        body?: unknown,
        signal?: AbortSignal,
      ): Promise<T> => {
        if (request) return await request(path, method, body, signal) as T;
        const encoded = encodeLocalBody(body);
        const started = Date.now();
        let response: Response;
        try {
          response = await fetch(
            new URL(`/api/knowledge${path}`, connection.baseUrl),
            {
              method,
              signal,
              headers: {
                "x-memmy-local-token": connection.localToken,
                ...encoded.headers,
              },
              body: encoded.payload,
            },
          );
        } catch (error) {
          if (signal?.aborted || isAbortLike(error)) throw error;
          knowledgeLog({
            hop: "ui",
            action: "local-api",
            kind: "network",
            method,
            path,
            bodyBytes: encoded.bodyBytes,
            ms: Date.now() - started,
          });
          throw error;
        }
        const data = await response.json().catch((error: unknown) => {
          if (!response.ok) return {};
          throw error;
        });
        if (!response.ok) {
          const message =
            data &&
            typeof data === "object" &&
            typeof (data as { error?: unknown }).error === "string"
              ? (data as { error: string }).error
              : `HTTP ${response.status}`;
          knowledgeLog({
            hop: "ui",
            action: "local-api",
            kind: "http",
            method,
            path,
            status: response.status,
            message,
            bodyBytes: encoded.bodyBytes,
            ms: Date.now() - started,
          });
          throw Object.assign(new Error(message), {
            code: data && typeof data === "object" && typeof data.code === "string"
              ? data.code
              : undefined,
          });
        }
        return data as T;
      },
    [connection.baseUrl, connection.localToken, request],
  );
  const acceptSettings = useCallback(
    (value: KnowledgeSettings, fallback: "first" | "none" = "first") => {
      setSettings(value);
      setActiveId((current) =>
        value.bases.some((base) => base.id === current)
          ? current
          : fallback === "first"
            ? (value.bases[0]?.id ?? "")
            : "",
      );
    },
    [],
  );
  useEffect(() => {
    const controller = new AbortController();
    void api<KnowledgeSettings>(
      "/settings",
      "GET",
      undefined,
      controller.signal,
    )
      .then(acceptSettings)
      .catch((error) => {
        if (!controller.signal.aborted) { console.error("knowledge settings request failed", error); setError(zh ? "知识库暂时无法加载，请稍后重试。" : "Knowledge bases are temporarily unavailable. Please try again later."); }
      });
    return () => controller.abort();
  }, [api, acceptSettings]);
  useEffect(() => {
    if (uploadNotice?.kind !== "done" || uploadNotice.failed || uploadNotice.stopped) return;
    const timer = setTimeout(() => setUploadNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [uploadNotice]);
  useEffect(() => {
    uploadAbort.current?.abort();
    uploadingRef.current = false;
    clearTimeout(refreshTimer.current);
    refreshTimer.current = undefined;
    setUploadNotice(null);
    setMenuOpen(false);
    setAddMenuOpen(false);
    setDragOver(false);
    setFileQuery("");
    setFileSearchOpen(false);
    setFolders([]);
    setTreeFiles(null);
    setFolderId("");
    setFolderBack([]);
    setFolderFwd([]);
    setCreatingFolder(false);
    setRenamingFolder(null);
    setRowMenu(null);
    setMoveTarget(null);
    setFolderDeleteTarget(null);
    setChecked(new Set());
    setBatchDeleteOpen(false);
    hiddenFileIds.current = new Set();
    hiddenFolderIds.current = new Set();
  }, [activeId]);
  useEffect(() => {
    setMembers([]);
    if (
      !activeId ||
      !canEditKnowledgeBase(
        settings?.bases.find((base) => base.id === activeId),
      )
    )
      return;
    void api<{ members: KnowledgeMember[] }>(`/bases/${encodeURIComponent(activeId)}/members`).then((value) => setMembers(value.members ?? [])).catch(() => setMembers([]));
  }, [activeId, settings, api]);
  useEffect(() => {
    if (!activeId) return;
    const controller = new AbortController();
    void api<{ folders: KnowledgeFolder[] }>(
      `/bases/${encodeURIComponent(activeId)}/folders`,
      "GET",
      undefined,
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted)
          setFolders(visibleFolders(value.folders ?? []));
      })
      .catch((error) => {
        if (!controller.signal.aborted && !isAbortError(error)) setFolders([]);
      });
    return () => controller.abort();
  }, [activeId, api, refresh]);
  useEffect(() => {
    setListing(null);
  }, [activeId, page, folderId]);
  useEffect(() => {
    if (!activeId) return;
    const filesUnavailable = zh
      ? "知识库文件暂时无法加载，请稍后重试。"
      : "Knowledge files are temporarily unavailable. Please try again later.";
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polls = 0;
    const load = async (attempt = 0) => {
      if (uploadingRef.current) return;
      try {
        const value = await api<KnowledgeFiles>(
          `/bases/${encodeURIComponent(activeId)}/files?page=${page}${folderId ? `&folderId=${encodeURIComponent(folderId)}` : ""}`,
          "GET",
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setListing(visibleListing(value));
        setError((current) => (current === filesUnavailable ? "" : current));
        // Refresh processing files and freshly uploaded files without resetting the management form.
        if (
          !uploadingRef.current &&
          (value.files.some((file) =>
            fileStatus(file.status, zh).cls === "mk-dot-busy",
          ) ||
            (refresh > 0 && polls++ < 6))
        )
          timer = setTimeout(() => void load(), 5000);
      } catch (error) {
        if (
          controller.signal.aborted ||
          isAbortError(error) ||
          uploadingRef.current
        )
          return;
        if (attempt < 2) {
          timer = setTimeout(() => void load(attempt + 1), 1200);
          return;
        }
        console.error("knowledge files request failed", error);
        setError(filesUnavailable);
      }
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [activeId, page, folderId, api, refresh, zh]);
  useEffect(() => {
    setTreeFiles(null);
  }, [activeId]);
  useEffect(() => {
    if (!activeId || !fileSearchOpen) return;
    const controller = new AbortController();
    void api<KnowledgeFiles>(
      `/bases/${encodeURIComponent(activeId)}/files?page=1&recursive=true`,
      "GET",
      undefined,
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted)
          setTreeFiles(visibleFiles(value.files ?? []));
      })
      .catch((error) => {
        if (!controller.signal.aborted && !isAbortError(error))
          setTreeFiles(null);
      });
    return () => controller.abort();
  }, [activeId, fileSearchOpen, api, refresh]);
  useEffect(() => {
    if (fileSearchOpen) fileSearchInput.current?.focus();
  }, [fileSearchOpen]);
  useEffect(() => {
    if (!menuOpen && !addMenuOpen && !rowMenu) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuOpen && !menuRef.current?.contains(target)) setMenuOpen(false);
      if (addMenuOpen && !addMenuRef.current?.contains(target))
        setAddMenuOpen(false);
      if (rowMenu && !(event.target as Element).closest?.(".mk-rowmenu"))
        setRowMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (menuOpen || addMenuOpen || rowMenu) {
        setMenuOpen(false);
        setAddMenuOpen(false);
        setRowMenu(null);
        return;
      }
      if (fileSearchOpen) {
        setFileSearchOpen(false);
        setFileQuery("");
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [menuOpen, addMenuOpen, rowMenu, fileSearchOpen]);
  function failedMessage(error: unknown) {
    const serverMessage =
      error instanceof Error &&
      error.message &&
      !/failed to fetch|network ?error|load failed|abort/i.test(error.message)
        ? error.message.replace(/^\[HTTP \d{3}\]\s*|^HTTP \d{3}$/, "").trim()
        : "";
    return (
      serverMessage ||
      (zh
        ? "知识库服务暂时不可用，请稍后重试。"
        : "Knowledge service is temporarily unavailable. Please try again later.")
    );
  }
  function visibleFiles(files: KnowledgeFile[]) {
    const hidden = hiddenFileIds.current;
    return hidden.size === 0
      ? files
      : files.filter((file) => !hidden.has(file.id));
  }
  function visibleListing(value: KnowledgeFiles): KnowledgeFiles {
    const hidden = hiddenFileIds.current;
    if (hidden.size === 0) return value;
    const files = value.files.filter((file) => !hidden.has(file.id));
    return {
      ...value,
      files,
      total: Math.max(0, value.total - (value.files.length - files.length)),
    };
  }
  function visibleFolders(list: KnowledgeFolder[]) {
    const hidden = hiddenFolderIds.current;
    return hidden.size === 0
      ? list
      : list.filter((folder) => !hidden.has(folder.id));
  }
  function hideFiles(ids: Iterable<string>) {
    const next = new Set(hiddenFileIds.current);
    for (const id of ids) next.add(id);
    hiddenFileIds.current = next;
    setListing((current) => (current ? visibleListing(current) : current));
    setTreeFiles((current) => (current ? visibleFiles(current) : current));
  }
  function hideFolders(ids: Iterable<string>) {
    const next = new Set(hiddenFolderIds.current);
    for (const id of ids) next.add(id);
    hiddenFolderIds.current = next;
    setFolders((current) => visibleFolders(current));
  }
  function unhideFiles(ids: Iterable<string>) {
    const next = new Set(hiddenFileIds.current);
    for (const id of ids) next.delete(id);
    hiddenFileIds.current = next;
  }
  function unhideFolders(ids: Iterable<string>) {
    const next = new Set(hiddenFolderIds.current);
    for (const id of ids) next.delete(id);
    hiddenFolderIds.current = next;
  }
  function descendantFolderIds(rootId: string) {
    return collectDescendantFolderIds(folders, [rootId]);
  }
  function filesInFolders(folderIds: Iterable<string>) {
    const targets = new Set(folderIds);
    return [...(listing?.files ?? []), ...(treeFiles ?? [])]
      .filter((file) => file.folderId && targets.has(file.folderId))
      .map((file) => file.id);
  }
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (error) {
      console.error("knowledge request failed", error);
      setError(failedMessage(error));
    } finally {
      setBusy(false);
    }
  }
  async function save(patch: unknown) {
    acceptSettings(await api<KnowledgeSettings>("/settings", "PUT", patch));
  }
  function confirmDeleteActive() {
    if (!active || !settings) return;
    const id = active.id;
    const snapshot = settings;
    const remaining = settings.bases.filter((base) => base.id !== id);
    setDeleteOpen(false);
    setPage(1);
    acceptSettings(
      {
        ...settings,
        bases: remaining,
        enabled: remaining.some((base) => base.selected)
          ? settings.enabled
          : false,
      },
      "none",
    );
    void api<KnowledgeSettings>(`/bases/${encodeURIComponent(id)}`, "DELETE")
      .then((value) => acceptSettings(value, "none"))
      .catch((error) => {
        acceptSettings(snapshot);
        console.error("knowledge request failed", error);
        setError(failedMessage(error));
      });
  }
  function refreshEntitlement() {
    if (!settings?.limits) return;
    void api<KnowledgeSettings>("/settings").then(acceptSettings).catch(error => setError(failedMessage(error)));
  }
  function confirmDeleteFile() {
    if (!active || !fileDeleteTarget) return;
    const target = fileDeleteTarget;
    const listingSnapshot = listing;
    const treeSnapshot = treeFiles;
    hideFiles([target.id]);
    setFileDeleteTarget(null);
    setChecked((current) => {
      const next = new Set(current);
      next.delete(`file:${target.id}`);
      return next;
    });
    void api(
      `/bases/${encodeURIComponent(active.id)}/files/${encodeURIComponent(target.id)}`,
      "DELETE",
      { page },
    ).catch((error) => {
      unhideFiles([target.id]);
      setListing(listingSnapshot);
      setTreeFiles(treeSnapshot);
      console.error("knowledge request failed", error);
      setError(failedMessage(error));
    }).finally(refreshEntitlement);
  }
  function flushListRefresh() {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = undefined;
    setRefresh((value) => value + 1);
  }
  function rememberUploadedFile(name: string, destFolderId: string) {
    if (destFolderId !== folderIdRef.current) return;
    setListing((current) => {
      if (!current || current.files.some((file) => file.name === name))
        return current;
      return {
        ...current,
        files: [
          ...current.files,
          {
            id: `local-${destFolderId}-${name}`,
            name,
            status: "processing",
            message: "",
          },
        ],
        total: current.total + 1,
      };
    });
  }
  function startUpload(files: File[], baseId: string, targetFolderId = "") {
    const incoming = files.filter(
      (file) => !isJunkUpload(fileRelativePath(file)),
    );
    if (!incoming.length) return;
    uploadAbort.current?.abort();
    const controller = new AbortController();
    uploadAbort.current = controller;
    const cache = new Map<string, string>();
    for (const folder of folders)
      cache.set(`${folder.parentId}\0${folder.name}`, folder.id);
    void (async () => {
      uploadingRef.current = true;
      setError("");
      setUploadNotice({
        baseId,
        kind: "progress",
        current: 1,
        total: incoming.length,
        name: incoming[0]?.name ?? "",
      });
      let succeeded = 0;
      try {
        const batch = await uploadDocuments(
          incoming,
          async (file, signal) => {
            const dest = await resolveFolderId(
              folderSegments(fileRelativePath(file)),
              targetFolderId,
              (parentId, name) => cache.get(`${parentId}\0${name}`),
              async (parentId, name) => {
                try {
                  const created = await api<{ id: string }>(
                    `/bases/${encodeURIComponent(baseId)}/folders`,
                    "POST",
                    {
                      name,
                      ...(parentId ? { parentId } : {}),
                    },
                    signal,
                  );
                  cache.set(`${parentId}\0${name}`, created.id);
                  setFolders((current) =>
                    current.some((folder) => folder.id === created.id)
                      ? current
                      : [
                          ...current,
                          { id: created.id, parentId, name },
                        ],
                  );
                  return created.id;
                } catch (error) {
                  if (signal?.aborted) throw error;
                  const latest = await api<{ folders: KnowledgeFolder[] }>(
                    `/bases/${encodeURIComponent(baseId)}/folders`,
                    "GET",
                    undefined,
                    signal,
                  );
                  const found = (latest.folders ?? []).find(
                    (folder) =>
                      folder.parentId === parentId && folder.name === name,
                  );
                  if (!found) throw error;
                  cache.set(`${parentId}\0${name}`, found.id);
                  setFolders(latest.folders ?? []);
                  return found.id;
                }
              },
            );
            const form = new FormData();
            form.append("file", file, file.name);
            if (dest) form.append("folderId", dest);
            await api(
              `/bases/${encodeURIComponent(baseId)}/files`,
              "POST",
              form,
              signal,
            );
            rememberUploadedFile(file.name, dest);
          },
          (completed, total, name) =>
            setUploadNotice({
              baseId,
              kind: "progress",
              current: completed + 1,
              total,
              name,
            }),
          zh,
          controller.signal,
          (result) =>
            knowledgeLog(
              {
                hop: "ui",
                action: "upload-file",
                name: result.name,
                bytes: result.bytes,
                ok: result.ok,
                reason: result.reason,
                message: result.error,
              },
              result.ok ? "info" : "error",
            ),
        );
        const summary = summarizeUploads(batch.results, batch.stopped);
        succeeded = summary.succeeded;
        knowledgeLog(
          {
            hop: "ui",
            action: "upload-batch",
            kind: batch.stopped ? "stopped" : "done",
            status: summary.failed,
            message: `succeeded=${summary.succeeded} failed=${summary.failed} format=${summary.format} size=${summary.size} storage=${summary.storage} other=${summary.other}`,
          },
          summary.failed ? "error" : "info",
        );
        setUploadNotice({ baseId, kind: "done", ...summary });
      } catch (error) {
        if (controller.signal.aborted) return;
        knowledgeLog({
          hop: "ui",
          action: "upload-batch",
          kind: "failed",
          message: error instanceof Error ? error.message : "upload failed",
        });
        console.error("knowledge upload failed", error);
        setUploadNotice(null);
        setError(
          zh
            ? "知识库服务暂时不可用，请稍后重试。"
            : "Knowledge service is temporarily unavailable. Please try again later.",
        );
      } finally {
        uploadingRef.current = false;
        refreshEntitlement();
        if (succeeded) {
          setPage(1);
          if (page === 1) flushListRefresh();
        }
      }
    })();
  }
  function toggleBaseSelected(base: KnowledgeBase, on: boolean) {
    const ids = on
      ? [...selected, base.id]
      : selected.filter((id) => id !== base.id);
    void run(async () =>
      save({
        selectedIds: ids,
        ...(on && !settings?.enabled ? { enabled: true } : {}),
        ...(!ids.length ? { enabled: false } : {}),
      }),
    );
  }
  const active = settings?.bases.find((base) => base.id === activeId);
  const storageLimitExceeded = uploadNotice?.baseId === active?.id &&
    uploadNotice?.kind === "done" && uploadNotice.storage > 0;
  const showUploadToast = active && uploadNotice?.baseId === active.id &&
    !(uploadNotice.kind === "done" && storageLimitExceeded &&
      uploadNotice.failed === uploadNotice.storage && !uploadNotice.stopped);
  const activeMembers = members.filter((member) => member.status === "ACTIVE");
  const memberLimit = settings?.limits?.membersPerBase ?? limitPreview?.maxMembers;
  const sharingPreviewFull = settings?.limits
    ? activeMembers.length >= settings.limits.membersPerBase
    : limitPreview?.kind === "sharing" && activeMembers.length + 1 >= (memberLimit ?? Infinity);
  const storageInfo = storagePreview ?? (settings?.limits && settings.usage?.reconciled ? {
    byBase: {} as Record<string, string>,
    totalUsed: `${(settings.usage.storageBytes / 1024 ** 3).toFixed(2)}G`,
    totalLimit: `${settings.limits.storageBytes / 1024 ** 3}G`,
    exceeded: settings.usage.storageBytes + settings.usage.reservedUploadBytes >= settings.limits.storageBytes
  } : undefined);
  const ownedBases = settings?.bases.filter((base) => !base.shared) ?? [];
  const maxBases = settings?.maxBases ?? 10;
  const sharedBases = settings?.bases.filter((base) => base.shared) ?? [];
  const keyword = kbQuery.trim().toLowerCase();
  const matchKeyword = (base: KnowledgeBase) =>
    !keyword || base.name.toLowerCase().includes(keyword);
  const visibleOwned = ownedBases.filter(matchKeyword);
  const visibleShared = sharedBases.filter(matchKeyword);
  const selected =
    settings?.bases.filter((base) => base.selected).map((base) => base.id) ??
    [];
  const fileKeyword = fileQuery.trim().toLowerCase();
  const searching = fileSearchOpen;
  const currentVisibleFiles = searching
    ? fileKeyword
      ? (treeFiles ?? []).filter((file) =>
          file.name.toLowerCase().includes(fileKeyword),
        )
      : []
    : (listing?.files ?? []);
  const quotaReached = ownedBases.length >= maxBases;
  const activeCanEdit = canEditKnowledgeBase(active);
  const isReadOnlyShared = active?.shared === true && !activeCanEdit;
  /** 知识库列表只在可用时出现：未登录或服务不可用时整块不渲染，避免空目录栏占位。 */
  const listVisible = Boolean(settings?.serviceAvailable);

  /* ---------- 目录导航与操作 ---------- */
  const folderById = useMemo(
    () => new Map(folders.map((folder) => [folder.id, folder])),
    [folders],
  );
  const childFolders = useMemo(
    () =>
      folders
        .filter((folder) => folder.parentId === folderId)
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name, zh ? "zh" : "en")),
    [folders, folderId, zh],
  );
  const crumbPath = useMemo(
    () => folderBreadcrumb(folderById, folderId),
    [folderById, folderId],
  );
  /** 目录的可读路径（含根），用于标注上传落点，如「文件 / folder / 新建文件夹」。 */
  function folderPathLabel(id: string) {
    return [
      t("文件", "Files"),
      ...folderBreadcrumb(folderById, id).map((folder) => folder.name),
    ].join(" / ");
  }
  /** 移动弹窗可选目录（排除被移动目录自身及其后代）。 */
  const moveOptions = useMemo(() => {
    if (!moveTarget || moveTarget.kind !== "folder") {
      return folders
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name, zh ? "zh" : "en"))
        .map((folder) => ({ folder, depth: 0 }));
    }
    const banned = new Set(collectDescendantFolderIds(folders, [moveTarget.id]));
    const depthOf = (folder: KnowledgeFolder): number =>
      folderDepth(folderById, folder.parentId);
    return folders
      .filter((folder) => !banned.has(folder.id))
      .sort((a, b) => a.name.localeCompare(b.name, zh ? "zh" : "en"))
      .map((folder) => ({ folder, depth: depthOf(folder) }));
  }, [moveTarget, folders, folderById, zh]);
  const visibleChildFolders = searching
    ? fileKeyword
      ? folders
          .filter((folder) => folder.name.toLowerCase().includes(fileKeyword))
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name, zh ? "zh" : "en"))
      : []
    : childFolders;
  const hasVisibleRows =
    visibleChildFolders.length > 0 || currentVisibleFiles.length > 0;
  /* ---------- 批量选择与删除 ---------- */
  const visibleRowKeys = [
    ...visibleChildFolders.map((folder) => `folder:${folder.id}`),
    ...currentVisibleFiles.map((file) => `file:${file.id}`),
  ];
  const allRowsChecked =
    visibleRowKeys.length > 0 && visibleRowKeys.every((key) => checked.has(key));
  const checkedFolderCount = [...checked].filter((key) =>
    key.startsWith("folder:"),
  ).length;
  const checkedFileCount = checked.size - checkedFolderCount;
  useEffect(() => {
    setChecked(new Set());
    setSelecting(false);
  }, [folderId, page, fileQuery]);
  function toggleSelecting() {
    setSelecting((on) => {
      if (on) setChecked(new Set());
      return !on;
    });
  }
  function toggleChecked(key: string, on: boolean) {
    setChecked((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }
  function toggleCheckAll() {
    setChecked(allRowsChecked ? new Set() : new Set(visibleRowKeys));
  }
  function commitBatchDelete() {
    if (!active) return;
    const baseId = active.id;
    const folderIds = [...checked]
      .filter((key) => key.startsWith("folder:"))
      .map((key) => key.slice("folder:".length));
    const fileIds = [...checked]
      .filter((key) => key.startsWith("file:"))
      .map((key) => key.slice("file:".length));
    knowledgeLog(
      {
        hop: "ui",
        action: "batch-delete",
        kind: "start",
        status: folderIds.length,
        message: `${folderIds.length} folders ${fileIds.length} files`,
      },
      "info",
    );
    setBatchDeleteOpen(false);
    setChecked(new Set());
    const doomedFolders = collectDescendantFolderIds(folders, folderIds);
    const doomedFiles = [
      ...new Set([...fileIds, ...filesInFolders(doomedFolders)]),
    ];
    const listingSnapshot = listing;
    const treeSnapshot = treeFiles;
    const foldersSnapshot = folders;
    hideFiles(doomedFiles);
    hideFolders(doomedFolders);
    if (crumbPath.some((folder) => doomedFolders.includes(folder.id)))
      setFolderId("");
    void Promise.all([
      ...folderIds.map((id) =>
        api(`/folders/${encodeURIComponent(id)}`, "DELETE", { mode: "all" }),
      ),
      ...fileIds.map((id) =>
        api(
          `/bases/${encodeURIComponent(baseId)}/files/${encodeURIComponent(id)}`,
          "DELETE",
          { page },
        ),
      ),
    ]).catch((error) => {
      unhideFiles(doomedFiles);
      unhideFolders(doomedFolders);
      setListing(listingSnapshot);
      setTreeFiles(treeSnapshot);
      setFolders(foldersSnapshot);
      console.error("knowledge request failed", error);
      setError(failedMessage(error));
    }).finally(refreshEntitlement);
  }
  function closeFileSearch() {
    setFileSearchOpen(false);
    setFileQuery("");
  }
  function openFileSearch() {
    setFileSearchOpen(true);
    setFileQuery("");
    setCreatingFolder(false);
    setRenamingFolder(null);
    setChecked(new Set());
    setRowMenu(null);
  }
  function enterFolder(id: string, pushHistory = true) {
    if (pushHistory && id !== folderId) {
      setFolderBack((stack) => [...stack, folderId]);
      setFolderFwd([]);
    }
    setFolderId(id);
    setPage(1);
    closeFileSearch();
    setCreatingFolder(false);
    setRenamingFolder(null);
    setRowMenu(null);
  }
  function goFolderBack() {
    if (!folderBack.length) return;
    const previous = folderBack[folderBack.length - 1] ?? "";
    setFolderBack((stack) => stack.slice(0, -1));
    setFolderFwd((stack) => [...stack, folderId]);
    setFolderId(previous);
    setPage(1);
    closeFileSearch();
    setRowMenu(null);
  }
  function goFolderForward() {
    if (!folderFwd.length) return;
    const next = folderFwd[folderFwd.length - 1] ?? "";
    setFolderFwd((stack) => stack.slice(0, -1));
    setFolderBack((stack) => [...stack, folderId]);
    setFolderId(next);
    setPage(1);
    closeFileSearch();
    setRowMenu(null);
  }
  function commitCreateFolder() {
    const name = newFolderName.trim();
    if (!name || !active) return;
    void run(async () => {
      await api(`/bases/${encodeURIComponent(active.id)}/folders`, "POST", {
        name,
        ...(folderId ? { parentId: folderId } : {}),
      });
      setCreatingFolder(false);
      setNewFolderName("");
      setRefresh((value) => value + 1);
    });
  }
  function commitRenameFolder() {
    const name = renameFolderName.trim();
    if (!name || !renamingFolder) return;
    const target = renamingFolder;
    void run(async () => {
      await api(`/folders/${encodeURIComponent(target.id)}`, "PATCH", { name });
      setRenamingFolder(null);
      setRenameFolderName("");
      setRefresh((value) => value + 1);
    });
  }
  function openMove(kind: "folder" | "file", id: string, name: string) {
    setMoveDest(folderId);
    setMoveTarget({ kind, id, name });
  }
  function commitMove() {
    if (!moveTarget || !active) return;
    const target = moveTarget;
    void run(async () => {
      if (target.kind === "file")
        await api(
          `/bases/${encodeURIComponent(active.id)}/files/${encodeURIComponent(target.id)}`,
          "PATCH",
          { folderId: moveDest },
        );
      else
        await api(`/folders/${encodeURIComponent(target.id)}`, "PATCH", {
          parentId: moveDest,
        });
      setMoveTarget(null);
      setRefresh((value) => value + 1);
    });
  }
  function commitDeleteFolder() {
    if (!folderDeleteTarget) return;
    const target = folderDeleteTarget;
    const mode = folderDeleteMode;
    const doomedFolders =
      mode === "all" ? descendantFolderIds(target.id) : [target.id];
    const doomedFiles = mode === "all" ? filesInFolders(doomedFolders) : [];
    const listingSnapshot = listing;
    const treeSnapshot = treeFiles;
    const foldersSnapshot = folders;
    hideFolders(doomedFolders);
    hideFiles(doomedFiles);
    if (crumbPath.some((folder) => folder.id === target.id)) setFolderId("");
    setFolderDeleteTarget(null);
    void api(`/folders/${encodeURIComponent(target.id)}`, "DELETE", { mode })
      .then(() => {
        if (mode === "out") setRefresh((value) => value + 1);
      })
      .catch((error) => {
        unhideFolders(doomedFolders);
        unhideFiles(doomedFiles);
        setListing(listingSnapshot);
        setTreeFiles(treeSnapshot);
        setFolders(foldersSnapshot);
        console.error("knowledge request failed", error);
        setError(failedMessage(error));
      }).finally(refreshEntitlement);
  }

  function kbItem(base: KnowledgeBase) {
    return (
      <div
        className={`mk-kb${base.id === activeId ? " mk-kb-active" : ""}`}
        key={base.id}
        role="button"
        tabIndex={0}
        onClick={() => {
          setActiveId(base.id);
          setPage(1);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setActiveId(base.id);
            setPage(1);
          }
        }}
      >
        <Cover />
        <div className="mk-kb-meta">
          <div className="mk-kb-name">{base.name}</div>
          {!base.shared && storageInfo?.byBase[base.id] && (
            <div className="mk-kb-sub">{t(`已用 ${storageInfo.byBase[base.id]}`, `${storageInfo.byBase[base.id]} used`)}</div>
          )}
          {base.shared ? (
            <div className="mk-kb-sub">{t(`来自 ${base.ownerName || "其他用户"}`, `From ${base.ownerName || "another user"}`)}</div>
          ) : base.sharedByMe ? (
            <div className="mk-kb-sub">{t("已共享", "Shared")}</div>
          ) : null}
        </div>
        {base.selected && <span className="mk-recall-dot" title={t("已参与召回", "Used for recall")} />}
      </div>
    );
  }

  return (
    <section className="memmy-knowledge">
      <style>{styles}</style>

      {/* ============ 二级侧边栏（仅知识库可用时出现） ============ */}
      {listVisible && (
        <>
          <aside className="mk-side" style={listWidth.sideStyle}>
            <div className="mk-side-head">
              <h2>{t("知识库", "Knowledge")}</h2>
              <button
                type="button"
                className="mk-new-btn"
                data-window-drag-exclusion="knowledge-create"
                aria-label={t("新建知识库", "New knowledge base")}
                title={t("新建知识库", "New knowledge base")}
                onClick={() => {
                  if (quotaReached) {
                    setLimitToast((value) => value + 1);
                    return;
                  }
                  setCreateOpen(true);
                }}
              >
                <I d={IC.plus} size={16} />
              </button>
              {limitToast > 0 && quotaReached && (
                <div className="mk-limit-toast" key={limitToast} role="alert">
                  {t(`知识库数量已达上限（${ownedBases.length}/${maxBases}）`, `Knowledge base limit reached (${ownedBases.length}/${maxBases})`)}
                </div>
              )}
            </div>
            {settings && settings.bases.length > 3 && (
              <div className="mk-side-search">
                <I d={IC.search} size={13} />
                <input
                  value={kbQuery}
                  onChange={(event) => setKbQuery(event.target.value)}
                  placeholder={t("搜索知识库", "Search bases")}
                  aria-label={t("搜索知识库", "Search knowledge bases")}
                />
              </div>
            )}
            <div className="mk-side-scroll">
              <div className="mk-group">
                <div className="mk-group-title">
                  {t(`个人 (${ownedBases.length})`, `Personal (${ownedBases.length})`)}
                </div>
                {visibleOwned.map(kbItem)}
                {!visibleOwned.length && (
                  <p className="mk-group-empty">{ownedBases.length ? t("没有匹配的知识库", "No matching bases") : t("还没有知识库", "No knowledge bases yet")}</p>
                )}
              </div>
              {visibleShared.length > 0 && (
                <div className="mk-group">
                  <div className="mk-group-title">
                    {t(`共享 (${sharedBases.length})`, `Shared (${sharedBases.length})`)}
                  </div>
                  {visibleShared.map(kbItem)}
                </div>
              )}
            </div>
            <footer className="mk-side-foot">
              <span className={`mk-quota${quotaReached ? " mk-quota--exceeded" : ""}`}>
                {t(`可创建的知识库：${ownedBases.length}/${maxBases}`, `Knowledge bases: ${ownedBases.length}/${maxBases}`)}
              </span>
              {storageInfo && (
                <span className={`mk-quota mk-storage-quota${storageInfo.exceeded ? " mk-storage-quota--exceeded" : ""}`}>
                  {t(`总容量：${storageInfo.totalUsed}/${storageInfo.totalLimit}`, `Storage: ${storageInfo.totalUsed}/${storageInfo.totalLimit}`)}
                </span>
              )}
            </footer>
          </aside>
          <div
            role="separator"
            aria-label={t("调整知识库列表宽度", "Resize knowledge list")}
            aria-orientation="vertical"
            aria-valuemin={KNOWLEDGE_LIST_MIN_WIDTH}
            aria-valuemax={KNOWLEDGE_LIST_MAX_WIDTH}
            aria-valuenow={listWidth.width}
            tabIndex={0}
            className={`mk-resize${listWidth.isResizing ? " mk-resize-active" : ""}`}
            onPointerDown={listWidth.beginResize}
            onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              listWidth.resizeBy(event.key === "ArrowRight" ? 16 : -16);
            }}
          />
        </>
      )}

      {/* ============ 主内容区 ============ */}
      <main className="mk-main">
        <fieldset aria-busy={busy}>
          {!settings ? (
            <p aria-live="polite" className="mk-loading">
              {t("正在读取知识库配置…", "Loading knowledge settings…")}
            </p>
          ) : !settings.serviceAvailable ? (
            <div className="mk-empty-state" role="status">
              <div className={settings.authenticated ? "mk-illust mk-illust-warn" : "mk-illust"}>
                {settings.authenticated ? (
                  <I d={IC.refresh} size={44} />
                ) : (
                  <>
                    <I d={IC.bookPlain} size={44} />
                    <span className="mk-illust-badge">
                      <I d={IC.lock} size={14} />
                    </span>
                  </>
                )}
              </div>
              <h3>
                {settings.authenticated
                  ? t("知识库暂时还没准备好", "Knowledge is not ready yet")
                  : t("登录后即可使用知识库", "Sign in to use knowledge")}
              </h3>
              {settings.authenticated ? (
                <button
                  type="button"
                  className="mk-retry"
                  onClick={() => {
                    setError("");
                    setRefresh((value) => value + 1);
                    void run(async () =>
                      acceptSettings(await api<KnowledgeSettings>("/settings")),
                    );
                  }}
                >
                  {t("重试", "Retry")}
                </button>
              ) : onSignIn ? (
                <button type="button" className="mk-primary" onClick={onSignIn}>
                  {t("登录 Memmy", "Sign in to Memmy")}
                </button>
              ) : null}
            </div>
          ) : !active ? (
            settings.bases.length === 0 ? (
              <div className="mk-empty-state">
                <div className="mk-illust">
                  <I d={IC.book} size={44} />
                </div>
                <h3>{t("创建你的第一个知识库", "Create your first knowledge base")}</h3>
                <p>{t("上传资料后，Memmy 会在对话中检索并引用这些内容", "Upload documents and Memmy will search and cite them in chats")}</p>
                <button type="button" className="mk-primary" onClick={() => setCreateOpen(true)}>
                  <I d={IC.plus} size={13} />
                  {t("新建知识库", "New knowledge base")}
                </button>
              </div>
            ) : (
              <div className="mk-empty-state mk-blank" />
            )
          ) : (
            <>
              {/* ---------- 知识库头部 ---------- */}
              <header className={`mk-kbheader${isReadOnlyShared ? " mk-kbheader-readonly" : ""}`}>
                <div className="mk-titleblock">
                  <h1>
                    {active.name}
                    <span className="mk-kind">
                      {active.shared
                        ? t("共享", "Shared")
                        : t("个人", "Personal")}
                    </span>
                  </h1>
                  {active.shared ? (
                    <div className="mk-meta">
                      <span>
                        {active.viaProject
                          ? t(
                              `来自 ${active.ownerName || "其他用户"} · 项目成员可检索，仅在项目任务中参与召回`,
                              `From ${active.ownerName || "another user"} · Available to project members, recalled in project tasks only`,
                            )
                          : t(`来自 ${active.ownerName || "其他用户"} · 仅可查看和参与召回`, `From ${active.ownerName || "another user"} · View and recall only`)}
                      </span>
                    </div>
                  ) : activeMembers.length > 0 ? (
                    <div className="mk-meta">
                      <span>{t(`已共享给 ${activeMembers.length} 位用户`, `Shared with ${activeMembers.length}`)}</span>
                    </div>
                  ) : null}
                </div>
                {isReadOnlyShared && (
                  <div
                    className={`mk-kbheader-actions${fileSearchOpen ? " mk-kbheader-actions-search" : ""}`}
                    data-window-drag-exclusion="knowledge-readonly-actions"
                  >
                    {active.viaProject ? null : (
                      <span className="mk-recall-inline" title={t("开启后，该知识库会参与 Agent 对话召回", "When on, this base participates in Agent recall")}>
                        {t("参与召回", "Recall")}
                        <Switch
                          on={active.selected}
                          disabled={!settings.serviceAvailable}
                          label={`${t("参与召回", "Use for recall")}: ${active.name}`}
                          onChange={(on) => toggleBaseSelected(active, on)}
                        />
                      </span>
                    )}
                    {fileSearchOpen ? (
                      <>
                        <div className="mk-fsearch mk-fsearch-full">
                          <I d={IC.search} size={13} />
                          <input
                            ref={fileSearchInput}
                            type="text"
                            value={fileQuery}
                            onChange={(event) => setFileQuery(event.target.value)}
                            placeholder={t("在知识库中搜索", "Search this knowledge base")}
                            aria-label={t("在知识库中搜索", "Search this knowledge base")}
                            autoComplete="off"
                            spellCheck={false}
                          />
                          {fileQuery ? (
                            <button
                              type="button"
                              className="mk-search-clear"
                              onClick={() => {
                                setFileQuery("");
                                fileSearchInput.current?.focus();
                              }}
                            >
                              {t("清除", "Clear")}
                            </button>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className="mk-icon-btn"
                          aria-label={t("关闭搜索", "Close search")}
                          onClick={closeFileSearch}
                        >
                          <I d={IC.close} size={14} />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="mk-fsearch"
                        onClick={openFileSearch}
                        aria-label={t("搜索文件", "Search files")}
                      >
                        <I d={IC.search} size={13} />
                        <span>{t("搜索文件", "Search files")}</span>
                      </button>
                    )}
                  </div>
                )}
              </header>
              {headerNotice}
              <input
                ref={uploadInput}
                type="file"
                hidden
                multiple
                accept={DOCUMENT_EXTENSIONS}
                aria-label={t("选择上传文件", "Select documents to upload")}
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = "";
                  startUpload(files, active.id, folderId);
                }}
              />
              <input
                ref={folderInput}
                type="file"
                hidden
                multiple
                aria-label={t("选择上传文件夹", "Select a folder to upload")}
                {...{ webkitdirectory: "" }}
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = "";
                  startUpload(files, active.id, folderId);
                }}
              />

              {/* ---------- 面包屑导航（目录内） ---------- */}
              {folderId && !fileSearchOpen && (
                <nav className="mk-nav" aria-label={t("目录路径", "Folder path")}>
                  <button
                    type="button"
                    className="mk-nav-arrow"
                    disabled={!folderBack.length}
                    onClick={goFolderBack}
                    title={t("后退", "Back")}
                    aria-label={t("后退", "Back")}
                  >
                    <span aria-hidden="true">←</span>
                  </button>
                  <button
                    type="button"
                    className="mk-nav-arrow"
                    disabled={!folderFwd.length}
                    onClick={goFolderForward}
                    title={t("前进", "Forward")}
                    aria-label={t("前进", "Forward")}
                  >
                    <span aria-hidden="true">→</span>
                  </button>
                  <div className="mk-crumb">
                    <a
                      role="button"
                      tabIndex={0}
                      onClick={() => enterFolder("")}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          enterFolder("");
                        }
                      }}
                    >
                      {t("文件", "Files")}
                    </a>
                    {crumbPath.map((folder) => (
                      <span key={folder.id} className="mk-crumb-item">
                        <span className="mk-crumb-sep">/</span>
                        {folder.id === folderId ? (
                          <span className="mk-crumb-cur">{folder.name}</span>
                        ) : (
                          <a
                            role="button"
                            tabIndex={0}
                            onClick={() => enterFolder(folder.id)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                enterFolder(folder.id);
                              }
                            }}
                          >
                            {folder.name}
                          </a>
                        )}
                      </span>
                    ))}
                  </div>
                </nav>
              )}

              {/* ---------- 工具条 / 搜索页 ---------- */}
              {activeCanEdit && (
                <div className={fileSearchOpen ? "mk-search-bar" : "mk-toolbar"}>
                  <div className="mk-hactions">
                    {activeCanEdit && (
                    <div className="mk-menu-wrap" ref={addMenuRef}>
                      <button
                        type="button"
                        className="mk-primary"
                        onClick={() => setAddMenuOpen((open) => !open)}
                        aria-haspopup="menu"
                        aria-expanded={addMenuOpen}
                      >
                        {t("直接上传", "Upload files")}
                      </button>
                      {addMenuOpen && (
                        <div className="mk-menu mk-addmenu" role="menu">
                          <button
                            type="button"
                            role="menuitem"
                            className="mk-am-item"
                            onClick={() => {
                              setAddMenuOpen(false);
                              uploadInput.current?.click();
                            }}
                          >
                            <span className="mk-am-icon"><I d={IC.file} /></span>
                            <span className="mk-am-name">{t("本地文件", "Local files")}</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="mk-am-item"
                            onClick={() => {
                              setAddMenuOpen(false);
                              folderInput.current?.click();
                            }}
                          >
                            <span className="mk-am-icon"><I d={IC.folder} /></span>
                            <span className="mk-am-name">{t("本地文件夹", "Folder")}</span>
                          </button>
                        </div>
                      )}
                    </div>
                    )}
                    {activeCanEdit && !fileSearchOpen && (
                    <button
                      type="button"
                      className="mk-primary"
                      onClick={() => {
                        setCreatingFolder(true);
                        setNewFolderName(t("新建文件夹", "New folder"));
                      }}
                    >
                      {t("新建文件夹", "New folder")}
                    </button>
                    )}
                    {activeCanEdit && !fileSearchOpen && (
                    <button
                      type="button"
                      className="mk-primary"
                      onClick={() => {
                        setShareFailed(null);
                        setShareOpen(true);
                      }}
                    >
                      {t("共享管理", "Sharing")}
                    </button>
                    )}
                    {activeCanEdit && (
                    <div className="mk-menu-wrap" ref={menuRef}>
                      <button
                        type="button"
                        className="mk-icon-btn mk-icon-lg"
                        onClick={() => setMenuOpen((open) => !open)}
                        aria-label={t("更多操作", "More actions")}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                      >
                        <I d={IC.dots} size={17} />
                      </button>
                      {menuOpen && (
                        <div className="mk-menu" role="menu">
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setMenuOpen(false);
                              setRenameName(active.name);
                              setRenameOpen(true);
                            }}
                          >
                            {t("重命名知识库", "Rename")}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="mk-menu-danger"
                            onClick={() => {
                              setMenuOpen(false);
                              setDeleteOpen(true);
                            }}
                          >
                            {t("删除知识库", "Delete")}
                          </button>
                        </div>
                      )}
                      </div>
                    )}
                  </div>
                  {fileSearchOpen ? (
                    <>
                      <span className="mk-recall-inline" title={t("开启后，该知识库会参与 Agent 对话召回", "When on, this base participates in Agent recall")}>
                        {t("参与召回", "Recall")}
                        <Switch
                          on={active.selected}
                          disabled={!settings.serviceAvailable}
                          label={`${t("参与召回", "Use for recall")}: ${active.name}`}
                          onChange={(on) => toggleBaseSelected(active, on)}
                        />
                      </span>
                      <div className="mk-fsearch mk-fsearch-full">
                        <I d={IC.search} size={13} />
                        <input
                          ref={fileSearchInput}
                          type="text"
                          value={fileQuery}
                          onChange={(event) => setFileQuery(event.target.value)}
                          placeholder={t("在知识库中搜索", "Search this knowledge base")}
                          aria-label={t("在知识库中搜索", "Search this knowledge base")}
                          autoComplete="off"
                          spellCheck={false}
                        />
                        {fileQuery ? (
                          <button
                            type="button"
                            className="mk-search-clear"
                            onClick={() => {
                              setFileQuery("");
                              fileSearchInput.current?.focus();
                            }}
                          >
                            {t("清除", "Clear")}
                          </button>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className="mk-icon-btn"
                        aria-label={t("关闭搜索", "Close search")}
                        onClick={closeFileSearch}
                      >
                        <I d={IC.close} size={14} />
                      </button>
                    </>
                  ) : (
                    <>
                      <div className="mk-spacer" />
                      <span className="mk-recall-inline" title={t("开启后，该知识库会参与 Agent 对话召回", "When on, this base participates in Agent recall")}>
                        {t("参与召回", "Recall")}
                        <Switch
                          on={active.selected}
                          disabled={!settings.serviceAvailable}
                          label={`${t("参与召回", "Use for recall")}: ${active.name}`}
                          onChange={(on) => toggleBaseSelected(active, on)}
                        />
                      </span>
                      <button
                        type="button"
                        className="mk-fsearch"
                        onClick={openFileSearch}
                        aria-label={t("搜索文件", "Search files")}
                      >
                        <I d={IC.search} size={13} />
                        <span>{t("搜索文件", "Search files")}</span>
                      </button>
                    </>
                  )}
                </div>
              )}
              {/* ---------- 文件区 ---------- */}
              {storageLimitExceeded && (
                <div className="mk-toast mk-toast-error mk-storage-alert" role="alert">
                  <span className="mk-toast-text">
                    {t(
                      `${uploadNotice.storage} 个文件未能上传：知识库总容量超限，请整理文件或升级套餐。`,
                      `${uploadNotice.storage} file(s) could not be uploaded: knowledge base storage limit exceeded. Remove files or upgrade your plan.`,
                    )}
                  </span>
                  <button
                    type="button"
                    className="mk-icon-btn"
                    aria-label={t("关闭", "Close")}
                    onClick={() => setUploadNotice(null)}
                  >
                    <I d={IC.close} size={14} />
                  </button>
                </div>
              )}
              <div
                className={`mk-body${dragOver ? " mk-body-drag" : ""}`}
                onDragOver={(event) => {
                  if (!activeCanEdit || searching) return;
                  event.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(event) => {
                  if (!activeCanEdit || searching) return;
                  event.preventDefault();
                  setDragOver(false);
                  void filesFromDrop(event).then((files) =>
                    startUpload(files, active.id, folderId),
                  );
                }}
              >
                {fileNotice}
                {!searching && !listing ? (
                  <p className="mk-loading">{t("正在读取文件…", "Loading files…")}</p>
                ) : !searching && !hasVisibleRows && !creatingFolder ? (
                  folderId ? (
                    <div className="mk-empty-state">
                      <div className="mk-illust">
                        <I d={IC.folder} size={44} />
                      </div>
                      <h3>{t("这个文件夹是空的", "This folder is empty")}</h3>
                      <p>{t("可拖拽上传文件到当前目录，或把其他文件移动到这里", "Drag files here to upload into this folder, or move existing files here")}</p>
                    </div>
                  ) : (
                  <div className="mk-empty-state">
                    <div className="mk-illust">
                      <I d={IC.book} size={44} />
                    </div>
                    <h3>{t("知识库还是空的", "This knowledge base is empty")}</h3>
                    <p>{t("添加文件后，Agent 即可在对话中检索并引用这些资料", "Add documents and Agent can search and cite them in chats")}</p>
                    <div className="mk-fmts">
                      <span>PDF</span><span>Word</span><span>Markdown</span><span>TXT</span><span>JSON</span><span>XML</span>
                    </div>
                    {activeCanEdit && (
                      <p className="mk-empty-limit">{t(`可拖拽文件到此处上传，每个文件最多 ${MAX_UPLOAD_MB} MB`, `Drag files here to upload, up to ${MAX_UPLOAD_MB} MB each`)}</p>
                    )}
                  </div>
                  )
                ) : (
                  <div className={`mk-ftable${selecting && activeCanEdit && !searching ? " mk-selecting" : ""}`}>
                    <div className="mk-fhead">
                      <span className="mk-flead">
                        {selecting && activeCanEdit && !searching && (
                          <input
                            type="checkbox"
                            className="mk-check"
                            checked={allRowsChecked}
                            ref={(node) => {
                              if (node)
                                node.indeterminate =
                                  checked.size > 0 && !allRowsChecked;
                            }}
                            aria-label={
                              allRowsChecked
                                ? t("取消全选", "Deselect all")
                                : t("全选", "Select all")
                            }
                            onChange={toggleCheckAll}
                          />
                        )}
                      </span>
                      <span className="mk-fmeta mk-fhead-name">
                        <span className="mk-fhead-label">
                          {selecting && activeCanEdit && !searching ? (
                            <span>{t(`已选 ${checked.size} 项`, `${checked.size} selected`)}</span>
                          ) : (
                            <span>{t("名称", "Name")}</span>
                          )}
                          {activeCanEdit && !searching && (
                            <button
                              type="button"
                              className="mk-icon-btn mk-select-toggle"
                              aria-pressed={selecting}
                              aria-label={t("多选", "Select")}
                              onClick={toggleSelecting}
                            >
                              <I d={IC.select} size={15} />
                            </button>
                          )}
                        </span>
                      </span>
                      <span className="mk-fstatus">{t("状态", "Status")}</span>
                      <span className="mk-ftime">{t("创建时间", "Created")}</span>
                      {selecting && activeCanEdit && !searching ? (
                        <button
                          type="button"
                          className="mk-icon-btn mk-head-delete"
                          aria-label={t("删除已选项", "Delete selected")}
                          title={t("删除已选项", "Delete selected")}
                          disabled={checked.size === 0}
                          onClick={() => setBatchDeleteOpen(true)}
                        >
                          <I d={IC.trash} size={14} />
                        </button>
                      ) : (
                        <span className="mk-fdel-slot" aria-hidden="true" />
                      )}
                    </div>
                  <ul className="mk-flist">
                    {!searching && creatingFolder && (
                      <li className="mk-frow mk-row-create">
                        <input
                          className="mk-create-input"
                          value={newFolderName}
                          maxLength={200}
                          autoFocus
                          onChange={(event) => setNewFolderName(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") commitCreateFolder();
                            if (event.key === "Escape") setCreatingFolder(false);
                          }}
                          aria-label={t("文件夹名称", "Folder name")}
                        />
                        <button type="button" className="mk-primary" onClick={commitCreateFolder} disabled={!newFolderName.trim()}>
                          {t("创建", "Create")}
                        </button>
                        <button type="button" onClick={() => setCreatingFolder(false)}>
                          {t("取消", "Cancel")}
                        </button>
                      </li>
                    )}
                    {visibleChildFolders.map((folder) => {
                      const path = searching
                        ? folderLocationPath(folderById, folder.parentId)
                        : "";
                      return renamingFolder?.id === folder.id ? (
                        <li key={folder.id} className="mk-frow">
                          <input
                            className="mk-create-input"
                            value={renameFolderName}
                            maxLength={200}
                            autoFocus
                            onChange={(event) => setRenameFolderName(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") commitRenameFolder();
                              if (event.key === "Escape") setRenamingFolder(null);
                            }}
                            aria-label={t("文件夹名称", "Folder name")}
                          />
                          <button type="button" className="mk-primary" onClick={commitRenameFolder} disabled={!renameFolderName.trim()}>
                            {t("保存", "Save")}
                          </button>
                        </li>
                      ) : (
                        <li
                          key={folder.id}
                          className={`mk-frow mk-frow-folder${checked.has(`folder:${folder.id}`) ? " mk-frow-on" : ""}`}
                          onClick={(event) => {
                            const target = event.target as HTMLElement;
                            if (target.closest(".mk-check, button")) return;
                            if (selecting && activeCanEdit && !searching) {
                              const key = `folder:${folder.id}`;
                              toggleChecked(key, !checked.has(key));
                              return;
                            }
                            enterFolder(folder.id);
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            setRowMenu({ x: event.clientX, y: event.clientY, kind: "folder", id: folder.id });
                          }}
                        >
                          <span className="mk-flead">
                            {selecting && activeCanEdit && !searching && (
                              <input
                                type="checkbox"
                                className="mk-check"
                                checked={checked.has(`folder:${folder.id}`)}
                                aria-label={t(`选择文件夹 ${folder.name}`, `Select folder ${folder.name}`)}
                                onClick={(event) => event.stopPropagation()}
                                onChange={(event) => toggleChecked(`folder:${folder.id}`, event.target.checked)}
                              />
                            )}
                          </span>
                          <div className="mk-fmeta">
                            <FileNameLabel name={folder.name} query={fileQuery} />
                            {path ? <div className="mk-fsub">{path}</div> : null}
                          </div>
                          <span className="mk-fstatus">{t("文件夹", "Folder")}</span>
                          <span className="mk-ftime">{formatCreatedAt(folder.createdAt, zh)}</span>
                          {activeCanEdit && (
                            <button
                              type="button"
                              className="mk-icon-btn mk-fdel"
                              aria-label={t(`删除文件夹 ${folder.name}`, `Delete folder ${folder.name}`)}
                              onClick={(event) => {
                                event.stopPropagation();
                                setFolderDeleteMode("out");
                                setFolderDeleteTarget(folder);
                              }}
                            >
                              <I d={IC.trash} size={14} />
                            </button>
                          )}
                        </li>
                      );
                    })}
                    {currentVisibleFiles.map((file) => {
                      const status = fileStatus(file.status, zh);
                      const path = searching
                        ? folderLocationPath(folderById, file.folderId ?? "")
                        : "";
                      return (
                        <li
                          key={file.id}
                          className={`mk-frow${checked.has(`file:${file.id}`) ? " mk-frow-on" : ""}`}
                          onClick={(event) => {
                            const target = event.target as HTMLElement;
                            if (target.closest(".mk-check, button")) return;
                            if (searching) {
                              enterFolder(file.folderId ?? "");
                              return;
                            }
                            if (selecting && activeCanEdit) {
                              const key = `file:${file.id}`;
                              toggleChecked(key, !checked.has(key));
                            }
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            setRowMenu({ x: event.clientX, y: event.clientY, kind: "file", id: file.id });
                          }}
                        >
                          <span className="mk-flead">
                            {selecting && activeCanEdit && !searching && (
                              <input
                                type="checkbox"
                                className="mk-check"
                                checked={checked.has(`file:${file.id}`)}
                                aria-label={t(`选择 ${file.name}`, `Select ${file.name}`)}
                                onClick={(event) => event.stopPropagation()}
                                onChange={(event) => toggleChecked(`file:${file.id}`, event.target.checked)}
                              />
                            )}
                          </span>
                          <div className="mk-fmeta">
                            <FileNameLabel name={file.name} query={fileQuery} />
                            {path ? <div className="mk-fsub">{path}</div> : file.message ? <div className="mk-fsub">{file.message}</div> : null}
                          </div>
                          <span className={`mk-fstatus ${status.cls}`}>
                            <span className="mk-sdot" />
                            {status.label}
                          </span>
                          <span className="mk-ftime">{formatCreatedAt(file.createdAt, zh)}</span>
                          {activeCanEdit && (
                            <button
                              type="button"
                              className="mk-icon-btn mk-fdel"
                              aria-label={t(`删除 ${file.name}`, `Delete ${file.name}`)}
                              onClick={(event) => {
                                event.stopPropagation();
                                setFileDeleteTarget({ id: file.id, name: file.name });
                              }}
                            >
                              <I d={IC.trash} size={14} />
                            </button>
                          )}
                        </li>
                      );
                    })}
                    {searching && !hasVisibleRows && (
                      <p className="mk-loading">
                        {fileKeyword && !treeFiles
                          ? t("正在读取文件…", "Loading files…")
                          : t("没有匹配的文件。", "No matching files.")}
                      </p>
                    )}
                  </ul>
                  </div>
                )}
                {!searching && listing && listing.total > FILES_PAGE_SIZE && (
                  <div className="mk-pagination">
                    <span>
                      {t(`共 ${listing.total} 个文件`, `${listing.total} files`)}
                    </span>
                    <button
                      type="button"
                      disabled={page <= 1}
                      onClick={() => setPage((value) => value - 1)}
                    >
                      {t("上一页", "Previous")}
                    </button>
                    {visiblePages(
                      page,
                      Math.ceil(listing.total / FILES_PAGE_SIZE),
                    ).map((item, index) =>
                      item === "gap" ? (
                        <span key={`gap-${index}`} className="mk-page-gap">
                          …
                        </span>
                      ) : (
                        <button
                          key={item}
                          type="button"
                          className={item === page ? "mk-page-on" : undefined}
                          onClick={() => setPage(item)}
                        >
                          {item}
                        </button>
                      ),
                    )}
                    <button
                      type="button"
                      disabled={page * FILES_PAGE_SIZE >= listing.total}
                      onClick={() => setPage((value) => value + 1)}
                    >
                      {t("下一页", "Next")}
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </fieldset>
        {(error || showUploadToast) && (
          <div className="mk-toasts">
            {error && (
              <div className="mk-toast mk-toast-error mk-error" role="alert">
                <span className="mk-toast-text">{error}</span>
                <button
                  type="button"
                  className="mk-tool-btn"
                  onClick={() => {
                    setError("");
                    setRefresh((value) => value + 1);
                    void run(async () =>
                      acceptSettings(await api<KnowledgeSettings>("/settings")),
                    );
                  }}
                >
                  {t("重试", "Retry")}
                </button>
                <button
                  type="button"
                  className="mk-icon-btn"
                  aria-label={t("关闭", "Close")}
                  onClick={() => setError("")}
                >
                  <I d={IC.close} size={14} />
                </button>
              </div>
            )}
            {showUploadToast && uploadNotice && (
              <div className="mk-toast mk-upload-toast" role="status">
                {uploadNotice.kind === "progress" ? (
                  <>
                    <span className="mk-toast-text mk-toast-ellipsis">
                      {t(
                        `正在上传 ${uploadNotice.current}/${uploadNotice.total}：${uploadNotice.name}`,
                        `Uploading ${uploadNotice.current}/${uploadNotice.total}: ${uploadNotice.name}`,
                      )}
                    </span>
                    <button
                      type="button"
                      className="mk-tool-btn"
                      onClick={() => uploadAbort.current?.abort()}
                    >
                      {t("停止上传", "Stop")}
                    </button>
                  </>
                ) : (
                  <>
                    <div className="mk-toast-text">
                      <p>
                        {t(
                          `上传完成：成功 ${uploadNotice.succeeded} 个，失败 ${uploadNotice.failed} 个`,
                          `Upload complete: ${uploadNotice.succeeded} succeeded, ${uploadNotice.failed} failed`,
                        )}
                      </p>
                      {uploadNotice.stopped && (
                        <p>
                          {t("已停止，其余文件未上传。", "Stopped. Remaining files were not uploaded.")}
                        </p>
                      )}
                      {uploadNotice.format > 0 && (
                        <p className="mk-toast-line">
                          {t(
                            `${uploadNotice.format} 个文件格式不支持已跳过，支持 PDF、Word、TXT、Markdown、JSON、XML`,
                            `${uploadNotice.format} unsupported file(s) skipped, supported: PDF, Word, TXT, Markdown, JSON, XML`,
                          )}
                        </p>
                      )}
                      {uploadNotice.size > 0 && (
                        <p>
                          {t(
                            `${uploadNotice.size} 个文件超过 ${MAX_UPLOAD_MB} MB`,
                            `${uploadNotice.size} file(s) exceed ${MAX_UPLOAD_MB} MB`,
                          )}
                        </p>
                      )}
                      {uploadNotice.other > 0 && (
                        <p>
                          {t(
                            `${uploadNotice.other} 个文件未能上传`,
                            `${uploadNotice.other} file(s) failed to upload`,
                          )}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      className="mk-icon-btn"
                      aria-label={t("关闭", "Close")}
                      onClick={() => setUploadNotice(null)}
                    >
                      <I d={IC.close} size={14} />
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </main>

      {/* ============ 创建知识库（仅名称） ============ */}
      {settings && createOpen && <div className="mk-modal-backdrop"><div className="mk-action-modal" role="dialog" aria-modal="true" aria-labelledby="mk-create-title"><button className="mk-modal-close" aria-label={t("关闭", "Close")} onClick={() => setCreateOpen(false)}><I d={IC.close} size={14} /></button><h2 id="mk-create-title">{t("创建个人知识库", "New knowledge base")}</h2><form onSubmit={(event) => { event.preventDefault(); const value = name.trim(); if (!value) return; void run(async () => { const before = new Set((settings?.bases ?? []).map((base) => base.id)); const next = await api<KnowledgeSettings>("/bases", "POST", { name: value }); acceptSettings(next); const created = next.bases.find((base) => !before.has(base.id)); if (created) setActiveId(created.id); setName(""); setCreateOpen(false); }); }}><label>{t("名称", "Name")}<NameField value={name} onChange={setName} placeholder={t("请输入知识库名称", "Knowledge base name")} /></label><div className="mk-modal-actions"><button type="button" onClick={() => setCreateOpen(false)}>{t("取消", "Cancel")}</button><button className="mk-primary" type="submit" disabled={!settings.serviceAvailable}>{t("确认创建", "Create")}</button></div></form></div></div>}
      {settings && renameOpen && active && <div className="mk-modal-backdrop"><div className="mk-action-modal" role="dialog" aria-modal="true" aria-labelledby="mk-rename-title"><button className="mk-modal-close" aria-label={t("关闭", "Close")} onClick={() => setRenameOpen(false)}><I d={IC.close} size={14} /></button><h2 id="mk-rename-title">{t("重命名知识库", "Rename knowledge base")}</h2><p>{t("新名称会同步给所有已共享的用户，对方刷新后即可看到。", "The new name syncs to everyone this base is shared with once they refresh.")}</p><form onSubmit={(event) => { event.preventDefault(); const value = renameName.trim(); if (!value || value === active.name) { setRenameOpen(false); return; } void run(async () => { acceptSettings(await api<KnowledgeSettings>(`/bases/${encodeURIComponent(active.id)}`, "PATCH", { name: value })); setRenameName(""); setRenameOpen(false); }); }}><label>{t("名称", "Name")}<NameField value={renameName} onChange={setRenameName} /></label><div className="mk-modal-actions"><button type="button" onClick={() => setRenameOpen(false)}>{t("取消", "Cancel")}</button><button className="mk-primary" type="submit" disabled={!renameName.trim() || renameName.trim() === active.name}>{t("保存", "Save")}</button></div></form></div></div>}
      {settings && shareOpen && active && !active.shared && <div className="mk-modal-backdrop"><div className="mk-action-modal mk-share-modal" role="dialog" aria-modal="true" aria-labelledby="mk-share-title"><button className="mk-modal-close" aria-label={t("关闭", "Close")} onClick={() => { setShareOpen(false); setShareFailed(null); }}><I d={IC.close} size={14} /></button><h2 id="mk-share-title">{sharingPreviewFull ? t("共享人数已达上限", "Sharing limit reached") : t("共享管理", "Sharing")}</h2>{!sharingPreviewFull && <p className="mk-share-hint">{t("输入对方的 Memmy 用户 ID、手机号或邮箱即可共享此知识库。用户 ID 可在「账户」页面复制。被共享的用户可以查看文档并参与召回。", "Enter their Memmy user ID, phone number, or email. They can copy the user ID from the Account page. Shared users can view documents and use recall.")}</p>}{sharingPreviewFull && <p>{t(`当前知识库最多支持 ${memberLimit ?? 5} 人共享。移除成员后可继续添加。`, `This knowledge base allows up to ${memberLimit ?? 5} people. Remove a member to add another.`)}</p>}{!sharingPreviewFull && <form className="mk-share-form" onSubmit={(event) => { event.preventDefault(); const userId = shareUserId.trim(); if (!userId || sharingPreviewFull) return; setShareFailed(null); void run(async () => { try { await api(`/bases/${encodeURIComponent(active.id)}/members`, "POST", { userId }); setShareUserId(""); const value = await api<{ members: KnowledgeMember[] }>(`/bases/${encodeURIComponent(active.id)}/members`); setMembers(value.members ?? []); acceptSettings(await api<KnowledgeSettings>("/settings")); } catch (error) { setShareFailed(failedMessage(error)); } }); }}><input value={shareUserId} onChange={(event) => { setShareUserId(event.target.value); setShareFailed(null); }} placeholder={t("输入用户 ID、手机号或邮箱", "User ID, phone, or email")} aria-label={t("用户 ID、手机号或邮箱", "User ID, phone, or email")} required /><button className="mk-primary" type="submit" disabled={!shareUserId.trim()}>{t("添加", "Add")}</button></form>}{shareFailed ? <p className="mk-share-error" role="alert">{shareFailed}</p> : null}{activeMembers.length ? (<ul className="mk-members">{activeMembers.map((member) => (<li key={member.userId}><span className="mk-member-avatar" aria-hidden="true">{(member.name || "?").trim().charAt(0).toUpperCase()}</span><div className="mk-member-meta"><strong>{member.name}</strong>{member.contact && member.contact !== member.name ? <small>{member.contact}</small> : null}</div><button className="mk-member-revoke" type="button" onClick={() => setRevokeTarget(member)}>{t("移除", "Remove")}</button></li>))}</ul>) : (<p className="mk-share-empty">{t("暂未共享给其他用户。", "Not shared with anyone yet.")}</p>)}{sharingPreviewFull && <div className="mk-modal-actions"><button type="button" onClick={() => { setShareOpen(false); setShareFailed(null); }}>{t("关闭", "Close")}</button></div>}</div></div>}
      {revokeTarget && active && <div className="mk-modal-backdrop"><div className="mk-action-modal" role="dialog" aria-modal="true" aria-labelledby="mk-revoke-title"><button className="mk-modal-close" aria-label={t("关闭", "Close")} onClick={() => setRevokeTarget(null)}><I d={IC.close} size={14} /></button><h2 id="mk-revoke-title">{t("取消分享", "Unshare knowledge base")}</h2><p>{t(`确定取消与“${sharedAccountLabel(revokeTarget, true)}”的共享吗？对方刷新后将无法继续访问此知识库。`, `Unshare this knowledge base from “${sharedAccountLabel(revokeTarget, false)}”? They will lose access after refreshing.`)}</p><div className="mk-modal-actions"><button type="button" onClick={() => setRevokeTarget(null)}>{t("取消", "Cancel")}</button><button className="mk-danger" type="button" onClick={() => { const target = revokeTarget; void run(async () => { await api(`/bases/${encodeURIComponent(active.id)}/members/${encodeURIComponent(target.userId)}`, "DELETE"); setMembers((current) => current.filter((item) => item.userId !== target.userId)); setRevokeTarget(null); acceptSettings(await api<KnowledgeSettings>("/settings")); }); }}>{t("确认取消分享", "Unshare")}</button></div></div></div>}
      {deleteOpen && active && <div className="mk-modal-backdrop"><div className="mk-action-modal" role="dialog" aria-modal="true" aria-labelledby="mk-delete-title"><button className="mk-modal-close" aria-label={t("关闭", "Close")} onClick={() => setDeleteOpen(false)}><I d={IC.close} size={14} /></button><h2 id="mk-delete-title">{t("删除知识库", "Delete knowledge base")}</h2><p>{t("彻底删除此知识库及全部文件？删除后无法恢复。", "Permanently delete this knowledge base and all its files? This cannot be undone.")}</p><div className="mk-modal-actions"><button type="button" onClick={() => setDeleteOpen(false)}>{t("取消", "Cancel")}</button><button className="mk-danger" type="button" onClick={confirmDeleteActive}>{t("确认删除", "Delete")}</button></div></div></div>}
      {fileDeleteTarget && active && <div className="mk-modal-backdrop"><div className="mk-action-modal" role="dialog" aria-modal="true" aria-labelledby="mk-file-delete-title"><button className="mk-modal-close" aria-label={t("关闭", "Close")} onClick={() => setFileDeleteTarget(null)}><I d={IC.close} size={14} /></button><h2 id="mk-file-delete-title">{t("删除文件", "Delete file")}</h2><p>{t(`从云端删除“${fileDeleteTarget.name}”？此操作也会影响该知识库的其他使用方。`, `Delete “${fileDeleteTarget.name}” from the cloud? This also affects other users of this knowledge base.`)}</p><div className="mk-modal-actions"><button type="button" onClick={() => setFileDeleteTarget(null)}>{t("取消", "Cancel")}</button><button className="mk-danger" type="button" onClick={confirmDeleteFile}>{t("确认删除", "Delete")}</button></div></div></div>}
      {/* ---------- 行右键菜单 ---------- */}
      {rowMenu && (() => {
        const folder = rowMenu.kind === "folder" ? folderById.get(rowMenu.id) : undefined;
        const file = rowMenu.kind === "file"
          ? [...(treeFiles ?? []), ...(listing?.files ?? [])].find((item) => item.id === rowMenu.id)
          : undefined;
        const name = folder?.name ?? file?.name ?? "";
        return (
          <div
            className="mk-rowmenu"
            role="menu"
            style={{
              left: Math.min(rowMenu.x, window.innerWidth - 200),
              top: Math.min(rowMenu.y, window.innerHeight - 220),
            }}
          >
            {rowMenu.kind === "folder" && (
              <button type="button" role="menuitem" onClick={() => { const id = rowMenu.id; setRowMenu(null); enterFolder(id); }}>
                <I d={IC.open} size={14} />
                {t("打开", "Open")}
              </button>
            )}
            {activeCanEdit && (
              <button type="button" role="menuitem" onClick={() => { const target = { kind: rowMenu.kind, id: rowMenu.id, name }; setRowMenu(null); openMove(target.kind, target.id, target.name); }}>
                <I d={IC.move} size={14} />
                {t("移动到…", "Move to…")}
              </button>
            )}
            {rowMenu.kind === "folder" && activeCanEdit && folder && (
              <button type="button" role="menuitem" onClick={() => { setRowMenu(null); setRenameFolderName(folder.name); setRenamingFolder(folder); }}>
                <I d={IC.edit} size={14} />
                {t("重命名", "Rename")}
              </button>
            )}
            {rowMenu.kind === "file" && file && (
              <button type="button" role="menuitem" onClick={() => { setRowMenu(null); setFileDeleteTarget({ id: file.id, name: file.name }); }}>
                <I d={IC.trash} size={14} />
                {t("删除", "Delete")}
              </button>
            )}
            {rowMenu.kind === "folder" && activeCanEdit && folder && (
              <>
                <div className="mk-ctx-sep" />
                <button type="button" role="menuitem" className="mk-menu-danger" onClick={() => { setRowMenu(null); setFolderDeleteMode("out"); setFolderDeleteTarget(folder); }}>
                  <I d={IC.trash} size={14} />
                  {t("删除", "Delete")}
                </button>
              </>
            )}
          </div>
        );
      })()}
      {/* ---------- 移动到目录 ---------- */}
      {moveTarget && (<div className="mk-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setMoveTarget(null); }}><div className="mk-action-modal" role="dialog" aria-modal="true" aria-labelledby="mk-move-title"><button className="mk-modal-close" aria-label={t("关闭", "Close")} onClick={() => setMoveTarget(null)}><I d={IC.close} size={14} /></button><h2 id="mk-move-title">{t("移动到…", "Move to…")}</h2><p>{t(`将“${moveTarget.name}”移动到：`, `Move “${moveTarget.name}” to:`)}</p><div className="mk-tree"><div className={`mk-tree-item${moveDest === "" ? " mk-tree-on" : ""}`} role="button" tabIndex={0} onClick={() => setMoveDest("")} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setMoveDest(""); } }}><I d={IC.folder} size={14} />{t("文件（根目录）", "Files (root)")}</div>{moveOptions.map(({ folder, depth }) =><div key={folder.id} className={`mk-tree-item${moveDest === folder.id ? " mk-tree-on" : ""}`} style={{ paddingLeft: 10 + depth * 22 }} role="button" tabIndex={0} onClick={() => setMoveDest(folder.id)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setMoveDest(folder.id); } }}><I d={IC.folder} size={14} />{folder.name}</div>)}</div><div className="mk-modal-note"><I d={IC.book} size={13} /><span>{t("目录结构保存在 Memmy 本地，移动不会重新上传文件。", "Folders are stored in Memmy. Moving does not re-upload files.")}</span></div><div className="mk-modal-actions"><button type="button" onClick={() => setMoveTarget(null)}>{t("取消", "Cancel")}</button><button className="mk-primary" type="button" onClick={commitMove}>{t("移动", "Move")}</button></div></div></div>)}
      {/* ---------- 拖拽上传落点提示 ---------- */}
      {dragOver && activeCanEdit && (
        <div className="mk-drop-mask" aria-hidden="true">
          <div className="mk-drop-card">
            <h3>{t("松开鼠标上传", "Drop to upload")}</h3>
            <p>{t("上传到：", "Upload to: ")}{folderPathLabel(folderId)}</p>
          </div>
        </div>
      )}
      {/* ---------- 批量删除 ---------- */}
      {batchDeleteOpen && active && (
        <div className="mk-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setBatchDeleteOpen(false); }}>
          <div className="mk-action-modal" role="dialog" aria-modal="true" aria-labelledby="mk-batch-delete-title">
            <button className="mk-modal-close" aria-label={t("关闭", "Close")} onClick={() => setBatchDeleteOpen(false)}><I d={IC.close} size={14} /></button>
            <h2 id="mk-batch-delete-title">{t("批量删除", "Delete selected")}</h2>
            <p>
              {checkedFolderCount > 0 && checkedFileCount > 0
                ? t(
                    `将删除选中的 ${checkedFolderCount} 个文件夹和 ${checkedFileCount} 个文件；文件夹中的内容会一并删除，且无法恢复。`,
                    `Delete the selected ${checkedFolderCount} folder(s) and ${checkedFileCount} file(s)? Folder contents are deleted too. This cannot be undone.`,
                  )
                : checkedFolderCount > 0
                  ? t(
                      `将删除选中的 ${checkedFolderCount} 个文件夹，其中的内容会一并删除，且无法恢复。`,
                      `Delete the selected ${checkedFolderCount} folder(s)? Their contents are deleted too. This cannot be undone.`,
                    )
                  : t(
                      `将删除选中的 ${checkedFileCount} 个文件，删除后无法恢复。`,
                      `Delete the selected ${checkedFileCount} file(s)? This cannot be undone.`,
                    )}
            </p>
            <div className="mk-modal-actions">
              <button type="button" onClick={() => setBatchDeleteOpen(false)}>{t("取消", "Cancel")}</button>
              <button className="mk-danger" type="button" onClick={commitBatchDelete}>{t("确认删除", "Delete")}</button>
            </div>
          </div>
        </div>
      )}
      {/* ---------- 删除文件夹 ---------- */}
      {folderDeleteTarget && (<div className="mk-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setFolderDeleteTarget(null); }}><div className="mk-action-modal" role="dialog" aria-modal="true" aria-labelledby="mk-folder-delete-title"><button className="mk-modal-close" aria-label={t("关闭", "Close")} onClick={() => setFolderDeleteTarget(null)}><I d={IC.close} size={14} /></button><h2 id="mk-folder-delete-title">{t("删除文件夹", "Delete folder")}</h2><p>{t(`删除文件夹“${folderDeleteTarget.name}”后，其中的内容如何处理？`, `What should happen to the contents of “${folderDeleteTarget.name}”?`)}</p><label className="mk-radio"><input type="radio" name="mk-folder-delete-mode" checked={folderDeleteMode === "out"} onChange={() => setFolderDeleteMode("out")} />{t("仅删除文件夹，文件移回上级目录", "Delete the folder only; files move to the parent folder")}</label><label className="mk-radio"><input type="radio" name="mk-folder-delete-mode" checked={folderDeleteMode === "all"} onChange={() => setFolderDeleteMode("all")} />{t("连同文件一起删除", "Also delete the files")}</label><div className="mk-modal-actions"><button type="button" onClick={() => setFolderDeleteTarget(null)}>{t("取消", "Cancel")}</button><button className="mk-danger" type="button" onClick={commitDeleteFolder}>{t("确认删除", "Delete")}</button></div></div></div>)}
    </section>
  );
}
const styles = `
/* ===== 简约主题：中性灰白 + 单一青绿主色 ===== */
.memmy-knowledge{--mk-accent:#2fb393;--mk-accent-hover:#25a082;--mk-accent-tint:#e6f4f0;--mk-accent-deep:#3d8570;--mk-side:#f7f9f8;--mk-line:#e9efed;--mk-line-strong:#dfe7e4;--mk-ink:#1b2a27;--mk-sub:#5f716d;--mk-ter:#9aa8a4;--mk-warn:#dfa04a;--mk-err:#e1707e;display:flex;height:100%;min-height:0;position:relative;color:var(--mk-ink);font-family:var(--font-sans);font-size:14px;font-weight:400;width:100%;box-sizing:border-box;background:#fff}
.memmy-knowledge fieldset{border:0;padding:0;margin:0;min-width:0;display:contents}
.memmy-knowledge p{margin:6px 0;line-height:1.65}
.memmy-knowledge button{-webkit-appearance:none;appearance:none;border:1px solid var(--mk-line-strong);border-radius:8px;padding:7px 12px;background:transparent;color:inherit;cursor:pointer;white-space:nowrap;font-size:13px;font-family:inherit;font-weight:400;transform:none;transition:background .15s ease,border-color .15s ease,color .15s ease}
.memmy-knowledge button:hover{background:#f4f7f6}
.memmy-knowledge button:active{transform:none;filter:none}
.memmy-knowledge button:disabled,.memmy-knowledge fieldset:disabled{opacity:.55;cursor:default}
.memmy-knowledge input{border:1px solid var(--mk-line-strong);border-radius:8px;padding:8px 12px;background:#fff;color:inherit;min-width:0;box-sizing:border-box;font-size:13px;font-family:inherit;font-weight:400}
.memmy-knowledge input:focus-visible{outline:none;border-color:var(--mk-accent);box-shadow:0 0 0 3px rgba(47,179,147,.14)}
.memmy-knowledge :focus-visible{outline:2px solid var(--mk-accent);outline-offset:2px}
.memmy-knowledge .mk-primary{display:inline-flex;align-items:center;gap:6px;background:var(--mk-accent);color:#fff;border:0;border-radius:8px;padding:8px 16px;font-weight:400}
.memmy-knowledge .mk-primary:hover:not(:disabled),.memmy-knowledge .mk-primary:active:not(:disabled){background:var(--mk-accent-hover);transform:none}
.memmy-knowledge .mk-primary:disabled{opacity:1;background:var(--mk-accent);color:#fff}
.memmy-knowledge .mk-danger{background:#c05a55;color:#fff;border:0;border-radius:8px;padding:8px 16px}
.memmy-knowledge .mk-danger:hover{background:#a94c47}
.memmy-knowledge .mk-loading{padding:40px 0;text-align:center;color:var(--mk-ter);font-size:13px}
/* ---------- 开关 ---------- */
.memmy-knowledge .mk-switch{position:relative;width:32px;height:19px;border-radius:20px;background:#d5dfdc;border:0;padding:0;transition:background .15s ease;flex-shrink:0}
.memmy-knowledge .mk-switch:hover{background:#c8d4d0}
.memmy-knowledge .mk-switch span{position:absolute;top:2.5px;left:3px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.2);transition:transform .15s ease}
.memmy-knowledge .mk-switch-on{background:var(--mk-accent)}
.memmy-knowledge .mk-switch-on:hover{background:var(--mk-accent-hover)}
.memmy-knowledge .mk-switch-on span{transform:translateX(12px)}

/* ---------- 图标按钮 / 封面 ---------- */
.memmy-knowledge .mk-icon-btn{width:26px;height:26px;min-width:26px;min-height:26px;box-sizing:border-box;border:0;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;color:var(--mk-ter);padding:0;flex:0 0 auto;background:transparent}
.memmy-knowledge .mk-icon-btn:hover{background:rgba(27,42,39,.05);color:var(--mk-ink)}
.memmy-knowledge .mk-icon-lg{width:30px;height:30px;min-width:30px;min-height:30px;color:var(--mk-ink)}
.memmy-knowledge .mk-icon-lg svg{stroke-width:2.4}
.mk-cover{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:16px;height:16px;color:var(--mk-ter)}
.mk-cover svg{display:block;width:16px;height:16px}

.mk-limit-toast{position:fixed;z-index:10003;top:8px;left:50%;transform:translateX(-50%);display:inline-flex;align-items:center;gap:8px;width:max-content;max-width:calc(100vw - 32px);padding:9px 14px;border:1px solid color-mix(in srgb,var(--mk-line-strong) 72%,transparent);border-radius:12px;background:color-mix(in srgb,#fff 96%,var(--mk-side));box-shadow:0 8px 24px rgba(27,42,39,.1);color:var(--mk-ink);font-size:12px;font-weight:500;line-height:18px;pointer-events:none}
.mk-limit-toast::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:var(--mk-err)}
/* ---------- 二级侧边栏 ---------- */
.mk-side{width:244px;flex:0 0 auto;background:var(--mk-side);border-right:var(--codex-sidebar-divider-width,0.8px) solid var(--color-sidebar-divider,var(--mk-line));box-shadow:none;display:flex;flex-direction:column;min-height:0;padding-top:24px}
.mk-resize{position:relative;z-index:35;align-self:stretch;flex:0 0 8px;width:8px;margin-right:-4px;margin-left:-4px;cursor:col-resize;touch-action:none;background:transparent;outline:none;box-shadow:none}
.mk-resize::after{position:absolute;top:0;bottom:0;left:3px;width:2px;content:"";background:transparent;box-shadow:none;transition:background .15s ease,box-shadow .15s ease}
.mk-resize:hover::after,.mk-resize:focus-visible::after,.mk-resize-active::after{background:color-mix(in srgb,var(--color-action-sky,#3d9be9) 62%,transparent);box-shadow:0 0 0 3px color-mix(in srgb,var(--color-action-sky,#3d9be9) 12%,transparent)}
.mk-side-head{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-width:0;min-height:32px;padding:0 12px 8px 16px;box-sizing:border-box}
.mk-side-head h2{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:20px;font-weight:500;line-height:28px;margin:0}
.memmy-knowledge .mk-new-btn{position:relative;z-index:10000;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;gap:0;width:28px;height:28px;margin:0;padding:0;border:0;border-radius:8px;background:var(--mk-accent);font-size:13px;font-weight:400;line-height:18px;color:#fff;pointer-events:auto;-webkit-app-region:no-drag}
.memmy-knowledge .mk-new-btn:hover:not(:disabled){background:var(--mk-accent-hover);color:#fff}
.mk-side-search{display:flex;align-items:center;gap:6px;margin:12px 12px 8px;padding:5px 9px;background:#fff;border:1px solid var(--mk-line);border-radius:8px;color:var(--mk-ter)}
.mk-side-search input{border:0;padding:2px 0;font-size:12px;background:transparent}
.mk-side-search input:focus-visible{outline:none;box-shadow:none;border:0}
.mk-side-scroll{flex:1;overflow-y:auto;padding:0 12px 12px;min-height:0}
.mk-group{display:flex;flex-direction:column;gap:2px;margin-top:6px}
.mk-group + .mk-group{margin-top:36px}
.mk-group-title{display:flex;align-items:center;gap:6px;margin:0 0 2px;padding:4px 8px;font-size:12px;font-weight:500;line-height:20px;color:var(--mk-ter)}
.mk-group-empty{padding:8px 10px;font-size:12px;color:var(--mk-ter)}
.mk-kb{display:flex;align-items:center;gap:8px;min-height:32px;padding:5px 8px;border-radius:8px;cursor:pointer;transition:background .15s ease}
.mk-kb:hover{background:rgba(27,42,39,.04)}
.mk-kb-active{background:var(--mk-accent-tint)}
.mk-kb-active .mk-kb-name{color:var(--mk-accent-deep)}
.mk-kb-meta{flex:1;min-width:0}
.mk-kb-name{font-size:13.5px;font-weight:400;line-height:20px;letter-spacing:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mk-kb-sub{font-size:11px;color:var(--mk-ter);margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mk-recall-dot{width:5px;height:5px;border-radius:50%;background:var(--mk-accent);flex-shrink:0}
.mk-side-foot{padding:10px 16px}
.mk-quota{font-size:11.5px;color:var(--mk-ter)}
.mk-quota--exceeded{color:var(--mk-err);font-weight:700}
.mk-storage-quota{display:block;margin-top:4px}
.mk-storage-quota--exceeded{color:var(--mk-err);font-weight:700}

/* ---------- 主内容区 ---------- */
.mk-main{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow-y:auto;padding-top:var(--codex-toolbar-height,46px)}
.mk-kbheader{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-top:calc(24px - var(--codex-toolbar-height,46px));padding:0 32px;flex-wrap:wrap;position:relative;z-index:10000}
.mk-titleblock{flex:0 1 auto;min-width:0;max-width:min(560px,100%);display:flex;flex-direction:column;align-items:flex-start;text-align:left}
.mk-kbheader-readonly .mk-titleblock{flex:1 1 180px}
.mk-kbheader-actions{position:relative;z-index:10000;display:flex;align-items:center;align-self:flex-start;gap:10px;min-width:0;min-height:30px;margin-left:auto;pointer-events:auto;-webkit-app-region:no-drag}
.mk-kbheader-actions-search{flex:0 1 360px;min-width:270px}
.mk-kbheader-actions-search .mk-fsearch-full{min-width:0}
.mk-titleblock h1{font-size:20px;font-weight:500;line-height:28px;letter-spacing:0;margin:0;text-align:left}
.mk-kind{display:inline-flex;align-items:center;margin-left:8px;padding:1px 8px;border-radius:999px;background:var(--mk-accent-tint);color:var(--mk-accent-deep);font-size:11px;font-weight:400;line-height:18px;letter-spacing:0;vertical-align:2px;white-space:nowrap}
.mk-meta{display:flex;align-items:center;justify-content:flex-start;width:100%;gap:10px;margin-top:6px;font-size:12px;color:var(--mk-ter);font-weight:400;flex-wrap:wrap;row-gap:3px}
.mk-hactions{display:flex;align-items:center;gap:12px;padding-top:0;-webkit-app-region:no-drag}
.mk-toolbar .mk-hactions>.mk-menu-wrap:first-child+.mk-primary,.mk-toolbar .mk-hactions>.mk-primary+.mk-primary{margin-left:calc(12px * -0.3)}
.mk-recall-inline{display:inline-flex;align-items:center;gap:8px;flex-shrink:0;white-space:nowrap;font-size:12.5px;font-weight:400;color:var(--mk-sub)}
.mk-menu-wrap{position:relative}
.mk-menu{position:absolute;left:0;top:calc(100% + 6px);z-index:30;background:#fff;border:1px solid var(--mk-line);border-radius:12px;box-shadow:0 16px 48px rgba(27,42,39,.14);padding:6px;min-width:170px}
.memmy-knowledge .mk-menu button{display:flex;align-items:center;width:100%;border:0;border-radius:8px;padding:8px 10px;text-align:left;font-size:13px;background:transparent}
.memmy-knowledge .mk-menu button:hover{background:#f4f7f6}
.memmy-knowledge .mk-menu .mk-menu-danger{color:#c05a55}
.memmy-knowledge .mk-menu .mk-menu-danger:hover{background:#faf0ef}
.mk-addmenu{width:216px}
.memmy-knowledge .mk-am-item{gap:11px}
.mk-am-item .mk-am-icon{width:28px;height:28px;border-radius:7px;background:#f2f5f4;color:var(--mk-sub);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
.mk-am-name{display:block;font-size:13px;font-weight:400}
.mk-am-sub{display:block;font-size:10.5px;color:var(--mk-ter);margin-top:1px}
.mk-am-soon{margin-left:auto;font-size:10px;font-weight:400;color:var(--mk-ter);background:rgba(27,42,39,.06);padding:2px 7px;border-radius:999px}
.mk-am-disabled{opacity:.55;cursor:default;display:flex;align-items:center;gap:11px;padding:8px 10px;border-radius:8px}
.mk-am-divider{height:1px;background:var(--mk-line);margin:5px 10px}

/* ---------- 工具条 ---------- */
.mk-toolbar,.mk-search-bar{position:relative;z-index:20;display:flex;align-items:center;gap:10px;padding:22px 32px 14px}
.mk-toolbar .mk-hactions,.mk-search-bar .mk-hactions{flex:0 0 auto}
.mk-spacer{flex:1}
.mk-fsearch{display:flex;align-items:center;gap:7px;background:#f6f8f8;border:1px solid transparent;border-radius:8px;padding:5px 11px;width:180px;color:var(--mk-ter)}
.memmy-knowledge button.mk-fsearch{justify-content:flex-start;font-weight:400;text-align:left}
.memmy-knowledge button.mk-fsearch span{color:var(--mk-ter);font-weight:400}
.mk-fsearch:focus-within,.memmy-knowledge button.mk-fsearch:hover{background:#fff;border-color:var(--mk-accent)}
.mk-fsearch-full{flex:1;width:auto;border-radius:999px;background:#fff;border-color:var(--mk-accent);padding:7px 14px}
.mk-fsearch input{border:0;background:transparent;padding:1px 0;font-size:12.5px;width:100%;color:var(--mk-ink)}
.mk-fsearch input::placeholder{color:var(--mk-ter)}
.mk-fsearch input:focus-visible{outline:none;box-shadow:none;border:0}
.memmy-knowledge .mk-search-clear{border:0;background:transparent;padding:0 2px;font-size:13px;font-weight:400;color:var(--mk-sub);flex-shrink:0}
.memmy-knowledge .mk-search-clear:hover{background:transparent;color:var(--mk-ink)}
.memmy-knowledge .mk-tool-btn{display:inline-flex;align-items:center;gap:5px;border:0;padding:6px 9px;font-size:12px;font-weight:400;color:var(--mk-sub);background:transparent}
.memmy-knowledge .mk-tool-btn:hover{color:var(--mk-ink);background:rgba(27,42,39,.05)}
.memmy-knowledge .mk-tool-on{color:var(--mk-accent-deep);background:var(--mk-accent-tint)}
.mk-toasts{position:sticky;bottom:24px;flex:0 0 0;height:0;min-height:0;margin-top:auto;z-index:50;pointer-events:none;display:flex;flex-direction:column-reverse;align-items:center;justify-content:flex-start;gap:8px;padding:0 32px}
.mk-toast{display:flex;align-items:flex-start;gap:8px;box-sizing:border-box;width:max-content;max-width:min(720px,100%);padding:9px 8px 9px 14px;border:1px solid var(--mk-line);border-radius:10px;background:#fff;box-shadow:0 8px 24px rgba(27,42,39,.12);color:var(--mk-accent-deep);font-size:12.5px;line-height:1.65;pointer-events:auto;animation:mk-toast-in .18s ease both}
.mk-toast-error{border-color:#ecc3c1;background:#fdf6f5;color:#b74b46}
.mk-storage-alert{align-items:center;flex-shrink:0;width:auto;max-width:none;min-height:44px;margin:0 32px;padding:8px 12px 8px 14px;border-color:#e2ced0;background:#fdf7f7;color:#cd7c83;box-shadow:0 8px 20px rgba(27,42,39,.06)}
.mk-storage-alert .mk-toast-text{padding-top:0;overflow-wrap:anywhere}
.mk-storage-alert .mk-icon-btn{flex-shrink:0}
@media(max-width:850px){.mk-storage-alert{margin-left:20px;margin-right:20px}}
.mk-toast-text{flex:1;min-width:0;padding-top:2px}
.mk-toast-text p{margin:0}
.mk-toast-text p+p{margin-top:2px}
.mk-toast-line{white-space:nowrap}
.mk-toast-ellipsis{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.memmy-knowledge .mk-toast .mk-tool-btn{flex-shrink:0;padding:3px 8px}
@keyframes mk-toast-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.mk-toast{animation:none}}

/* ---------- 文件区 ---------- */
.mk-body{flex:1;padding:22px 32px 28px;min-height:0}
.mk-body-drag .mk-flist,.mk-body-drag .mk-empty-state{outline:1.5px dashed var(--mk-accent);outline-offset:8px;border-radius:12px}
.mk-drop-mask{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:rgba(230,244,240,.72);pointer-events:none}
.mk-drop-card{background:#fff;border:1.5px dashed var(--mk-accent);border-radius:16px;padding:26px 40px;text-align:center;box-shadow:0 16px 48px rgba(27,42,39,.14)}
.mk-drop-card h3{margin:0 0 6px;font-size:15px;font-weight:500;color:var(--mk-accent-deep)}
.mk-drop-card p{margin:0;font-size:12.5px;color:var(--mk-sub)}
.mk-ftable{--mk-lead:0px}
.mk-ftable.mk-selecting{--mk-lead:28px}
.mk-flist{list-style:none;padding:0;margin:0}
.mk-fhead,.mk-frow{display:grid;grid-template-columns:var(--mk-lead) minmax(0,1fr) 100px 180px 32px;align-items:center;column-gap:0;transition:grid-template-columns .2s ease,background .15s ease}
.mk-fhead>.mk-fstatus,.mk-fhead>.mk-ftime,.mk-frow>.mk-fstatus,.mk-frow>.mk-ftime{padding-left:12px;box-sizing:border-box}
.mk-fhead{padding:0 8px 8px;border-bottom:1px solid var(--mk-line);font-size:12px;font-weight:400;color:var(--mk-ter);height:37px;box-sizing:border-box}
.mk-fhead-name{display:flex;align-items:center;min-width:0;height:28px}
.mk-fhead-label{display:inline-flex;align-items:center;gap:4px;height:28px;line-height:20px;white-space:nowrap}
.mk-fhead-label>span{line-height:20px;font-variant-numeric:tabular-nums}
.memmy-knowledge .mk-head-delete{justify-self:center;color:#c05a55}
.memmy-knowledge .mk-head-delete:disabled{color:var(--mk-line-strong);background:transparent;cursor:default}
.memmy-knowledge .mk-head-delete:hover:not(:disabled){background:#faf0ef;color:#c05a55}
.mk-flead{min-width:0;height:20px;padding-left:2px;box-sizing:border-box;overflow:hidden;display:flex;align-items:center}
.memmy-knowledge .mk-flead .mk-check:focus-visible{outline-offset:0}
.mk-flead .mk-check{animation:mk-fade-in .2s ease}
@keyframes mk-fade-in{from{opacity:0}}
@media (prefers-reduced-motion:reduce){.mk-fhead,.mk-frow{transition:none}.mk-flead .mk-check{animation:none}}.memmy-knowledge .mk-check{-webkit-appearance:none;appearance:none;width:16px;height:16px;border:1.5px solid #c5d1cd;border-radius:4px;background:#fff center / 10px 10px no-repeat;flex-shrink:0;cursor:pointer;margin:0;padding:0}
.memmy-knowledge .mk-check:checked{background-color:var(--mk-accent);border-color:var(--mk-accent);background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M2.2 6.2 4.8 8.8 9.8 3.2' fill='none' stroke='%23fff' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")}
.memmy-knowledge .mk-check:focus-visible{outline:2px solid var(--mk-accent);outline-offset:2px}
.memmy-knowledge .mk-check:indeterminate{background-color:var(--mk-accent);border-color:var(--mk-accent);background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M2.5 6h7' fill='none' stroke='%23fff' stroke-width='1.8' stroke-linecap='round'/%3E%3C/svg%3E")}
.mk-frow{border:0;border-bottom:1px solid var(--mk-line);border-radius:0;padding:13px 8px;margin:0}
.mk-frow:hover{background:rgba(27,42,39,.035)}
.mk-frow-on{background:var(--mk-accent-tint)}
.mk-frow-on:hover{background:var(--mk-accent-tint)}
.mk-fic{width:22px;height:22px;border-radius:6px;background:#f2f5f4;color:#7d8d88;display:inline-flex;align-items:center;justify-content:center;font-size:8px;font-weight:400;letter-spacing:.02em;flex-shrink:0}
.mk-ftime{justify-self:start;text-align:left;font-size:13px;font-weight:400;color:var(--mk-ter);white-space:nowrap}
.mk-fdel-slot{width:26px;height:26px;justify-self:center}
.memmy-knowledge .mk-fdel{justify-self:center}
.mk-selecting .mk-frow{cursor:pointer}
.mk-fmeta{width:100%;max-width:100%;min-width:0;justify-self:stretch;text-align:left}
.mk-fname-wrap{position:relative;width:100%;max-width:100%;min-width:0;padding-right:8px;box-sizing:border-box}
.mk-fname{display:block;width:100%;max-width:100%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px;font-weight:400}
.mk-fname-tooltip{position:absolute;left:0;top:calc(100% + 8px);z-index:80;width:max-content;max-width:min(420px,calc(100vw - 64px));padding:7px 10px;border-radius:8px;background:var(--mk-ink);box-shadow:0 8px 24px rgba(27,42,39,.18);color:#fff;font-size:12px;font-weight:400;line-height:1.55;white-space:normal;overflow-wrap:anywhere;pointer-events:none;opacity:0;visibility:hidden;transform:translateY(-2px);transition:opacity .12s ease,transform .12s ease,visibility 0s linear .12s}
.mk-fname-wrap:hover{z-index:81}
.mk-fname-wrap:hover .mk-fname-tooltip{opacity:1;visibility:visible;transform:translateY(0);transition-delay:.28s}
.memmy-knowledge .mk-fname .mk-hit{font:inherit;color:var(--mk-accent-deep);background:var(--mk-accent-tint);border-radius:3px;padding:0 1px;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.mk-fsub{font-size:11.5px;color:var(--mk-ter);font-weight:400;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mk-fstatus{display:inline-flex;align-items:center;justify-content:flex-start;justify-self:start;text-align:left;gap:6px;font-size:13px;font-weight:400;color:var(--mk-ter);flex-shrink:0}
.mk-fhead .mk-fstatus,.mk-fhead .mk-ftime{font-weight:400;color:var(--mk-ter)}
.mk-sdot{width:6px;height:6px;border-radius:50%;background:var(--mk-line-strong)}
.mk-dot-ok .mk-sdot{background:var(--mk-accent)}
.mk-dot-busy .mk-sdot{background:var(--mk-warn);animation:mk-pulse 1.2s infinite}
.mk-dot-fail{color:var(--mk-err)}
.mk-dot-fail .mk-sdot{background:var(--mk-err)}
@keyframes mk-pulse{50%{opacity:.35}}
.memmy-knowledge .mk-fdel{opacity:0;transition:opacity .15s ease}
.mk-frow:hover .mk-fdel{opacity:1}
.memmy-knowledge .mk-fdel:hover{background:#faf0ef;color:#c05a55}
.mk-pagination{display:flex;align-items:center;justify-content:flex-end;gap:4px;margin-top:14px;font-size:12px;color:var(--mk-ter);flex-wrap:wrap}
.mk-pagination>span:first-child{margin-right:auto}
.memmy-knowledge .mk-pagination button{min-width:28px;padding:5px 8px;border:0;background:transparent}
.memmy-knowledge .mk-pagination button:hover:not(:disabled){background:#f4f7f6}
.memmy-knowledge .mk-pagination .mk-page-on{background:var(--mk-accent-tint);color:var(--mk-accent-deep);font-weight:400}
.mk-page-gap{padding:0 4px}

/* ---------- 空状态 ---------- */
.mk-empty-state{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:60px 32px;text-align:center}
.mk-blank{padding:0}
.mk-illust{width:112px;height:112px;border-radius:26px;background:var(--mk-accent-tint);color:var(--mk-accent-deep);display:flex;align-items:center;justify-content:center;margin-bottom:22px;position:relative}
.mk-illust::after{content:"";position:absolute;inset:-11px;border-radius:34px;border:1.5px dashed rgba(47,179,147,.35)}
.mk-illust-warn{background:#fff3e8;color:#c47a3d}
.mk-illust-warn::after{border-color:rgba(245,158,107,.4)}
.mk-illust-badge{position:absolute;right:-6px;bottom:-6px;width:28px;height:28px;border-radius:9px;background:#fff;color:var(--mk-accent-deep);border:1px solid var(--mk-line);display:grid;place-items:center;z-index:1}
.mk-empty-state h3{font-size:16px;font-weight:500;margin:0 0 8px}
.mk-empty-state h3 + button{margin-top:12px}
.mk-empty-state p{font-size:13px;color:var(--mk-ter);margin:0 0 20px}
.memmy-knowledge .mk-retry{display:inline-flex;align-items:center;gap:6px;background:#fff;color:#c47a3d;border:1px solid #f0d2b4;border-radius:8px;padding:8px 16px;font-weight:400}
.mk-empty-cta{margin-bottom:4px}
.mk-fmts{display:flex;gap:8px;margin-top:18px}
.mk-fmts span{font-size:11px;font-weight:400;color:var(--mk-sub);background:#f4f7f6;padding:4px 11px;border-radius:999px}
.mk-empty-limit{font-size:11.5px;color:var(--mk-ter);margin-top:14px!important}

/* ---------- 共享弹窗 ---------- */
.mk-share-modal{width:440px}
.mk-share-modal .mk-share-hint{font-size:12.5px;color:var(--mk-sub);line-height:1.7;margin:0 0 14px!important;white-space:normal;overflow-wrap:anywhere}
.mk-share-modal .mk-share-form{display:flex;flex-direction:row;align-items:center;justify-content:flex-start;gap:8px;width:100%;max-width:100%;min-width:0}
.mk-share-modal .mk-share-form input{flex:1 1 auto;width:auto;min-width:0}
.mk-share-modal .mk-share-form .mk-primary{flex:0 0 auto;width:auto;padding:8px 16px}
.mk-members{list-style:none;padding:0;margin:14px 0 0;max-height:260px;overflow-y:auto}
.mk-members li{display:flex;align-items:center;gap:12px;padding:10px 4px;border-radius:8px}
.mk-members li:hover{background:#f7faf9}
.mk-members li+li{border-top:1px solid var(--mk-line)}
.mk-member-avatar{width:30px;height:30px;border-radius:50%;background:linear-gradient(135deg,#37b795,#1f8f74);color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:400;flex-shrink:0}
.mk-member-meta{min-width:0;flex:1}
.mk-member-meta strong,.mk-member-meta small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mk-member-meta strong{font-size:13px;font-weight:400}
.mk-member-meta small{font-size:11px;color:var(--mk-ter);margin-top:2px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.memmy-knowledge .mk-member-revoke{border:0;background:transparent;font-size:12px;color:var(--mk-ter);padding:5px 8px;border-radius:7px}
.memmy-knowledge .mk-member-revoke:hover{color:#c05a55;background:#faf0ef}
.mk-share-modal .mk-share-error{font-size:12px;color:#c05a55;margin:8px 0 0}
.mk-share-empty{font-size:12px;color:var(--mk-ter);margin:14px 0 0!important}
@media(max-width:560px){.mk-share-modal .mk-share-form{flex-wrap:nowrap;width:100%}.mk-share-modal .mk-share-form input{flex:1 1 auto;width:auto;min-width:0}.mk-share-modal .mk-share-form .mk-primary{width:auto}}

/* ---------- 弹窗 ---------- */
.mk-modal-backdrop{position:fixed;inset:0;top:var(--mk-modal-top,0px);background:rgba(27,42,39,.26);z-index:10050;display:grid;place-items:center}
.mk-action-modal{position:relative;box-sizing:border-box;width:400px;max-width:calc(100vw - 48px);min-width:0;overflow:hidden;background:#fff;border-radius:16px;padding:24px 26px 20px;box-shadow:0 16px 48px rgba(27,42,39,.18)}
.mk-action-modal h2{font-size:15.5px;font-weight:500;margin:0 0 16px;min-width:0;max-width:100%;overflow-wrap:anywhere}
.mk-action-modal>p{font-size:12.5px;color:var(--mk-sub);margin:0 0 18px;line-height:1.65;min-width:0;max-width:100%;overflow-wrap:anywhere;white-space:normal}
.mk-action-modal form{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;min-width:0;max-width:100%}
.mk-action-modal label{display:grid;grid-template-columns:minmax(0,1fr);gap:7px;min-width:0;max-width:100%;font-size:12.5px;font-weight:400;overflow-wrap:anywhere}
.mk-name-field{position:relative;display:block;width:100%;max-width:100%;min-width:0}
.mk-name-field input{display:block;width:100%;max-width:100%;min-width:0;box-sizing:border-box;padding-right:52px}
.mk-action-modal .mk-modal-actions{max-width:100%;min-width:0;flex-wrap:wrap}
.mk-action-modal .mk-modal-actions button{white-space:normal}
.mk-action-modal .mk-radio{display:grid!important;grid-template-columns:auto minmax(0,1fr);min-width:0;max-width:100%;white-space:normal;overflow-wrap:anywhere}
.mk-action-modal .mk-modal-note{display:grid;grid-template-columns:auto minmax(0,1fr);min-width:0;max-width:100%;overflow-wrap:anywhere}
.mk-action-modal .mk-tree-item{min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mk-name-count{position:absolute;right:12px;top:50%;transform:translateY(-50%);font-size:12px;font-weight:400;color:var(--mk-ter);pointer-events:none}
.memmy-knowledge .mk-modal-close{position:absolute;right:14px;top:14px;border:0;padding:4px;color:var(--mk-ter);background:transparent;border-radius:7px;display:inline-flex}
.memmy-knowledge .mk-modal-close:hover{background:#f4f7f6;color:var(--mk-ink)}
.mk-modal-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:18px}
/* ---------- 目录导航 ---------- */
.mk-nav{display:flex;align-items:center;gap:8px;padding:18px 32px 0}
.mk-nav-arrow{border:0;background:transparent;padding:2px 7px;font-size:17px;font-weight:400;line-height:1;color:var(--mk-ink);border-radius:6px}
.mk-nav-arrow:hover:not(:disabled){background:rgba(27,42,39,.06)}
.mk-nav-arrow:disabled{color:var(--mk-ter);cursor:default}
.mk-crumb{display:flex;align-items:center;gap:2px;font-size:13px;font-weight:400;min-width:0;flex-wrap:wrap}
.mk-crumb a{color:var(--mk-accent-deep);cursor:pointer;border-radius:6px;padding:3px 6px}
.mk-crumb a:hover{background:var(--mk-accent-tint)}
.mk-crumb-item{display:inline-flex;align-items:center;gap:2px;min-width:0}
.mk-crumb-sep{color:var(--mk-ter);font-weight:400}
.mk-crumb-cur{color:var(--mk-ink);padding:3px 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* ---------- 目录行 / 行内编辑 ---------- */
.mk-frow-folder{cursor:pointer}
.mk-row-create,.mk-frow:has(.mk-create-input){display:flex;grid-template-columns:none;gap:8px;border-bottom:1px dashed var(--mk-accent);background:var(--mk-accent-tint)}
.mk-create-input{flex:1;min-width:0;padding:7px 11px;font-size:13px}

/* ---------- 行右键菜单 ---------- */
.mk-rowmenu{position:fixed;z-index:200;background:#fff;border:1px solid var(--mk-line);border-radius:12px;box-shadow:0 16px 48px rgba(27,42,39,.16);padding:6px;min-width:180px}
.mk-rowmenu button{display:flex;align-items:center;gap:9px;width:100%;border:0;border-radius:8px;padding:8px 10px;text-align:left;font-size:13px;background:transparent}
.mk-rowmenu button:hover{background:#f4f7f6}
.mk-rowmenu button svg{color:var(--mk-ter);flex-shrink:0}
.mk-rowmenu .mk-menu-danger{color:#c05a55}
.mk-rowmenu .mk-menu-danger svg{color:#c05a55}
.mk-ctx-sep{height:1px;background:var(--mk-line);margin:5px 8px}

/* ---------- 移动到弹窗 ---------- */
.mk-tree{max-height:260px;overflow-y:auto;border:1px solid var(--mk-line);border-radius:10px;padding:6px;margin:4px 0 12px}
.mk-tree-item{display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:8px;cursor:pointer;font-size:13px;font-weight:400;color:var(--mk-sub)}
.mk-tree-item:hover{background:#f4f7f6}
.mk-tree-item.mk-tree-on{background:var(--mk-accent-tint);color:var(--mk-accent-deep)}
.mk-tree-item svg{flex-shrink:0}
.mk-modal-note{display:flex;align-items:flex-start;gap:8px;font-size:12px;color:var(--mk-ter);background:#f7faf9;border-radius:10px;padding:10px 12px;line-height:1.6;margin-top:4px}
.mk-modal-note svg{flex-shrink:0;margin-top:2px}
.mk-radio{display:flex!important;align-items:flex-start;gap:8px;font-size:13px;font-weight:400;padding:6px 0;cursor:pointer;line-height:1.5}
.mk-radio input{margin-top:2px;accent-color:var(--mk-accent)}
@media(max-width:850px){.mk-kbheader,.mk-toolbar,.mk-search-bar,.mk-body,.mk-nav{padding-left:20px;padding-right:20px}}
`;
