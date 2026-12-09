import type {
  CreditsApplicationRequest,
  CreditAccountState,
  DesktopContent,
  DesktopContentQuery,
  AsrModelId,
  AsrProvider,
  AsrTranscriptSegment,
  AuthorizeIntegrationResponse,
  AccountInvitationView,
  HealthStatus,
  IntegrationCapabilitiesResponse,
  IntegrationConnectionsResponse,
  LegalAgreementUrls,
  IntegrationToolResult,
  InvitationResult,
  LotteryReward,
  TaskTokenGiftNotice,
  LotteryStatus,
  OkResponse,
  PromotionFlags,
  SocialLoginProvider,
  TokenUsageDto,
  TokenQuotaApplyResult,
  TokenQuotaEligibility,
  RequestTokenQuotaInput as LocalRequestTokenQuotaInput
} from "@memmy/local-api-contracts";

export interface CloudHealth {
  status: HealthStatus;
  checkedAt: string;
  message?: string;
}

export interface SendEmailCodeInput {
  email: string;
  zhEnv: boolean;
}

export interface SendPhoneCodeInput {
  phoneNumber: string;
  zhEnv: boolean;
}

export interface CloudLoginInput {
  email?: string;
  phoneNumber?: string;
  verificationCode: string;
  loginSource: "Memmy";
  invitationCode?: string;
}

export interface CloudAccountProfile extends CreditAccountState {
  userId: string;
  email: string | null;
  phoneNumber: string | null;
  nickname: string;
  avatarUrl: string | null;
  planType: string | null;
  hasFinishedGuide: boolean | null;
  /** Cloud per-user flag: this account has already received the improvement-program token grant. */
  improvementProgramGranted: boolean | null;
  /** Cloud per-user grants, e.g. `plugin:<pluginId>`. Null when the cloud did not report any. */
  entitlements: string[] | null;
  region: string | null;
  registeredAt: string | null;
  rawProfile: Record<string, unknown>;
}

export interface CloudLoginResult {
  profile: CloudAccountProfile;
  /** Account uuid. */
  accountUuid: string;
  /** Uuid. */
  uuid: string;
  /** Is new user. */
  isNewUser: boolean | null;
  /** One-time invitation result; never persisted as account profile state. */
  invitationResult: InvitationResult;
}

export interface CloudStartSocialLoginInput {
  provider: SocialLoginProvider;
  locale: "zh" | "en";
  loginSource: "Memmy";
  invitationCode?: string;
}

export type CloudSocialLoginCredentials =
  | { state: string }
  | { flowId: string; pollToken: string };

export type CloudStartSocialLoginResult = CloudSocialLoginCredentials & {
  authorizationUrl: string;
  expiresInSec: number;
  pollIntervalSec: number;
};

export type CloudSocialLoginStatus =
  | { status: "pending" }
  | { status: "completed"; result: CloudLoginResult }
  | { status: "failed"; code?: string; message: string }
  | { status: "expired" };

export interface EnsureInvitationCodeInput {
  uuid: string;
}

export interface GetTokenUsageInput {
  /** User id. */
  userId?: string;
  /** Uuid. */
  uuid?: string;
}

export type TokenUsageSnapshot = TokenUsageDto;

/** Contract for get account info input. */
export interface GetAccountInfoInput {
  uuid?: string;
}

/** Contract for update account guide input. */
export interface UpdateAccountGuideInput {
  uuid: string;
  hasFinishedGuide: boolean;
}

/** Contract for update cloud account profile input. */
export interface UpdateCloudAccountProfileInput {
  uuid: string;
  userName?: string;
  userAvatar?: string | null;
  hasFinishedGuide?: boolean;
}

export interface GrantTokensInput {
  /** Uuid. */
  uuid?: string;
}

export interface GetLotteryRewardInput {
  uuid: string;
}

export interface AckLotteryRewardInput {
  uuid: string;
  drawId?: string;
}

export interface TaskTokenGiftInput {
  uuid: string;
}

export interface AckTaskTokenGiftInput extends TaskTokenGiftInput {
  grantId: string;
}

/** Supports the old reason form and the credits upgrade questionnaire redirect. */
export type RequestTokenQuotaInput = LocalRequestTokenQuotaInput & { uuid: string };
export type { TokenQuotaApplyResult, TokenQuotaEligibility } from "@memmy/local-api-contracts";

export interface GetTokenQuotaEligibilityInput {
  uuid: string;
}

export interface SendTelemetryInput {
  eventName: string;
  payload: Record<string, unknown>;
  occurredAt?: string;
}

export interface CheckReleaseInput {
  currentVersion: string;
  platform: string;
}

export interface ReleaseCheckResult {
  updateAvailable: boolean;
  version?: string;
  notes?: string;
  downloadUrl?: string;
}

/** Contract for cloud integration session input. */
export interface CloudIntegrationSessionInput {
  machineComposioToken: string;
}

/** Contract for cloud authorize integration input. */
export interface CloudAuthorizeIntegrationInput extends CloudIntegrationSessionInput {
  slug: string;
}

