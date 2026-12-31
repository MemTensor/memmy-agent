import { z } from "zod";

export const OfficeProviderSchema = z.enum(["feishu", "dingtalk", "wecom"]);
export type OfficeProvider = z.infer<typeof OfficeProviderSchema>;
export const OfficeCapabilitySchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  status: z.enum(["available", "needsAuthorization", "adminRequired", "unavailable", "unknown"])
});
export type OfficeCapability = z.infer<typeof OfficeCapabilitySchema>;
export const OfficeIntegrationStateSchema = z.object({
  provider: OfficeProviderSchema,
  status: z.enum(["notInstalled", "installing", "needsAuthorization", "authorizing", "checking", "ready", "partial", "adminRequired", "error", "disabled"]),
  cliName: z.string(),
  version: z.string().optional(),
  accountLabel: z.string().optional(),
  organizationLabel: z.string().optional(),
  identity: z.enum(["user", "bot"]).optional(),
  capabilities: z.array(OfficeCapabilitySchema).optional(),
  authorizationUrl: z.string().url().optional(),
  /** Public code the user enters on the provider's device authorization page; never the private device_code. */
  authorizationUserCode: z.string().min(1).optional(),
  authorizationStage: z.enum(["account", "permissions"]).optional(),
  recommendedAuthorizationCompletedAt: z.string().optional(),
  qrCodeDataUrl: z.string().optional(),
  expiresAt: z.string().optional(),
  lastError: z.string().optional(),
  updatedAt: z.string().optional()
});
export type OfficeIntegrationState = z.infer<typeof OfficeIntegrationStateSchema>;
export const OfficeIntegrationStartOptionsSchema = z.object({ reauthorize: z.boolean().optional() }).strict();
export type OfficeIntegrationStartOptions = z.infer<typeof OfficeIntegrationStartOptionsSchema>;
