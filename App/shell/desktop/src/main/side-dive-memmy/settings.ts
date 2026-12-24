import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sideDiveStoragePath } from "../side-dive/storage.js";
import { z } from "zod";
import type { SideDiveBackend } from "@memmy/backend";
import type { SideDiveEndpoint, SideDiveSetup, SideDiveSetupError } from "@memmy/desktop-interface";

export class SetupFailure extends Error {
  constructor(readonly code: SideDiveSetupError) {
    super(code);
  }
}
export function digest(...values: string[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

const entry = z
  .object({
    url: z.string().trim().min(1).max(2048),
    model: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\s?#&\x00-\x1f]+$/),
    key: z
      .string()
      .trim()
      .max(8192)
      .regex(/^[\x21-\x7e]*$/)
      .optional(),
  })
  .strict();
export const selection = z.discriminatedUnion("source", [
  z.object({ source: z.literal("codex") }).strict(),
  z.object({ source: z.literal("cloud") }).strict(),
  z.object({ source: z.literal("omni"), model: entry }).strict(),
  z
    .object({ source: z.literal("openai"), model: entry, speech: z.union([entry, z.literal("memmy")]) })
    .strict(),
]);
export type Endpoint = SideDiveEndpoint & { key: string };
export type Custom =
  | { source: "omni"; model: Endpoint }
  | { source: "openai"; model: Endpoint; speech: Endpoint | "memmy" };
const fileSchema = z
  .object({
    source: z.enum(["codex", "cloud", "openai", "omni"]),
    profile: z.string().regex(/^[0-9a-f]{64}$/),
    ready: z.boolean(),
    custom: z.string().max(50000).optional(),
  })
  .strict();
export type Stored = z.infer<typeof fileSchema>;
export type Vault = Pick<Electron.SafeStorage, "encryptStringAsync" | "decryptStringAsync">;
export function endpointURL(raw: string, stream: boolean): URL {
  const fail = () => new SetupFailure(stream ? "speech" : "model");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw fail();
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    /[?#\\\s]/.test(raw) ||
    (url.protocol !== (stream ? "wss:" : "https:") && !(local && url.protocol === (stream ? "ws:" : "http:")))
  )
    throw fail();
  return url;
}

function credential(
  value: z.infer<typeof entry>,
  previous: Endpoint | undefined,
  kind: "omni" | "openai" | "speech",
): Endpoint {
  const error = kind === "speech" ? "speech" : "model";
  let target: URL;
  try {
    target = endpointURL(value.url, kind !== "openai");
  } catch {
    throw new SetupFailure(error);
  }
  const url = target.href.replace(/\/+$/, "");
  // A blank input can only reuse a secret at the exact address it was saved for.
  const key = value.key || (previous?.url === url && previous.key);
  if (!key) throw new SetupFailure(error === "model" ? "credentials" : "speech");
  return { url, model: value.model, key };
}

export function customFrom(input: z.infer<typeof selection>, prior?: Custom): Custom {
  if (input.source !== "omni" && input.source !== "openai") throw new SetupFailure("model");
  const model = credential(
    input.model,
    prior?.source === input.source ? prior.model : undefined,
    input.source,
  );
  if (input.source === "omni") return { source: input.source, model };
  const old = prior?.source === "openai" && prior.speech !== "memmy" ? prior.speech : undefined;
  const speech = input.speech === "memmy" ? "memmy" : credential(input.speech, old, "speech");
  return { source: input.source, model, speech };
}

function publicEntry({ url, model }: SideDiveEndpoint): SideDiveEndpoint {
  return { url, model };
}
export function publicCustom(input?: Custom): SideDiveSetup["saved"] {
  return (
    input && {
      source: input.source,
      model: publicEntry(input.model),
      ...(input.source === "openai" && {
        speech: input.speech === "memmy" ? "memmy" : publicEntry(input.speech),
      }),
    }
  );
}

/** File ASR and realtime ASR are different. Reuse only DashScope credentials
 * for the same TLS host and region. Never relay the saved key to a custom URL. */
export async function reusableSpeech(backend: SideDiveBackend): Promise<Endpoint | undefined> {
  try {
    const existing = await backend.byokSpeech();
    if (
      !existing?.apiKey?.trim() ||
      !/^qwen3-asr-flash(?:-realtime)?(?:-\d{4}-\d{2}-\d{2})?$/.test(existing.model)
    )
      return;
    const base = endpointURL(existing.apiBase, false);
    if (
      base.protocol !== "https:" ||
      base.port ||
      !/^(?:dashscope(?:-intl|-us)?\.aliyuncs\.com|[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1|us-east-1)\.maas\.aliyuncs\.com)$/.test(
        base.hostname,
      )
    )
      return;
    const url = "wss://" + base.hostname + "/api-ws/v1/realtime";
    return { url, model: "qwen3-asr-flash-realtime", key: existing.apiKey.trim() };
  } catch {
    return;
  }
}

export class ConnectionStore {
  readonly root: string;
  readonly path: string;
  constructor(
    userData: string,
    private readonly vault: Vault,
  ) {
    this.root = sideDiveStoragePath(userData);
    this.path = join(this.root, "connection.json");
  }
  load(): Stored | undefined {
    if (!existsSync(this.path)) return;
    try {
      const info = lstatSync(this.path);
      if (info.isFile() && info.size <= 65536)
        return fileSchema.parse(JSON.parse(readFileSync(this.path, "utf8")));
    } catch {
      /* An incomplete or invalid file grants no access. */
    }
    return;
  }
  async unseal(data?: string): Promise<Custom | undefined> {
    if (!data) return;
    try {
      const { result: clear } = await this.vault.decryptStringAsync(Buffer.from(data, "base64"));
      return customFrom(selection.parse(JSON.parse(clear)));
    } catch {
      throw new SetupFailure("storage");
    }
  }
  async seal(input: Custom): Promise<string> {
    try {
      return (await this.vault.encryptStringAsync(JSON.stringify(input))).toString("base64");
    } catch {
      /* No plaintext fallback. */
    }
    throw new SetupFailure("storage");
  }
  write(value: Stored) {
    const temp = this.path + "." + randomUUID();
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify(fileSchema.parse(value)), { flag: "wx", mode: 0o600 });
      renameSync(temp, this.path);
    } catch {
      throw new SetupFailure("storage");
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
