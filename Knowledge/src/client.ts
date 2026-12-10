import { isAbortLike, knowledgeLog } from "./log.js";
import {
  KnowledgeError,
  UPLOAD_TIMEOUT_MS,
  record,
  text,
  type KnowledgeEvidence,
  type KnowledgeSettings,
} from "./types.js";

export interface KnowledgeSession {
  accountId: string;
  credential: string;
}
export interface ManagedKnowledgeOptions {
  baseUrl: string;
  getSession: () => KnowledgeSession | null;
  fetcher?: typeof fetch;
}
export interface KnowledgeRecallResult {
  enabled: boolean;
  evidence: KnowledgeEvidence[];
}
export interface KnowledgeRecallClient {
  /**
   * `workspace` 是会话的工作目录：本地后端据此找出会话所属的协作项目，把项目关联的知识库一并检索。
   * 非项目目录或未关联知识库时，与只传 query 完全一样。
   */
  recall(
    query: string,
    workspace?: string | null,
    signal?: AbortSignal,
  ): Promise<KnowledgeRecallResult>;
}
export const unavailableSettings = (
  authenticated = false,
): KnowledgeSettings => ({
  authenticated,
  serviceAvailable: false,
  enabled: false,
  bases: [],
  maxBases: 10,
});

/** Sends only a user's Memmy login credential to the developer-configured backend. */
export class ManagedKnowledgeClient {
  constructor(private readonly options: ManagedKnowledgeOptions) {}
  async request(
    path: string,
    method = "GET",
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const session = this.options.getSession();
    if (!session) throw new KnowledgeError("请先登录 Memmy 后使用知识库", 401);
    const base = new URL(this.options.baseUrl);
    if (
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      (base.protocol !== "https:" &&
        !(
          base.protocol === "http:" &&
          ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
        ))
    )
      throw new KnowledgeError("知识库服务配置无效", 503);
    const timeoutMs =
      path === "/recall"
        ? 15_000
        : method === "POST" && path.endsWith("/files")
          ? UPLOAD_TIMEOUT_MS
          : 20_000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const encoded = encodeKnowledgeBody(body);
    const bodyBytes = encoded.bodyBytes;
    const started = Date.now();
    let response: Response;
    try {
      response = await (this.options.fetcher ?? fetch)(
        `${base.href.replace(/\/+$/, "")}/api/knowledge${path}`,
        {
          method,
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: {
            Authorization: `Bearer ${session.credential}`,
            ...encoded.headers,
          },
          body: encoded.payload,
        },
      );
    } catch (error) {
      const ms = Date.now() - started;
      if (signal?.aborted) throw error;
      const timedOut = isAbortLike(error);
      knowledgeLog({
        hop: "cloud",
        action: "request",
        kind: timedOut ? "timeout" : "network",
        method,
        path,
        bodyBytes,
        ms,
      });
      throw new KnowledgeError(
        timedOut ? "知识库服务请求超时" : "知识库服务连接失败或请求超时",
        503,
      );
    }
    const ms = Date.now() - started;
    const current = this.options.getSession();
    if (
      !current ||
      current.accountId !== session.accountId ||
      current.credential !== session.credential
    )
      throw new KnowledgeError("登录状态已改变，请重试", 401);
    if (!response.ok) {
      let serverMessage = "";
      let serverCode: string | number | undefined;
      try {
        const errorPayload = record(await response.clone().json());
        serverMessage = text(errorPayload.message) || text(errorPayload.error);
        serverCode =
          typeof errorPayload.code === "number" ||
          typeof errorPayload.code === "string"
            ? errorPayload.code
            : undefined;
      } catch {
        // Keep the stable fallback below when the server response is not JSON.
      }
      const fallback =
        response.status === 404
          ? "知识库不存在或服务尚未就绪"
          : "知识库操作未完成，请稍后重试";
      knowledgeLog({
        hop: "cloud",
        action: "request",
        kind: "http",
        method,
        path,
        status: response.status,
        code: serverCode,
        message: serverMessage || fallback,
        bodyBytes,
        ms,
      });
      throw new KnowledgeError(
        response.status === 401
          ? "请重新登录 Memmy"
          : `[HTTP ${response.status}] ${serverMessage || fallback}`,
        response.status,
        typeof serverCode === "string" ? serverCode : undefined,
      );
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = record(await response.json());
    } catch {
      knowledgeLog({
        hop: "cloud",
        action: "request",
        kind: "invalid-json",
        method,
        path,
        status: response.status,
        bodyBytes,
        ms,
      });
      throw new KnowledgeError("知识库服务返回格式无效", 502);
    }
    if (parsed.code !== 0 || !("data" in parsed)) {
      knowledgeLog({
        hop: "cloud",
        action: "request",
        kind: "business",
        method,
        path,
        status: response.status,
        code:
          typeof parsed.code === "number" || typeof parsed.code === "string"
            ? parsed.code
            : undefined,
        bodyBytes,
        ms,
      });
      throw new KnowledgeError(
        `知识库操作未完成，请稍后重试（code=${String(parsed.code ?? "missing")}）`,
        502,
      );
    }
    if (method === "POST" && path.endsWith("/files"))
      knowledgeLog(
        {
          hop: "cloud",
          action: "request",
          kind: "ok",
          method,
          path,
          status: response.status,
          bodyBytes,
          ms,
        },
        "info",
      );
    if (!this.sameSession(session))
      throw new KnowledgeError("登录状态已改变，请重试", 401);
    return parsed.data;
  }
  private sameSession(session: KnowledgeSession | null): boolean {
    const current = this.options.getSession();
    return Boolean(
      session &&
      current &&
      current.accountId === session.accountId &&
      current.credential === session.credential,
    );
  }
  async settings(signal?: AbortSignal): Promise<KnowledgeSettings> {
    if (!this.options.getSession()) return unavailableSettings();
    try {
      return parseSettings(
        await this.request("/settings", "GET", undefined, signal),
      );
    } catch (error) {
      if (error instanceof KnowledgeError && error.statusCode === 401)
        return unavailableSettings();
      return unavailableSettings(true);
    }
  }
  /**
   * 云端检索。`projectId` 是协作项目：云端校验成员身份后，把该项目关联的知识库并入本次检索范围。
   * 不传时只查本人的知识库设置。
   */
  async recall(
    query: string,
    projectId?: string | null,
    signal?: AbortSignal,
  ): Promise<KnowledgeRecallResult> {
    const session = this.options.getSession();
    const budget = AbortSignal.timeout(22_000);
    signal = signal ? AbortSignal.any([signal, budget]) : budget;
    const settings = await this.settings(signal);
    if (!this.sameSession(session) || signal.aborted)
      return { enabled: false, evidence: [] };
    // 个人总开关与项目关联是两件事：开关关着但这一轮属于某个项目时，仍要问一次云端，
    // 由它按项目关联的库决定有没有可检索的内容。服务不可用才直接返回。
    if (!settings.serviceAvailable || (!settings.enabled && !projectId))
      return { enabled: false, evidence: [] };
    const result = record(
      await this.request(
        "/recall",
        "POST",
        projectId ? { query, projectId } : { query },
        signal,
      ),
    );
    const current = await this.settings(signal);
    if (
      !this.sameSession(session) ||
      signal.aborted ||
      (!current.enabled && !projectId) ||
      JSON.stringify(current.bases) !== JSON.stringify(settings.bases)
    )
      return { enabled: false, evidence: [] };
    return {
      enabled: result.enabled === true,
      evidence: parseEvidence(result.evidence),
    };
  }
}
export function parseSettings(input: unknown): KnowledgeSettings {
  const data = record(input);
  if (
    typeof data.enabled !== "boolean" ||
    typeof data.serviceAvailable !== "boolean" ||
    typeof data.maxBases !== "number" ||
    !Array.isArray(data.bases)
  )
    throw new KnowledgeError("知识库服务返回格式无效", 502);
  const limits = record(data.limits), usage = record(data.usage);
  const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  return {
    ...(data.currentPlanCode === "FREE" || data.currentPlanCode === "PRO" ? { currentPlanCode: data.currentPlanCode } : {}),
    ...(nonnegative(limits.baseLimit) && nonnegative(limits.storageBytes) && nonnegative(limits.membersPerBase)
      ? { limits: { baseLimit: limits.baseLimit, storageBytes: limits.storageBytes, membersPerBase: limits.membersPerBase } } : {}),
    ...(nonnegative(usage.baseCount) && nonnegative(usage.storageBytes) && nonnegative(usage.reservedUploadBytes) && typeof usage.reconciled === "boolean"
      ? { usage: { baseCount: usage.baseCount, storageBytes: usage.storageBytes, reservedUploadBytes: usage.reservedUploadBytes, reconciled: usage.reconciled } } : {}),
    ...(nonnegative(data.accountVersion) ? { accountVersion: data.accountVersion } : {}),
    authenticated: data.authenticated === true,
    enabled: data.enabled,
    serviceAvailable: data.serviceAvailable,
    maxBases: Math.max(0, Math.floor(data.maxBases)),
    bases: data.bases.map((value) => {
      const base = record(value);
      return {
        id: text(base.id),
        name: text(base.name),
        selected: base.selected === true,
        ...(typeof base.shared === "boolean" ? { shared: base.shared } : {}),
        ...(typeof base.sharedByMe === "boolean" ? { sharedByMe: base.sharedByMe } : {}),
        ...(typeof base.ownerName === "string" && base.ownerName ? { ownerName: base.ownerName } : {}),
        ...(typeof base.memberCount === "number" && Number.isFinite(base.memberCount) ? { memberCount: Math.max(0, Math.floor(base.memberCount)) } : {}),
        ...(base.viaProject === true ? { viaProject: true } : {}),
      };
    }),
  };
}
export function parseEvidence(input: unknown): KnowledgeEvidence[] {
  if (!Array.isArray(input))
    throw new KnowledgeError("知识库检索结果格式无效", 502);
  return input
    .slice(0, 8)
    .map((value) => {
      const item = record(value);
      return {
        id: text(item.id).slice(0, 200),
        title: text(item.title).slice(0, 250),
        content: text(item.content).slice(0, 3000),
      };
    })
    .filter((item) => item.content.trim());
}

export type KnowledgeMultipartForward = {
  raw: Uint8Array;
  contentType: string;
};

function isMultipartForward(body: unknown): body is KnowledgeMultipartForward {
  return (
    !!body &&
    typeof body === "object" &&
    "raw" in body &&
    "contentType" in body &&
    (body as KnowledgeMultipartForward).raw instanceof Uint8Array &&
    typeof (body as KnowledgeMultipartForward).contentType === "string" &&
    (body as KnowledgeMultipartForward).contentType
      .toLowerCase()
      .startsWith("multipart/form-data")
  );
}

function encodeKnowledgeBody(body: unknown): {
  payload?: BodyInit;
  headers: Record<string, string>;
  bodyBytes: number;
} {
  if (body === undefined) return { headers: {}, bodyBytes: 0 };
  if (isMultipartForward(body))
    return {
      payload: body.raw as BodyInit,
      headers: { "Content-Type": body.contentType },
      bodyBytes: body.raw.byteLength,
    };
  if (typeof FormData !== "undefined" && body instanceof FormData) {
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
