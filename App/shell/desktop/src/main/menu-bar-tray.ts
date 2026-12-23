import { existsSync } from "node:fs";
import path from "node:path";
import { nativeImage, type NativeImage } from "electron";
/** Keep the @2x image beside the base PNG so Electron loads both representations. */
export function loadMacMenuBarIcon(resourcesPath: string, buildPath: string): NativeImage | null {
  if (typeof nativeImage.createFromPath !== "function") return null;
  const packagedPath = path.join(resourcesPath, "MenuBarIconTemplate.png");
  const image = nativeImage.createFromPath(existsSync(packagedPath)
    ? packagedPath
    : path.join(buildPath, "MenuBarIconTemplate.png"));
  if (image.isEmpty()) return null;
  image.setTemplateImage(true);
  return image;
}
