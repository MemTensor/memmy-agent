/** Http cloud client module. */
import {
  AccountInvitationViewSchema,
  CreditAccountStateSchema,
  DesktopLegalAgreementsSchema,
  DesktopLegalPageSchema,
  DesktopPromotionsSchema,
  ASR_PROVIDER,
  AuthorizeIntegrationResponseSchema,
  resolveCloudServiceBaseUrl,
  IntegrationCapabilitiesResponseSchema,
  IntegrationConnectionsResponseSchema,
  LegalAgreementUrlsSchema,
  IntegrationToolResultSchema,
  InvitationResultSchema,
  LotteryRewardSchema,
  TaskTokenGiftNoticeSchema,
  LotteryStatusSchema,
  OkResponseSchema,
  PromotionFlagsSchema,
  QWEN_ASR_MODEL_ID,
  TokenQuotaApplyResultSchema,
  TokenQuotaEligibilitySchema,
  TokenUsageDtoSchema,
  type AsrTranscriptSegment,
  type AuthorizeIntegrationResponse,
  type AccountInvitationView,
  type IntegrationCapabilitiesResponse,
  type IntegrationConnection,
  type IntegrationConnectionsResponse,
  type LegalAgreementUrls,
  type LotteryReward,
  type LotteryStatus,
  type IntegrationToolResult,
  type OkResponse,
  type PromotionFlags,
  type SocialLoginProvider,
  type TokenSceneUsageDto
} from "@memmy/local-api-contracts";
import type {
  CloudAuthorizeIntegrationInput,
  CloudAsrTranscriptionInput,
  CloudAsrTranscriptionResult,
  CheckReleaseInput,
  CloudAccountProfile,
  CloudClient,
  CloudDeleteIntegrationConnectionInput,
  CloudExecuteIntegrationToolInput,
  CloudHealth,
  CloudIntegrationSessionInput,
  CloudLoginInput,
  CloudLoginResult,
  CloudSocialLoginCredentials,
  CloudSocialLoginStatus,
  CloudStartSocialLoginInput,
  CloudStartSocialLoginResult,
  CloudLogoutInput,
  GetAccountInfoInput,
  GetLotteryRewardInput,
  EnsureInvitationCodeInput,
  GetTokenQuotaEligibilityInput,
  GetTokenUsageInput,
  GrantTokensInput,
  AckLotteryRewardInput,
  AckTaskTokenGiftInput,
  TaskTokenGiftInput,
  ReleaseCheckResult,
  RequestTokenQuotaInput,
  TokenQuotaApplyResult,
  TokenQuotaEligibility,
  SendEmailCodeInput,
  SendPhoneCodeInput,
  SendTelemetryInput,
  TokenUsageSnapshot,
  UpdateAccountGuideInput,
  UpdateCloudAccountProfileInput
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 5_000;
// The gateway allows 12s for the upstream Add alone. Interactive reads stay short.
const PROJECT_MEMORY_ADD_TIMEOUT_MS = 20_000;
// Topic pages return every topic with its entries and can take over five seconds upstream.
const PROJECT_MEMORY_TOPIC_TIMEOUT_MS = 15_000;
// Code delivery can include an upstream SMS/email provider round trip.
const CLOUD_VERIFICATION_TIMEOUT_MS = 10_000;
const CLOUD_SOCIAL_LOGIN_TIMEOUT_MS = 20_000;
const CLOUD_COMPOSIO_ROUTER_TIMEOUT_MS = 60_000;
/** Cloud polls the asynchronous ASR job for both plain and speaker-separated recordings. */
const CLOUD_ASR_TIMEOUT_MS = 600_000;
const CLOUD_CREDITS_EXPORT_TIMEOUT_MS = 120_000;
const CLOUD_COMPOSIO_UNAVAILABLE_MESSAGE = "工具连接服务暂时不可用";
const CLOUD_COMPOSIO_SERVICE_UNAVAILABLE_CODE = 60020;
const CLOUD_COMPOSIO_TOOLKIT_UNSUPPORTED_CODE = 60021;
const CLOUD_EMAIL_VERIFICATION_CODE_START = 40110;
const CLOUD_EMAIL_VERIFICATION_CODE_END = 40120;
const CLOUD_EMAIL_RATE_LIMIT_CODES = new Set([40112, 40113, 40114, 40115]);
const PHONE_VERIFICATION_PATH = "/api/agentUser/sendPhoneVerification";

export interface CreateHttpCloudClientOptions {
  /** Base url. */
  baseUrl?: string;
  /** Timeout ms. */
  timeoutMs?: number;
  /** Fetch impl. */
  fetchImpl?: typeof fetch;
  /** Installation-scoped identifier attached only to authentication requests. */
  deviceId?: string;
  desktopVersion?: string;
}

/** Creates create http cloud client. */
export function createHttpCloudClient(options: CreateHttpCloudClientOptions = {}): CloudClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? resolveCloudServiceBaseUrl(process.env.MEMMY_CLOUD_SERVICE));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const deviceId = options.deviceId;

  async function downloadCredits(path: string, uuid: string, streamSignal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(Math.max(timeoutMs, CLOUD_CREDITS_EXPORT_TIMEOUT_MS));
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: "GET",
      headers: { authorization: `Bearer ${uuid}`, ...(streamSignal && { "X-Memmy-Credits-Export-Mode": "stream" }) },
      signal: streamSignal ? AbortSignal.any([timeout, streamSignal]) : timeout,
      redirect: "error"
    });
    if (!response.ok) {
      const envelope = await readCloudEnvelope(response);
      throw Object.assign(new Error(envelope.message || "Credits export download failed"), {
        code: envelope.businessCode === "EXPORT_FAILED" || envelope.businessCode === "EXPORT_TOO_LARGE" || envelope.businessCode === "EXPORT_RANGE_TOO_LARGE" || envelope.businessCode === "USAGE_DATE_RANGE_TOO_LARGE"
          ? envelope.businessCode : response.status === 401 ? "unauthorized" : response.status === 400 ? "invalid_argument" : "internal"
      });
    }
    if (!response.headers.get("content-type")?.startsWith("text/csv") || !response.body) {
      await response.body?.cancel();
      throw Object.assign(new Error("Invalid credits export content type"), { code: "EXPORT_FAILED" });
    }
    return response;
  }

  return {
    projectMemory(credential, method, path, body) {
      const projectBase = normalizeBaseUrl(process.env.MEMMY_PROJECT_MEMORY_GATEWAY_URL?.trim() || baseUrl);
      // Topic pages and details can be large. Keep the shorter deadline for agent recall.
      const topicRead = path === "topics" || path.startsWith("topics/");
      const deadline = path === "add" ? PROJECT_MEMORY_ADD_TIMEOUT_MS
        : topicRead ? Math.max(timeoutMs, PROJECT_MEMORY_TOPIC_TIMEOUT_MS) : Math.min(timeoutMs, 2000);
      return requestCloudData(fetchImpl, projectBase, deadline, "/api/memmy/project-memory/" + path, {
        method, body, bearerCredential: credential, lang: "zh",
        toError(status, envelope) {
          if (envelope.code === 40305) {
            return Object.assign(new Error(envelope.message || "Project memory input token limit exceeded"), {
              code: "input_token_limit_exceeded"
            });
          }
          const code = ({ 400: "invalid_argument", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 413: "invalid_argument", 429: "rate_limited" } as Record<number, string>)[status] ?? "memory_layer_unavailable";
          return Object.assign(new Error(envelope.message || "Project memory gateway unavailable"), { code });
        }
      });
    },

    async postCredits(input) {
      return requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, `/api/credits/v1/${input.resource}`, {
        body: input.body, lang: "zh", bearerCredential: input.uuid, deviceId,
        toError: (status, envelope) => Object.assign(new Error(envelope.message || "Credits request failed"), {
          code: envelope.businessCode && ["ALREADY_PRO", "INVALID_APPLICATION", "ACCOUNT_NOT_REGISTERED", "BUSINESS_REQUEST_REUSED", "CHECKIN_ALREADY_CLAIMED", "VOUCHER_INVALID", "VOUCHER_ALREADY_REDEEMED", "VOUCHER_EXPIRED", "VOUCHER_EXHAUSTED", "VOUCHER_INELIGIBLE", "REWARD_RATE_LIMITED", "RATE_LIMITED"].includes(envelope.businessCode) ? envelope.businessCode : status === 401 ? "unauthorized" : status === 409 ? "conflict" : status === 429 ? "rate_limited" : status < 500 ? "invalid_argument" : "internal"
        })
      });
    },
    async streamCreditsDownload({ uuid, query, signal }) {
      return downloadCredits(`/api/credits/v1/usage/download?${new URLSearchParams(query)}`, uuid, signal);
    },
    async getCredits(input) {
      const query = new URLSearchParams(Object.entries(input.query ?? {}).map(([key, value]) => [key, String(value)]));
      const path = `/api/credits/v1/${input.resource}${query.size ? `?${query}` : ""}`;
      if (input.resource === "usage/download") {
        const response = await downloadCredits(path, input.uuid);
        try {
          return { csv: await response.text() };
        } catch {
          throw Object.assign(new Error("消费记录下载未完成，请重新导出"), { code: "EXPORT_FAILED" });
        }
      }
      return requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, path, {
          method: "GET", lang: "zh", bearerCredential: input.uuid,
          toError: (status, envelope) => Object.assign(new Error(envelope.message || (status === 401 ? "Account session expired" : "Credits request failed")), {
            code: envelope.businessCode === "USAGE_FORBIDDEN" || envelope.businessCode === "USAGE_NOT_FOUND" || envelope.businessCode === "EXPORT_FAILED" || envelope.businessCode === "EXPORT_RANGE_TOO_LARGE" || envelope.businessCode === "USAGE_DATE_RANGE_TOO_LARGE" ? envelope.businessCode
              : status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 400 ? "invalid_argument" : status === 404 ? "not_found" : "internal"
          })
        });
    },
    async health(): Promise<CloudHealth> {
      return {
        status: "ok",
        checkedAt: new Date().toISOString(),
        message: "HTTP Cloud Client configured"
      };
    },

    async sendEmailCode(input: SendEmailCodeInput): Promise<void> {
      await requestBoolean(fetchImpl, baseUrl, Math.max(timeoutMs, CLOUD_VERIFICATION_TIMEOUT_MS), "/api/agentUser/sendEmailVerification", {
        body: {
          email: input.email,
          zhEnv: input.zhEnv
        },
        lang: langFromZhEnv(input.zhEnv),
        deviceId,
        toError: toCloudVerificationError
      });
    },

    async sendPhoneCode(input: SendPhoneCodeInput): Promise<void> {
      await requestBoolean(fetchImpl, baseUrl, Math.max(timeoutMs, CLOUD_VERIFICATION_TIMEOUT_MS), PHONE_VERIFICATION_PATH, {
        body: {
          phoneNumber: input.phoneNumber,
          zhEnv: input.zhEnv
        },
        lang: langFromZhEnv(input.zhEnv),
        deviceId,
        toError: toCloudPhoneVerificationError
      });
    },

    async login(input: CloudLoginInput): Promise<CloudLoginResult> {
      const data = await requestCloudData<Record<string, unknown>>(fetchImpl, baseUrl, Math.max(timeoutMs, CLOUD_VERIFICATION_TIMEOUT_MS), "/api/agentUser/login", {
        body: {
          ...(input.email ? { email: input.email } : {}),
          ...(input.phoneNumber ? { phoneNumber: input.phoneNumber } : {}),
          verificationCode: input.verificationCode,
          loginSource: input.loginSource.toLowerCase(),
          ...(input.invitationCode ? { invitationCode: input.invitationCode } : {})
        },
        lang: "zh",
        deviceId,
        toError: input.email ? toCloudVerificationError : toCloudPhoneVerificationError
      });

      return toCloudLoginResult(data);
    },

    async startSocialLogin(input: CloudStartSocialLoginInput): Promise<CloudStartSocialLoginResult> {
      const data = await requestCloudData<Record<string, unknown>>(
        fetchImpl,
        baseUrl,
        socialLoginTimeoutMs(timeoutMs),
        "/api/agentUser/oauth/start",
        {
          body: {
            provider: input.provider,
            redirectUri: "memmy://oauth/callback",
            locale: input.locale,
            loginSource: input.loginSource.toLowerCase(),
            ...(input.invitationCode ? { invitationCode: input.invitationCode } : {})
          },
          lang: input.locale,
          deviceId,
          toError: (status, envelope) => Object.assign(new Error(envelope.message || `OAuth start failed with HTTP ${status}`), {
            code: envelope.businessCode
          })
        }
      );
      const result = toCloudStartSocialLoginResult(data);
      assertProviderAuthorizationUrl(input.provider, result.authorizationUrl);
      return result;
    },

    async getSocialLoginStatus(input: CloudSocialLoginCredentials): Promise<CloudSocialLoginStatus> {
      try {
        const data = await requestCloudData<Record<string, unknown>>(
          fetchImpl,
          baseUrl,
          socialLoginTimeoutMs(timeoutMs),
          "/api/agentUser/oauth/status",
          {
            body: "state" in input ? { state: input.state } : { flowId: input.flowId, pollToken: input.pollToken },
            lang: "en",
            deviceId,
            toError: (status, envelope) => Object.assign(new Error(envelope.message || `OAuth polling failed with HTTP ${status}`), {
              code: envelope.businessCode
            })
          }
        );
        return toCloudSocialLoginStatus(data);
      } catch (error) {
        if (error instanceof Error && "code" in error) {
          if (error.code === "OAUTH_NOT_COMPLETED") return { status: "pending" };
          if (error.code === "OAUTH_STATE_EXPIRED") return { status: "expired" };
        }
        throw error;
      }
    },

    async ensureInvitationCode(input: EnsureInvitationCodeInput): Promise<AccountInvitationView> {
      const data = await requestCloudData<unknown>(
        fetchImpl,
        baseUrl,
        timeoutMs,
        "/api/agentUser/invitation/me/code",
        {
          method: "PUT",
          lang: "zh",
          bearerCredential: input.uuid
        }
      );
      return AccountInvitationViewSchema.parse(data);
    },

    async logout(input: CloudLogoutInput): Promise<void> {
      await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/agentUser/logout", {
        lang: "zh",
        bearerCredential: input.uuid
      });
    },

    async getAccountInfo(input: GetAccountInfoInput): Promise<CloudAccountProfile> {
      const data = await requestCloudData<Record<string, unknown>>(fetchImpl, baseUrl, timeoutMs, "/api/agentUser/info", {
        method: "GET",
        desktopVersion: options.desktopVersion,
        lang: "zh",
        bearerCredential: input.uuid
      });

      return toCloudAccountProfile(data);
    },

    async updateAccountGuide(input: UpdateAccountGuideInput): Promise<void> {
      await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/agentUser/update", {
        body: {
          hasFinishedGuide: input.hasFinishedGuide
        },
        lang: "zh",
        bearerCredential: input.uuid
      });
    },

    async updateAccountProfile(input: UpdateCloudAccountProfileInput): Promise<void> {
      await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/agentUser/update", {
        body: toAccountProfileUpdateBody(input),
        lang: "zh",
        bearerCredential: input.uuid
      });
    },

    async getTokenUsage(input: GetTokenUsageInput): Promise<TokenUsageSnapshot> {
      const data = await requestCloudData<Record<string, unknown>>(fetchImpl, baseUrl, timeoutMs, "/api/agentUser/info", {
        method: "GET",
        lang: "zh",
        bearerCredential: input.uuid
      });

      return toAgentUserInfoTokenUsageSnapshot(data);
    },

    async grantImprovementProgramTokens(input: GrantTokensInput): Promise<TokenUsageSnapshot> {
      await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/agentUser/improvement-program/reward", {
        body: {},
        lang: "zh",
        bearerCredential: input.uuid,
        toError: legacyQuotaError
      });

      const data = await requestCloudData<Record<string, unknown>>(fetchImpl, baseUrl, timeoutMs, "/api/agentUser/info", {
        method: "GET",
        lang: "zh",
        bearerCredential: input.uuid,
        toError: legacyQuotaError
      });

      return toAgentUserInfoTokenUsageSnapshot(data);
    },

    async requestTokenQuota(input: RequestTokenQuotaInput): Promise<TokenQuotaApplyResult> {
      const { uuid, ...body } = input;
      const data = await requestCloudData<unknown>(
        fetchImpl,
        baseUrl,
        timeoutMs,
        "/api/agentUser/quota/apply",
        {
          body,
          lang: "zh",
          bearerCredential: uuid,
          toError: legacyQuotaError
        }
      );

      return TokenQuotaApplyResultSchema.parse(data);
    },

    async getTokenQuotaEligibility(
      input: GetTokenQuotaEligibilityInput
    ): Promise<TokenQuotaEligibility> {
      const data = await requestCloudData<unknown>(
        fetchImpl,
        baseUrl,
        timeoutMs,
        "/api/agentUser/quota/apply/eligibility",
        {
          method: "GET",
          lang: "zh",
          bearerCredential: input.uuid,
          toError: legacyQuotaError
        }
      );

      return TokenQuotaEligibilitySchema.parse(data);
    },

    async listIntegrationCapabilities(input: CloudIntegrationSessionInput): Promise<IntegrationCapabilitiesResponse> {
      const data = await requestCloudData<unknown>(
        fetchImpl,
        baseUrl,
        timeoutMs,
        "/api/composio/auth-configs?limit=100&show_disabled=false",
        {
          method: "GET",
          lang: "zh",
          composioMachineToken: input.machineComposioToken,
          toError: toCloudIntegrationError
        }
      );

      return IntegrationCapabilitiesResponseSchema.parse(toIntegrationCapabilities(data));
    },

    async authorizeIntegration(input: CloudAuthorizeIntegrationInput): Promise<AuthorizeIntegrationResponse> {
      const data = await requestCloudData<unknown>(
        fetchImpl,
        baseUrl,
        timeoutMs,
        `/api/composio/integrations/${encodeURIComponent(input.slug)}/authorize`,
        {
          body: {},
          lang: "zh",
          composioMachineToken: input.machineComposioToken,
          toError: toCloudIntegrationError
        }
      );

      return AuthorizeIntegrationResponseSchema.parse(toAuthorizeIntegrationResponse(data));
    },

    async listIntegrationConnections(input: CloudIntegrationSessionInput): Promise<IntegrationConnectionsResponse> {
      const data = await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/composio/connections", {
        method: "GET",
        lang: "zh",
        composioMachineToken: input.machineComposioToken,
        toError: toCloudIntegrationError
      });

      return IntegrationConnectionsResponseSchema.parse(toIntegrationConnections(data));
    },

    async deleteIntegrationConnection(input: CloudDeleteIntegrationConnectionInput): Promise<OkResponse> {
      const data = await requestCloudData<unknown>(
        fetchImpl,
        baseUrl,
        timeoutMs,
        `/api/composio/connections/${encodeURIComponent(input.id)}`,
        {
          method: "DELETE",
          lang: "zh",
          composioMachineToken: input.machineComposioToken,
          toError: toCloudIntegrationError
        }
      );

      return OkResponseSchema.parse(toOkResponse(data));
    },

    async executeIntegrationRouterTool(input: CloudExecuteIntegrationToolInput): Promise<IntegrationToolResult> {
      const routerTimeoutMs = Math.max(timeoutMs, CLOUD_COMPOSIO_ROUTER_TIMEOUT_MS);
      const data = await requestCloudData<unknown>(fetchImpl, baseUrl, routerTimeoutMs, "/api/composio/router/execute", {
        body: { toolSlug: input.toolSlug, arguments: input.arguments ?? {} },
        lang: "zh",
        composioMachineToken: input.machineComposioToken,
        toError: toCloudIntegrationError
      });

      return IntegrationToolResultSchema.parse(toIntegrationToolResult(data));
    },

    async transcribeAudio(input: CloudAsrTranscriptionInput): Promise<CloudAsrTranscriptionResult> {
      const form = new FormData();
      const audio = input.audioBase64.replace(/^data:[^,]+;base64,/, "");
      form.set("file", new Blob([new Uint8Array(Buffer.from(audio, "base64"))], { type: input.mimeType }), "recording");
      form.set("model", "asr");
      form.set("responseFormat", "json");
      if (input.durationMs !== undefined) form.set("durationMs", String(input.durationMs));
      if (input.diarization) form.set("diarization", "true");
      const asrTimeoutMs = Math.max(timeoutMs, CLOUD_ASR_TIMEOUT_MS);
      const data = await requestCloudData<unknown>(fetchImpl, baseUrl, asrTimeoutMs, "/api/agentAsr/transcriptions", {
        body: form,
        toError: (status, envelope) => Object.assign(new Error(envelope.message || "ASR request failed"), {
          code: envelope.businessCode === "CREDIT_INSUFFICIENT" || envelope.code === 40308 ? "CREDIT_INSUFFICIENT"
            : envelope.businessCode === "CREDIT_BALANCE_RESERVED" ? "CREDIT_BALANCE_RESERVED"
            : envelope.businessCode === "ASR_FORMAT_UNSUPPORTED" ? "ASR_FORMAT_UNSUPPORTED"
            : status === 401 ? "unauthorized" : status === 400 ? "invalid_argument" : "internal"
        }),
        lang: "zh",
        bearerCredential: input.uuid
      });

      return toCloudAsrTranscriptionResult(data);
    },

    async sendTelemetry(_input: SendTelemetryInput): Promise<void> {
      return undefined;
    },

    async checkRelease(_input: CheckReleaseInput): Promise<ReleaseCheckResult> {
      return {
        updateAvailable: false
      };
    },

    async getLegalUrls(): Promise<LegalAgreementUrls | undefined> {
      try {
        const data = await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/memmy/desktop/legal/agreements", {
          method: "GET",
          lang: "zh"
        });
        const parsed = LegalAgreementUrlsSchema.safeParse(data);
        return parsed.success ? parsed.data : undefined;
      } catch {
        return undefined;
      }
    },

    async getPromotions(): Promise<PromotionFlags | undefined> {
      try {
        const data = await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/memmy/desktop/promotions", {
          method: "GET",
          lang: "zh"
        });
        const parsed = PromotionFlagsSchema.safeParse(data);
        return parsed.success ? parsed.data : undefined;
      } catch {
        return undefined;
      }
    },

    async getDesktopContent(query) {
      const search = new URLSearchParams({ locale: query.locale, clientVersion: query.clientVersion });
      const read = (path: string) => requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, path,
        { method: "GET", lang: query.locale === "zh-CN" ? "zh" : "en" });
      // Keep old terms/data and flag endpoints intact. Missing publication config or an old cloud is empty.
      const [agreements, promotions, ...pages] = await Promise.all([
        read(`/api/memmy/desktop/legal/agreements?${search}`).then(data => DesktopLegalAgreementsSchema.parse(data).items).catch(() => []),
        read(`/api/memmy/desktop/promotions?${search}&region=${query.region}`).then(data => DesktopPromotionsSchema.parse(data).items).catch(() => []),
        ...(["CREDIT_RULES", "CREDIT_HELP"] as const).map(pageCode =>
          read(`/api/memmy/desktop/legal/page?${search}&pageCode=${pageCode}`)
            .then(data => ({ ...DesktopLegalPageSchema.parse(data), pageCode })).catch(() => null))
      ]);
      return { locale: query.locale, agreements, promotions, pages: pages.filter(page => page !== null) };
    },

    async getLotteryStatus(): Promise<LotteryStatus | undefined> {
      try {
        const data = await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/memmy/lottery/status", {
          method: "GET",
          lang: "zh"
        });
        const parsed = LotteryStatusSchema.safeParse(data);
        return parsed.success ? parsed.data : undefined;
      } catch {
        return undefined;
      }
    },

    async getLotteryReward(input: GetLotteryRewardInput): Promise<LotteryReward> {
      const data = await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/memmy/lottery/reward", {
        method: "GET",
        lang: "zh",
        bearerCredential: input.uuid
      });
      return LotteryRewardSchema.parse(data);
    },

    async ackLotteryReward(input: AckLotteryRewardInput): Promise<void> {
      await requestBoolean(fetchImpl, baseUrl, timeoutMs, "/api/memmy/lottery/reward/ack", {
        body: input.drawId ? { drawId: input.drawId } : {},
        lang: "zh",
        bearerCredential: input.uuid
      });
    },
    async ensureTaskTokenGift(input: TaskTokenGiftInput) {
      const data = await requestCloudData<unknown>(fetchImpl, baseUrl, timeoutMs, "/api/agentUser/quota/launchGift/ensure", {
        body: {}, lang: "zh", bearerCredential: input.uuid
      });
      return TaskTokenGiftNoticeSchema.parse(data);
    },

    async ackTaskTokenGift(input: AckTaskTokenGiftInput): Promise<void> {
      await requestBoolean(fetchImpl, baseUrl, timeoutMs, "/api/agentUser/quota/launchGift/ack", {
        body: { grantId: input.grantId }, lang: "zh", bearerCredential: input.uuid
      });
    }
  };
}

