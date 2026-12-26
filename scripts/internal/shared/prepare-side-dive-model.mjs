// Desktop only. Pin the tokenizer and weights together. Never fetch at runtime.
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const model = "Xenova/bge-small-zh-v1.5";
const revision = "75c43b069aac4d136ba6bc1122f995fedcfd2781";
const hashes = {
  "config.json": "d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f",
  "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
  "tokenizer_config.json": "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a",
  "onnx/model_quantized.onnx": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc"
};
const root = resolve(process.argv[2], model);
const source = process.env.MEMMY_SIDEDIVE_MODEL_SOURCE_DIR || process.env.MEMMY_EMBEDDING_MODEL_SOURCE_DIR;
const host = process.env.MEMMY_EMBEDDING_MODEL_REMOTE_HOST || process.env.HF_ENDPOINT;
await mkdir(join(root, "onnx"), { recursive: true });
for (const [name, expected] of Object.entries(hashes)) {
  let data;
  if (source) {
    try { data = await readFile(join(source, model, name)); }
    catch (error) { if (error.code !== "ENOENT" || process.env.MEMMY_SIDEDIVE_MODEL_SOURCE_DIR) throw error; }
  }
  if (!data) {
    for (const base of host ? [host] : ["https://huggingface.co", "https://hf-mirror.com"]) {
      try {
        const response = await fetch(base.replace(/\/+$/, "") + "/" + model + "/resolve/" + revision + "/" + name,
          { signal: AbortSignal.timeout(90000) });
        if (response.ok) { data = Buffer.from(await response.arrayBuffer()); break; }
      } catch (error) { console.warn(name, error.message); }
    }
  }
  if (!data || createHash("sha256").update(data).digest("hex") !== expected)
    throw new Error("Missing or incompatible SideDive BGE asset " + name);
  await writeFile(join(root, name), data);
}
console.log("Verified SideDive BGE Q8", revision);
