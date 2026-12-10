import { isNewerPluginVersion } from "@memmy/local-api-contracts";
import type { PluginsClient } from "../api/plugins-client.js";
import { PLUGIN_CHANGE_EVENT } from "../lib/plugin-change-event.js";

const CHECK_INTERVAL_MS = 30_000;
type UpdateClient = Pick<PluginsClient, "catalog" | "list" | "update">;

/** Share checks for each client and account across desktop mounts. The Host authorizes every update. */
const monitors = new WeakMap<UpdateClient, Map<string, ReturnType<typeof createMonitor>>>();

export function startPluginAutoUpdates(client: UpdateClient, accountId?: string | null): () => void {
  let accounts = monitors.get(client);
  if (!accounts) {
    accounts = new Map();
    monitors.set(client, accounts);
  }
  const key = accountId ?? "signed-out";
  let monitor = accounts.get(key);
  if (!monitor) {
    monitor = createMonitor(client);
    accounts.set(key, monitor);
  }
  return monitor.start();
}

function createMonitor(client: UpdateClient) {
  let subscribers = 0;
  let revision = 0;
  let inFlight = false;
  let rerun = false;
  const pending = new Set<string>();
  const retryAfter = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | undefined;

  async function refresh() {
    if (inFlight) { rerun = true; return; }
    inFlight = true;
    const current = revision;
    try {
      const [catalog, installed] = await Promise.all([client.catalog?.() ?? [], client.list()]);
      if (current !== revision) return;
      const byId = new Map(installed.map(plugin => [plugin.id, plugin]));
      for (const { manifest, eligibility, autoUpdateFromVersion } of catalog) {
        const plugin = byId.get(manifest.id);
        if (!eligibility.canInstall || !plugin || !isNewerPluginVersion(manifest.version, plugin.version)) continue;
        if (autoUpdateFromVersion !== plugin.version || plugin.update || pending.has(plugin.id)
          || (retryAfter.get(plugin.id) ?? 0) > Date.now()) continue;
        retryAfter.delete(plugin.id);
        pending.add(plugin.id);
        void client.update(plugin.id, manifest.version, autoUpdateFromVersion)
          .catch(() => { retryAfter.set(plugin.id, Date.now() + CHECK_INTERVAL_MS); })
          .finally(() => { pending.delete(plugin.id); });
      }
    } catch {
      // A temporary catalog failure can be retried on focus, a plugin change, or the next interval.
    } finally {
      inFlight = false;
      if (rerun && subscribers) { rerun = false; void refresh(); }
    }
  }
  const changed = () => { void refresh(); };
  return {
    start() {
      subscribers++;
      if (subscribers === 1) {
        void refresh();
        timer = setInterval(changed, CHECK_INTERVAL_MS);
        window.addEventListener("focus", changed);
        window.addEventListener(PLUGIN_CHANGE_EVENT, changed);
      }
      return () => {
        if (--subscribers === 0) {
          revision++;
          clearInterval(timer);
          window.removeEventListener("focus", changed);
          window.removeEventListener(PLUGIN_CHANGE_EVENT, changed);
        }
      };
    }
  };
}
