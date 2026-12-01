/**
 * Package installation without npm or node: fetch the tarball from the npm registry and extract it into a given
 * directory.
 *
 * <p>Why not `npm install`: a packaged Memmy ships without npm and cannot assume node exists on the user's
 * machine. The three adapters assist execution needs (Claude Code, Codex, Pi) total only a few MB of code and
 * their versions are pinned by us, so this only does four things — resolve the version, download, verify,
 * extract — and does not handle npm scripts, bin linking, or lock files.</p>
 *
 * <p>The engines themselves (the platform packages of `@openai/codex` and `@anthropic-ai/claude-agent-sdk`)
 * run to hundreds of MB and are always skipped: execution uses the copy already installed on this machine
 * (see {@link ./engines}) and passes its path to the adapter.</p>
 *
 * <p>Every failure throws a descriptive error and the caller turns it into a failure explanation both sides can
 * read; nothing is swallowed or retried here.</p>
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

/** npm registry; tests and a local private registry can both override it. */
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";

export interface PackageRequest {
  /** Package name, possibly scoped (`@agentclientprotocol/codex-acp`). */
  name: string;
  /**
   * `1.2.3`, `^1.2.3`, `~1.2.3` or `*`; an exact version is used as is, a range resolves to the highest version in the
   * registry.
   */
  version: string;
}

export interface InstallPackagesOptions {
  /** Where to install: packages land in `<root>/node_modules/<name>`. */
  root: string;
  /** The packages to install (transitive dependencies included, resolved right here). */
  packages: readonly PackageRequest[];
  /** Packages provided by this machine: neither downloaded nor required to exist (the engines take this path). */
  skip?: readonly string[];
  /** Called once per installed package so the UI can show what is being prepared. */
  onInstalled?: (name: string, version: string) => void;
  registry?: string;
  /** Injectable in tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /**
   * Which platform to pick optional-dependency platform packages for; defaults to the current process, and tests use it
   * to verify win32 / arm64 selection.
   */
  platform?: NodeJS.Platform;
  /** Which architecture to pick optional-dependency platform packages for; defaults to the current process. */
  arch?: string;
}

export interface InstallPackagesResult {
  installed: PackageRequest[];
  /** Skipped packages, which the caller uses to confirm the engine comes from this machine. */
  skipped: string[];
}

/** Metadata for one version in the registry, keeping only the fields that matter. */
interface VersionMetadata {
  tarball: string;
  integrity: string | null;
  dependencies: Record<string, string>;
  /** Platform-specific optional dependencies: engines and native bindings shipped per os/cpu. */
  optionalDependencies: Record<string, string>;
  /** npm's platform constraints: systems outside this list are not installed. */
  os: readonly string[];
  cpu: readonly string[];
}

function registryBase(registry: string): string {
  return registry.replace(/\/+$/u, "");
}

function packagePath(name: string): string {
  return name.replace("/", "%2f");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The version table in the trimmed metadata (install-v1): an order of magnitude smaller than the default format. */
async function readPackument(
  registry: string,
  name: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<{ latest: string | null; versions: string[]; json: Record<string, unknown> }> {
  const response = await fetchImpl(`${registryBase(registry)}/${packagePath(name)}`, {
    headers: { accept: "application/vnd.npm.install-v1+json" },
    ...(signal ? { signal } : {})
  });
  if (!response.ok) throw new Error(`${name} 取不到版本信息（HTTP ${response.status}）`);
  const data = await response.json() as { "dist-tags"?: { latest?: unknown }; versions?: unknown };
  const versions = isRecord(data.versions) ? Object.keys(data.versions) : [];
  const latest = typeof data["dist-tags"]?.latest === "string" ? data["dist-tags"].latest : null;
  return { latest, versions, json: isRecord(data.versions) ? data.versions : {} };
}

/** Three-part version comparison; treating a prerelease suffix as lower than the same-numbered release is enough. */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): number[] => value.split("-")[0]!.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference > 0 ? 1 : -1;
  }
  const preA = left.includes("-");
  const preB = right.includes("-");
  if (preA === preB) return 0;
  return preA ? -1 : 1;
}

/**
 * Whether a version satisfies a range.
 *
 * <p>Only the syntax these registry packages actually use is implemented: exact versions, `^`, `~`, `>`/`>=`,
 * `*`. Combined ranges such as `||` fall back to "take the highest version" — none of these adapters'
 * dependencies use it, and an unused capability does not earn a guessed implementation.</p>
 */
