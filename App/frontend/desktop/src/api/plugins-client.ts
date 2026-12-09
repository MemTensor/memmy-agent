import { notifyPluginChange } from "../lib/plugin-change-event.js";
import {
  InstalledPluginSchema,
  PluginCatalogSchema,
  type PluginCatalogEntry,
  InstalledPluginsSchema,
  InvokePluginCapabilityInputSchema,
  InvokePluginCapabilityResponseSchema,
  OkResponseSchema,
  PluginInteractionResponseInputSchema,
  PluginUiRendererResponseSchema,
  type InstalledPlugin,
  type PluginPermission,
  type InvokePluginCapabilityInput,
  type InvokePluginCapabilityResponse,
  type PluginUiSlot,
  type RuntimeConfig
} from "@memmy/local-api-contracts";
import { requestJson } from "./http.js";
import { userTimeZone } from "../lib/user-time-zone.js";

export interface PluginsClient {
  list(): Promise<InstalledPlugin[]>;
  catalog(): Promise<PluginCatalogEntry[]>;
  install(pluginId: string, version?: string): Promise<InstalledPlugin>;
  update(pluginId: string, version: string, autoUpdateFromVersion?: string): Promise<InstalledPlugin>;
  approvePermissions(pluginId: string, permissions: PluginPermission[]): Promise<InstalledPlugin>;
  enable(pluginId: string): Promise<InstalledPlugin>;
  disable(pluginId: string): Promise<InstalledPlugin>;
  uninstall(pluginId: string): Promise<void>;
  getUi(pluginId: string, slot: PluginUiSlot): Promise<string>;
  /** Reads a Host-validated plugin artifact with the local runtime credential. */
  readArtifact(uri: string): Promise<Blob>;
  invoke(pluginId: string, capabilityId: string, input: InvokePluginCapabilityInput): Promise<InvokePluginCapabilityResponse>;
  cancel(pluginId: string, callId: string): Promise<void>;
  respond(pluginId: string, callId: string, interactionId: string, response: unknown): Promise<void>;
}

export const pluginEndpointPaths = {
  list: "/api/v1/plugins",
  install: "/api/v1/plugins/install",
  update: (pluginId: string) => `/api/v1/plugins/${encodeURIComponent(pluginId)}/update`,
  permissions: (pluginId: string) => `/api/v1/plugins/${encodeURIComponent(pluginId)}/permissions`,
  enable: (pluginId: string) => `/api/v1/plugins/${encodeURIComponent(pluginId)}/enable`,
  disable: (pluginId: string) => `/api/v1/plugins/${encodeURIComponent(pluginId)}/disable`,
  plugin: (pluginId: string) => `/api/v1/plugins/${encodeURIComponent(pluginId)}`,
  ui: (pluginId: string, slot: PluginUiSlot) => `/api/v1/plugins/${encodeURIComponent(pluginId)}/ui/${slot}`,
  invoke: (pluginId: string, capabilityId: string) => (
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/capabilities/${encodeURIComponent(capabilityId)}/invoke`
  ),
  cancel: (pluginId: string, callId: string) => (
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/calls/${encodeURIComponent(callId)}/cancel`
  ),
  respond: (pluginId: string, callId: string, interactionId: string) => (
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/calls/${encodeURIComponent(callId)}/interactions/${encodeURIComponent(interactionId)}`
  )
};

export function createHttpPluginsClient(config: RuntimeConfig): PluginsClient {
  const uiCache = new Map<string, Promise<string>>();
  return {
    catalog() { return requestJson({ config, path: "/api/v1/plugins/catalog", schema: PluginCatalogSchema }); },
    list() {
      // This endpoint is authoritative lifecycle state. Never let the browser
      // reuse an older `enabling` response while the Host has already committed
      // the plugin as active.
      return requestJson({ config, path: pluginEndpointPaths.list, init: { cache: "no-store" }, schema: InstalledPluginsSchema });
    },
    install(pluginId, version) {
      return requestJson({
        config,
        path: pluginEndpointPaths.install,
        schema: InstalledPluginSchema,
        body: { pluginId, ...(version ? { version } : {}) }
      });
    },
    async update(pluginId, version, autoUpdateFromVersion) {
      const updated = await requestJson({ config, path: pluginEndpointPaths.update(pluginId), schema: InstalledPluginSchema, body: { version, autoUpdateFromVersion } });
      for (const key of uiCache.keys()) {
        if (key.startsWith(`${pluginId}:`)) uiCache.delete(key);
      }
      notifyPluginChange();
      return updated;
    },
    approvePermissions(pluginId, permissions) {
      return requestJson({
        config,
        path: pluginEndpointPaths.permissions(pluginId),
        init: { method: "PUT" },
        schema: InstalledPluginSchema,
        body: { permissions }
      });
    },
    async enable(pluginId) {
      const plugin = await requestJson({ config, path: pluginEndpointPaths.enable(pluginId), schema: InstalledPluginSchema, body: {} });
      // Lifecycle changes invalidate every cached plugin list, including the ones
      // that drive per-conversation capability polling.
      notifyPluginChange();
      return plugin;
    },
    async disable(pluginId) {
      const plugin = await requestJson({ config, path: pluginEndpointPaths.disable(pluginId), schema: InstalledPluginSchema, body: {} });
      notifyPluginChange();
      return plugin;
    },
    async uninstall(pluginId) {
      await requestJson({ config, path: pluginEndpointPaths.plugin(pluginId), init: { method: "DELETE" }, schema: OkResponseSchema });
      notifyPluginChange();
    },
    getUi(pluginId, slot) {
      const cacheKey = `${pluginId}:${slot}`;
      const cached = uiCache.get(cacheKey);
      if (cached) return cached;
      const request = requestJson({
        config,
        path: pluginEndpointPaths.ui(pluginId, slot),
        schema: PluginUiRendererResponseSchema
      }).then(({ html }) => html).catch((error) => {
        uiCache.delete(cacheKey);
        throw error;
      });
      uiCache.set(cacheKey, request);
      return request;
    },
    async readArtifact(uri) {
      const base = new URL(config.baseUrl);
      const target = new URL(uri, base);
      if (target.origin !== base.origin || !/^\/api\/v1\/plugins\/[^/]+\/artifacts\/[^/]+\/(?:preview|download)$/u.test(target.pathname)) {
        throw new Error("Refusing to read an untrusted plugin artifact URI");
      }
      const response = await fetch(target, {
        headers: {
          "x-memmy-local-token": config.localToken,
          "x-memmy-time-zone": userTimeZone(config.timeZone)
        }
      });
      if (!response.ok) throw new Error(`Plugin artifact request failed with status ${response.status}`);
      return response.blob();
    },
    invoke(pluginId, capabilityId, input) {
      return requestJson({
        config,
        path: pluginEndpointPaths.invoke(pluginId, capabilityId),
        schema: InvokePluginCapabilityResponseSchema,
        body: InvokePluginCapabilityInputSchema.parse(input)
      });
    },
    async cancel(pluginId, callId) {
      await requestJson({
        config,
        path: pluginEndpointPaths.cancel(pluginId, callId),
        schema: OkResponseSchema,
        body: {}
      });
    },
    async respond(pluginId, callId, interactionId, response) {
      await requestJson({
        config,
        path: pluginEndpointPaths.respond(pluginId, callId, interactionId),
        schema: OkResponseSchema,
        body: PluginInteractionResponseInputSchema.parse({ response })
      });
    }
  };
}
