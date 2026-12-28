import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Keep the upstream behavior for every installer that doesn't opt into this hook.
const templatePath = process.argv[2] ?? fileURLToPath(
  new URL("../../../node_modules/app-builder-lib/templates/nsis/include/installer.nsh", import.meta.url)
);
const source = readFileSync(templatePath, "utf8");
const eol = source.includes("\r\n") ? "\r\n" : "\n";
const original = '      !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\\${APP_INSTALLER_STORE_FILE}"';
const replacement = [
  "      !ifmacrodef MemmyCacheInstaller",
  "        !insertmacro MemmyCacheInstaller",
  "      !else",
  original,
  "      !endif"
].join(eol);

if (!source.includes(replacement)) {
  if (source.includes("MemmyCacheInstaller") || source.split(eol).filter((line) => line === original).length !== 1) {
    throw new Error("Unexpected electron-builder installer cache block in " + templatePath);
  }
  writeFileSync(templatePath, source.replace(original, () => replacement));
}
