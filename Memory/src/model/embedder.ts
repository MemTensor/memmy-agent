import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { EmbeddingConfig } from "../config/index.js";
import { createMemoryLogger, memoryErrorFields } from "../logging/logger.js";
import { stableHash } from "../utils/id.js";
import { interactiveModelSignal } from "./request-scope.js";
import { bearer, postJsonWithRetry, trimTrailingSlash } from "./http.js";
import {
  aggregateOpenAiEmbeddingVectors,
  planOpenAiEmbeddingInputs
} from "./openai-embedding-inputs.js";
import {
  HttpByokTokenUsageRecorder,
  extractModelTokenUsage,
  type MemoryModelUsageEvent,
  type MemoryTokenUsageSink
} from "./token-usage.js";
import type { Embedder, ModelStatus } from "./types.js";

const logger = createMemoryLogger("embedding");

interface OpenAiEmbeddingResponse {
  data?: Array<{ embedding?: number[] }>;
  usage?: Record<string, unknown>;
}

interface GeminiEmbeddingResponse {
  embeddings?: Array<{ values?: number[] }>;
  usageMetadata?: Record<string, unknown>;
}

interface CohereEmbeddingResponse {
  embeddings?: number[][] | { float?: number[][] };
  meta?: {
    billed_units?: {
      input_tokens?: number;
      output_tokens?: number;
    };
  };
}

type FeatureExtractor = (text: string | string[], options?: Record<string, unknown>) => Promise<{ data?: ArrayLike<number> | Iterable<number> }>;
type PipelineFn = (task: string, model: string, options?: Record<string, unknown>) => Promise<unknown>;
interface TransformersModule {
  env: {
    allowLocalModels?: boolean;
    allowRemoteModels?: boolean;
    cacheDir: string | null;
    localModelPath?: string;
  };
  pipeline: PipelineFn;
}

const DEFAULT_LOCAL_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
const EMBEDDED_EMBEDDING_MODEL_ROOT = "embedding-models";

// Transformers.js uses shared environment variables during construction. Serialize
// initialization only. Inference and disposal are independent for each model.
export const sideDiveEmbedding = { provider: "local", model: "Xenova/bge-small-zh-v1.5" } as const;
export type WordPieceTokenizer = {
  encode(text: string, options?: { add_special_tokens: boolean }): number[];
  normalizer(text: string): string;
  pre_tokenizer(text: string): string[];
  model(words: string[]): string[];
};
type LocalModel = FeatureExtractor & { tokenizer: WordPieceTokenizer; dispose?(): Promise<void> };
const extractors = new Map<string, Promise<LocalModel>>();
let initializing = Promise.resolve();
let hosts = 0;
const active = new Set<Promise<unknown>>();

export function retainLocalModels() {
  hosts++;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (--hosts) return;
    while (active.size) await Promise.allSettled([...active]);
    if (hosts) return;
    const current = [...extractors.values()];
    extractors.clear();
    await Promise.allSettled(current.map(async model => (await model).dispose?.()));
  };
}

async function runLocal<T>(model: string, run: (extract: LocalModel) => Promise<T>) {
  const job = ensureLocalExtractor(model).then(run);
  active.add(job);
  try { return await job; } finally { active.delete(job); }
}

export async function sideDiveTokenizer() {
  if (!resolveEmbeddedEmbeddingModelRoot(sideDiveEmbedding.model)) throw Error("BGE not bundled");
  return runLocal(sideDiveEmbedding.model, async model => model.tokenizer);
}

export async function embedSideDiveQuery(text: string): Promise<number[] | undefined> {
  if (!resolveEmbeddedEmbeddingModelRoot(sideDiveEmbedding.model)) return;
  const vectors = await embedSideDivePassages([text]);
  if (vectors[0]) return Array.from(vectors[0]);
}

