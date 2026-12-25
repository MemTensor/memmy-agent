import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createUpdateWindowSession, waitForUpdateWindowToHide } from "./update-window-session.js";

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

/** Claim the reopen offer and identify the same live installer to the progress window. */
export async function requestMacUpdateReopen(lock: string): Promise<number | null> {
  if (!existsSync(lock)) return null;
  let owner: number;
  try {
    // A dead helper may have left an offer behind. Never exit the desktop for that offer.
    owner = Number(await readFile(join(lock, "owner"), "utf8"));
    if (!Number.isSafeInteger(owner) || owner <= 0) return null;
    process.kill(owner, 0);
  } catch {
    return null;
  }
  try {
    await rename(join(lock, "accept-reopen"), join(lock, "reopen-requested"));
    return owner;
  } catch {
    return existsSync(join(lock, "reopen-requested")) ? owner : null;
  }
}

export function macUpdateFailed(marker: string, file: string): Promise<boolean> {
  return matches(`${marker}.failed`, file);
}

export async function consumeMacUpdateWarning(marker: string): Promise<boolean> {
  return unlink(`${marker}.notify`).then(() => true, () => false);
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
  return createUpdateWindowSession(
    existsSync(join(session, "progress-visible"))
      ? () => waitForUpdateWindowToHide(join(session, "splash-ready"))
      : undefined,
    () => writeFile(join(session, "app-ready"), token, { flag: "wx" })
  );
}
