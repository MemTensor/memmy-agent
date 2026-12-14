/** Memmy Plugin Protocol contracts. */
import { z } from "zod";
import { PluginConversationSchema } from "./event-capture.js";
import { BillingTurnSchema } from "./credits.js";

export const JsonSchemaSchema = z.record(z.string(), z.unknown());
export type JsonSchema = z.infer<typeof JsonSchemaSchema>;

const PluginIdentifierSchema = z.string().trim().min(1).max(128).regex(/^[a-z0-9][a-z0-9._-]*$/);
const PluginPackagePathSchema = z.string().trim().min(1).max(512).refine((value) => (
  !value.startsWith("/")
  && !value.includes("\\")
  && !value.includes("\0")
  && !/^[A-Za-z]:/.test(value)
  && value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..")
), "Plugin package path must be a safe relative path");

const PluginNetworkHostSchema = z.string().trim().min(1).max(253).transform((value) => value.toLowerCase()).refine((value) => {
  if (value === "localhost") return true;
  if (value.includes(":") || value.includes("/") || value.includes("*") || value.startsWith(".")) return false;
  return value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}, "Network host must be an exact DNS hostname without a scheme, port, path, or wildcard");

/** Account grant identifier, namespaced by the issuer, e.g. `plugin:<pluginId>`. */
const PluginEntitlementSchema = z.string().trim().min(1).max(128).regex(/^[a-z0-9][a-z0-9:._-]*$/);

export const PluginRuntimeSchema = z.object({
  adapter: z.enum(["mcp", "http", "command"]),
  config: z.record(z.string(), z.unknown()).optional()
});
export type PluginRuntime = z.infer<typeof PluginRuntimeSchema>;

export const PluginModelPolicySchema = z.object({
  /** Restricts host-service inference to presets served by the signed-in account. */
  requiredSource: z.literal("account")
});
export type PluginModelPolicy = z.infer<typeof PluginModelPolicySchema>;

export const PluginCapabilityControlSchema = z.object({
  action: z.literal("cancel"),
  runIdInput: z.string().trim().min(1).max(128).regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/).default("runId"),
  scopeInput: z.string().trim().min(1).max(128).regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/).default("scope"),
  taskIdInput: z.string().trim().min(1).max(128).regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/).default("taskId")
});
export type PluginCapabilityControl = z.infer<typeof PluginCapabilityControlSchema>;

export const PluginCapabilitySchema = z.object({
  id: PluginIdentifierSchema,
  name: z.string().trim().min(1).max(128),
  /** Display names per UI language; the Host falls back to `name` when a language is missing. */
  nameLocalized: z.record(z.string().trim().min(1).max(16), z.string().trim().min(1).max(128)).optional(),
  description: z.string().trim().min(1).max(2_000),
  inputSchema: JsonSchemaSchema,
  outputSchema: JsonSchemaSchema,
  execution: z.enum(["request", "job"]),
  /** UI-only management capabilities can opt out of Agent tool discovery. */
  agentVisible: z.boolean().optional(),
  /** Optional Host-owned execution control performed before invoking this capability. */
  control: PluginCapabilityControlSchema.optional(),
  examples: z.array(z.string().trim().min(1).max(500)).max(20).optional()
});
export type PluginCapability = z.infer<typeof PluginCapabilitySchema>;

export const PluginPermissionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("network"),
    hosts: z.array(PluginNetworkHostSchema).min(1),
    description: z.string().trim().min(1).optional()
  }),
  z.object({
    type: z.literal("filesystem"),
    paths: z.array(z.string().trim().min(1)).min(1),
    access: z.enum(["read", "write", "read-write"]),
    description: z.string().trim().min(1).optional()
  }),
  z.object({
    type: z.literal("secret"),
    keys: z.array(PluginIdentifierSchema).min(1),
    description: z.string().trim().min(1).optional()
  }),
  z.object({
    type: z.literal("host-service"),
    services: z.array(PluginIdentifierSchema).min(1),
    description: z.string().trim().min(1).optional()
  })
]);
export type PluginPermission = z.infer<typeof PluginPermissionSchema>;

