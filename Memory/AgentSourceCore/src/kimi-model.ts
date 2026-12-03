/**
 * Shared Kimi (Moonshot) model rules used by the Memory service, the agent
 * providers and the backend, so the copies cannot drift apart.
 */

export interface KimiModelContext {
  /** Provider / vendor name as configured (e.g. "moonshot", "kimi"). */
  provider?: string | null;
  /** API base URL the request is sent to. */
  apiBase?: string | null;
}

const KIMI_PROVIDER_NAMES = new Set(["kimi", "moonshot", "moonshotai"]);
const KIMI_API_HOSTS = ["moonshot.ai", "moonshot.cn", "kimi.ai", "kimi.com"];

/** True when the provider name or the API host identifies Kimi / Moonshot. */
export function isKimiProviderContext(context: KimiModelContext = {}): boolean {
  const provider = (context.provider ?? "").trim().toLowerCase();
  if (KIMI_PROVIDER_NAMES.has(provider)) return true;
  const apiBase = (context.apiBase ?? "").trim();
  if (!apiBase) return false;
  let host: string;
  try {
    host = new URL(apiBase).hostname.toLowerCase();
  } catch {
    return false;
  }
  return KIMI_API_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * Kimi K3 models only accept `temperature = 1`.
 *
 * `kimi-k3*` names are always matched. Bare `k3*` ids (e.g. `k3.1-pro-highspeed`,
 * `k3-256k`, served by the Kimi coding endpoint) are matched only when the provider
 * or API host is Kimi / Moonshot, so other providers' `k3*` models keep their temperature.
 */
export function isKimiK3ImmutableTemperatureModel(model: string, context: KimiModelContext = {}): boolean {
  const normalized = model.trim().toLowerCase();
  const slug = normalized.split("/").at(-1) ?? normalized;
  if (slug.startsWith("kimi-k3")) return true;
  return /^k3(?:[.-]|$)/.test(slug) && isKimiProviderContext(context);
}
