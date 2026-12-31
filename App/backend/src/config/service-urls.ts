/** Service urls module. */
import { resolveCloudServiceBaseUrl } from "@memmy/local-api-contracts";

export interface CloudClientConfig {
  /** Cloud API base URL. */
  baseUrl: string;
  /** Timeout ms. */
  timeoutMs: number;
}

/** Handles resolve cloud client config. */
export function resolveCloudClientConfig(env: NodeJS.ProcessEnv): CloudClientConfig {
  return {
    baseUrl: env.MEMMY_CLOUD_URL?.trim() || resolveCloudServiceBaseUrl(env.MEMMY_CLOUD_SERVICE),
    timeoutMs: Number.parseInt(env.MEMMY_CLOUD_TIMEOUT_MS ?? "5000", 10)
  };
}

export function isPublicHttpDevelopmentCloud(env: NodeJS.ProcessEnv, baseUrl: string): boolean {
  if (env.MEMMY_DEV_ALLOW_HTTP_CLOUD !== "1") return false;
  const url = new URL(baseUrl);
  return url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

/**
 * Resolves the base URL of the plugin registry.
 *
 * Entitlement-gated releases are served by the Cloud service itself, so the
 * registry defaults to the Cloud base URL instead of being configured (and
 * kept in sync) separately. `MEMMY_PLUGIN_REGISTRY_URL` overrides it, which is
 * what a loopback development registry uses.
 * Development can use a public HTTP Cloud while relying on bundled plugins.
 *
 * @param env process environment.
 * @returns the remote registry base URL, or undefined when there is no remote registry for this mode.
 */
export function resolvePluginRegistryBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const override = env.MEMMY_PLUGIN_REGISTRY_URL?.trim();
  if (override) return override;
  try {
    const baseUrl = resolveCloudClientConfig(env).baseUrl;
    return isPublicHttpDevelopmentCloud(env, baseUrl) ? undefined : baseUrl;
  } catch {
    return undefined;
  }
}