interface CloudRequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: Record<string, unknown> | FormData;
  lang: "zh" | "en";
  bearerCredential?: string;
  composioMachineToken?: string;
  deviceId?: string;
  desktopVersion?: string;
  toError?: (status: number, envelope: CloudEnvelope) => Error;
}

interface CloudEnvelope {
  code: number;
  businessCode?: string;
  message?: string;
  data: unknown;
}

/**
 * Requests a cloud boolean endpoint.
 *
 * @param fetchImpl fetch implementation.
 * @param baseUrl cloud base URL.
 * @param timeoutMs timeout duration.
 * @param path cloud endpoint path.
 * @param options request body and language.
 */
async function requestBoolean(
  fetchImpl: typeof fetch,
  baseUrl: string,
  timeoutMs: number,
  path: string,
  options: CloudRequestOptions
): Promise<void> {
  const data = await requestCloudData<boolean>(fetchImpl, baseUrl, timeoutMs, path, options);
  if (data !== true) {
    logPhoneVerificationFailure(path, "unexpected_data", null, 0);
    throw new Error("Cloud verification response was not true");
  }
}

function logPhoneVerificationFailure(
  path: string,
  stage: "transport" | "response" | "unexpected_data",
  httpStatus: number | null,
  cloudCode: number | null,
): void {
  if (path !== PHONE_VERIFICATION_PATH) return;
  // The phone number, request body, device ID, and cloud message must never
  // enter logs, even when the upstream includes them in an error response.
  console.warn("[account] phone verification send failed", { stage, httpStatus, cloudCode });
}