export async function embedSideDivePassages(texts: string[]): Promise<Float32Array[]> {
  if (!texts.length || !resolveEmbeddedEmbeddingModelRoot(sideDiveEmbedding.model)) return [];
  return runLocal(sideDiveEmbedding.model, async extract => {
    if (texts.some(text => extract.tokenizer.encode(text).length > 512)) throw Error("BGE input overflow");
    const result = await extract(texts, { pooling: "cls", normalize: true });
    const values = result.data && Float32Array.from(Array.from(result.data));
    if (!values || values.length !== texts.length * 512 || !values.every(Number.isFinite)) return [];
    return texts.map((_, i) => values.slice(i * 512, (i + 1) * 512));
  });
}

export interface CreateEmbedderOptions {
  onBudgetedUsage?: (event: MemoryModelUsageEvent) => void;
  usageRecorder?: MemoryTokenUsageSink;
}

export function createEmbedder(config: EmbeddingConfig, options: CreateEmbedderOptions = {}): Embedder {
  return new HttpEmbedder(config, options);
}

class HttpEmbedder implements Embedder {
  private readonly cache = new Map<string, number[]>();
  private lastOkAt: string | undefined;
  private lastError: string | undefined;
  private readonly usageRecorder: MemoryTokenUsageSink;

  constructor(readonly config: EmbeddingConfig, options: CreateEmbedderOptions = {}) {
    this.usageRecorder = options.usageRecorder ?? new HttpByokTokenUsageRecorder({
      onBudgetedUsage: options.onBudgetedUsage
    });
  }

  isRemote(): boolean {
    return this.config.provider !== "local";
  }

  async embedOne(text: string, role: "query" | "document" = "document"): Promise<number[]> {
    const [vector] = await this.embed([text], role);
    if (!vector) {
      throw new Error(`${this.config.provider} embedding provider returned no vector`);
    }
    return vector;
  }

  async embed(texts: string[], role: "query" | "document" = "document"): Promise<number[][]> {
    if (this.config.selectionError) {
      throw Object.assign(new Error("Assigned embedding model is unavailable"), {
        code: this.config.selectionError,
        actualModelContext: this.config.actualModelContext
      });
    }
    if (texts.length === 0) return [];
    const out = new Array<number[]>(texts.length);
    const missing: Array<{ text: string; index: number }> = [];

    for (let index = 0; index < texts.length; index += 1) {
      const text = texts[index] ?? "";
      const key = this.cacheKey(text, role);
      const cached = this.config.cache ? this.cache.get(key) : undefined;
      if (cached) {
        out[index] = cached;
      } else {
        missing.push({ text, index });
      }
    }

    if (missing.length > 0) {
      const vectors = this.isRemote()
        ? await this.embedRemote(missing.map((item) => item.text), role)
        : await this.embedLocal(missing.map((item) => item.text), role);
      for (let index = 0; index < missing.length; index += 1) {
        const item = missing[index]!;
        const rawVector = vectors[index];
        if (!rawVector) {
          throw new Error(`${this.config.provider} embedding row ${index} is missing vector`);
        }
        const vector = this.postProcess(rawVector);
        out[item.index] = vector;
        if (this.config.cache) {
          this.cache.set(this.cacheKey(item.text, role), vector);
        }
      }
    }

    return out;
  }

  status(): ModelStatus {
    return {
      provider: this.config.provider,
      model: this.config.model,
      configured: this.isRemote()
        ? Boolean(this.config.model && (this.config.apiKey || this.config.endpoint))
        : Boolean(this.config.model),
      remote: this.isRemote(),
      lastOkAt: this.lastOkAt,
      lastError: this.lastError
    };
  }

  private async embedRemote(texts: string[], role: "query" | "document"): Promise<number[][]> {
    const startedAt = Date.now();
    const fields = {
      provider: this.config.provider,
      model: this.config.model,
      role,
      batchSize: texts.length
    };
    logger.debug("request.started", fields);
    try {
      const vectors = await this.embedRemoteOnce(texts, role);
      this.lastOkAt = new Date().toISOString();
      this.lastError = undefined;
      logger.info("request.succeeded", { ...fields, durationMs: Date.now() - startedAt });
      return vectors;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      logger.error("request.failed", {
        ...fields,
        durationMs: Date.now() - startedAt,
        ...memoryErrorFields(error)
      });
      throw error;
    }
  }

