// Invoked by dev-start after building Memory, before any database migration.
import { readFileSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function canonical(file) {
  try { return realpathSync(file); }
  catch (error) {
    if (error.code === "ENOENT") return resolve(file);
    throw error;
  }
}

function readState(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function liveOwner(file) {
  const pid = readState(file)?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code === "ESRCH") return undefined;
    throw error;
  }
  return pid;
}

function portInUse(url) {
  return new Promise((done, reject) => {
    const socket = createConnection({ host: url.hostname === "[::1]" ? "::1" : url.hostname, port: Number(url.port || 80) });
    socket.setTimeout(1000);
    socket.once("connect", () => { socket.destroy(); done(true); });
    socket.once("timeout", () => socket.destroy(new Error("Memory port check timed out")));
    socket.once("error", error => error.code === "ECONNREFUSED" ? done(false) : reject(error));
  });
}

async function prepare(configPath, endpoint) {
  const target = new URL(endpoint);
  if (target.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) {
    console.error("[dev-start] external Memory endpoint configured, leaving it unchanged");
    return false;
  }
  const home = dirname(resolve(configPath));
  const serviceHome = join(home, "memory-service");
  const state = readState(join(serviceHome, "runtime.json"));
  const lock = join(serviceHome, "service.lock");
  const owner = liveOwner(lock);
  const belongsHere = path => path && canonical(path) === canonical(configPath);
  const matches = state && belongsHere(state.configPath) && new URL(state.endpoint).origin === target.origin;
  if (owner && (!matches || state.pid !== owner)) {
    throw new Error(`Memory lock belongs to another endpoint or a starting service (pid ${owner}). Check ${lock} and retry.`);
  }
  if (!owner && await portInUse(target)) {
    throw new Error(`Port ${target.port || 80} is occupied by an unverified process. Leave it running and check the Memory configuration.`);
  }
  if (owner) {
    const { currentInstalledRuntime, stopInstalledMemoryService } = await import("../../../Memory/dist/src/cli/runtime-installer.js");
    const installed = await currentInstalledRuntime(home);
    if (installed?.configPath && !belongsHere(installed.configPath)) {
      throw new Error("Installed Memory points at another configuration. Stop its service separately before retrying.");
    }
    // Only the default profile may control the OS-wide user registration.
    const userService = canonical(home) === canonical(join(homedir(), ".memmy"));
    console.error(`[dev-start] stopping ${state.buildId ? "installed" : "local"} Memory (pid ${owner})`);
    await stopInstalledMemoryService(home, userService ? {} : { stopUserService() {} });
    const dbLock = state.sqlitePath && resolve(state.sqlitePath) + ".server.lock";
    const deadline = Date.now() + 10_000;
    while (liveOwner(lock) || (dbLock && liveOwner(dbLock))) {
      if (Date.now() >= deadline) throw new Error("Memory still owns its storage. Check the service and retry.");
      await delay(100);
    }
    if (await portInUse(target)) throw new Error("Memory port is still occupied after shutdown. Check the service and retry.");
  }
  return true;
}

// stdout is consumed by dev-start.sh. Never enable the local child check for
// a deliberately external service.
try {
  process.stdout.write(await prepare(process.argv[2], process.argv[3]) ? "1" : "0");
} catch (error) {
  console.error("[dev-start] " + error.message);
  process.exitCode = 1;
}