/**
 * Requests the cloud and parses the unified response envelope.
 *
 * @param fetchImpl fetch implementation.
 * @param baseUrl cloud base URL.
 * @param timeoutMs timeout duration.
 * @param path cloud endpoint path.
 * @param options request body and language.
 * @returns the cloud data field.
 */
async function requestCloudData<T>(
  fetchImpl: typeof fetch,
  baseUrl: string,
  timeoutMs: number,
  path: string,
  options: CloudRequestOptions
): Promise<T> {
  const method = options.method ?? "POST";
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetchImpl(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.body === undefined || options.body instanceof FormData ? {} : { "content-type": "application/json" }),
      lang: options.lang,
      ...(options.bearerCredential ? { authorization: `Bearer ${options.bearerCredential}` } : {}),
      ...(options.composioMachineToken ? { "x-memmy-composio-token": options.composioMachineToken } : {}),
      ...(options.deviceId ? { "x-memmy-device-id": options.deviceId } : {}),
      ...(options.desktopVersion ? { "x-memmy-desktop-version": options.desktopVersion } : {}),
      "x-agent-region": normalizeAgentRegion(process.env.MEMMY_APP_EDITION)
    },
    body: options.body instanceof FormData ? options.body : options.body === undefined ? undefined : JSON.stringify(options.body),
    signal
  }).catch(error => {
    logPhoneVerificationFailure(path, "transport", null, null);
    throw error;
  });
  const envelope = await readCloudEnvelope(response).catch((error: unknown) => {
    throw signal.aborted ? signal.reason : error;
  });

  if (!response.ok || envelope.code !== 0) {
    logPhoneVerificationFailure(path, "response", response.status,
      Number.isSafeInteger(envelope.code) ? envelope.code : null);
    const error = options.toError?.(response.status, envelope) ?? new Error(envelope.message || `Cloud request failed with HTTP ${response.status}`);
    const retryAfter = Number(response.headers.get("retry-after"));
    if (response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0)
      Object.assign(error, { retryAfterSeconds: Math.ceil(retryAfter) });
    throw error;
  }

  return envelope.data as T;
}