  private async embedLocal(texts: string[], role: "query" | "document"): Promise<number[][]> {
    const startedAt = Date.now();
    const fields = {
      provider: this.config.provider,
      model: this.config.model,
      role,
      batchSize: texts.length
    };
    logger.debug("request.started", fields);
    try {
      const model = this.config.model || DEFAULT_LOCAL_EMBEDDING_MODEL;

      const vectors: number[][] = [];
      for (const text of texts) {
        interactiveModelSignal()?.throwIfAborted();
        const result = await runLocal(model, extractor => extractor(text, { pooling: "mean", normalize: false }));
        interactiveModelSignal()?.throwIfAborted();
        if (!result.data) {
          throw new Error("local embedding extractor returned no data");
        }
        vectors.push(Array.from(result.data));
      }
      this.lastOkAt = new Date().toISOString();
      this.lastError = undefined;
      logger.info("request.succeeded", { ...fields, durationMs: Date.now() - startedAt });
      return vectors;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      logger.error("request.failed", {
        ...fields,
        durationMs: Date.now() - startedAt,
        ...memoryErrorFields(error)
      });
      throw error;
    }
  }

  private embedRemoteOnce(texts: string[], role: "query" | "document"): Promise<number[][]> {
    switch (this.config.provider) {
      case "openai_compatible":
        return this.embedOpenAiCompatible(texts, role);
      case "gemini":
        return this.embedGemini(texts, role);
      case "cohere":
        return this.embedCohere(texts, role);
      case "voyage":
        return this.embedOpenAiShape(texts, "voyage", this.config.endpoint || "https://api.voyageai.com/v1/embeddings", role);
      case "mistral":
        return this.embedOpenAiShape(texts, "mistral", this.config.endpoint || "https://api.mistral.ai/v1/embeddings", role);
      case "local":
        throw new Error("local embedding provider must use the local extractor");
    }
  }

  private async embedOpenAiCompatible(texts: string[], role: "query" | "document"): Promise<number[][]> {
    const base = trimTrailingSlash(this.config.endpoint || "https://api.openai.com/v1");
    const url = base.endsWith("/embeddings") ? base : `${base}/embeddings`;
    return this.embedOpenAiShape(texts, "openai_compatible", url, role);
  }

  private async embedOpenAiShape(texts: string[], provider: string, url: string, role: "query" | "document"): Promise<number[][]> {
    if (!this.config.apiKey && !this.config.endpoint) {
      throw new Error(`${provider} embedding provider requires apiKey or endpoint`);
    }
    const plan = provider === "openai_compatible"
      ? planOpenAiEmbeddingInputs(texts, this.config.model, this.config.maxInputTokens, this.config.maxInputBytes)
      : null;
    if (!plan) return this.requestOpenAiShape(texts, provider, url, role);

    const chunkVectors: number[][] = [];
    for (const batch of plan.batches) {
      chunkVectors.push(...await this.requestOpenAiShape(
        batch.map((chunk) => chunk.input),
        provider,
        url,
        role
      ));
    }
    return aggregateOpenAiEmbeddingVectors(plan, chunkVectors);
  }

  private async requestOpenAiShape(
    inputs: Array<string | number[]>,
    provider: string,
    url: string,
    role: "query" | "document"
  ): Promise<number[][]> {
    const response = await postJsonWithRetry<OpenAiEmbeddingResponse>({
      actualModelContext: this.config.actualModelContext,
      provider: this.config.sourceProvider ?? provider,
      operation: `embedding.${role}`,
      model: this.config.model,
      url,
      headers: {
        ...bearer(this.config.apiKey),
        ...(this.config.extraHeaders ?? {})
      },
      timeoutMs: this.config.timeoutMs,
      maxRetries: this.config.maxRetries,
      ...(this.config.sourceProvider === "memmy_account" ? { businessEnvelope: "memmy_account" as const } : {}),
      body: {
        model: this.config.model,
        input: inputs,
        ...(this.config.extraBody ?? {})
      }
    });
    const vectors = validateVectors(provider, response.data?.map((row) => row.embedding), inputs.length);
    this.recordEmbeddingUsage(response, provider, role);
    return vectors;
  }

