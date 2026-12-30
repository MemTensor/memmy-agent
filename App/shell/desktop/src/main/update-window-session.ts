import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeWindowsUpdateVersion } from "./windows-update-validation.js";

interface UpdateWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  webContents: { id: number; isDestroyed(): boolean };
}

export interface UpdateWindowSession {
  confirm(window: UpdateWindow, ready: ReadonlySet<number>): Promise<boolean>;
  fail?(): Promise<void>;
}

// The renderer and the native window can become ready in either order.
export function createUpdateWindowSession(
  acknowledge: () => Promise<void>,
  fail?: () => Promise<void>
): UpdateWindowSession {
  let sent = false;
  return {
    async confirm(window, ready) {
      if (sent || window.isDestroyed() || !window.isVisible() || window.isMinimized()
          || window.webContents.isDestroyed() || !ready.has(window.webContents.id)) return false;
      sent = true;
      try {
        await acknowledge();
        return true;
      } catch (error) {
        sent = false;
        throw error;
      }
    },
    fail
  };
}

// The Windows prompt owns the request until it closes. This directory stays
// outside the installation and the data directory moved by the upgrade relay.
export async function beginWindowsUpdateSession(localAppData: string | undefined, version: string): Promise<UpdateWindowSession | null> {
  if (!localAppData) return null;
  const root = join(localAppData, "Memmy", "update-window");
  const request = join(root, "active.json");
  try {
    const raw = await readFile(request, "utf8");
    const { token, targetVersion } = JSON.parse(raw);
    if (typeof token !== "string" || !/^[a-f0-9]{32}$/.test(token) || typeof targetVersion !== "string") return null;
    const current = normalizeWindowsUpdateVersion(version);
    if (!current || normalizeWindowsUpdateVersion(targetVersion) !== current) return null;
    const reply = async (status: "ready" | "failed") => {
      const active = await readFile(request, "utf8").catch((error: NodeJS.ErrnoException) => {
        // The hidden prompt may have stopped listening during a slow startup.
        // Keep failures observable so the desktop can show its own error.
        if (status === "ready" && error.code === "ENOENT") return null;
        throw error;
      });
      if (active === null) return;
      if (active !== raw) throw new Error("Windows update request changed");
      await writeFile(join(root, token + ".result"), status, { flag: "wx" });
    };
    return createUpdateWindowSession(() => reply("ready"), () => reply("failed"));
  } catch {
    // A normal launch has no pending request. Missing or invalid UI data
    // must never block the desktop or change installer recovery.
    return null;
  }
}