function legacyQuotaError(status: number, envelope: CloudEnvelope): Error {
  const code = envelope.businessCode;
  return Object.assign(new Error(envelope.message || "Quota request failed"), {
    code: code && ["LEGACY_QUOTA_RETIRED", "PLAN_APPLICATION_NOT_ELIGIBLE", "BUSINESS_REQUEST_REUSED", "REWARD_NOT_CONFIGURED"].includes(code)
      ? code : classifyCloudError(status, envelope.code)
  });
}

function socialLoginTimeoutMs(timeoutMs: number): number {
  return Math.max(timeoutMs, CLOUD_SOCIAL_LOGIN_TIMEOUT_MS);
}

function normalizeAgentRegion(value: string | undefined): "cn" | "intl" {
  return value?.trim().toLowerCase() === "intl" ? "intl" : "cn";
}

/**
 * Reads the Cloud Service unified response envelope.
 *
 * @param response fetch response.
 * @returns the normalized envelope; synthesizes an error envelope when the body is not JSON.
 */
async function readCloudEnvelope(response: Response): Promise<CloudEnvelope> {
  try {
    // Account IDs are BIGINT values. Parse their numeric JSON representation as
    // strings before JSON.parse so JavaScript cannot round them past 2^53.
    const raw = await response.text();
    const value = JSON.parse(preserveIntegerIdentifiers(raw)) as Partial<CloudEnvelope>;
    return {
      code: typeof value.code === "number" ? value.code : response.ok ? 0 : response.status,
      businessCode: typeof value.code === "string" ? value.code : undefined,
      message: typeof value.message === "string" ? value.message : undefined,
      data: "data" in value ? value.data : null
    };
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
    return {
      code: response.ok ? 0 : response.status,
      message: response.ok ? "ok" : `Cloud request failed with HTTP ${response.status}`,
      data: null
    };
  }
}