export const PluginUiRendererSchema = z.object({
  entry: PluginPackagePathSchema,
  capabilities: z.array(PluginIdentifierSchema).min(1).max(100).optional(),
  height: z.number().int().min(120).max(1_200).optional()
});
export type PluginUiRenderer = z.infer<typeof PluginUiRendererSchema>;

export const PluginUiSchema = z.object({
  renderer: PluginUiRendererSchema.optional(),
  surface: PluginUiRendererSchema.optional()
}).passthrough();
export type PluginUi = z.infer<typeof PluginUiSchema>;

export const PluginSkillContributionSchema = z.object({
  id: PluginIdentifierSchema,
  name: z.string().trim().min(1).max(128),
  description: z.string().trim().min(1).max(500),
  entry: PluginPackagePathSchema,
  /** Private instructions are resolved in memory by a cloud-skill-aware Host. */
  cloud: z.object({
    revision: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/)
  }).strict().optional()
}).superRefine((skill, context) => {
  if (!skill.entry.endsWith("/SKILL.md") && skill.entry !== "SKILL.md") {
    context.addIssue({ code: "custom", path: ["entry"], message: "Plugin skill entry must point to SKILL.md" });
  }
});
export type PluginSkillContribution = z.infer<typeof PluginSkillContributionSchema>;

export const PluginCommandContributionSchema = z.object({
  command: z.string().trim().regex(/^\/[a-z0-9][a-z0-9-]{0,63}$/),
  name: z.string().trim().min(1).max(128),
  description: z.string().trim().min(1).max(500),
  capabilityId: PluginIdentifierSchema,
  agentSkillId: PluginIdentifierSchema.optional(),
  argHint: z.string().trim().max(128).optional(),
  icon: z.string().trim().min(1).max(64).optional(),
  surface: z.boolean().optional(),
  /**
   * Also offer this command as a fixed button above the composer.
   *
   * For capabilities the user reaches repeatedly and out of order, where
   * finding a slash command each time is the wrong interaction.
   */
  pinned: z.boolean().optional(),
  /**
   * Also offer this command as an icon button in the conversation top bar.
   *
   * For a capability whose panel is a place the user works alongside the
   * conversation rather than a step in it — recording an interview is the
   * case this exists for. The button toggles the panel; it does not start any
   * work on its own.
   */
  topbar: z.boolean().optional()
});
export type PluginCommandContribution = z.infer<typeof PluginCommandContributionSchema>;

/**
 * An entry card offered on the empty home screen.
 *
 * A scenario is the way in for someone who does not yet know what to type. The
 * card fills the composer with its prompt rather than invoking anything, so the
 * user reads and can edit the request before it is sent, and the Agent picks up
 * the work through its normal Skill routing.
 */
export const PluginScenarioContributionSchema = z.object({
  id: PluginIdentifierSchema,
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().min(1).max(200),
  icon: z.string().trim().min(1).max(64).optional(),
  /** Text placed in the composer when the card is clicked. */
  prompt: z.string().trim().min(1).max(2_000)
});
export type PluginScenarioContribution = z.infer<typeof PluginScenarioContributionSchema>;

/** Product policy declared by the plugin; account facts are supplied by the Host. */
export const PluginRulesSchema = z.object({
  distribution: z.enum(["public", "account"]).default("public"),
  installation: z.enum(["manual", "automatic"]).default("manual"),
  requiresLogin: z.boolean().default(false),
  unavailableVisibility: z.enum(["visible", "hidden"]).default("visible"),
  autoUpdate: z.boolean().default(false),
  recommendsOfficialModel: z.boolean().default(false)
});
export type PluginRules = z.infer<typeof PluginRulesSchema>;
export const PluginEligibilitySchema = z.object({
  visible: z.boolean(),
  canInstall: z.boolean(),
  canUse: z.boolean(),
  reason: z.enum(["login_required", "entitlement_required"]).nullable()
});
export type PluginEligibility = z.infer<typeof PluginEligibilitySchema>;

