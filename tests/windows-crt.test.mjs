import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, expect, it } from "vitest";
import { CRT_FILES, ORT_DIR, stageWindowsCrt, verifyWindowsCrt } from "../scripts/internal/win/windows-crt.mjs";

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("rejects unpinned archives before extracting DLLs", async () => {
  await expect(stageWindowsCrt("unused", Buffer.from("wrong release"))).rejects.toThrow(/SHA-256/);
});

it.each(["win", "win.unsigned"])("ships the same CRT for the %s host and extracted Memory service", variant => {
  const config = parse(readFileSync(new URL(`../App/shell/desktop/electron-builder.${variant}.yml`, import.meta.url), "utf8"));
  expect(config.extraFiles).toContainEqual({ from: `dist/runtime/memory/${ORT_DIR}`, to: ".", filter: CRT_FILES });
  expect(config.extraResources).toContainEqual({
    from: "dist/runtime/memory/node_modules", to: "memory-runtime/node_modules", filter: ["**/*"]
  });
});

it("rejects a partial or mismatched installation even when ONNX itself exists", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-crt-"));
  roots.push(root);
  const staged = join(root, "stage");
  const unpacked = join(root, "unpacked");
  const binding = join(unpacked, "resources/memory-runtime", ORT_DIR);
  for (const directory of [join(staged, ORT_DIR), unpacked, binding]) {
    mkdirSync(directory, { recursive: true });
    for (const file of CRT_FILES) writeFileSync(join(directory, file), file);
  }
  await verifyWindowsCrt(staged, unpacked);
  writeFileSync(join(binding, "msvcp140.dll"), "old");
  await expect(verifyWindowsCrt(staged, unpacked)).rejects.toThrow(/msvcp140/);
  rmSync(join(unpacked, "msvcp140.dll"));
  await expect(verifyWindowsCrt(staged, unpacked)).rejects.toThrow(/ENOENT/);
});