function preserveIntegerIdentifiers(raw: string): string {
  return raw.replace(/("(?:id|userId|user_id|accountUuid|account_uuid)"\s*:\s*)(\d{16,})/g, '$1"$2"');
}

/**
 * Maps cloud account data into a local profile.
 *
 * @param data cloud agentLogin data.
 * @returns the account profile without login credentials.
 */
function toCloudAccountProfile(data: Record<string, unknown>): CloudAccountProfile {
  const email = readString(data.email);
  const phoneNumber = readString(data.phoneNumber) ?? readString(data.phone);
  const nickname = readString(data.userName) ?? (email ? email.split("@")[0] : null) ?? "Memmy User";
  const rawProfile = { ...data };
  delete rawProfile.token;
  delete rawProfile.uuid;
  delete rawProfile.invitationResult;

  return {
    ...CreditAccountStateSchema.parse(data),
    userId: readString(data.id) ?? readString(data.userId) ?? "unknown",
    email,
    phoneNumber,
    nickname,
    avatarUrl: readString(data.userAvatar),
    planType: readString(data.planType),
    hasFinishedGuide: readNullableBoolean(data.hasFinishedGuide),
    improvementProgramGranted: readNullableBoolean(data.improvementProgramGranted ?? data.improvement_program_granted),
    entitlements: readStringArray(data.entitlements ?? data.entitlementList ?? data.entitlement_list),
    region: readString(data.region),
    registeredAt: readIsoTime(data.registeredAt, data.registerTime, data.createdAt, data.created_at, data.createTime, data.create_time),
    rawProfile
  };
}

function toCloudLoginResult(data: Record<string, unknown>): CloudLoginResult {
  const uuid = readString(data.uuid) ?? readString(data.token);
  if (!uuid) {
    throw new Error("Cloud login response missing uuid");
  }
  const profile = toCloudAccountProfile(data);
  const invitationResult = InvitationResultSchema.safeParse(data.invitationResult);
  const userType = readString(data.userType);

  return {
    uuid,
    accountUuid: resolveAccountUuid(data, profile),
    profile,
    isNewUser: userType === "NEW_USER"
      ? true
      : readBoolean(data.isNewUser, data.newUser, data.is_new_user, data.new_user, data.firstLogin, data.isFirstLogin),
    invitationResult: invitationResult.success
      ? invitationResult.data
      : { status: "not_provided" }
  };
}

function toCloudStartSocialLoginResult(data: Record<string, unknown>): CloudStartSocialLoginResult {
  const state = readString(data.state);
  const authorizationUrl = readString(data.authorizationUrl);
  const expiresInSec = readInteger(data.expiresInSec) || Math.ceil((Date.parse(readString(data.expiresAt) ?? "") - Date.now()) / 1000);
  const pollIntervalSec = data.pollIntervalSec === undefined ? 2 : readInteger(data.pollIntervalSec);
  if (!authorizationUrl || !Number.isFinite(expiresInSec) || expiresInSec <= 0 || expiresInSec > 1800
      || pollIntervalSec <= 0 || pollIntervalSec > 30) {
    throw new Error("Cloud social login response is incomplete");
  }
  if (state) return { state, authorizationUrl, expiresInSec, pollIntervalSec };
  const flowId = readString(data.flowId), pollToken = readString(data.pollToken);
  if (!flowId || !pollToken) throw new Error("Cloud social login response is incomplete");
  return { flowId, pollToken, authorizationUrl, expiresInSec, pollIntervalSec };
}

function assertProviderAuthorizationUrl(provider: SocialLoginProvider, rawUrl: string): void {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Cloud social login authorization URL is invalid");
  }
  const expectedHost = provider === "google" ? "accounts.google.com" : "github.com";
  if (url.protocol !== "https:" || url.hostname !== expectedHost) {
    throw new Error(`Cloud social login authorization URL is not allowed for ${provider}`);
  }
}

