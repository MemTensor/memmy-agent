#!/usr/bin/env node

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { CRT_FILES, CRT_SHA256, ORT_DIR } from "./windows-crt.mjs";
import { memoryRuntimeBuildIdentity } from "../shared/memory-runtime-build-identity.mjs";
import { dirname, resolve } from "node:path";

const [sourcePackagePath, runtimePackagePath, runtimeMetadataPath] = process.argv.slice(2);
if (!sourcePackagePath || !runtimePackagePath || !runtimeMetadataPath) {
  throw new Error(
    "Usage: create-memory-runtime-manifest.mjs <source-package> <runtime-package> <runtime-metadata>",
  );
}

const sourcePackage = JSON.parse(await readFile(sourcePackagePath, "utf8"));
const dependencies = { ...(sourcePackage.dependencies ?? {}) };
delete dependencies["@memmy/agent-source-core"];

const runtimePackage = {
  name: "@memmy/packaged-memory-runtime",
  version: sourcePackage.version,
  private: true,
  type: "module",
  dependencies,
};
// A changed native payload must also replace a running same-version Memory service.
const identity = await memoryRuntimeBuildIdentity(resolve(dirname(sourcePackagePath), ".."));
const runtimeMetadata = {
  ...identity,
  windowsCrtSha256: CRT_SHA256,
  buildId: createHash("sha256").update(JSON.stringify([identity.buildId, CRT_SHA256, ORT_DIR, CRT_FILES])).digest("hex"),
  version: sourcePackage.version,
  protocolVersion: 1,
  target: "windows-x64",
  entrypoint: "dist/src/server/index.js",
  viewer: "dist/viewer/index.html",
};

await Promise.all([
  mkdir(dirname(runtimePackagePath), { recursive: true }),
  mkdir(dirname(runtimeMetadataPath), { recursive: true }),
]);
await Promise.all([
  writeFile(runtimePackagePath, `${JSON.stringify(runtimePackage, null, 2)}\n`),
  writeFile(runtimeMetadataPath, `${JSON.stringify(runtimeMetadata, null, 2)}\n`),
]);