  private async embedGemini(texts: string[], role: "query" | "document"): Promise<number[][]> {
    if (!this.config.apiKey) {
      throw new Error("gemini embedding provider requires apiKey");
    }
    const base = trimTrailingSlash(this.config.endpoint || "https://generativelanguage.googleapis.com/v1beta");
    const model = this.config.model || "text-embedding-004";
    const url = `${base}/models/${encodeURIComponent(model)}:batchEmbedContents?key=${encodeURIComponent(this.config.apiKey)}`;
    const response = await postJsonWithRetry<GeminiEmbeddingResponse>({
      actualModelContext: this.config.actualModelContext,
      provider: "gemini",
      operation: `embedding.${role}`,
      model,
      url,
      headers: this.config.extraHeaders,
      timeoutMs: this.config.timeoutMs,
      maxRetries: this.config.maxRetries,
      body: {
        requests: texts.map((text) => ({
          model: `models/${model}`,
          content: { parts: [{ text }] }
        })),
        ...(this.config.extraBody ?? {})
      }
    });
    const vectors = validateVectors("gemini", response.embeddings?.map((row) => row.values), texts.length);
    this.recordEmbeddingUsage(response, "gemini", role);
    return vectors;
  }

  private async embedCohere(texts: string[], role: "query" | "document"): Promise<number[][]> {
    if (!this.config.apiKey) {
      throw new Error("cohere embedding provider requires apiKey");
    }
    const url = this.config.endpoint || "https://api.cohere.com/v2/embed";
    const response = await postJsonWithRetry<CohereEmbeddingResponse>({
      actualModelContext: this.config.actualModelContext,
      provider: "cohere",
      operation: `embedding.${role}`,
      model: this.config.model || "embed-v4.0",
      url,
      headers: {
        ...bearer(this.config.apiKey),
        ...(this.config.extraHeaders ?? {})
      },
      timeoutMs: this.config.timeoutMs,
      maxRetries: this.config.maxRetries,
      body: {
        model: this.config.model || "embed-v4.0",
        texts,
        input_type: role === "query" ? "search_query" : "search_document",
        embedding_types: ["float"],
        ...(this.config.extraBody ?? {})
      }
    });
    const vectors = Array.isArray(response.embeddings)
      ? response.embeddings
      : response.embeddings?.float;
    const validated = validateVectors("cohere", vectors, texts.length);
    this.recordEmbeddingUsage(cohereUsagePayload(response), "cohere", role);
    return validated;
  }

  private postProcess(vector: number[]): number[] {
    if (!this.config.normalize) return vector;
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    return norm > 0 ? vector.map((value) => value / norm) : vector;
  }

  private cacheKey(text: string, role: string): string {
    return stableHash(`${this.config.provider}:${this.config.model}:${role}:${text}`);
  }

  private recordEmbeddingUsage(response: unknown, provider: string, role: "query" | "document"): void {
    this.usageRecorder.record({
      kind: "embedding",
      operation: `embedding.${role}`,
      provider,
      model: this.config.model,
      endpoint: this.config.endpoint,
      actualModelContext: this.config.actualModelContext,
      usage: extractModelTokenUsage(response),
      metadata: { role }
    });
  }
}

