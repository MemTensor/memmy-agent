import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyDevelopmentMemory, type ManagedChild } from "../src/main/runtime-services.js";

const execute = promisify(execFile);
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
let root: string;
let service: string;
let config: string;
let endpoint: string;
let listener: Server;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "memmy dev memory "));
  service = join(root, ".memmy", "memory-service");
  config = join(dirname(service), "config.yaml");
  await mkdir(service, { recursive: true });
  const helper = "scripts/internal/shared/stop-dev-memory.mjs";
  await mkdir(dirname(join(root, helper)), { recursive: true });
  await copyFile(join(repo, helper), join(root, helper));
  const installer = join(root, "Memory/dist/src/cli/runtime-installer.js");
  await mkdir(dirname(installer), { recursive: true });
  // Isolate the OS service manager. Simulate SQLite draining after HTTP stops.
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(installer, `
    import { rmSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    export const currentInstalledRuntime = () => ({ configPath: process.env.MEMMY_CONFIG });
    export function stopInstalledMemoryService(home, options) {
      if (options.stopUserService) throw new Error("expected the default user manager");
      writeFileSync(join(home, "stopped"), "yes");
      rmSync(join(home, "memory-service/service.lock"));
      setTimeout(() => rmSync(join(home, "memory-service/test.sqlite.server.lock")), 150);
    }
  `);
  listener = createServer(socket => socket.end());
  await new Promise<void>(done => listener.listen(0, "127.0.0.1", done));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("expected local test listener");
  endpoint = "http://127.0.0.1:" + address.port;
});

afterEach(async () => {
  if (listener.listening) listener.close();
  await rm(root, { recursive: true, force: true });
});

function prepare(url = endpoint) {
  return execute("bash", ["-c", `
    source scripts/dev-start.sh
    ROOT_DIR="$FIXTURE"
    npm() { test "$*" = "run memory:build"; }
    prepare_dev_memory
    echo "verify=$MEMMY_DEV_REQUIRE_FRESH_MEMORY"
  `], { cwd: repo, env: { ...process.env, HOME: root, USERPROFILE: root, FIXTURE: root,
    MEMMY_MEMORY_URL: url, MEMMY_RUNTIME_NODE_PATH: process.execPath, MEMMY_CONFIG: config } });
}

async function owner(pid: number) {
  await writeFile(join(service, "service.lock"), JSON.stringify({ pid: process.pid }));
  await writeFile(join(service, "runtime.json"), JSON.stringify({
    pid, configPath: config, endpoint, status: "ready", buildId: "installed", sqlitePath: join(service, "test.sqlite")
  }));
  await writeFile(join(service, "test.sqlite.server.lock"), JSON.stringify({ pid: process.pid }));
}

describe("dev-start Memory handover", () => {
  it("excludes Memory from the generic port and packaged-app cleanup", async () => {
    const { stdout } = await execute("bash", ["-c", `
      source scripts/dev-start.sh
      MEMMY_MEMORY_PORT_VALUE=49211
      lsof() { case "$1" in *:18960|*:49211) echo 731 ;; esac; }
      pgrep() { case "$2" in */Memmy.app/Contents/MacOS/Memmy) printf '%s\\n' 732 734 735 ;; *Memory/*) echo 733 ;; esac; }
      ps() {
        case "$3" in
          732) echo "/Applications/Memmy.app/Contents/MacOS/Memmy /old/dist/src/server/index.js" ;;
          734) echo "/Applications/Memmy.app/Contents/MacOS/Memmy /old/bin/memmy-memory-service.cjs" ;;
          735) echo "/Applications/Memmy.app/Contents/MacOS/Memmy" ;;
        esac
      }
      kill() { echo "kill $*"; }
      sleep() { :; }
      stop_existing_stack
    `], { cwd: repo });
    expect(stdout.trim().split("\n").filter(line => line.startsWith("kill "))).toEqual(["kill 735"]);
  });

  it("requires a new child on a clean start with no runtime files", async () => {
    listener.close();
    expect((await prepare()).stdout).toContain("verify=1");
  });

  it("stops the matching user service and waits for the database lock", async () => {
    listener.close();
    await owner(process.pid);
    const result = await prepare();
    expect(result.stdout).toContain("verify=1");
    expect(result.stderr).toContain("stopping installed Memory");
    expect(await readFile(join(dirname(service), "stopped"), "utf8")).toBe("yes");
    await expect(readFile(join(service, "test.sqlite.server.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not stop an unrelated listener or a mismatched owner", async () => {
    await expect(prepare()).rejects.toThrow("unverified process");
    await owner(process.pid + 1);
    await expect(prepare()).rejects.toThrow("Memory lock belongs to another");
    expect(listener.listening).toBe(true);
    await expect(readFile(join(dirname(service), "stopped"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps an external endpoint independent of the local runtime", async () => {
    await owner(process.pid);
    expect((await prepare("https://example.invalid")).stdout).toContain("verify=0");
    await expect(readFile(join(dirname(service), "stopped"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stops startup if the port is taken again during shutdown", async () => {
    await owner(process.pid);
    await expect(prepare()).rejects.toThrow("still occupied after shutdown");
  });

  it("checks the actual ready process, including a manager restart during the build", async () => {
    const entry = join(root, "Memory/dist/src/server/index.js");
    const runtime = { configPath: config, memoryBaseUrl: endpoint };
    const child = { name: "memory", process: { pid: process.pid, spawnargs: ["node", entry],
      exitCode: null, signalCode: null } } as ManagedChild;
    const verify = (children: ManagedChild[]) => verifyDevelopmentMemory(Promise.resolve(), entry, runtime, children);
    await owner(process.pid);
    await expect(verify([])).rejects.toThrow("fresh Memory child");
    await expect(verify([child])).resolves.toBeUndefined();
    await owner(process.pid + 1);
    await expect(verify([child])).rejects.toThrow("does not match");
  });
});
