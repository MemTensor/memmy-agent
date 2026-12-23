#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve, dirname } from "node:path";
import { realpathSync } from 'node:fs';
import { bundleManifest, verifyMemmyComputerUse } from '../mac/verify-memmy-computer-use.mjs';
import { createInterface } from "node:readline";

const binary = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Usage: check-open-computer-use.mjs BINARY [--list-apps]");
if (process.platform === 'darwin') {
  const app = dirname(dirname(dirname(binary)));
  verifyMemmyComputerUse(app);
  const expectedIndex = process.argv.indexOf('--expected-app');
  if (expectedIndex !== -1) {
    const expected = process.argv[expectedIndex + 1];
    if (!expected || JSON.stringify(bundleManifest(app)) !== JSON.stringify(bundleManifest(expected))) {
      throw new Error('Packaged Memmy Computer Use was modified or re-signed');
    }
  }
}
const env = { ...process.env };
// Match the packaged launch path without a system Node/npm/global OCU.
for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
env.PATH = process.platform === "win32"
  ? `${process.env.SystemRoot || "C:\\Windows"}\\System32;${process.env.SystemRoot || "C:\\Windows"};${process.env.SystemRoot || "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0`
  : "/usr/bin:/bin:/usr/sbin:/sbin";
env.OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE = `memmy:${dirname(dirname(dirname(realpathSync(binary))))}`;
// Never borrow, leave behind or shut down the user's active desktop agent.
if (process.platform === "darwin") env.OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE += ":build:" + randomUUID();
const version = spawnSync(binary, ["--version"], { env, encoding: "utf8", timeout: 10_000 });
if (version.status !== 0) throw new Error(`OCU version check failed: ${version.error?.message ?? version.stderr}`);

const child = spawn(binary, ["mcp"], { env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
let sequence = 0;
const pending = new Map();
const rejectAll = (error) => {
  for (const { reject } of pending.values()) reject(error);
  pending.clear();
};
child.on("error", rejectAll);
child.on("exit", (code, signal) => rejectAll(new Error(`Computer Use exited before responding (code=${code}, signal=${signal})`)));
const lines = createInterface({ input: child.stdout });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { rejectAll(new Error("OCU wrote invalid JSON to stdout")); return; }
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  if (message.error) request.reject(new Error(JSON.stringify(message.error)));
  else request.resolve(message.result);
});
const request = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence;
  pending.set(id, { resolve, reject });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
});
const timeout = setTimeout(() => {
  rejectAll(new Error("OCU smoke check timed out"));
  child.kill();
}, 30_000);
try {
  await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "memmy-package-check", version: "1.0.0" } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const result = await request("tools/list");
  const names = result.tools?.map((tool) => tool.name) ?? [];
  for (const name of ["list_apps", "get_app_state", "click", "drag", "perform_secondary_action", "type_text", "set_value", "press_key", "scroll"]) {
    if (!names.includes(name)) throw new Error(`OCU is missing tool: ${name}`);
  }
  if (process.argv.includes("--list-apps")) {
    const apps = await request("tools/call", { name: "list_apps", arguments: {} });
    if (apps.isError) throw new Error(`OCU desktop backend failed: ${JSON.stringify(apps.content)}`);
  }
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, version: version.stdout.trim(), binary, tools: names, desktopBackendChecked: process.argv.includes("--list-apps") }));
} finally {
  clearTimeout(timeout);
  lines.close();
  child.stdin.end();
  const kill = setTimeout(() => child.kill(), 2000);
  kill.unref();
  if (child.exitCode === null && child.signalCode === null)
    await new Promise(resolveExit => child.once("close", resolveExit));
  clearTimeout(kill);
  if (process.platform === "darwin") {
    const stopped = spawnSync(binary, ["__memmy-history", "--stop-agent"], { env, encoding: "utf8", timeout: 5_000 });
    if (stopped.status !== 0) throw new Error("Failed to close the private package verification agent");
  }
}
