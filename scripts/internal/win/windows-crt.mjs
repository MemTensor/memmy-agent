import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// VS 2022 v143 release CRT, from Microsoft's VisualStudio.vsman. ORT 1.21 needs MSVC >= 14.40.
export const CRT_SHA256 = "4aaf54db0bfc9435f7c3660e1a00237a4b556042bfeea64bde44c2e0194e6ee5";
const url = `https://download.visualstudio.microsoft.com/download/pr/45d3b8dd-bced-4b37-9974-142f748d710c/${CRT_SHA256}/Microsoft.VC.14.44.17.14.CRT.Redist.X64.base.vsix`;
const prefix = "Contents/VC/Redist/MSVC/14.44.35112/x64/Microsoft.VC143.CRT/";
export const CRT_FILES = ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"];
export const ORT_DIR = "node_modules/onnxruntime-node/bin/napi-v3/win32/x64";

async function readArchive() {
  if (process.env.MEMMY_WINDOWS_CRT_VSIX) return readFile(process.env.MEMMY_WINDOWS_CRT_VSIX);
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Downloading Windows CRT failed: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

export async function stageWindowsCrt(runtime, bytes) {
  if (createHash("sha256").update(bytes).digest("hex") !== CRT_SHA256) {
    throw new Error("Windows CRT archive does not match the pinned Microsoft SHA-256");
  }
  const require = createRequire(new URL("../../../App/memmy-agent/package.json", import.meta.url));
  const archive = await require("jszip").loadAsync(bytes);
  const directory = join(runtime, ORT_DIR);
  for (const name of CRT_FILES) {
    const file = archive.file(prefix + name);
    if (!file) throw new Error(`Missing Windows CRT file: ${name}`);
    await writeFile(join(directory, name), await file.async("nodebuffer"));
  }
}

export async function verifyWindowsCrt(runtime, unpacked) {
  for (const name of CRT_FILES) {
    const staged = await readFile(join(runtime, ORT_DIR, name));
    for (const dir of [unpacked, join(unpacked, "resources/memory-runtime", ORT_DIR)]) {
      const path = join(dir, name);
      if (!staged.length || !staged.equals(await readFile(path))) {
        throw new Error(`Packaged Windows CRT differs from staged file: ${path}`);
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command, runtime, unpacked] = process.argv;
  if (command === "stage" && runtime) await stageWindowsCrt(runtime, await readArchive());
  else if (command === "verify" && runtime && unpacked) await verifyWindowsCrt(runtime, unpacked);
  else throw new Error("Usage: windows-crt.mjs stage <runtime> | verify <runtime> <unpacked>");
}
