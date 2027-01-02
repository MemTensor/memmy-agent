import { app, nativeImage } from "electron";
import { join } from "node:path";

export async function systemFileIcon(filePath: string, platform = process.platform): Promise<string | null> {
  const mac = platform === "darwin";
  try {
    if (mac && filePath === "/System/Library/CoreServices/Finder.app") {
      // Launch Services can return the generic application icon for Finder.
      const image = await nativeImage
        .createThumbnailFromPath(join(filePath, "Contents/Resources/Finder.icns"), { width: 32, height: 32 })
        .catch(() => null);
      if (image && !image.isEmpty()) return image.toDataURL();
    }
    // Chromium's macOS icon loader traps on LARGE before JS can handle an error.
    const icon = await app.getFileIcon(filePath, { size: mac ? "normal" : "large" });
    return icon.isEmpty() ? null : icon.toDataURL();
  } catch {
    return null;
  }
}
