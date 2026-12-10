import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function isExternalBrowserExtensionDirectory(directory: string): boolean {
  try {
    if (!fs.statSync(directory).isDirectory()) return false;
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
    return manifest?.manifest_version === 3 && fs.statSync(path.join(directory, "background.js")).isFile();
  } catch { return false; }
}

/** Locate the load-unpacked folder in installed Mac/Windows apps and dev builds. */
export function resolveExternalBrowserExtensionDirectory(resourcesPath: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const packaged = path.join(resourcesPath, "browser-extension");
  if (isExternalBrowserExtensionDirectory(packaged)) return packaged;
  // Source runs only: scripts/dev-self-test.mjs --browser-extension dev stages a copy that
  // reaches the isolated dev Host. Installed apps always use their packaged folder above.
  const development = env.MEMMY_DEV_BROWSER_EXTENSION_DIR;
  if (development && path.isAbsolute(development) && isExternalBrowserExtensionDirectory(development)) return development;
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
    "..", "..", "extensions", "memmy-browser");
  return isExternalBrowserExtensionDirectory(source) ? source : null;
}
