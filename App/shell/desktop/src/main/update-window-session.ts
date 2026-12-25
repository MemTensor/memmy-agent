import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeWindowsUpdateVersion } from "./windows-update-validation.js";

interface UpdateWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  webContents: { id: number; isDestroyed(): boolean };
}

export interface UpdateWindowSession {
  handoffToSplash?(): Promise<boolean>;
  confirm(window: UpdateWindow, ready: ReadonlySet<number>): Promise<boolean>;
  fail?(): Promise<void>;
}

// The native window deletes this attempt's request only after hiding itself.
// Never stall boot or cover an older observer that cannot acknowledge it.
export async function waitForUpdateWindowToHide(request: string): Promise<boolean> {
  await writeFile(request, "", { flag: "wx" });
  for (let i = 0; i < 80; i++) {
    await delay(25);
    try {
      await stat(request);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }
  return false;
}

// The renderer and the native window can become ready in either order.
export function createUpdateWindowSession(
  handoffToSplash: UpdateWindowSession["handoffToSplash"],
  acknowledge: () => Promise<void>,
  fail?: () => Promise<void>
): UpdateWindowSession {
  let sent = false;
  return {
    handoffToSplash,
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
    const ensureCurrent = async () => {
      if (await readFile(request, "utf8") !== raw) throw new Error("Windows update request changed");
    };
    const reply = async (status: "ready" | "failed") => {
      await ensureCurrent();
      await writeFile(join(root, token + ".result"), status, { flag: "wx" });
    };
    return createUpdateWindowSession(async () => {
      await ensureCurrent();
      return waitForUpdateWindowToHide(join(root, token + ".splash"));
    }, () => reply("ready"), () => reply("failed"));
  } catch {
    // A normal launch has no pending request. Missing or invalid UI data
    // must never block the desktop or change installer recovery.
    return null;
  }
}
