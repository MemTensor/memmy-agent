import type { OfficeCapability, OfficeIntegrationState } from "@memmy/local-api-contracts";

export type OfficeRunResult = { code: number; stdout: string; stderr: string };

export type OfficeChannelConfig = {
  appId?: string;
  appSecret?: string;
  domain?: string;
  clientId?: string;
  clientSecret?: string;
  organizationId?: string;
  botId?: string;
  botSecret?: string;
  secret?: string;
};

export type AuthorizationDetails = {
  url?: string;
  userCode?: string;
  expiresIn?: number;
  stage?: "permissions";
};

export type AuthorizationLinks = {
  hosts: RegExp;
  permissions?(links: Array<{ value: string; url: URL }>): AuthorizationDetails | undefined;
};

export type OfficeCommandOptions = {
  stdin?: string;
  timeoutMs?: number;
  watchAuthorization?: boolean;
};
export type OfficeAccount = { config: OfficeChannelConfig; profile?: string; accountId?: string };
export interface OfficeProviderContext {
  account: OfficeAccount;
  command(args: string[], options?: OfficeCommandOptions): Promise<OfficeRunResult>;
  showAuthorization(url: string, details: AuthorizationDetails): Promise<void>;
}

export interface OfficeAdapter {
  cli: {
    name: string;
    version: string;
    minimum: string;
    repo: string;
    skillsFolder: string;
    skillsRef?: string;
    supportsWindowsArm64: boolean;
    source: { kind: "npm"; packagePrefix: string } | { kind: "github"; versionInFilename: boolean };
  };
  identity: "bot" | "user";
  instructions: string;
  pinProfile?: boolean;
  authorizationLinks: AuthorizationLinks;
  externalAuthorization?: {
    profile: string;
    migrateProfile(context: OfficeProviderContext): Promise<void>;
    stamp(directory: string): Promise<string | undefined>;
  };
  environment(directory: string): Record<string, string>;
  credentials(config: OfficeChannelConfig): {
    fields: Array<string | undefined>;
    configured: boolean;
  };
  authorize(
    context: OfficeProviderContext,
  ): Promise<Pick<OfficeIntegrationState, "recommendedAuthorizationCompletedAt"> | void>;
  verify(
    context: OfficeProviderContext,
  ): Promise<Pick<
    OfficeIntegrationState,
    "accountLabel" | "organizationLabel" | "expiresAt" | "capabilities"
  > | null>;
}

export const capabilityIds = [
  { id: "messages", label: "Messages" },
  { id: "calendar", label: "Calendar" },
  { id: "documents", label: "Documents" },
] as const;
export function capabilitiesWith(status: OfficeCapability["status"]): OfficeCapability[] {
  return capabilityIds.map((capability) => ({ ...capability, status }));
}

export class OfficeIdentityChangedError extends Error {}
