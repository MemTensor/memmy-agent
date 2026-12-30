import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const tokenArgument = "--memmy-update-ready-token";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

async function matches(file: string, value: string): Promise<boolean> {
  return (await readFile(file, "utf8").catch(() => "")).trim() === value;
}

/** Only quit after our own helper owns the lock and can finish the handoff. */
export async function waitForMacUpdateHelper(helper: ChildProcess, lock: string, token: string): Promise<void> {
  const session = join(lock, `session-${token}`);
  let failure: Error | undefined;
  helper.once("error", error => { failure = error; });
  for (let i = 0; i < 40; i += 1) {
    if (failure) throw failure;
    if (helper.exitCode !== null || helper.signalCode !== null) throw new Error("Memmy update helper exited before handoff");
    if (await matches(join(session, "helper-started"), token)) {
      await writeFile(join(session, "handoff"), token, { flag: "wx" });
      return;
    }
    await delay(50);
  }
  throw new Error("Memmy update helper handoff timed out");
}

/** Atomically claim the helper's reopen offer before it commits to a silent exit. */
export async function requestMacUpdateReopen(lock: string): Promise<boolean> {
  if (!existsSync(lock)) return false;
  try {
    // A dead helper may have left an offer behind. Never exit the desktop for that offer.
    const owner = Number(await readFile(join(lock, "owner"), "utf8"));
    if (!Number.isSafeInteger(owner) || owner <= 0) return false;
    process.kill(owner, 0);
  } catch {
    return false;
  }
  try {
    await rename(join(lock, "accept-reopen"), join(lock, "reopen-requested"));
    return true;
  } catch {
    return existsSync(join(lock, "reopen-requested"));
  }
}

export function macUpdateFailed(marker: string, file: string): Promise<boolean> {
  return matches(`${marker}.failed`, file);
}

export async function consumeMacUpdateWarning(marker: string): Promise<boolean> {
  return unlink(`${marker}.notify`).then(() => true, () => false);
}

interface UpdateWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  webContents: { id: number; isDestroyed(): boolean };
}

/** The helper owns the session directory. Never take a filesystem path from argv. */
export async function beginMacUpdateSession(argv: string[], lock: string, version: string) {
  const index = argv.indexOf(tokenArgument);
  if (index < 0) return null;
  // A subsequent permission restart must not reuse the one-shot update token.
  const token = argv.splice(index, 2)[1];
  if (!token || !uuid.test(token)) throw new Error("Invalid Mac update token");
  const session = join(lock, `session-${token}`);
  if (!await matches(join(session, "helper-started"), token)
      || !await matches(join(session, "target-version"), version)) {
    throw new Error("Mac update session or target version mismatch");
  }
  // Boot can start data migrations. From this point the helper cannot safely downgrade.
  await writeFile(join(session, "data-started"), token, { flag: "wx" });
  let sent = false;
  return async (window: UpdateWindow, ready: ReadonlySet<number>): Promise<boolean> => {
    if (sent || window.isDestroyed() || !window.isVisible() || window.isMinimized()
        || window.webContents.isDestroyed() || !ready.has(window.webContents.id)) return false;
    sent = true;
    await writeFile(join(session, "app-ready"), token, { flag: "wx" });
    return true;
  };
}