function toCloudSocialLoginStatus(data: Record<string, unknown>): CloudSocialLoginStatus {
  const status = readString(data.status)?.toLowerCase();
  if (status === "pending" || status === "expired") {
    return { status };
  }
  if (status === "completed") {
    if (data.result) return { status, result: toCloudLoginResult(asRecord(data.result)) };
    const user = asRecord(data.user);
    const settlement = asRecord(data.invitationSettlement);
    const invitationResult = settlement.status === "REWARDED"
      ? { status: "success", inviteeRewardTokens: 0, inviteeRewardCredits: settlement.inviteeGrant }
      : { status: readString(settlement.status)?.toLowerCase() ?? "not_provided" };
    return { status, result: toCloudLoginResult({ ...user, userName: user.nickname, token: data.token,
      isNewUser: data.isNewUser, creditAccountInitialized: data.creditAccountInitialized, invitationResult }) };
  }
  if (status === "failed") {
    const code = readString(data.code) ?? undefined;
    return {
      status,
      ...(code ? { code } : {}),
      message: readString(data.message) ?? "Social login failed"
    };
  }
  throw new Error("Cloud social login returned an unknown status");
}

/**
 * Builds the cloud account-profile update body.
 *
 * @param input the account-profile fields to update this time.
 * @returns a cloud request body containing only the explicitly provided fields.
 */
function toAccountProfileUpdateBody(input: UpdateCloudAccountProfileInput): Record<string, unknown> {
  return {
    ...(input.userName === undefined ? {} : { userName: input.userName }),
    ...(input.userAvatar === undefined ? {} : { userAvatar: input.userAvatar }),
    ...(input.hasFinishedGuide === undefined ? {} : { hasFinishedGuide: input.hasFinishedGuide })
  };
}

/**
 * Resolves the stable cloud account uuid.
 *
 * @param data cloud agentLogin data.
 * @param profile the normalized account profile.
 * @returns the stable account uuid.
 */
function resolveAccountUuid(data: Record<string, unknown>, profile: CloudAccountProfile): string {
  const accountUuid =
    readString(data.accountUuid) ?? readString(data.account_uuid) ?? readString(data.userUuid) ?? readString(data.user_uuid);
  if (accountUuid) {
    return accountUuid;
  }

  if (profile.userId && profile.userId !== "unknown") {
    return profile.userId;
  }

  throw new Error("Cloud login response missing stable account uuid");
}

/**
 * Maps the cloud Token usage response into the local quota DTO.
 *
 * @param data cloud token usage data.
 * @returns the local shared-contract TokenUsageSnapshot.
 */
function toTokenUsageSnapshot(data: Record<string, unknown>): TokenUsageSnapshot {
  const totalTokens = readNonNegativeInteger(data.totalTokens, data.total_tokens, data.total, data.quota, data.tokenTotal);
  const usedTokens = readNonNegativeInteger(data.usedTokens, data.used_tokens, data.used, data.consumedTokens, data.tokenUsed, data.tokenConsumer);
  const remainingTokens = readNonNegativeInteger(
    data.remainingTokens,
    data.remaining_tokens,
    data.remaining,
    data.availableTokens,
    data.tokenRemaining,
    data.tokenAvailable
  );

  return TokenUsageDtoSchema.parse({
    planName: readString(data.planName) ?? readString(data.plan_name) ?? readString(data.planType) ?? readString(data.plan_type) ?? "体验 Token",
    totalTokens,
    usedTokens,
    remainingTokens,
    expiresAt: readIsoTime(data.expiresAt, data.expires_at, data.expiredAt, data.expired_at),
    lastSyncedAt: readIsoTime(data.lastSyncedAt, data.last_synced_at, data.updatedAt, data.updated_at) ?? new Date().toISOString()
  });
}

/**
 * Maps the Token fields of agentUser/info into the local quota DTO.
 *
 * @param data cloud agentUser/info data.
 * @returns the local shared-contract TokenUsageSnapshot.
 */
function toAgentUserInfoTokenUsageSnapshot(data: Record<string, unknown>): TokenUsageSnapshot {
  return TokenUsageDtoSchema.parse({
    planName: readString(data.planName) ?? readString(data.plan_name) ?? readString(data.planType) ?? readString(data.plan_type) ?? "体验 Token",
    totalTokens: readNonNegativeInteger(data.tokenTotal),
    usedTokens: readNonNegativeInteger(data.tokenConsumer),
    remainingTokens: readInteger(data.tokenAvailable),
    expiresAt: readIsoTime(data.expiresAt, data.expires_at, data.expiredAt, data.expired_at),
    lastSyncedAt: readIsoTime(data.lastSyncedAt, data.last_synced_at, data.updatedAt, data.updated_at) ?? new Date().toISOString(),
    sceneUsages: toTokenSceneUsages(data.tokenScenes ?? data.token_scenes)
  });
}

function toTokenSceneUsages(value: unknown): TokenSceneUsageDto[] {
  if (!Array.isArray(value)) return [];

  return value.flatMap((item) => {
    const record = asRecord(item);
    const scene = readString(record.scene);
    if (scene !== "agent_chat" && scene !== "memory_summary" && scene !== "memory_evolution") {
      return [];
    }
    return [{
      scene,
      totalTokens: readNonNegativeInteger(record.tokenTotal, record.totalTokens),
      usedTokens: readNonNegativeInteger(record.tokenConsumer, record.usedTokens),
      remainingTokens: readInteger(record.tokenAvailable, record.remainingTokens)
    }];
  });
}

/**
 * Maps the Cloud tool-config response into the local capabilities list.
 *
 * @param value Cloud Service data.
 * @returns the list of connectable toolkit slugs.
 */
function toIntegrationCapabilities(value: unknown): IntegrationCapabilitiesResponse {
  const record = asRecord(value);
  const items = Array.isArray(value)
    ? value
    : (arrayField(record, "items") ?? arrayField(record, "data") ?? []);

  return {
    toolkits: [...new Set(items.map(readToolkitSlug).filter((slug): slug is string => Boolean(slug)))]
  };
}

/**
 * Maps the Cloud authorization response into the local authorization DTO.
 *
 * @param value Cloud Service data.
 * @returns the authorization redirect URL and connection id.
 */
function toAuthorizeIntegrationResponse(value: unknown): AuthorizeIntegrationResponse {
  const record = asRecord(value);
  return {
    connectUrl:
      readString(record.connectUrl) ??
      readString(record.connect_url) ??
      readString(record.redirectUrl) ??
      readString(record.redirect_url) ??
      readString(record.url) ??
      "",
    connectionId:
      readString(record.connectionId) ??
      readString(record.connection_id) ??
      readString(record.connectedAccountId) ??
      readString(record.connected_account_id) ??
      readString(record.id) ??
      ""
  };
}

/**
 * Maps the Cloud connection-list response into local connection DTOs.
 *
 * @param value Cloud Service data.
 * @returns the list of tool connections.
 */
function toIntegrationConnections(value: unknown): IntegrationConnectionsResponse {
  const record = asRecord(value);
  const connections = Array.isArray(value)
    ? value
    : (arrayField(record, "connections") ?? arrayField(record, "items") ?? arrayField(record, "data") ?? []);

  return {
    connections: connections.map(toIntegrationConnection)
  };
}

/**
 * Maps a single Cloud connection record into a local connection DTO.
 *
 * @param value Cloud connection item.
 * @returns the local connection record.
 */