export function satisfiesRange(version: string, range: string): boolean {
  const value = range.trim();
  if (!value || value === "*" || value === "latest" || value.includes("||")) return true;
  if (value.includes(" - ")) {
    const [from, to] = value.split(" - ");
    return compareVersions(version, from!) >= 0 && compareVersions(version, to!) <= 0;
  }
  const match = /^(>=|>|\^|~)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/u.exec(value);
  if (!match) return true;
  const [, operator, major, minor, patch] = match;
  const wanted = `${major}.${minor ?? "0"}.${patch ?? "0"}`;
  if (!operator) return compareVersions(version, wanted) === 0;
  if (operator === ">=") return compareVersions(version, wanted) >= 0;
  if (operator === ">") return compareVersions(version, wanted) > 0;
  // `^` and `~` differ only in whether the minor version may increase: `^0.x` and `~0.x` both stay pinned at
  // 0.minor, while `^1.2` allows a minor bump and `~1.2` does not.
  const parsed = version.split("-")[0]!.split(".").map((part) => Number.parseInt(part, 10) || 0);
  if (compareVersions(version, wanted) < 0) return false;
  if (operator === "~") return parsed[0] === Number(major) && parsed[1] === Number(minor ?? 0);
  const majorNumber = Number(major);
  if (majorNumber > 0) return parsed[0] === majorNumber;
  // `^0.x.y`: pinned only to x; `^0.0.z`: pinned only to z.
  if (Number(minor ?? 0) > 0) return parsed[0] === 0 && parsed[1] === Number(minor);
  return parsed[0] === 0 && parsed[1] === 0 && parsed[2] === Number(patch ?? 0);
}

/** Pick the highest stable version among the candidates that satisfies the range. */
export function pickVersion(versions: readonly string[], range: string): string | null {
  const stable = versions.filter((version) => !version.includes("-"));
  const matched = stable.filter((version) => satisfiesRange(version, range));
  if (!matched.length) return null;
  return matched.reduce((best, version) => (compareVersions(version, best) > 0 ? version : best));
}

