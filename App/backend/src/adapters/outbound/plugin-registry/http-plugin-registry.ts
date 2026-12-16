/** HTTPS-backed trusted plugin registry. */
import { PluginManifestSchema } from "@memmy/local-api-contracts";
import { z } from "zod";
import { MEMMY_VERSION } from "../../../project-version.js";
import type { PluginRegistry } from "./index.js";

const MAX_REGISTRY_RESPONSE_BYTES = 1024 * 1024;
const PluginReleaseSchema = z.object({
  manifest: PluginManifestSchema,
  artifact: z.object({
    // Local registries return an origin-relative authenticated download path.
    url: z.string().url().or(z.string().regex(/^\/(?!\/)/)),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i)
  }).optional(),
  nativeExecutionAllowed: z.boolean().optional()
});

export interface CreateHttpPluginRegistryOptions {
  baseUrl: string;
  fetchFn?: typeof fetch;
  /** Supplies account credentials so the registry can gate entitlement-restricted releases. */
  authHeaders?: () => Record<string, string>;
  /** Native execution is accepted only from an explicitly trusted registry origin. */
  trustedNativeOrigin?: string;
}

export function createHttpPluginRegistry(options: CreateHttpPluginRegistryOptions): PluginRegistry {
  const baseUrl = new URL(options.baseUrl);
  assertAllowedProtocol(baseUrl);
  const fetchFn = options.fetchFn ?? fetch.bind(globalThis);
  const requestHeaders = () => ({
    accept: "application/json",
    ...options.authHeaders?.(),
    "x-memmy-host-version": MEMMY_VERSION
  });

  return {
    async list(signal) {
      const response = await fetchFn(new URL("/api/v1/plugins", baseUrl), {
        headers: requestHeaders(),
        redirect: "error", signal: registryRequestSignal(signal)
      });
      if (!response.ok) throw new Error(`Plugin catalog request failed with ${response.status}`);
      return z.array(PluginManifestSchema).parse(JSON.parse(await readLimitedText(response)));
    },
    async resolve(pluginId, version, signal) {
      const url = new URL(`/api/v1/plugins/${encodeURIComponent(pluginId)}`, baseUrl);
      if (version) url.searchParams.set("version", version);
      const response = await fetchFn(url, {
        headers: requestHeaders(),
        redirect: "error",
        signal: registryRequestSignal(signal)
      });
      if (response.status === 401 || response.status === 403) {
        throw Object.assign(new Error(`Plugin release is not available for this account: ${pluginId}`), {
          code: "plugin_entitlement_required" as const
        });
      }
      if (response.status === 404) {
        throw Object.assign(new Error(`Plugin release not found: ${pluginId}`), { code: "not_found" as const });
      }
      if (!response.ok) throw new Error(`Plugin registry request failed with ${response.status}`);
      const release = PluginReleaseSchema.parse(JSON.parse(await readLimitedText(response)));
      if (release.artifact) {
        const artifactUrl = new URL(release.artifact.url, url);
        assertAllowedProtocol(artifactUrl);
        if (artifactUrl.username || artifactUrl.password) throw new Error("Plugin artifact URL must not contain credentials");
        release.artifact.url = artifactUrl.href;
      }
      if (release.manifest.id !== pluginId || (version && release.manifest.version !== version)) {
        throw Object.assign(new Error("Plugin registry returned a different release"), { code: "plugin_invalid" });
      }
      if (release.nativeExecutionAllowed === undefined) return release;
      return { ...release,
        nativeExecutionAllowed: release.nativeExecutionAllowed
          && options.trustedNativeOrigin !== undefined
          && new URL(options.trustedNativeOrigin).origin === baseUrl.origin,
        registryOrigin: baseUrl.origin
      };
    }
  };
}

function registryRequestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function assertAllowedProtocol(url: URL): void {
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Plugin registry must use HTTPS or loopback HTTP");
  }
}

async function readLimitedText(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_REGISTRY_RESPONSE_BYTES) {
    throw new Error("Plugin registry response exceeded size limit");
  }
  if (!response.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_REGISTRY_RESPONSE_BYTES) throw new Error("Plugin registry response exceeded size limit");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