export const PluginManifestSchema = z.object({
  apiVersion: z.literal("memmy/v1"),
  id: PluginIdentifierSchema,
  name: z.string().trim().min(1).max(128),
  version: z.string().trim().min(1).max(64),
  description: z.string().trim().max(2_000).optional(),
  platforms: z.array(z.enum(["win32", "darwin", "linux"])).min(1).optional(),
  requiredHostCapabilities: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
  minimumHostVersion: z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/).optional(),
  installMode: z.enum(["manual", "automatic"]).optional(),
  updateMode: z.enum(["manual", "automatic"]).optional(),
  runtime: PluginRuntimeSchema,
  capabilities: z.array(PluginCapabilitySchema).min(1),
  permissions: z.array(PluginPermissionSchema),
  configSchema: JsonSchemaSchema.optional(),
  skills: z.array(PluginSkillContributionSchema).max(20).optional(),
  conversation: PluginConversationSchema.optional(),
  commands: z.array(PluginCommandContributionSchema).max(100).optional(),
  scenarios: z.array(PluginScenarioContributionSchema).max(8).optional(),
  ui: PluginUiSchema.optional(),
  rules: PluginRulesSchema.optional(),
  /** Account grant the Host verifies before installing, enabling, or invoking this plugin. */
  requiredEntitlement: PluginEntitlementSchema.optional(),
  /** Host-enforced restriction on the model presets this plugin may reach through host services. */
  modelPolicy: PluginModelPolicySchema.optional()
}).superRefine((manifest, context) => {
  const ids = new Set<string>();
  for (const [index, capability] of manifest.capabilities.entries()) {
    if (ids.has(capability.id)) {
      context.addIssue({
        code: "custom",
        path: ["capabilities", index, "id"],
        message: `Duplicate capability id: ${capability.id}`
      });
    }
    ids.add(capability.id);
    if (capability.control) {
      const properties = capability.inputSchema.properties;
      const declared = properties && typeof properties === "object" && !Array.isArray(properties)
        ? properties as Record<string, unknown>
        : {};
      for (const field of [capability.control.runIdInput, capability.control.scopeInput, capability.control.taskIdInput]) {
        if (!Object.hasOwn(declared, field)) {
          context.addIssue({
            code: "custom",
            path: ["capabilities", index, "control"],
            message: `Cancellation control input field is not declared by the capability schema: ${field}`
          });
        }
      }
    }
  }
  for (const slot of ["renderer", "surface"] as const) {
    for (const [index, capabilityId] of (manifest.ui?.[slot]?.capabilities ?? []).entries()) {
      if (!ids.has(capabilityId)) {
        context.addIssue({
          code: "custom",
          path: ["ui", slot, "capabilities", index],
          message: `Unknown ${slot} capability id: ${capabilityId}`
        });
      }
    }
  }
  const skills = new Set<string>();
  for (const [index, skill] of (manifest.skills ?? []).entries()) {
    if (skills.has(skill.id)) {
      context.addIssue({ code: "custom", path: ["skills", index, "id"], message: `Duplicate plugin skill id: ${skill.id}` });
    }
    skills.add(skill.id);
  }
  const commands = new Set<string>();
  if (manifest.conversation) {
    const contribution = manifest.conversation;
    for (const id of [contribution.recordingCapabilityId, contribution.skillCapabilityId].filter(Boolean)) {
      if (!ids.has(id!)) context.addIssue({ code: "custom", path: ["conversation"], message: `Unknown conversation capability: ${id}` });
    }
    for (const id of [contribution.recordingSkillId, contribution.creatorSkillId].filter(Boolean)) {
      if (!skills.has(id!)) context.addIssue({ code: "custom", path: ["conversation"], message: `Unknown conversation skill: ${id}` });
    }
  }
  for (const [index, command] of (manifest.commands ?? []).entries()) {
    if (!ids.has(command.capabilityId)) {
      context.addIssue({ code: "custom", path: ["commands", index, "capabilityId"], message: `Unknown command capability id: ${command.capabilityId}` });
    }
    if (commands.has(command.command)) {
      context.addIssue({ code: "custom", path: ["commands", index, "command"], message: `Duplicate plugin command: ${command.command}` });
    }
    if (command.agentSkillId && !skills.has(command.agentSkillId)) {
      context.addIssue({ code: "custom", path: ["commands", index, "agentSkillId"], message: `Unknown command Agent skill id: ${command.agentSkillId}` });
    }
    if (command.agentSkillId && command.surface) {
      context.addIssue({ code: "custom", path: ["commands", index, "surface"], message: "Agent-routed plugin commands cannot open a direct plugin surface" });
    }
    commands.add(command.command);
  }
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const PluginCatalogItemSchema = z.object({
  id: PluginIdentifierSchema,
  name: z.string().min(1),
  description: z.string(),
  version: z.string().min(1),
  platforms: z.array(z.enum(["win32", "darwin", "linux"])),
  minimumHostVersion: z.string().optional(),
  installMode: z.enum(["manual", "automatic"]).default("manual"),
  updateMode: z.enum(["manual", "automatic"]).default("manual")
});
export type PluginCatalogItem = z.infer<typeof PluginCatalogItemSchema>;

export const CapabilityCallSchema = z.object({
  callId: z.string().trim().min(1),
  pluginId: PluginIdentifierSchema,
  capabilityId: PluginIdentifierSchema,
  conversationId: z.string().trim().min(1),
  /** Host-owned attribution. Never forward to plugin processes. */
  billingTurn: BillingTurnSchema.optional(),
  /** Exact Agent preset selected for the turn that initiated this call. */
  modelPreset: z.string().trim().min(1).optional(),
  /** Desktop interface language, independent of document output language. */
  uiLanguage: z.enum(["zh-CN", "en-US"]).optional(),
  input: z.unknown(),
  deadline: z.string().datetime().optional()
});
export type CapabilityCall = z.infer<typeof CapabilityCallSchema>;

export const PluginInteractionRequestSchema = z.object({
  interactionId: z.string().trim().min(1),
  type: z.enum(["question", "approval", "file-input", "audio-record", "custom"]),
  payload: z.unknown(),
  responseSchema: JsonSchemaSchema.optional()
});
export type PluginInteractionRequest = z.infer<typeof PluginInteractionRequestSchema>;

export const PluginTaskSchema = z.object({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1),
  status: z.enum(["pending", "running", "completed", "failed"])
});
export type PluginTask = z.infer<typeof PluginTaskSchema>;

/**
 * What a plugin's file is for, so the Host can label and place it correctly.
 *
 * `setup` is something handed over before the work happens — an intake
 * checklist, a survey template, a workbook the user fills in on site. Calling
 * those "deliverables" reads as the engagement being finished when nothing has
 * been produced yet. Anything a plugin does not classify keeps the old meaning,
 * which is what every artifact was before this field existed.
 */
export const PluginArtifactRoleSchema = z.enum(["setup", "deliverable"]);
export type PluginArtifactRole = z.infer<typeof PluginArtifactRoleSchema>;

export const PluginArtifactRefSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  mediaType: z.string().trim().min(1),
  uri: z.string().trim().min(1),
  downloadUri: z.string().trim().min(1).optional(),
  /** Absolute Host-published path when the artifact also belongs to the conversation workspace. */
  path: z.string().trim().min(1).optional(),
  role: PluginArtifactRoleSchema.optional()
});
export type PluginArtifactRef = z.infer<typeof PluginArtifactRefSchema>;