async function readVersion(
  registry: string,
  name: string,
  version: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<VersionMetadata> {
  const response = await fetchImpl(`${registryBase(registry)}/${packagePath(name)}/${version}`, {
    headers: { accept: "application/json" },
    ...(signal ? { signal } : {})
  });
  if (!response.ok) throw new Error(`${name}@${version} 取不到元数据（HTTP ${response.status}）`);
  const data = await response.json() as {
    dist?: { tarball?: unknown; integrity?: unknown };
    dependencies?: unknown;
    optionalDependencies?: unknown;
    os?: unknown;
    cpu?: unknown;
  };
  const tarball = typeof data.dist?.tarball === "string" ? data.dist.tarball : "";
  if (!tarball) throw new Error(`${name}@${version} 没有下载地址`);
  return {
    tarball,
    integrity: typeof data.dist?.integrity === "string" ? data.dist.integrity : null,
    dependencies: isRecord(data.dependencies) ? data.dependencies as Record<string, string> : {},
    optionalDependencies: isRecord(data.optionalDependencies)
      ? data.optionalDependencies as Record<string, string>
      : {},
    os: stringList(data.os),
    cpu: stringList(data.cpu)
  };
}

/** The os / cpu fields in metadata: possibly missing, possibly a bare string. */
function stringList(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * Whether this package can be installed on this machine: it depends on the {@code os} / {@code cpu} it declares.
 *
 * <p>Same rules as npm: both fields apply only when present, and `!xxx` means "not this one". There is one
 * exception: platform packages whose names contain `musl` are always skipped — they are prebuilt artifacts for
 * musl Linux whose declared os/cpu is identical to the glibc build, so without distinguishing by name the
 * wrong one gets installed.</p>
 */
export function packageMatchesPlatform(
  name: string,
  meta: Pick<VersionMetadata, "os" | "cpu">,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): boolean {
  if (/musl/iu.test(name)) return false;
  return matchesConstraint(meta.os, platform) && matchesConstraint(meta.cpu, arch);
}

function matchesConstraint(values: readonly string[], actual: string): boolean {
  if (!values.length) return true;
  const positives = values.filter((value) => !value.startsWith("!"));
  const negatives = values.filter((value) => value.startsWith("!")).map((value) => value.slice(1));
  if (negatives.includes(actual)) return false;
  return positives.length === 0 || positives.includes(actual);
}

/**
 * Resolve the requested packages plus their transitive dependencies into one flat list.
 *
 * <p>Flattening (everything under a single `node_modules`) is npm's classic approach and Node finds packages by
 * walking up from the package directory. When one package is required at two versions the higher one wins:
 * these dependencies are all small utilities whose differences do not affect the interface.</p>
 */
export async function resolveInstallPlan(options: {
  packages: readonly PackageRequest[];
  skip?: readonly string[];
  registry?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /**
   * Which platform to pick optional dependencies for; defaults to the current process, and tests use it to verify win32
   * / arm64 selection.
   */
  platform?: NodeJS.Platform;
  /** Which architecture to pick optional dependencies for; defaults to the current process. */
  arch?: string;
}): Promise<PackageRequest[]> {
  const registry = options.registry ?? DEFAULT_REGISTRY;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const skip = new Set(options.skip ?? []);
  const resolved = new Map<string, string>();
  const queue: PackageRequest[] = [...options.packages];

  while (queue.length) {
    const request = queue.shift()!;
    if (skip.has(request.name)) continue;
    options.signal?.throwIfAborted();
    let version = request.version.trim();
    if (!/^\d+\.\d+\.\d+/u.test(version)) {
      const packument = await readPackument(registry, request.name, fetchImpl, options.signal);
      const picked = pickVersion(packument.versions, version) ?? packument.latest;
      if (!picked) throw new Error(`${request.name} 没有满足 ${request.version} 的版本`);
      version = picked;
    }
    const previous = resolved.get(request.name);
    if (previous && compareVersions(previous, version) >= 0) continue;
    const meta = await readVersion(registry, request.name, version, fetchImpl, options.signal);
    // A declared os or architecture mismatch means it is not installed (e.g. a linux platform package on Windows):
    // that is not a failure, just a skip. But a mismatched package explicitly requested at the top level has to
    // be reported, or the caller will think it was installed.
    if (!packageMatchesPlatform(request.name, meta, platform, arch)) {
      if (options.packages.some((item) => item.name === request.name)) {
        throw new Error(`${request.name} 不支持 ${platform}-${arch}`);
      }
      continue;
    }
    resolved.set(request.name, version);
    for (const [name, range] of Object.entries(meta.dependencies)) {
      if (skip.has(name) || name.startsWith("@types/")) continue;
      queue.push({ name, version: range });
    }
    // Optional dependencies cannot be dropped wholesale: engines and native bindings are all shipped per
    // platform through them (`@openai/codex-win32-arm64`). Filter item by item on os / cpu so mismatches get
    // skipped when their turn comes and no other platform's binaries are pulled in.
    for (const [name, range] of Object.entries(meta.optionalDependencies)) {
      if (skip.has(name) || name.startsWith("@types/")) continue;
      queue.push({ name, version: range });
    }
  }

  // Dependencies are installed before their dependents; sorting the list by name suffices, since extraction runs
  // no scripts and order only affects how readable the logs are.
  return [...resolved.entries()]
    .map(([name, version]) => ({ name, version }))
    .sort((left, right) => left.name.localeCompare(right.name, "en"));
}

/** Verify the sha512 the registry supplied: bytes that were swapped in transit must not be installed. */
function verifyIntegrity(bytes: Buffer, integrity: string | null, label: string): void {
  if (!integrity) return;
  const sha512 = integrity.split(/\s+/u).find((part) => part.startsWith("sha512-"));
  if (!sha512) return;
  const expected = sha512.slice("sha512-".length);
  const actual = createHash("sha512").update(bytes).digest("base64");
  if (actual !== expected) throw new Error(`${label} 校验不通过（下载内容与 registry 记录不一致）`);
}

/** One tar entry, keeping only the fields extraction needs. */
interface TarEntry {
  name: string;
  type: "file" | "dir" | "symlink";
  body: Buffer;
}

/**
 * Parse tar (ustar + pax): this is the format npm builds its packages in.
 *
 * <p>Only the entry types that actually show up are handled: regular files, directories, symlinks, and pax
 * extended headers (overlong paths). Other types are skipped, and problems are reported as an extraction failure
 * rather than silently dropping files.</p>
 */
export function readTarEntries(archive: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  /** Long path a pax header supplies for the next entry. */
  let pendingName: string | null = null;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    // An all-zero block marks the end of the archive.
    if (header.every((byte) => byte === 0)) break;
    const rawName = readString(header, 0, 100);
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0) || "0";
    const bodyStart = offset + 512;
    const bodyEnd = bodyStart + size;
    if (bodyEnd > archive.length) throw new Error("压缩包的 tar 结构不完整");
    const body = archive.subarray(bodyStart, bodyEnd);
    if (type === "x") {
      // pax extended header: the body looks like `<length> path=<value>\n`.
      const match = /\d+ path=([^\n]*)\n/u.exec(body.toString("utf8"));
      if (match?.[1]) pendingName = match[1];
    } else if (type !== "g") {
      const name = pendingName ?? rawName;
      pendingName = null;
      if (name) {
        entries.push({
          name,
          type: type === "2" ? "symlink" : type === "5" ? "dir" : "file",
          body
        });
      }
    }
    // Every entry occupies a whole number of 512-byte blocks.
    offset = bodyStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function readString(header: Buffer, start: number, length: number): string {
  const slice = header.subarray(start, start + length);
  const end = slice.indexOf(0);
  return (end < 0 ? slice : slice.subarray(0, end)).toString("utf8");
}

function readOctal(header: Buffer, start: number, length: number): number {
  const text = readString(header, start, length).trim();
  if (!text) return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

/**
 * Unpack an npm package: entries all start with `package/`, and that level is dropped on the way to the target
 * directory.
 */
export function extractPackage(archive: Buffer, target: string): void {
  // Clear the old directory first: a half-finished install must not leave a partial tree that makes the next run look
  // "already installed".
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  for (const entry of readTarEntries(archive)) {
    const relative = entry.name.startsWith("package/") ? entry.name.slice("package/".length) : entry.name;
    if (!relative) continue;
    // Block path traversal: package content must not be written outside the target directory.
    if (relative.split("/").includes("..")) continue;
    const path = join(target, relative);
    if (entry.type === "dir") {
      mkdirSync(path, { recursive: true });
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    if (entry.type === "symlink") {
      // In-package links stay inside the package, so write them as they are (ignored on Windows without the permission,
      // which does not affect the entry file we use).
      try {
        symlinkSync(entry.body.toString("utf8"), path);
      } catch {
        // Creating symlinks on Windows needs developer mode or administrator rights; in-package links do not affect the
        // entry we use.
      }
      continue;
    }
    writeFileSync(path, entry.body);
  }
}

/** Read the version of an installed package; returns null when it is not installed. */
export function installedVersion(root: string, name: string): string | null {
  const file = join(root, "node_modules", name, "package.json");
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/**
 * Install according to the plan: resolve dependencies, then download and extract one by one.
 * A package already installed at the same version is skipped and not downloaded again.
 */
export async function installPackages(options: InstallPackagesOptions): Promise<InstallPackagesResult> {
  const registry = options.registry ?? DEFAULT_REGISTRY;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const plan = await resolveInstallPlan({
    packages: options.packages,
    ...(options.skip ? { skip: options.skip } : {}),
    registry,
    fetch: fetchImpl,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.arch === undefined ? {} : { arch: options.arch })
  });
  const installed: PackageRequest[] = [];
  const skipped = [...(options.skip ?? [])];

  for (const request of plan) {
    if (installedVersion(options.root, request.name) === request.version) continue;
    const meta = await readVersion(registry, request.name, request.version, fetchImpl, options.signal);
    options.signal?.throwIfAborted();
    const response = await fetchImpl(meta.tarball, {
      headers: { accept: "application/octet-stream" },
      ...(options.signal ? { signal: options.signal } : {})
    });
    if (!response.ok) throw new Error(`${request.name}@${request.version} 下载失败（HTTP ${response.status}）`);
    const bytes = Buffer.from(await response.arrayBuffer());
    verifyIntegrity(bytes, meta.integrity, `${request.name}@${request.version}`);
    extractPackage(gunzipSync(bytes), join(options.root, "node_modules", request.name));
    installed.push(request);
    options.onInstalled?.(request.name, request.version);
  }
  return { installed, skipped };
}
