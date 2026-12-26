import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureMemoryService,
  spawnNodeService,
  stopManagedChild,
  type ManagedChild,
  type PackagedRuntimeConfig,
} from "../src/main/runtime-services.js";

const roots: string[] = [];
const processes: ManagedChild[] = [];

afterEach(async () => {
  await Promise.all(processes.splice(0).map((child) => stopManagedChild(child)));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(options: {
  version?: string;
  pointerVersion?: string;
  pointerBuildId?: string;
  healthVersion?: string;
  buildId?: string;
  bundledBuildId?: string;
  schemaVersion?: number;
  bundledSchemaVersion?: number;
  bundledVersion?: string;
  delay?: number;
  independent?: boolean;
  legacyAuth?: boolean;
  identity?: boolean;
  shutdownDelay?: number;
  wrongConfig?: boolean;
  stopFails?: boolean;
  platform?: NodeJS.Platform;
  repairFails?: boolean;
  repairStopsService?: boolean;
  repairChangesIdentity?: boolean;
  noRuntimeMarkers?: boolean;
  noOfflineRuntime?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "memmy-runtime-upgrade-"));
  roots.push(root);
  const home = join(root, "home");
  const bundledVersion = options.bundledVersion ?? "2.1.1";
  const bundled = join(root, "bundled");
  const serviceHome = join(home, "memory-service");
  const version = options.version ?? "2.1.0";
  const pointerVersion = options.pointerVersion ?? version;
  const pointerBuildId = options.pointerBuildId ?? options.buildId;
  const directory = (v: string, buildId?: string) => join(serviceHome, "runtime", v, "windows-x64", buildId ?? "");
  const runtimeDir = directory(version, options.buildId);
  const pointerDir = directory(pointerVersion, pointerBuildId);
  const pointerEntry = join(pointerDir, "dist", "src", "server", "index.js");
  const entry = join(runtimeDir, "dist", "src", "server", "index.js");
  const cli = join(bundled, "dist", "src", "cli", "index.js");
  const repairCallsPath = join(root, "repair-calls.jsonl");
  await mkdir(dirname(entry), { recursive: true });
  await mkdir(dirname(cli), { recursive: true });
  const reservation = createServer();
  await new Promise<void>((resolveListen) => reservation.listen(0, "127.0.0.1", resolveListen));
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("expected TCP address");
  const port = address.port;
  await new Promise<void>((resolveClose) => reservation.close(() => resolveClose()));
  const config: PackagedRuntimeConfig = {
    configPath: join(home, "config.yaml"), agentWorkspace: join(home, "workspace"),
    memoryDatabasePath: join(home, "memory.sqlite"), memoryBaseUrl: `http://127.0.0.1:${port}`,
    memoryToken: "fixture-service-token", memoryListenHost: "127.0.0.1", memoryListenPort: port,
    agentGatewayBaseUrl: "http://127.0.0.1:18980", agentGatewayHealthHost: "127.0.0.1",
    agentGatewayHealthPort: 18970, agentGatewayBootstrapSecret: "fixture",
  };
  const source = [
    "const fs = require('node:fs'); const path = require('node:path'); const http = require('node:http');",
    "const args = process.argv.slice(2); const arg = key => args[args.indexOf(key) + 1];",
    "const buildId = process.env.FIXTURE_BUILD_ID || undefined;",
    "const db = arg('--db'); const config = arg('--config'); const port = Number(arg('--port'));",
    "const serviceHome = path.join(path.dirname(config), 'memory-service');",
    `const lock = db + '.server.lock'; const version = process.env.FIXTURE_VERSION || ${JSON.stringify(bundledVersion)};`,
    "fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, sqlitePath: db, host: '127.0.0.1', port }));",
    "const server = http.createServer((request, response) => {",
    "  if (request.url === '/api/v1/health') {",
    "    const hasMemoryIdentity = process.env.FIXTURE_IDENTITY !== 'false' && !fs.existsSync(path.join(serviceHome, 'unexpected-service'));",
    // A non-Memory endpoint lacks the health contract; `ok: false` is valid for a degraded Memory service.
    "    const health = hasMemoryIdentity ? { ok: true, storage: { ready: true }, protocolVersion: 1, serviceVersion: process.env.FIXTURE_HEALTH_VERSION || version, buildId } : { serviceVersion: version };",
    "    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(health)); return;",
    "  }",
    "  if (request.url === '/api/v1/auth/check' && process.env.FIXTURE_LEGACY_AUTH !== 'true') {",
    "    const authenticated = request.headers.authorization === 'Bearer fixture-service-token';",
    "    response.writeHead(authenticated ? 200 : 401); response.end(JSON.stringify({ authenticated, authVersion: 1 })); return;",
    "  }",
    "  if (request.url === '/api/v1/admin/shutdown') { response.end('{}'); setImmediate(shutdown); return; }",
    "  response.writeHead(404); response.end();",
    "});",
    "function shutdown() { server.close(() => { setTimeout(() => { fs.rmSync(lock, { force: true }); fs.rmSync(path.join(serviceHome, 'runtime.json'), { force: true }); process.exit(0); }, Number(process.env.FIXTURE_SHUTDOWN_DELAY || 0)); }); server.closeAllConnections(); }",
    "process.on('SIGTERM', shutdown);",
    "setTimeout(() => server.listen(port, '127.0.0.1', () => {",
    "  fs.writeFileSync(path.join(serviceHome, 'runtime.json'), JSON.stringify({ pid: process.pid, endpoint: 'http://127.0.0.1:' + port, configPath: process.env.FIXTURE_WRONG_CONFIG === 'true' ? config + '.other' : config, sqlitePath: db, serviceVersion: version, buildId, protocolVersion: 1 }));",
    "}), Number(process.env.FIXTURE_DELAY || 0));",
  ].join("\n");
  await writeFile(entry, source);
  if (pointerEntry !== entry) {
    await mkdir(dirname(pointerEntry), { recursive: true });
    await writeFile(pointerEntry, source);
  }
  await writeFile(join(bundled, "server.cjs"), source);
  await writeFile(join(bundled, "memory-runtime.json"), JSON.stringify({ version: bundledVersion, protocolVersion: 1, buildId: options.bundledBuildId, schemaVersion: options.bundledSchemaVersion }));
  await writeFile(join(serviceHome, "current.json"), JSON.stringify({
    version: pointerVersion, protocolVersion: 1, target: "windows-x64", runtimeDir: pointerDir, entrypoint: pointerEntry,
    buildId: pointerBuildId, schemaVersion: options.schemaVersion,
    runtimeExecutable: options.independent ? join(root, "independent-node") : process.execPath,
  }));
  await writeFile(cli, [
    "const fs = require('node:fs'); const path = require('node:path');",
    "const args = process.argv.slice(2); const arg = key => args[args.indexOf(key) + 1];",
    "if (args[0] === 'service' && args[1] === 'repair-launcher') {",
    `  fs.appendFileSync(${JSON.stringify(repairCallsPath)}, JSON.stringify(args) + '\\n');`,
    "  if (!fs.existsSync(path.join(arg('--home'), 'memory-service', 'runtime.json'))) { console.error('launcher repair raced a migrating database owner'); process.exit(19); }",
    `  const finishRepair = () => { if (${Boolean(options.repairChangesIdentity)}) fs.writeFileSync(path.join(arg('--home'), 'memory-service', 'unexpected-service'), 'fixture'); if (${Boolean(options.repairFails)}) { console.error('schtasks /Create failed: Access is denied.'); process.exit(23); } process.exit(0); };`,
    `  if (${Boolean(options.repairStopsService)}) {`,
    "    const running = JSON.parse(fs.readFileSync(path.join(arg('--home'), 'memory-service', 'runtime.json'), 'utf8'));",
    "    fetch(running.endpoint + '/api/v1/admin/shutdown', { method: 'POST' }).then(response => {",
    "      if (!response.ok) throw new Error('fixture shutdown failed');",
    "      setInterval(() => { if (!fs.existsSync(running.sqlitePath + '.server.lock')) finishRepair(); }, 10);",
    "    }).catch(error => { console.error(error); process.exit(20); });",
    "    return;",
    "  }",
    "  finishRepair();",
    "}",
    `if (args[0] === 'stop') process.exit(${options.stopFails ? 17 : 0});`,
    "if (args[0] !== 'install' || !args.includes('--skip-service-registration')) process.exit(17);",
    "const home = arg('--home'); const bundled = arg('--runtime-directory');",
    "if (fs.existsSync(arg('--db') + '.server.lock')) { console.error('install raced existing database owner'); process.exit(18); }",
    "const version = JSON.parse(fs.readFileSync(path.join(bundled, 'memory-runtime.json'), 'utf8')).version;",
    "const runtimeDir = path.join(home, 'memory-service', 'runtime', version, 'fixture');",
    "const entrypoint = path.join(runtimeDir, 'dist', 'src', 'server', 'index.js');",
    "fs.mkdirSync(path.dirname(entrypoint), { recursive: true }); fs.copyFileSync(path.join(bundled, 'server.cjs'), entrypoint);",
    "fs.writeFileSync(path.join(home, 'memory-service', 'current.json'), JSON.stringify({ version, protocolVersion: 1, runtimeDir, entrypoint, runtimeExecutable: process.execPath }));",
  ].join("\n"));
  const old = spawnNodeService("memory", entry, ["--config", config.configPath, "--db", config.memoryDatabasePath, "--port", String(port)], {
    FIXTURE_LEGACY_AUTH: String(options.legacyAuth ?? false),
    FIXTURE_BUILD_ID: options.buildId ?? "", FIXTURE_HEALTH_VERSION: options.healthVersion ?? "",
    FIXTURE_VERSION: version, FIXTURE_DELAY: String(options.delay ?? 0),
    FIXTURE_IDENTITY: String(options.identity ?? true),
    FIXTURE_SHUTDOWN_DELAY: String(options.shutdownDelay ?? 0), FIXTURE_WRONG_CONFIG: String(options.wrongConfig ?? false),
  }, { executablePath: process.execPath, logFilePath: join(root, "old.log"), logLevel: "info" });
  processes.push(old);
  const waitUntil = async (check: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await check()) return;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    }
    throw new Error("fixture did not become ready");
  };
  await waitUntil(async () => readFile(config.memoryDatabasePath + ".server.lock").then(() => true, () => false));
  if (!options.delay) await waitUntil(async () => fetch(config.memoryBaseUrl + "/api/v1/health").then(() => true, () => false));
  if (options.noRuntimeMarkers) {
    await rm(join(serviceHome, "current.json"));
    await rm(join(serviceHome, "runtime.json"));
  }
  const children: ManagedChild[] = [];
  return {
    old, config, children,
    async ensure() {
      try {
        await ensureMemoryService({ memoryEntry: entry, agentEntry: join(root, "unused.js") }, config, children, {
          appPath: root, appDatabaseFile: join(home, "app.sqlite"), resourcesPath: root,
          logDirectory: root, logLevel: "info", runtimeExecutable: process.execPath,
          offlineMemoryRuntimeDirectory: options.noOfflineRuntime ? undefined : bundled,
          platform: options.platform,
        });
      } finally {
        processes.push(...children);
      }
    },
    async version() {
      return (await (await fetch(config.memoryBaseUrl + "/api/v1/health")).json() as { serviceVersion: string }).serviceVersion;
    },
    async repairCalls(): Promise<string[][]> {
      return readFile(repairCallsPath, "utf8").then(
        (text) => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
        () => [],
      );
    },
  };
}