/** Private command-adapter message requesting a Host-owned service. Never forwarded to plugin API consumers. */
export const PluginHostServiceRequestSchema = z.object({
  type: z.literal("host-service-request"),
  requestId: z.string().trim().min(1),
  service: PluginIdentifierSchema,
  input: z.unknown()
});
export type PluginHostServiceRequest = z.infer<typeof PluginHostServiceRequestSchema>;

export const PluginHostServiceResponseSchema = z.object({
  type: z.literal("host-service-response"),
  callId: z.string().trim().min(1),
  requestId: z.string().trim().min(1),
  response: z.unknown().optional(),
  error: z.object({
    code: z.string().trim().min(1),
    message: z.string().trim().min(1),
    retryable: z.boolean()
  }).optional()
}).refine((value) => value.response !== undefined || value.error !== undefined, {
  message: "Host service response requires response or error"
});
export type PluginHostServiceResponse = z.infer<typeof PluginHostServiceResponseSchema>;

export const CapabilityEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    phase: z.literal("runtime-preparation").optional(),
    runtimeStage: z.enum(["preparing", "downloading", "extracting", "verifying"]).optional(),
    current: z.number().nonnegative(),
    total: z.number().positive().optional(),
    message: z.string().optional(),
    cancellable: z.boolean().optional()
  }),
  z.object({ type: z.literal("task-list"), tasks: z.array(PluginTaskSchema) }),
  z.object({ type: z.literal("interaction"), request: PluginInteractionRequestSchema }),
  z.object({ type: z.literal("artifact"), artifact: PluginArtifactRefSchema }),
  z.object({ type: z.literal("result"), output: z.unknown() }),
  z.object({
    type: z.literal("error"),
    code: z.string().trim().min(1),
    message: z.string().trim().min(1),
    retryable: z.boolean(),
    recovery: z.object({ taskId: z.string().min(1), runId: z.string().min(1) }).optional()
  })
]);
export type CapabilityEvent = z.infer<typeof CapabilityEventSchema>;

