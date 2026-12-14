import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, cp, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OfficeProvider } from "@memmy/local-api-contracts";

export type OfficeRunResult = { code: number; stdout: string; stderr: string };
export type OfficeRunOptions = {
  cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; stdin?: string; timeoutMs?: number;
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
};
export type OfficeRun = (executable: string, args: string[], options: OfficeRunOptions) => Promise<OfficeRunResult>;
export const OFFICE_CLI_ADAPTERS = {
  feishu: { name: "lark-cli", version: "1.0.99", minimum: "1.0.96", repo: "larksuite/cli", skillsRef: "v1.0.99", skillsFolder: "skills" },
  dingtalk: { name: "dws", version: "1.0.67", minimum: "1.0.61", repo: "DingTalk-Real-AI/dingtalk-workspace-cli", skillsRef: "v1.0.67", skillsFolder: "skills/multi" },
  wecom: { name: "wecom-cli", version: "1.3.4", minimum: "1.3.4", repo: "WecomTeam/wecom-cli", skillsRef: "1d48b6c9ecd1b4897c4bf728d564bfda1d62fbde", skillsFolder: "skills" }
} as const;

/** No shell, bounded output, and an abort which waits for the child to finish. */
export const runOfficeProcess: OfficeRun = (executable, args, options) => new Promise((resolve, reject) => {
  options.signal?.throwIfAborted();
  // npm launchers spawn the native CLI. A private process group keeps cancellation scoped to this invocation's entire tree.
  const privateGroup = process.platform !== "win32";
  const child = spawn(executable, args, { cwd: options.cwd, env: options.env, detached: privateGroup, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "", failure: Error | undefined;
  let force: NodeJS.Timeout | undefined, closeDeadline: NodeJS.Timeout | undefined, settled = false;
  let parentClosed = false, escalated = false, windowsKill: Promise<void> | undefined;
  const finish = (code: number | null) => {
    if (settled) return; settled = true;
    clearTimeout(timer); if (force) clearTimeout(force); if (closeDeadline) clearTimeout(closeDeadline);
    options.signal?.removeEventListener("abort", abort);
    if (failure) reject(failure); else resolve({ code: code ?? -1, stdout, stderr });
  };
  const killTree = (signal: NodeJS.Signals) => {
    if (!child.pid || child.pid === process.pid) return;
    if (privateGroup) { try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} } }
    else {
      const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      windowsKill = new Promise(resolve => {
        const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
        killer.once("error", () => { try { child.kill(); } catch {} resolve(); }); killer.once("close", () => resolve()); killer.unref();
      });
    }
  };
  const stop = (error: Error) => {
    if (settled || failure) return;
    failure = error; killTree("SIGTERM");
    if (privateGroup) { force = setTimeout(() => { escalated = true; killTree("SIGKILL"); if (parentClosed) finish(child.exitCode); }, 2000); force.unref(); }
    closeDeadline = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy(); finish(child.exitCode); }, 4000); closeDeadline.unref();
  };
  const abort = () => stop(new Error("Office operation cancelled"));
  options.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => stop(new Error("Office command timed out")), options.timeoutMs ?? 60_000); timer.unref();
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  for (const [stream, output] of [["stdout", child.stdout], ["stderr", child.stderr]] as const) output.on("data", (chunk: string) => {
    if (stream === "stdout") stdout = (stdout + chunk).slice(-2_000_000); else stderr = (stderr + chunk).slice(-500_000);
    options.onOutput?.(stream, chunk);
  });
  child.on("error", error => { failure = error; finish(child.exitCode); });
  child.on("close", code => {
    parentClosed = true;
    if (failure && privateGroup && !escalated && child.pid) {
      // The launcher may exit before a native child which ignored SIGTERM. Keep the group's SIGKILL timer alive.
      try { process.kill(-child.pid, 0); return; } catch {}
    }
    if (failure && windowsKill) { void windowsKill.then(() => finish(code)); return; }
    finish(code);
  });
  child.stdin.on("error", () => {}); child.stdin.end(options.stdin);
});