describe("bundled Memory upgrades", () => {
  it.each([
    { version: "2.1.0", pointerVersion: "2.1.1" },
    { version: "2.1.1", buildId: "a".repeat(64), pointerBuildId: "b".repeat(64), bundledBuildId: "b".repeat(64) },
  ])("replaces a surviving Windows service after current.json has advanced ($version)", async (options) => {
    const running = await fixture({ ...options, platform: "win32", shutdownDelay: 100 });
    await running.ensure();
    expect(running.old.process.exitCode).toBe(0);
    expect(running.children).toHaveLength(1);
    expect(await running.version()).toBe("2.1.1");
  }, 20_000);

  it.each([
    { independent: true }, { wrongConfig: true }, { version: "2.2.0" }, { platform: "darwin" as const }
  ])("does not stop a service based only on a different Windows pointer (%o)", async (overrides) => {
    const running = await fixture({ platform: "win32", pointerVersion: "2.1.1", ...overrides });
    await running.ensure();
    expect(running.old.process.exitCode).toBeNull();
    expect(running.children).toHaveLength(0);
  }, 15_000);

  it("stops startup without shutting down a different endpoint when live versions disagree", async () => {
    const running = await fixture({ platform: "win32", pointerVersion: "2.1.1", healthVersion: "2.1.1" });
    await expect(running.ensure()).rejects.toThrow("Memory endpoint ownership changed");
    expect(running.old.process.exitCode).toBeNull();
    expect(running.children).toHaveLength(0);
  }, 15_000);

  it("repairs an old Windows launcher before reusing a healthy same-version service", async () => {
    const running = await fixture({ version: "2.1.1", platform: "win32" });
    await running.ensure();
    expect(await running.repairCalls()).toEqual([["service", "repair-launcher", "--home", dirname(running.config.configPath)]]);
    expect(running.children).toHaveLength(0);
    expect(running.old.process.exitCode).toBeNull();
    expect(await running.version()).toBe("2.1.1");
  }, 15_000);

  it("waits for a migrating Windows database owner before repairing its launcher", async () => {
    const running = await fixture({ version: "2.1.1", platform: "win32", delay: 400 });
    await running.ensure();
    expect(await running.repairCalls()).toHaveLength(1);
    expect(running.children).toHaveLength(0);
    expect(running.old.process.exitCode).toBeNull();
  }, 20_000);

  it("starts a Desktop child after launcher repair stops the legacy service", async () => {
    const running = await fixture({ version: "2.1.1", platform: "win32", repairStopsService: true });
    await running.ensure();
    expect(await running.repairCalls()).toHaveLength(1);
    expect(running.old.process.exitCode).toBe(0);
    expect(running.children).toHaveLength(1);
    expect(running.children[0]?.persistOnDesktopExit).toBe(true);
    expect(await running.version()).toBe("2.1.1");
  }, 20_000);

  it.each(["darwin", "linux"] as const)("does not request Windows launcher repair on %s", async (platform) => {
    const running = await fixture({ version: "2.1.1", platform });
    await running.ensure();
    expect(await running.repairCalls()).toEqual([]);
  });

  it("does not request launcher repair without previous runtime markers", async () => {
    const running = await fixture({ version: "2.1.1", platform: "win32", noRuntimeMarkers: true });
    await running.ensure();
    expect(await running.repairCalls()).toEqual([]);
  });

  it("does not request launcher repair without an offline bundled runtime", async () => {
    const running = await fixture({ version: "2.1.1", platform: "win32", noOfflineRuntime: true });
    await running.ensure();
    expect(await running.repairCalls()).toEqual([]);
  });

  it("reuses healthy Memory when a legacy Windows task cannot be updated", async () => {
    const running = await fixture({ version: "2.1.1", platform: "win32", repairFails: true });
    await running.ensure();
    expect(running.children).toHaveLength(0);
    expect(running.old.process.exitCode).toBeNull();
    expect(await running.version()).toBe("2.1.1");
  }, 20_000);

  it.each(["2.1.0", "2.1.1"])("starts a Desktop child if launcher repair stopped Memory %s before task update was denied", async (version) => {
    const running = await fixture({ version, platform: "win32", repairFails: true, repairStopsService: true });
    await running.ensure();
    expect(running.old.process.exitCode).toBe(0);
    expect(running.children).toHaveLength(1);
    expect(await running.version()).toBe("2.1.1");
  });

  it("still waits for migrations before recovering from a denied Windows task update", async () => {
    const running = await fixture({ version: "2.1.1", platform: "win32", repairFails: true, delay: 400 });
    await running.ensure();
    expect(await running.repairCalls()).toHaveLength(1);
    expect(running.children).toHaveLength(0);
    expect(running.old.process.exitCode).toBeNull();
  });

  it("rejects a changed endpoint identity after failed launcher repair", async () => {
    const running = await fixture({ version: "2.1.1", platform: "win32", repairFails: true, repairChangesIdentity: true });
    await expect(running.ensure()).rejects.toThrow("unexpected service");
    expect(running.children).toHaveLength(0);
    expect(running.old.process.exitCode).toBeNull();
  });

  it("leaves an independently launched legacy service alive when authentication cannot be verified", async () => {
    const running = await fixture({ independent: true, legacyAuth: true });
    await expect(running.ensure()).rejects.toThrow("its own installer");
    expect(running.old.process.exitCode).toBeNull();
    expect(running.children).toHaveLength(0);
  });

  it("replaces a healthy older Desktop runtime before reusing its endpoint", async () => {
    const running = await fixture({ legacyAuth: true });
    await running.ensure();
    expect(await running.version()).toBe("2.1.1");
    expect(running.children).toHaveLength(1);
    expect(running.children[0]?.process.pid).not.toBe(running.old.process.pid);
  });

  it.each([undefined, "a".repeat(64)])("replaces an old same-version Desktop build (%s) after releasing its database", async (buildId) => {
    const running = await fixture({ version: "2.1.1", buildId, bundledBuildId: "b".repeat(64), shutdownDelay: 100 });
    await running.ensure();
    expect(running.old.process.exitCode).toBe(0);
    expect(running.children).toHaveLength(1);
    expect(await running.version()).toBe("2.1.1");
  });

  it("reuses an identical Desktop build", async () => {
    const running = await fixture({ version: "2.1.1", buildId: "a".repeat(64), bundledBuildId: "a".repeat(64) });
    await running.ensure();
    expect(running.old.process.exitCode).toBeNull();
    expect(running.children).toHaveLength(0);
  });

  it("keeps a newer compatible independently installed build", async () => {
    const running = await fixture({ version: "2.2.0", buildId: "a".repeat(64), bundledBuildId: "b".repeat(64) });
    await running.ensure();
    expect(running.old.process.exitCode).toBeNull();
    expect(running.children).toHaveLength(0);
  });

  it("does not replace a separately owned same-version build", async () => {
    const running = await fixture({ independent: true, version: "2.1.1", buildId: "a".repeat(64), bundledBuildId: "b".repeat(64) });
    await running.ensure();
    expect(running.old.process.exitCode).toBeNull();
    expect(running.children).toHaveLength(0);
  });

  it("does not replace a same-version build with a lower schema", async () => {
    const running = await fixture({ version: "2.1.1", buildId: "a".repeat(64), bundledBuildId: "b".repeat(64), schemaVersion: 9, bundledSchemaVersion: 8 });
    await running.ensure();
    expect(running.old.process.exitCode).toBeNull();
    expect(running.children).toHaveLength(0);
  });

  it.each([
    ["1.2.401", "1.2.5"],
    ["2.1.1-rc.10", "2.1.1-rc.2"],
    ["2.1.1", "2.1.1-rc.10"],
    ["2.1.1", "2.1.2-rc.1"],
  ])("upgrades the owned Memory runtime from %s to %s", async (version, bundledVersion) => {
    const running = await fixture({ version, bundledVersion });
    await running.ensure();
    expect(await running.version()).toBe(bundledVersion);
    expect(running.old.process.exitCode).toBe(0);
    expect(running.children).toHaveLength(1);
  });

  it.each([
    ["1.2.5", "1.2.401"],
    ["2.1.1-rc.2", "2.1.1-rc.10"],
    ["2.1.1-rc.10", "2.1.1"],
    ["2.1.2-rc.1", "2.1.1"],
  ])("keeps the newer owned Memory runtime %s when Desktop bundles %s", async (version, bundledVersion) => {
    const running = await fixture({ version, bundledVersion });
    await running.ensure();
    expect(await running.version()).toBe(version);
    expect(running.old.process.exitCode).toBeNull();
    expect(running.children).toHaveLength(0);
  });

  it("waits for an older migrating runtime before upgrading and releasing its database lock", async () => {
    const running = await fixture({ delay: 400 });
    await running.ensure();
    expect(await running.version()).toBe("2.1.1");
  });

  it("waits for storage cleanup after HTTP closes before activating the new runtime", async () => {
    const running = await fixture({ shutdownDelay: 150 });
    await running.ensure();
    expect(await running.version()).toBe("2.1.1");
    expect(running.old.process.exitCode).toBe(0);
  });

  it("upgrades through graceful HTTP shutdown when legacy service-manager stop fails", async () => {
    const running = await fixture({ stopFails: true });
    await running.ensure();
    expect(await running.version()).toBe("2.1.1");
    expect(running.old.process.exitCode).toBe(0);
  });

  it.each(["2.1.1", "2.2.0", "unknown"])("reuses a compatible %s runtime", async (version) => {
    const running = await fixture({ version });
    await running.ensure();
    expect(await running.version()).toBe(version);
    expect(running.children).toHaveLength(0);
    expect(running.old.process.exitCode).toBeNull();
  });

  it("leaves a separately installed Memory runtime under its owner's control", async () => {
    const running = await fixture({ independent: true });
    await running.ensure();
    expect(await running.version()).toBe("2.1.0");
    expect(running.children).toHaveLength(0);
    expect(running.old.process.exitCode).toBeNull();
  });

  it("rejects an endpoint without Memory identity without stopping it", async () => {
    const running = await fixture({ identity: false });
    await expect(running.ensure()).rejects.toThrow("unexpected service");
    expect(running.old.process.exitCode).toBeNull();
  });

  it("does not upgrade an endpoint whose running state names another configuration", async () => {
    const running = await fixture({ wrongConfig: true });
    await running.ensure();
    expect(await running.version()).toBe("2.1.0");
    expect(running.children).toHaveLength(0);
    expect(running.old.process.exitCode).toBeNull();
  });
});
