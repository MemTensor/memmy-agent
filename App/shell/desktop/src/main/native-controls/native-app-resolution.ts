import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
export type NativeAppIdentity = { platform: "darwin" | "win32"; appId: string; displayName: string };

/** Produced only by Desktop from the bundled resolver's OS metadata. It is never
 * copied from tool arguments, renderer IPC or an engine's claimed executable. */
export interface NativeAuthorizationTarget {
  executablePath: string;
  app?: NativeAppIdentity;
}
export interface ResolvedNativeApp extends NativeAuthorizationTarget {
  app: NativeAppIdentity;
  pid?: number;
  fingerprint: string;
}
export function nativeExecutableTarget(binary: string): NativeAuthorizationTarget & { fingerprint: string } {
  if (!path.isAbsolute(binary) || binary.includes("\0")) throw Error("Native executable must have an absolute path");
  const executablePath = realpathSync(binary), stat = statSync(executablePath);
  if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o111) === 0)) throw Error("Native executable is unavailable");
  return { executablePath, fingerprint: JSON.stringify([executablePath, stat.dev, stat.ino, stat.size, stat.mtimeMs]) };
}
export class NativeAppResolutionError extends Error {
  constructor(readonly status: "ambiguous" | "blocked" | "not-found" | "unavailable") {
    super("Native app executable could not be resolved uniquely");
  }
}

export async function resolveNativeApp(binary: string, query: string, platform: NodeJS.Platform): Promise<ResolvedNativeApp> {
  return queryInstalledApp(binary, query, platform, "resolve-app");
}

/** Only used by the macOS display controller. Never accept a resolver mode from IPC or a model. */
export async function resolveSideDiveApp(binary: string, query: string): Promise<ResolvedNativeApp> {
  return queryInstalledApp(binary, query, "darwin", "side-dive-resolve-app");
}

async function queryInstalledApp(binary: string, query: string, platform: NodeJS.Platform,
  command: "resolve-app" | "side-dive-resolve-app"): Promise<ResolvedNativeApp> {
  const { stdout } = await promisify(execFile)(binary, [command, "--query", query], { timeout: 25_000, maxBuffer: 16_384, windowsHide: true });
  const result = JSON.parse(stdout) as Record<string, unknown>, app = result.app as Record<string, unknown> | undefined;
  if (result.platform === platform && (result.status === "ambiguous" || result.status === "blocked" ||
      result.status === "not-found" || result.status === "unavailable")) throw new NativeAppResolutionError(result.status);
  if (result.status !== "resolved" || result.platform !== platform || !["darwin", "win32"].includes(platform) || !app
    || typeof app.appId !== "string" || !/^[\w.!-]{1,256}$/.test(app.appId)
    || typeof app.displayName !== "string" || !app.displayName.trim() || app.displayName.length > 256
    || typeof app.executablePath !== "string") throw Error("Native app executable could not be resolved uniquely");
  const file = nativeExecutableTarget(app.executablePath);
  if (result.pid !== undefined && (!Number.isSafeInteger(result.pid) || Number(result.pid) <= 0)) throw Error("Invalid native app process identity");
  return { ...file, app: { platform: platform as "darwin" | "win32", appId: app.appId, displayName: app.displayName },
    ...(result.pid === undefined ? {} : { pid: Number(result.pid) }) };
}
export function assertSameNativeApp(before: ResolvedNativeApp, after: ResolvedNativeApp): void {
  if (before.fingerprint !== after.fingerprint || before.app.platform !== after.app.platform
    || before.app.appId !== after.app.appId || before.pid !== after.pid) throw Error("Native app executable changed during authorization; no action was dispatched");
}