/** Contract for cloud delete integration connection input. */
export interface CloudDeleteIntegrationConnectionInput extends CloudIntegrationSessionInput {
  id: string;
}

/** Contract for cloud execute integration tool input. */
export interface CloudExecuteIntegrationToolInput extends CloudIntegrationSessionInput {
  toolSlug: string;
  arguments?: Record<string, unknown>;
}

/** Contract for cloud logout input. */
export interface CloudLogoutInput {
  uuid: string;
}

/** Contract for cloud asr transcription input. */
export interface CloudAsrTranscriptionInput {
  uuid: string;
  audioBase64: string;
  mimeType: string;
  durationMs?: number;
  /** Requests speaker separation. Honoured only by upstream models that support it. */
  diarization?: boolean;
}

/** Contract for cloud asr transcription result. */
export interface CloudAsrTranscriptionResult {
  creditSettlement?: { userId: string; callId: string; accountVersion: number };
  text: string;
  modelId: AsrModelId;
  provider: AsrProvider;
  /** Present only when diarization was requested and the upstream model returned it. */
  segments?: AsrTranscriptSegment[];
}

export interface CloudClient {
  projectMemory?(credential: string, method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<unknown>;
  postCredits(input: { uuid: string; resource: "check-ins" | "redemptions" | "plan-applications"; body: { requestId: string; code?: string } | CreditsApplicationRequest }): Promise<unknown>;
  getCredits(input: { uuid: string; resource: "summary" | "grants" | "ledger" | "invitations/summary" | "invitations" | "plans" | "plan-applications/latest" | "usage" | `usage/${string}`; query?: Record<string, string | number> }): Promise<unknown>;
  streamCreditsDownload(input: { uuid: string; query: Record<string, string>; signal: AbortSignal }): Promise<Response>;
  health(): Promise<CloudHealth>;
  sendEmailCode(input: SendEmailCodeInput): Promise<void>;
  sendPhoneCode(input: SendPhoneCodeInput): Promise<void>;
  login(input: CloudLoginInput): Promise<CloudLoginResult>;
  startSocialLogin(input: CloudStartSocialLoginInput): Promise<CloudStartSocialLoginResult>;
  getSocialLoginStatus(input: CloudSocialLoginCredentials): Promise<CloudSocialLoginStatus>;
  ensureInvitationCode(input: EnsureInvitationCodeInput): Promise<AccountInvitationView>;
  logout(input: CloudLogoutInput): Promise<void>;
  getAccountInfo(input: GetAccountInfoInput): Promise<CloudAccountProfile>;
  updateAccountGuide(input: UpdateAccountGuideInput): Promise<void>;
  updateAccountProfile(input: UpdateCloudAccountProfileInput): Promise<void>;
  getTokenUsage(input: GetTokenUsageInput): Promise<TokenUsageSnapshot>;
  grantImprovementProgramTokens(input: GrantTokensInput): Promise<TokenUsageSnapshot>;
  getTokenQuotaEligibility(input: GetTokenQuotaEligibilityInput): Promise<TokenQuotaEligibility>;
  requestTokenQuota(input: RequestTokenQuotaInput): Promise<TokenQuotaApplyResult>;
  listIntegrationCapabilities(input: CloudIntegrationSessionInput): Promise<IntegrationCapabilitiesResponse>;
  authorizeIntegration(input: CloudAuthorizeIntegrationInput): Promise<AuthorizeIntegrationResponse>;
  listIntegrationConnections(input: CloudIntegrationSessionInput): Promise<IntegrationConnectionsResponse>;
  deleteIntegrationConnection(input: CloudDeleteIntegrationConnectionInput): Promise<OkResponse>;
  executeIntegrationRouterTool(input: CloudExecuteIntegrationToolInput): Promise<IntegrationToolResult>;
  transcribeAudio(input: CloudAsrTranscriptionInput): Promise<CloudAsrTranscriptionResult>;
  sendTelemetry(input: SendTelemetryInput): Promise<void>;
  checkRelease(input: CheckReleaseInput): Promise<ReleaseCheckResult>;
  /** Reads get legal urls. */
  getLegalUrls(): Promise<LegalAgreementUrls | undefined>;
  /** Reads get promotions. */
  getPromotions(): Promise<PromotionFlags | undefined>;
  /** Published legal pages and credit campaigns; absent on older cloud clients. */
  getDesktopContent?(query: DesktopContentQuery): Promise<DesktopContent>;
  /** Reads the remotely controlled lottery campaign status. */
  getLotteryStatus(): Promise<LotteryStatus | undefined>;
  /** Reads the latest unacknowledged lottery reward for the account. */
  getLotteryReward(input: GetLotteryRewardInput): Promise<LotteryReward>;
  /** Marks the latest matching lottery reward as shown. */
  ackLotteryReward(input: AckLotteryRewardInput): Promise<void>;
  ensureTaskTokenGift(input: TaskTokenGiftInput): Promise<TaskTokenGiftNotice>;
  ackTaskTokenGift(input: AckTaskTokenGiftInput): Promise<void>;
}
