import { readFileSync } from "node:fs";

/** Installed packages carry their build identity; development checkouts do not. */
const metadata = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../../memory-runtime.json", import.meta.url), "utf8")) as {
      buildId?: unknown;
      windowsCrtSha256?: unknown;
    };
  } catch {
    return undefined;
  }
})();

function digest(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

export const MEMORY_RUNTIME_BUILD_ID = digest(metadata?.buildId);
export const WINDOWS_CRT_SHA256 = digest(metadata?.windowsCrtSha256);