export function cliVersion(text: string): string | undefined { return text.match(/\b(?:v)?(\d+\.\d+\.\d+)(?:\b|[-+])/i)?.[1]; }
function compare(a: string, b: string) { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!; return 0; }
export function compatibleOfficeVersion(provider: OfficeProvider, version: string) {
  const adapter = OFFICE_CLI_ADAPTERS[provider]; return compare(version, adapter.minimum) >= 0 && compare(version, adapter.version) <= 0;
}
export function isolatedOfficeEnvironment(provider: OfficeProvider, directory: string): Record<string, string> {
  if (provider === "feishu") return { LARKSUITE_CLI_CONFIG_DIR: directory, LARKSUITE_CLI_PROFILE: "memmate", LARKSUITE_CLI_DEFAULT_AS: "user", LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1" };
  if (provider === "dingtalk") return { DWS_CONFIG_DIR: directory, DWS_KEYCHAIN_DIR: path.join(directory, "keychain"), DWS_AGENT_PRODUCT: "MemMate" };
  return { WECOM_CLI_CONFIG_DIR: directory, WECOM_CLI_LOG_LEVEL: "warn" };
}
/** Never inherit another Agent's app/token, sidecar, workspace or endpoint overrides. */
export function officeProcessEnvironment(provider: OfficeProvider, directory: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(LARKSUITE_CLI_|DWS_|DINGTALK_DWS_|WECOM_CLI_|OPENCLAW_HOME$|HERMES_HOME$|LARK_CHANNEL$)/.test(key)) delete env[key];
  return { ...env, ...isolatedOfficeEnvironment(provider, directory) };
}
const wrapperClearedEnvironment = ["LARKSUITE_CLI_APP_ID", "LARKSUITE_CLI_APP_SECRET", "LARKSUITE_CLI_USER_ACCESS_TOKEN", "LARKSUITE_CLI_TENANT_ACCESS_TOKEN", "LARKSUITE_CLI_AUTH_PROXY", "LARKSUITE_CLI_PROXY_KEY", "LARKSUITE_CLI_STRICT_MODE", "LARKSUITE_CLI_BRAND", "LARKSUITE_CLI_PROFILE", "LARKSUITE_CLI_DEFAULT_AS", "DWS_CLIENT_ID", "DWS_CLIENT_SECRET", "DWS_KEYCHAIN_TEST_NAMESPACE", "DWS_DISABLE_KEYCHAIN", "DWS_CHANNEL", "DINGTALK_DWS_AGENTCODE", "WECOM_CLI_ACCESS_TOKEN", "WECOM_CLI_BASE_URL", "WECOM_CLI_AUTH_ENDPOINT", "WECOM_CLI_ADDITIONAL_HEADERS", "OPENCLAW_HOME", "HERMES_HOME", "LARK_CHANNEL"];
export function shellQuote(value: string) { return "'" + value.replace(/'/g, "'\\''") + "'"; }
export function parseOfficeJson(output: string): any {
  const clean = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim();
  try { return JSON.parse(clean); } catch {}
  const lines = clean.split(/\r?\n/); let result: unknown;
  for (let i = 0; i < lines.length; i++) {
    if (!/^[\[{]/.test(lines[i]!.trim())) continue;
    for (let j = i + 1; j <= lines.length; j++) try { result = JSON.parse(lines.slice(i, j).join("\n")); i = j - 1; break; } catch {}
  }
  return result;
}
export function structuredString(value: any, keys: string[]): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  for (const key of keys) if (typeof value[key] === "string" && value[key]) return value[key];
  for (const child of Object.values(value)) { const found = structuredString(child, keys); if (found) return found; }
}

/** Only public device-flow presentation data; private device_code is intentionally excluded. */
export function parseOfficeAuthorization(provider: OfficeProvider, output: string): { url?: string; userCode?: string; expiresIn?: number; stage?: "permissions" } {
  const clean = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
  const parsed = parseOfficeJson(clean);
  const complete = structuredString(parsed, ["verification_uri_complete", "verificationUriComplete"]);
  const fallback = structuredString(parsed, ["verification_url", "verification_uri", "verificationUri", "authorization_url", "auth_url"]);
  const candidates = [...(complete ? [complete] : []), ...(fallback ? [fallback] : []), ...(clean.match(/https:\/\/[^\s<>"'\u001b\u2500-\u257f]+/g) ?? [])];
  const links: Array<{ value: string; url: URL }> = [];
  for (const value of [...new Set(candidates)]) try {
    const url = new URL(value);
    const allowed = provider === "feishu" ? /(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/ : provider === "dingtalk" ? /(^|\.)dingtalk\.(com|io)$/ : /(^|\.)(work\.weixin\.qq\.com|work\.weixin\.com|wecom\.qq\.com)$/;
    const privateParameter = [...url.searchParams.keys()].some(key => ["devicecode", "accesstoken", "refreshtoken", "clientsecret", "appsecret", "secret", "token"].includes(key.replace(/[-_]/g, "").toLowerCase()));
    if (url.protocol === "https:" && !url.username && !url.password && !privateParameter && allowed.test(url.hostname) && !/\/document\/|\/help2\//.test(url.pathname)) links.push({ value, url });
  } catch {}
  // DWS 1.0.61 prints the manual URL before the complete URL; the complete one must win.
  // DWS emits a second, separate PAT consent URL after account login. Never keep showing the earlier device QR.
  const decodeFragment = (hash: string) => { try { return decodeURIComponent(hash); } catch { return hash; } };
  const permissionLink = provider === "dingtalk" ? links.filter(item => /personalAuthorization/i.test(decodeFragment(item.url.hash)) || /\/personalAuthorization(?:\/|$)/i.test(item.url.pathname)).at(-1) : undefined;
  const link = permissionLink ?? links.find(item => item.value === complete) ?? links.find(item => item.url.searchParams.has("user_code") || item.url.searchParams.has("userCode")) ?? links[0];
  if (permissionLink) {
    const fragment = decodeFragment(permissionLink.url.hash);
    const query = new URLSearchParams(fragment.slice(fragment.indexOf("?") + 1));
    return { url: permissionLink.value, userCode: permissionLink.url.searchParams.get("userCode") ?? query.get("userCode") ?? undefined, stage: "permissions" };
  }
  const publicCode = structuredString(parsed, ["user_code", "userCode"])
    ?? clean.match(/(?:授权码|User\s+code|Authorization\s+code)\s*[:：]\s*([A-Za-z0-9]{4}-[A-Za-z0-9]{4}|[A-Za-z0-9]{8})(?=$|[^A-Za-z0-9-])/im)?.[1]
    ?? link?.url.searchParams.get("user_code") ?? link?.url.searchParams.get("userCode") ?? undefined;
  const number = parsed?.expires_in ?? parsed?.expiresIn ?? parsed?.data?.expires_in ?? parsed?.data?.expiresIn;
  const countdown = clean.match(/授权码将在\s*(\d+)\s*秒|(?:code\s+)?expires?\s+in\s+(\d+)\s+seconds?/i);
  const expiresIn = typeof number === "number" && Number.isFinite(number) && number > 0 ? number : countdown ? Number(countdown[1] ?? countdown[2]) : undefined;
  return { url: link?.value, userCode: publicCode, expiresIn };
}

type RuntimeOptions = { root: string; provider: OfficeProvider; fetchImpl: typeof fetch; run: OfficeRun; signal: AbortSignal; platform?: NodeJS.Platform; arch?: string };
export type InstalledOfficeRuntime = { executable: string; version: string; skillsDirectory: string };
async function isFile(file: string) { try { return (await stat(file)).isFile(); } catch { return false; } }
async function findFile(directory: string, name: string, depth = 0): Promise<string | undefined> {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (item.isFile() && item.name === name) return path.join(directory, item.name);
    if (item.isDirectory() && depth < 4) { const found = await findFile(path.join(directory, item.name), name, depth + 1); if (found) return found; }
  }
}
async function downloaded(options: RuntimeOptions, url: string, target: string) {
  options.signal.throwIfAborted();
  const response = await options.fetchImpl(url, { signal: options.signal });
  if (!response.ok) throw new Error(`CLI download failed (${response.status})`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > 180_000_000) throw new Error("CLI archive is too large");
  options.signal.throwIfAborted(); await writeFile(target, body, { mode: 0o600 }); return body;
}
async function unpack(options: RuntimeOptions, archive: string, destination: string) {
  const env = officeProcessEnvironment(options.provider, path.join(options.root, "installer-config"));
  const listing = await options.run("tar", ["-tf", archive], { cwd: path.dirname(archive), env, signal: options.signal });
  if (listing.code !== 0) throw new Error("Unable to read official CLI archive");
  if (listing.stdout.split(/\r?\n/).some(name => name && (/^[/\\]/.test(name) || /^[A-Za-z]:/.test(name) || name.split(/[/\\]/).includes("..")))) throw new Error("Invalid CLI archive path");
  await mkdir(destination, { recursive: true, mode: 0o700 });
  const result = await options.run("tar", ["-xf", archive, "-C", destination], { cwd: path.dirname(archive), env, signal: options.signal });
  if (result.code !== 0) throw new Error("Unable to extract official CLI archive");
}

/** Fixed official release, verified archive, atomic install. It never runs an installer targeting global Agent homes. */
export async function ensureOfficeRuntime(options: RuntimeOptions): Promise<InstalledOfficeRuntime> {
  const { provider, root, run, signal } = options, adapter = OFFICE_CLI_ADAPTERS[provider];
  const platform = options.platform ?? process.platform, arch = options.arch ?? process.arch;
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch) || (provider === "wecom" && platform === "win32" && arch !== "x64")) throw new Error("This CLI is not available for this platform and architecture");
  const executableName = adapter.name + (platform === "win32" ? ".exe" : "");
  const runtimeDir = path.join(root, "runtimes", provider, adapter.version, `${platform}-${arch}`);
  const managed = path.join(runtimeDir, executableName);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const env = officeProcessEnvironment(provider, path.join(root, "installer-config"));
  let executable: string | undefined, version: string | undefined;
  const searchPaths = [managed, ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map(dir => path.join(dir, executableName)), ...(platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local/bin")].map(dir => path.join(dir, executableName)) : [])];
  for (const candidate of [...new Set(searchPaths)]) {
    if (!await isFile(candidate)) continue;
    try {
      const result = await run(candidate, ["--version"], { cwd: root, env, signal, timeoutMs: 10_000 });
      const found = cliVersion(result.stdout + result.stderr);
      if (result.code === 0 && found && compatibleOfficeVersion(provider, found)) { executable = candidate; version = found; break; }
    } catch { signal.throwIfAborted(); }
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!executable) {
    const staging = path.join(root, ".install-" + randomUUID()); await mkdir(staging, { recursive: true, mode: 0o700 });
    try {
      const archive = path.join(staging, platform === "win32" && provider !== "wecom" ? "cli.zip" : "cli.tar.gz");
      if (provider === "wecom") {
        const packageName = `@wecom/cli-${platform}-${arch}`;
        const response = await options.fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(packageName)}/${adapter.version}`, { signal });
        if (!response.ok) throw new Error(`CLI package metadata unavailable (${response.status})`);
        const metadata = await response.json() as any;
        if (metadata.name !== packageName || metadata.version !== adapter.version || !/^https:\/\/registry\.npmjs\.org\//.test(metadata.dist?.tarball ?? "")) throw new Error("Invalid official CLI package metadata");
        const body = await downloaded(options, metadata.dist.tarball, archive);
        const integrity = String(metadata.dist.integrity ?? "").match(/^sha512-(.+)$/)?.[1];
        if (!integrity || createHash("sha512").update(body).digest("base64") !== integrity) throw new Error("CLI archive checksum mismatch");
      } else {
        const osName = platform === "win32" ? "windows" : platform, cpu = arch === "x64" ? "amd64" : arch;
        const asset = `${adapter.name}${provider === "feishu" ? "-" + adapter.version : ""}-${osName}-${cpu}.${platform === "win32" ? "zip" : "tar.gz"}`;
        const base = `https://github.com/${adapter.repo}/releases/download/v${adapter.version}`;
        const checks = await options.fetchImpl(`${base}/checksums.txt`, { signal });
        if (!checks.ok) throw new Error("Official CLI checksum list unavailable");
        const expected = (await checks.text()).split(/\r?\n/).map(line => line.trim().split(/\s+/)).find(parts => parts.at(-1)?.replace(/^\*|^\.\//g, "") === asset)?.[0];
        const body = await downloaded(options, `${base}/${asset}`, archive);
        if (!expected || createHash("sha256").update(body).digest("hex") !== expected.toLowerCase()) throw new Error("CLI archive checksum mismatch");
      }
      const expanded = path.join(staging, "expanded"); await unpack(options, archive, expanded);
      const binary = await findFile(expanded, executableName); if (!binary) throw new Error("Official CLI archive did not contain its executable");
      const prepared = path.join(staging, "ready"); await mkdir(prepared); await copyFile(binary, path.join(prepared, executableName));
      await chmod(path.join(prepared, executableName), 0o755);
      const checked = await run(path.join(prepared, executableName), ["--version"], { cwd: root, env, signal, timeoutMs: 10_000 });
      if (checked.code !== 0 || cliVersion(checked.stdout) !== adapter.version) throw new Error("Downloaded CLI version did not match the adapter");
      signal.throwIfAborted(); await mkdir(path.dirname(runtimeDir), { recursive: true });
      try { await rename(prepared, runtimeDir); } catch (error) { if (!await isFile(managed)) throw error; }
      executable = managed; version = adapter.version;
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  const skillsDirectory = path.join(root, "skills", provider, version!);
  if (!await isFile(path.join(skillsDirectory, ".installed"))) {
    const staging = path.join(root, ".skills-" + randomUUID()); await mkdir(staging, { recursive: true, mode: 0o700 });
    try {
      const ref = provider === "wecom" ? adapter.skillsRef : `v${version}`;
      const archive = path.join(staging, "skills.tar.gz");
      await downloaded(options, `https://codeload.github.com/${adapter.repo}/tar.gz/${ref}`, archive);
      const expanded = path.join(staging, "expanded"); await unpack(options, archive, expanded);
      const [top] = await readdir(expanded); if (!top) throw new Error("Official Skills archive was empty");
      const source = path.join(expanded, top, adapter.skillsFolder);
      if (!(await stat(source)).isDirectory()) throw new Error("Official Skills directory was missing");
      await mkdir(path.dirname(skillsDirectory), { recursive: true, mode: 0o700 });
      await cp(source, skillsDirectory, { recursive: true, dereference: true });
      await writeFile(path.join(skillsDirectory, ".installed"), `${adapter.repo}@${ref}\n`, { mode: 0o600 });
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  signal.throwIfAborted(); return { executable: executable!, version: version!, skillsDirectory };
}

export async function writeOfficeWrapper(root: string, provider: OfficeProvider, executable: string, environment: Record<string, string>, profile?: string) {
  const directory = path.join(root, "bin"); await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = OFFICE_CLI_ADAPTERS[provider].name;
  const wrapper = path.join(directory, name + (process.platform === "win32" ? ".cmd" : ""));
  const args = profile ? ["--profile", profile] : [];
  if (process.platform === "win32") {
    const safe = (value: string) => { if (/[\r\n"%]/.test(value)) throw new Error("Unsupported command wrapper path"); return value; };
    const lines = [...wrapperClearedEnvironment.map(key => `set "${key}="`), ...Object.entries(environment).map(([key, value]) => `set "${key}=${safe(value)}"`)];
    await writeFile(wrapper, `@echo off\r\n${lines.join("\r\n")}\r\n"${safe(executable)}" ${args.map(value => '"' + safe(value) + '"').join(" ")} %*\r\n`, { mode: 0o700 });
  } else {
    const lines = ["unset " + wrapperClearedEnvironment.join(" "), ...Object.entries(environment).map(([key, value]) => `export ${key}=${shellQuote(value)}`)];
    await writeFile(wrapper, `#!/bin/sh\n${lines.join("\n")}\nexec ${shellQuote(executable)} ${args.map(shellQuote).join(" ")} "$@"\n`, { mode: 0o700 });
    await chmod(wrapper, 0o700);
  }
  return wrapper;
}