function toIntegrationConnection(value: unknown): IntegrationConnection {
  const record = asRecord(value);
  const toolkitRecord = asRecord(record.toolkit);
  return {
    id: readString(record.id) ?? readString(record.connectionId) ?? readString(record.connectedAccountId) ?? "",
    toolkit:
      readString(record.toolkit) ??
      readString(record.toolkit_slug) ??
      readString(toolkitRecord.slug) ??
      readString(toolkitRecord.name) ??
      "",
    status: readString(record.status) ?? readString(record.state) ?? "",
    createdAt: readString(record.createdAt) ?? readString(record.created_at) ?? undefined,
    accountEmail: readString(record.accountEmail) ?? readString(record.account_email) ?? readString(record.email) ?? undefined,
    workspace: readString(record.workspace) ?? undefined,
    username: readString(record.username) ?? undefined
  };
}

/**
 * Maps the Cloud delete response into a local ok response.
 *
 * @param value Cloud Service data.
 * @returns the ok response.
 */
function toOkResponse(value: unknown): OkResponse {
  if (value === true || value === null) {
    return { ok: true };
  }

  const record = asRecord(value);
  if (record.ok === true || record.success === true) {
    return { ok: true };
  }

  throw Object.assign(new Error(CLOUD_COMPOSIO_UNAVAILABLE_MESSAGE), { code: "internal" as const });
}

/**
 * Maps the Cloud ASR response into a local transcription result.
 *
 * @param value Cloud Service data.
 * @returns the text, model, and provider.
 */
function toCloudAsrTranscriptionResult(value: unknown): CloudAsrTranscriptionResult {
  const record = asRecord(value);
  const segments = readAsrSegments(record.segments);
  return {
    text: readString(record.text) ?? "",
    ...(typeof record.userId === "string" && typeof record.callId === "string" && Number.isSafeInteger(record.accountVersion)
      ? { creditSettlement: { userId: record.userId, callId: record.callId, accountVersion: record.accountVersion as number } } : {}),
    modelId: QWEN_ASR_MODEL_ID,
    provider: ASR_PROVIDER,
    ...(segments ? { segments } : {})
  };
}

/**
 * Maps the Cloud diarization segments into local transcript segments.
 *
 * @param value the raw segments field.
 * @returns the segments carrying text; returns null when diarization was not returned.
 */
function readAsrSegments(value: unknown): AsrTranscriptSegment[] | null {
  if (!Array.isArray(value)) return null;
  const segments = value.flatMap((entry) => {
    const record = asRecord(entry);
    const text = readString(record.text);
    if (!text) return [];
    const speakerId = readOptionalNonNegativeInteger(record.speakerId ?? record.speaker_id);
    const startMs = readOptionalNonNegativeInteger(record.startMs ?? record.start_ms ?? record.beginTime);
    const endMs = readOptionalNonNegativeInteger(record.endMs ?? record.end_ms ?? record.endTime);
    return [{
      text,
      ...(speakerId === null ? {} : { speakerId }),
      ...(startMs === null ? {} : { startMs }),
      ...(endMs === null ? {} : { endMs })
    }];
  });
  return segments.length ? segments : null;
}

/**
 * Reads the toolkit slug from a tool-config item.
 *
 * @param value Cloud tool-config item.
 * @returns the toolkit slug; returns null when missing.
 */
function readToolkitSlug(value: unknown): string | null {
  const record = asRecord(value);
  const toolkitRecord = asRecord(record.toolkit);
  return readString(toolkitRecord.slug) ?? readString(record.toolkit_slug);
}

/**
 * Normalizes the Tool Router execution result, ensuring an object shape for zod validation.
 *
 * @param value the data field returned by Cloud.
 * @returns an object containing at least a data field.
 */
function toIntegrationToolResult(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { data: value ?? null };
}

/**
 * Maps a Cloud tool-connection error into a local error code.
 *
 * @param status HTTP status code.
 * @param envelope Cloud Service response envelope.
 * @returns an Error recognizable by error-envelope.
 */
function toCloudIntegrationError(status: number, envelope: CloudEnvelope): Error {
  const rawMessage = envelope.message || `Cloud integration request failed with HTTP ${status}`;
  if (envelope.code === CLOUD_COMPOSIO_SERVICE_UNAVAILABLE_CODE || isComposioConfigMessage(rawMessage)) {
    return Object.assign(new Error(CLOUD_COMPOSIO_UNAVAILABLE_MESSAGE), { code: "composio_not_configured" as const });
  }

  if (envelope.code === CLOUD_COMPOSIO_TOOLKIT_UNSUPPORTED_CODE || isToolkitUnsupportedMessage(rawMessage)) {
    return Object.assign(new Error(sanitizeMessage(rawMessage)), { code: "toolkit_unsupported" as const });
  }

  const code = classifyCloudError(status, envelope.code);
  const message = code === "internal" ? CLOUD_COMPOSIO_UNAVAILABLE_MESSAGE : sanitizeMessage(rawMessage);
  return Object.assign(new Error(message), { code });
}

/**
 * Preserves user-facing Cloud errors for verification flows.
 *
 * @param status HTTP status code.
 * @param envelope Cloud Service response envelope.
 * @returns an Error recognizable by error-envelope.
 */
function toCloudVerificationError(status: number, envelope: CloudEnvelope): Error {
  if (envelope.businessCode === "VERIFY_CODE_INVALID" || envelope.businessCode === "INVITATION_CODE_INVALID") {
    return Object.assign(new Error(envelope.message || "Login validation failed"), { code: envelope.businessCode });
  }
  const isEmailVerificationError =
    envelope.code >= CLOUD_EMAIL_VERIFICATION_CODE_START &&
    envelope.code < CLOUD_EMAIL_VERIFICATION_CODE_END;
  const code = isEmailVerificationError
    ? CLOUD_EMAIL_RATE_LIMIT_CODES.has(envelope.code)
      ? "rate_limited"
      : "invalid_argument"
    : classifyCloudError(status, envelope.code);
  const message = envelope.message || `Cloud email verification request failed with HTTP ${status}`;

  return Object.assign(new Error(message), { code, status });
}

/** Keeps phone HTTP/business throttling recognizable by the local API. */
function toCloudPhoneVerificationError(status: number, envelope: CloudEnvelope): Error {
  if (envelope.businessCode === "VERIFY_CODE_INVALID" || envelope.businessCode === "INVITATION_CODE_INVALID") {
    return toCloudVerificationError(status, envelope);
  }
  return Object.assign(new Error(envelope.message || `Cloud phone verification request failed with HTTP ${status}`), {
    code: classifyCloudError(status, envelope.code), status
  });
}

/**
 * Determines whether this is a Cloud-internal Composio configuration error.
 *
 * @param message the original error message.
 * @returns true means the product side should hide internal configuration details.
 */
function isComposioConfigMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("composio") &&
    (lower.includes("api-key") || lower.includes("api_key") || lower.includes("api key") || lower.includes("base-url") || lower.includes("base_url"));
}