export const PluginStateSchema = z.enum([
  "installed",
  "pending_approval",
  "enabling",
  "active",
  "disabling",
  "disabled",
  "failed"
]);
export type PluginState = z.infer<typeof PluginStateSchema>;

export const InstalledPluginSchema = z.object({
  activeCallCount: z.number().int().nonnegative().optional(),
  update: z.object({
    status: z.enum(["waiting", "installing"]),
    version: z.string().optional()
  }).optional(),
  id: PluginIdentifierSchema,
  version: z.string().min(1),
  manifest: PluginManifestSchema,
  eligibility: PluginEligibilitySchema.optional(),
  state: PluginStateSchema,
  /** Persisted user choice, independent of current runtime availability. */
  desiredEnabled: z.boolean().optional(),
  approvedPermissions: z.array(PluginPermissionSchema),
  config: z.record(z.string(), z.unknown()),
  lastError: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type InstalledPlugin = z.infer<typeof InstalledPluginSchema>;
export const InstalledPluginsSchema = z.array(InstalledPluginSchema);

export const InstallPluginInputSchema = z.object({
  pluginId: PluginIdentifierSchema,
  version: z.string().trim().min(1).max(64).optional()
});
export type InstallPluginInput = z.infer<typeof InstallPluginInputSchema>;

export const UpdatePluginConfigInputSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  secrets: z.record(PluginIdentifierSchema, z.string()).optional()
});
export type UpdatePluginConfigInput = z.infer<typeof UpdatePluginConfigInputSchema>;

export const UpdatePluginPermissionsInputSchema = z.object({
  permissions: z.array(PluginPermissionSchema)
});
export type UpdatePluginPermissionsInput = z.infer<typeof UpdatePluginPermissionsInputSchema>;

export const UpdatePluginInputSchema = z.object({
  version: z.string().trim().min(1).max(64).optional(),
  /** Background checks apply only to this exact installed version. */
  autoUpdateFromVersion: z.string().trim().min(1).max(64).optional()
});
export type UpdatePluginInput = z.infer<typeof UpdatePluginInputSchema>;

