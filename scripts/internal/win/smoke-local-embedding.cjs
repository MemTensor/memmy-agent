// Run under the packaged x64 Electron host with ELECTRON_RUN_AS_NODE=1.
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { dirname, join } = require("node:path");

async function smoke() {
  const app = dirname(process.execPath);
  const runtime = join(app, "resources", "memory-runtime");
  const load = createRequire(join(runtime, "package.json"));
  const { env, pipeline } = load("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.useFSCache = false;
  env.localModelPath = join(runtime, "embedding-models");
  const embed = await pipeline("feature-extraction", process.argv[2], {
    device: "cpu", dtype: "q8", local_files_only: true
  });
  const result = await embed("Memmy offline embedding check", { pooling: "mean", normalize: true });
  assert.ok(result.data.length && result.data.every(Number.isFinite));
  if (process.argv[2] === "Xenova/all-MiniLM-L6-v2") assert.deepEqual(result.dims, [1, 384]);
  const bge = await pipeline("feature-extraction", "Xenova/bge-small-zh-v1.5", {
    device: "cpu", dtype: "q8", local_files_only: true
  });
  const semantic = await bge("离线中文检索", { pooling: "cls", normalize: true });
  assert.deepEqual(semantic.dims, [1, 512]);
  assert.ok(Math.abs(Math.hypot(...semantic.data) - 1) < 1e-5);
  await bge.dispose();
  await embed.dispose();
  const crt = process.report.getReport().sharedObjects.find(file => /[\\/]msvcp140\.dll$/i.test(file));
  assert.ok(crt, "MSVCP140.dll was not loaded");
  const directory = dirname(crt.replace(/^\\\\\?\\/, "")).toLowerCase();
  const binding = join(runtime, "node_modules/onnxruntime-node/bin/napi-v3/win32/x64");
  assert.ok([app, binding].some(path => path.toLowerCase() === directory), `Unexpected MSVCP140.dll: ${crt}`);
  console.log("Verified offline CPU embedding", result.dims, crt);
}

smoke().catch(error => { console.error(error); process.exitCode = 1; });