function ensureLocalExtractor(model: string): Promise<LocalModel> {
  const cached = extractors.get(model);
  if (cached) return cached;
  const loading = initializing.then(async () => {
    // pkg's ESM runtime does not provide a dynamic-import callback.  Use the
    // package's CommonJS export only for the single-file build while keeping
    // the lazy ESM import in normal Node/Vitest execution (and its mocks).
    const mod = (process as NodeJS.Process & { pkg?: unknown }).pkg
      ? createRequire(import.meta.url)("@huggingface/transformers")
      : await import("@huggingface/transformers");
    const transformers = mod as unknown as TransformersModule;
    transformers.env.cacheDir = join(homedir(), ".memmy", "memory-service", "model-cache");
    transformers.env.allowLocalModels = true;
    transformers.env.allowRemoteModels = true;
    const pipelineOptions: Record<string, unknown> = {
      dtype: "q8",
      device: "cpu"
    };
    if (model === sideDiveEmbedding.model) {
      pipelineOptions.session_options = { intraOpNumThreads: 2, interOpNumThreads: 1 };
      pipelineOptions.local_files_only = true;
    }
    const embeddedModelRoot = resolveEmbeddedEmbeddingModelRoot(model);
    if (embeddedModelRoot) {
      // Native ONNX runtimes cannot open files from pkg's read-only
      // /snapshot virtual filesystem. Materialize the bundled model once in
      // the OS temp directory before handing it to transformers.js.
      transformers.env.localModelPath = materializePackagedEmbeddingModel(
        embeddedModelRoot,
        model
      );
      transformers.env.allowRemoteModels = false;
      pipelineOptions.local_files_only = true;
    }
    const pipeline = transformers.pipeline;
    return await pipeline("feature-extraction", model, pipelineOptions) as LocalModel;
  });
  initializing = loading.then(() => {}, () => { if (extractors.get(model) === loading) extractors.delete(model); });
  extractors.set(model, loading);
  return loading;
}

function materializePackagedEmbeddingModel(root: string, model: string): string {
  if (!(process as NodeJS.Process & { pkg?: unknown }).pkg) return root;
  const targetRoot = join(tmpdir(), "memmy-memory-models");
  const targetModel = join(targetRoot, model);
  if (!existsSync(targetModel)) {
    copyDirectoryFromSnapshot(join(root, model), targetModel);
  }
  return targetRoot;
}

function copyDirectoryFromSnapshot(source: string, target: string): void {
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(source)) {
    const sourcePath = join(source, entry);
    const targetPath = join(target, entry);
    if (statSync(sourcePath).isDirectory()) {
      copyDirectoryFromSnapshot(sourcePath, targetPath);
    } else {
      copyFileSync(sourcePath, targetPath);
    }
  }
}

function resolveEmbeddedEmbeddingModelRoot(model: string): string | null {
  for (const root of candidateEmbeddedEmbeddingModelRoots()) {
    if (existsSync(join(root, model))) {
      return root;
    }
  }
  return null;
}

function candidateEmbeddedEmbeddingModelRoots(): string[] {
  const roots: string[] = [];
  const explicitRoot = process.env.MEMMY_EMBEDDING_MODEL_ROOT?.trim();
  if (explicitRoot) {
    roots.push(explicitRoot);
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    roots.push(join(resourcesPath, EMBEDDED_EMBEDDING_MODEL_ROOT));
  }
  // `pkg` exposes bundled files below /snapshot. In the normal compiled
  // layout this resolves to the runtime root as well, so the same lookup
  // works for the standalone executable and the unpacked runtime package.
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  // esbuild's CommonJS bundle is located at the packaged runtime root.
  roots.push(join(moduleDir, EMBEDDED_EMBEDDING_MODEL_ROOT));
  roots.push(resolve(moduleDir, "../../../", EMBEDDED_EMBEDDING_MODEL_ROOT));
  roots.push(resolve(moduleDir, "../../", EMBEDDED_EMBEDDING_MODEL_ROOT));
  return roots;
}

function cohereUsagePayload(response: CohereEmbeddingResponse): unknown {
  const billedUnits = response.meta?.billed_units;
  if (!billedUnits) {
    return response;
  }
  const inputTokens = billedUnits.input_tokens ?? 0;
  const outputTokens = billedUnits.output_tokens ?? 0;
  return {
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens
    }
  };
}

function validateVectors(provider: string, vectors: Array<number[] | undefined> | undefined, expected: number): number[][] {
  if (!vectors || vectors.length !== expected) {
    throw new Error(`${provider} returned ${vectors?.length ?? 0} embeddings for ${expected} inputs`);
  }
  return vectors.map((vector, index) => {
    if (!Array.isArray(vector)) {
      throw new Error(`${provider} embedding row ${index} is missing vector`);
    }
    return vector;
  });
}