/**
 * Who asked for a capability call.
 *
 * The Host reads this to decide how a card behaves when the user closes it.
 * An agent-invoked card is a step in the model's turn, so closing it has to
 * answer — otherwise the turn stalls. A user-invoked card is not part of any
 * turn, so closing it just closes it. Defaults to `agent` because tool calls
 * are the common case and predate this field.
 */
export const PluginInvocationOriginSchema = z.enum(["user", "agent"]);
export type PluginInvocationOrigin = z.infer<typeof PluginInvocationOriginSchema>;

export const InvokePluginCapabilityInputSchema = z.object({
  conversationId: z.string().trim().min(1),
  input: z.unknown(),
  deadline: z.string().datetime().optional(),
  origin: PluginInvocationOriginSchema.default("agent"),
  /** Read-only conversation polling does not contribute chat cards. */
  background: z.boolean().optional()
});
export type InvokePluginCapabilityInput = z.infer<typeof InvokePluginCapabilityInputSchema>;

export const InvokePluginCapabilityResponseSchema = z.object({
  callId: z.string().trim().min(1),
  events: z.array(CapabilityEventSchema).optional(),
  event: CapabilityEventSchema
});
export type InvokePluginCapabilityResponse = z.infer<typeof InvokePluginCapabilityResponseSchema>;

export const PluginInteractionResponseInputSchema = z.object({
  response: z.unknown()
});
export type PluginInteractionResponseInput = z.infer<typeof PluginInteractionResponseInputSchema>;

export const PluginUiRendererResponseSchema = z.object({ html: z.string() });
export type PluginUiRendererResponse = z.infer<typeof PluginUiRendererResponseSchema>;
export const PluginUiSlotSchema = z.enum(["renderer", "surface"]);
export type PluginUiSlot = z.infer<typeof PluginUiSlotSchema>;

export const PluginCapabilityEventPayloadSchema = z.object({
  pluginId: PluginIdentifierSchema,
  capabilityId: PluginIdentifierSchema,
  callId: z.string().min(1),
  conversationId: z.string().min(1),
  origin: PluginInvocationOriginSchema.default("agent"),
  agentToolCallId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
  event: CapabilityEventSchema
});
export type PluginCapabilityEventPayload = z.infer<typeof PluginCapabilityEventPayloadSchema>;

/** Extension capabilities advertised by the production Host and release kit. */
export const PLUGIN_HOST_CAPABILITIES = [
  "memmy.mcp-native/v1", "memmy.host-service/v1", "memmy.event-sessions/v1",
  "memmy.generated-skills/v1", "memmy.conversation/v1", "memmy.event-checkpoints/v1", "memmy.browser-event-sessions/v1",
  "memmy.teaching-summary/v1", "memmy.teaching-evidence-files/v1"
] as const;
export const PluginCatalogEntrySchema = z.object({
  manifest: PluginManifestSchema,
  eligibility: PluginEligibilitySchema,
  /** Present only for a public update the Host can apply with existing approvals. */
  autoUpdateFromVersion: z.string().optional(),
  installed: InstalledPluginSchema.optional()
});
export const PluginCatalogSchema = z.array(PluginCatalogEntrySchema);
export type PluginCatalogEntry = z.infer<typeof PluginCatalogEntrySchema>;

/** Persistable identity only. Private instruction text must never enter a transcript. */
export const PluginSkillRefSchema = z.object({
  pluginId: PluginIdentifierSchema,
  skillId: PluginIdentifierSchema,
  pluginVersion: z.string().min(1).max(128),
  revision: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/)
}).strict();
export type PluginSkillRef = z.infer<typeof PluginSkillRefSchema>;
export const PluginSkillActivationSchema = z.object({
  kind: z.literal("memmy_plugin_skill_ref_v1"), ref: PluginSkillRefSchema
}).strict();
