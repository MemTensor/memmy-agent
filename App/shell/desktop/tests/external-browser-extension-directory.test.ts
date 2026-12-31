import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveExternalBrowserExtensionDirectory } from "../src/main/external-browser-extension-directory.js";

it("locates a valid packaged extension on either desktop platform", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-ext-dir-"));
  try {
    const extension = path.join(root, "browser-extension");
    fs.mkdirSync(extension);
    fs.writeFileSync(path.join(extension, "manifest.json"), JSON.stringify({ manifest_version: 3 }));
    fs.writeFileSync(path.join(extension, "background.js"), "");
    expect(resolveExternalBrowserExtensionDirectory(root)).toBe(extension);
    fs.rmSync(path.join(extension, "background.js"));
    expect(resolveExternalBrowserExtensionDirectory(root)).not.toBe(extension);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("uses the staged dev extension only for source runs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-ext-dir-"));
  const write = (directory: string) => {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify({ manifest_version: 3 }));
    fs.writeFileSync(path.join(directory, "background.js"), "");
  };
  try {
    const resources = path.join(root, "resources");
    const staged = path.join(root, "profile", "browser-extension");
    fs.mkdirSync(resources);
    write(staged);
    expect(resolveExternalBrowserExtensionDirectory(resources, { MEMMY_DEV_BROWSER_EXTENSION_DIR: staged })).toBe(staged);
    // A relative or invalid override falls back to the source extension.
    expect(resolveExternalBrowserExtensionDirectory(resources, { MEMMY_DEV_BROWSER_EXTENSION_DIR: "profile/browser-extension" })).not.toBe(staged);
    expect(resolveExternalBrowserExtensionDirectory(resources, { MEMMY_DEV_BROWSER_EXTENSION_DIR: path.join(root, "missing") })).toMatch(/extensions[\\/]memmy-browser$/);
    // An installed app keeps its packaged extension even if the variable is present.
    write(path.join(resources, "browser-extension"));
    expect(resolveExternalBrowserExtensionDirectory(resources, { MEMMY_DEV_BROWSER_EXTENSION_DIR: staged })).toBe(path.join(resources, "browser-extension"));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