/**
 * Determines whether this is a toolkit-not-configured error.
 *
 * @param message the original error message.
 * @returns true means the current toolkit has no usable connection configuration.
 */
function isToolkitUnsupportedMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("auth config") && lower.includes("toolkit");
}

/**
 * Classifies the local error code by Cloud business code and HTTP status code.
 *
 * @param status HTTP status code.
 * @param cloudCode Cloud Service BaseResponse.code.
 * @returns an error code supported by error-envelope.
 */
function classifyCloudError(
  status: number,
  cloudCode: number
): "invalid_argument" | "unauthorized" | "forbidden" | "rate_limited" | "internal" {
  if (cloudCode === 40100) {
    return "unauthorized";
  }
  if (cloudCode === 40101) {
    return "forbidden";
  }
  if (cloudCode >= 40300 && cloudCode < 40400) {
    return "rate_limited";
  }
  if (cloudCode >= 40000 && cloudCode < 40100) {
    return "invalid_argument";
  }
  if (cloudCode >= 60000 && cloudCode < 60100) {
    return "internal";
  }
  if (status === 400 || status === 422) {
    return "invalid_argument";
  }
  if (status === 401) {
    return "unauthorized";
  }
  if (status === 403) {
    return "forbidden";
  }
  if (status === 429) {
    return "rate_limited";
  }

  return "internal";
}

/**
 * Redacts URL query strings in an error message.
 *
 * @param message the original error message.
 * @returns the redacted error message.
 */
function sanitizeMessage(message: string): string {
  return message.replace(/https?:\/\/[^\s"')]+/g, (rawUrl) => {
    try {
      const url = new URL(rawUrl);
      return `${url.origin}${url.pathname}`;
    } catch {
      return "[redacted:url]";
    }
  });
}

/**
 * Treats an unknown value as a plain object.
 *
 * @param value the unknown value.
 * @returns a record; returns an empty object when not an object.
 */
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Reads an array field.
 *
 * @param record the object.
 * @param key the field name.
 * @returns the array; undefined when missing or of a mismatched type.
 */
function arrayField(record: Record<string, unknown>, key: string): unknown[] | undefined {
  const value = record[key];
  return Array.isArray(value) ? value : undefined;
}

/**
 * Reads and normalizes an ISO time from candidate cloud fields.
 *
 * @param values the registration-time fields the cloud may return.
 * @returns an ISO 8601 time string; returns null when missing or unparseable.
 */
function readIsoTime(...values: unknown[]): string | null {
  for (const value of values) {
    const numericTimestamp = readTimestampNumber(value);
    if (numericTimestamp !== null) {
      return new Date(numericTimestamp).toISOString();
    }

    const raw = readString(value);
    if (!raw) {
      continue;
    }

    const numericStringTimestamp = readTimestampNumber(raw);
    if (numericStringTimestamp !== null) {
      return new Date(numericStringTimestamp).toISOString();
    }

    const timestamp = Date.parse(raw);
    if (!Number.isNaN(timestamp)) {
      return new Date(timestamp).toISOString();
    }
  }

  return null;
}

/**
 * Reads a boolean field from unknown values.
 *
 * @param values the new/returning-user candidate fields the cloud may return.
 * @returns the first unambiguous boolean value; returns null when missing.
 */
function readBoolean(...values: unknown[]): boolean | null {
  for (const value of values) {
    if (typeof value === "boolean") {
      return value;
    }

    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true") {
        return true;
      }
      if (normalized === "false") {
        return false;
      }
    }

    if (typeof value === "number" && (value === 0 || value === 1)) {
      return value === 1;
    }
  }

  return null;
}

/**
 * Reads a non-negative integer from candidate cloud fields.
 *
 * @param values fields that may contain a number or a numeric string.
 * @returns a non-negative integer; returns 0 when missing.
 */
function readNonNegativeInteger(...values: unknown[]): number {
  for (const value of values) {
    const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }

  return 0;
}

/**
 * Reads a signed integer from candidate cloud fields.
 *
 * @param values fields that may contain a number or a numeric string.
 * @returns the first finite integer; returns 0 when missing.
 */
function readInteger(...values: unknown[]): number {
  for (const value of values) {
    const parsed = typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value.trim())
        : Number.NaN;
    if (Number.isFinite(parsed)) {
      return Math.trunc(parsed);
    }
  }

  return 0;
}

/**
 * Reads a second- or millisecond-precision timestamp from an unknown value.
 *
 * @param value the cloud timestamp field, which may be a number or a purely numeric string.
 * @returns a millisecond timestamp suitable for Date; returns null when unparseable.
 */
function readTimestampNumber(value: unknown): number | null {
  const numericValue = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    return null;
  }

  return numericValue >= 100_000_000_000 ? numericValue : numericValue * 1000;
}

/**
 * Reads an optional non-negative integer such as a speaker index or a millisecond offset.
 *
 * Distinct from `readNonNegativeInteger`, which defaults to 0: for a speaker index and a
 * segment start offset 0 is a real value, so absence must stay distinguishable from zero.
 *
 * @param value an unknown cloud field.
 * @returns the integer; returns null when absent or not a non-negative integer.
 */
function readOptionalNonNegativeInteger(value: unknown): number | null {
  const numericValue = typeof value === "number"
    ? value
    : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  return Number.isInteger(numericValue) && numericValue >= 0 ? numericValue : null;
}

/**
 * Reads a string from an unknown value.
 *
 * @param value an unknown cloud field.
 * @returns a string or null.
 */
function readString(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return null;
}

/**
 * Parses a cloud string-array field such as account entitlements.
 *
 * Some cloud deployments send a comma-separated string instead of an array, so both shapes are accepted.
 *
 * @param value the raw cloud field value.
 * @returns the deduplicated non-empty entries; returns null when the field is absent or unusable.
 */
function readStringArray(value: unknown): string[] | null {
  const raw = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : null;
  if (!raw) {
    return null;
  }

  const entries = raw
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry.length > 0);
  return [...new Set(entries)];
}

/**
 * Leniently parses a cloud boolean field.
 *
 * The cloud often returns booleans as 0/1 numbers or "true"/"false" strings; strictly accepting only boolean
 * would drop these to null, e.g. hasFinishedGuide being treated as "guide not finished" so the onboarding pops up on every login.
 *
 * @param value the raw cloud field value.
 * @returns the parsed boolean; returns null when undeterminable.
 */
function readNullableBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return value !== 0;
  }

  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") {
      return true;
    }
    if (normalized === "false" || normalized === "0") {
      return false;
    }
  }

  return null;
}

/**
 * Derives the cloud lang header from zhEnv.
 *
 * @param zhEnv whether it is a Chinese-language environment.
 * @returns the cloud lang header.
 */
function langFromZhEnv(zhEnv: boolean): "zh" | "en" {
  return zhEnv ? "zh" : "en";
}

/**
 * Normalizes the base URL by removing trailing slashes.
 *
 * @param baseUrl the user-provided or default cloud base URL.
 * @returns the base URL without a trailing slash.
 */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}
