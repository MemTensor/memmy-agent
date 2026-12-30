import { z } from "zod";
import { NativeAppResolutionError, type ResolvedNativeApp } from "../native-controls/native-app-resolution.js";

// A display command names one installed application. There are no URL,
// document, argument, path, environment or shell fields in this operation.
export const applicationName = z.string().trim().min(1).max(256)
  .regex(/^(?![-.~])(?=.*[\p{L}\p{N}])[^/\\:\p{Cc}\p{Cf}]+$/u);

export async function installedApplication(resolve: (name: string) => Promise<ResolvedNativeApp>, value: unknown, signal: AbortSignal) {
  const name = applicationName.safeParse(value);
  if (!name.success || signal.aborted) return { ok: false as const, reason: "invalid_application" };
  try {
    const target = await resolve(name.data);
    if (signal.aborted) return { ok: false as const, reason: "changed" };
    return { ok: true as const, app: target.app.appId, executable: target.executablePath };
  } catch (error) {
    const status = error instanceof NativeAppResolutionError ? error.status : "unavailable";
    return { ok: false as const, reason: "application_" + status.replace("-", "_") };
  }
}
