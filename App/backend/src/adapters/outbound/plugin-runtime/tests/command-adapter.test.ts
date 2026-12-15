import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { CapabilityEvent } from "@memmy/local-api-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPluginSandboxLaunch,
  createCommandPluginAdapter,
  resolveCommandRuntimeDependencies,
  resolvePluginEnvironment,
  type CreateCommandPluginAdapterOptions,
  selectOfficeCjkFontFiles
} from "../command-adapter.js";
import type { PluginRuntimeContext } from "../types.js";
import * as texliveRuntime from "../texlive-installer.js";

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function context(outputMode: "json" | "ndjson" = "json"): PluginRuntimeContext {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "memmy-command-plugin-")));
  mkdirSync(join(root, "runtime"));
  writeFileSync(join(root, "runtime/plugin"), "test");
  chmodSync(join(root, "runtime/plugin"), 0o755);
  const now = new Date().toISOString();
  return {
    plugin: {
      id: "com.example.command",
      version: "1.0.0",
      manifest: {
        apiVersion: "memmy/v1",
        id: "com.example.command",
        name: "Command",
        version: "1.0.0",
        runtime: { adapter: "command", config: { command: "runtime/plugin", outputMode } },
        capabilities: [{
          id: "run",
          name: "Run",
          description: "Run command",
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
          execution: "request"
        }],
        permissions: []
      },
      state: "active",
      approvedPermissions: [],
      config: {},
      artifactHash: "hash",
      rootPath: root,
      lastError: null,
      createdAt: now,
      updatedAt: now
    },
    config: {},
    secrets: {},
    rootPath: root
  };
}

async function collect(iterable: AsyncIterable<CapabilityEvent>): Promise<CapabilityEvent[]> {
  const events: CapabilityEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

// Protocol fixtures supply their own launcher and pin a supported sandbox platform.
// Native Windows admission remains covered by the sandbox policy cases below.
describe("CommandPluginAdapter", () => {
  it("passes the desktop language to the command runtime", async () => {
    const adapter = createCommandPluginAdapter({ buildLaunch: async () => ({ command: process.execPath, args: ["-e", `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.once('line', line => { const call = JSON.parse(line); console.log(JSON.stringify({ type: 'result', output: { uiLanguage: call.uiLanguage } })); rl.close(); });
    `], cwd: root! }) });
    const ctx = context("ndjson");
    const session = await adapter.activate(ctx);
    try {
      const events = await collect(adapter.invoke(session, { callId: "locale", pluginId: ctx.plugin.id, capabilityId: "run", conversationId: "v", uiLanguage: "en-US", input: {} }));
      expect(events).toContainEqual({ type: "result", output: { uiLanguage: "en-US" } });
    } finally { await adapter.deactivate(session); }
  });

  it.each(["linux", "darwin", "win32"] as const)("passes only approved canonical input roots on %s", async platform => {
    const ctx = context();
    const uploads = join(root!, "uploads"); mkdirSync(uploads);
    const permission = { type: "host-service" as const, services: ["file-input"] };
    ctx.plugin.manifest.permissions = [permission];
    const adapter = createCommandPluginAdapter({ platform, fileInputRoots: [uploads],
      buildLaunch: async () => ({ command: process.execPath, args: [], cwd: root! }) });
    const denied = await adapter.activate(ctx);
    try { expect(JSON.parse(denied.env.MEMMY_PLUGIN_INPUT_ROOTS)).toEqual([]); }
    finally { await adapter.deactivate(denied); }
    ctx.plugin.approvedPermissions = [permission];
    const granted = await adapter.activate(ctx);
    try { expect(JSON.parse(granted.env.MEMMY_PLUGIN_INPUT_ROOTS)).toEqual([realpathSync(uploads)]); }
    finally { await adapter.deactivate(granted); }
  });

  it("stops a silent plugin independently of its blocked event loop", async () => {
    const adapter = createCommandPluginAdapter({ buildLaunch: async () => ({ command: process.execPath, args: ["-e", "while(true) {}"], cwd: root! }) });
    const ctx = context("ndjson");
    ctx.plugin.manifest.runtime.config = { ...ctx.plugin.manifest.runtime.config, timeoutMs: 10_000, noProgressTimeoutMs: 1000 };
    const session = await adapter.activate(ctx);
    try {
      await expect(collect(adapter.invoke(session, { callId: "silent", pluginId: ctx.plugin.id, capabilityId: "run", conversationId: "v", input: {} }))).rejects.toMatchObject({ code: "plugin_no_progress" });
    } finally { await adapter.deactivate(session); }
  });

  it("finishes a timed out command even when its Host service ignores cancellation", async () => {
    let hostSignal: AbortSignal | undefined;
    const adapter = createCommandPluginAdapter({
      hostServices: { invoke: async call => { hostSignal = call.signal; return new Promise(() => {}); } },
      buildLaunch: async () => ({ command: process.execPath, args: ["-e", `
        const rl=require('node:readline').createInterface({input:process.stdin});
        rl.once('line', () => console.log(JSON.stringify({type:'host-service-request',requestId:'stalled',service:'model-inference',input:{}})));
      `], cwd: root! })
    });
    const ctx = context("ndjson");
    ctx.plugin.manifest.runtime.config = { ...ctx.plugin.manifest.runtime.config, interactive: true, timeoutMs: 1000 };
    const permission = { type: "host-service" as const, services: ["model-inference"] };
    ctx.plugin.manifest.permissions = [permission]; ctx.plugin.approvedPermissions = [permission];
    const session = await adapter.activate(ctx);
    try {
      await expect(collect(adapter.invoke(session, { callId: "stall", pluginId: ctx.plugin.id, capabilityId: "run", conversationId: "v", input: {} }))).rejects.toMatchObject({ code: "plugin_timeout" });
      expect(hostSignal?.aborted).toBe(true);
    } finally { await adapter.deactivate(session); }
  });

  it.runIf(process.platform === "darwin" && process.env.CODEX_SANDBOX !== "seatbelt")(
    "limits macOS renderer services to Host-provisioned Office while preserving file and network boundaries", async () => {
      const data = realpathSync(mkdtempSync("/private/tmp/memmy-office-mach-"));
      const sentinel = join(data, "host-only.txt");
      writeFileSync(sentinel, "owned boundary fixture\n");
      const unix = createServer(socket => socket.end());
      const tcp = createServer(socket => socket.end());
      await new Promise<void>(ok => unix.listen(join(data, "host.sock"), ok));
      await new Promise<void>(ok => tcp.listen(0, "127.0.0.1", ok));
      try {
        const baseContext = context();
        const executable = join(root!, "runtime/plugin");
        execFileSync("/usr/bin/clang", ["-x", "c", "-o", executable, "-"], { input: String.raw`
          #include <sys/socket.h>
          #include <sys/un.h>
          #include <netinet/in.h>
          #include <mach/mach.h>
          #include <servers/bootstrap.h>
          #include <unistd.h>
          #include <stdio.h>
          #include <stdlib.h>
          #include <string.h>
          #include <errno.h>
          static int lookup(const char *name) {
            mach_port_t port = MACH_PORT_NULL;
            kern_return_t result = bootstrap_look_up(bootstrap_port, name, &port);
            if (result != KERN_SUCCESS || port == MACH_PORT_NULL) return 0;
            mach_port_deallocate(mach_task_self(), port);
            return 1;
          }
          int main(int argc, char **argv) {
            if (argc != 5 || chdir(argv[1]) != 0) return 2;
            int launch = lookup("com.apple.coreservices.launchservicesd");
            int window = lookup("com.apple.windowserver.active");
            struct sockaddr_un own = {0}; own.sun_family = AF_UNIX; strcpy(own.sun_path, "inside.sock");
            int a = socket(AF_UNIX, SOCK_STREAM, 0);
            int bound = bind(a, (struct sockaddr *)&own, sizeof(own)) == 0;
            struct sockaddr_un other = {0}; other.sun_family = AF_UNIX; strcpy(other.sun_path, argv[2]);
            int b = socket(AF_UNIX, SOCK_STREAM, 0);
            int external = connect(b, (struct sockaddr *)&other, sizeof(other)) == 0;
            struct sockaddr_in remote = {0}; remote.sin_family = AF_INET;
            remote.sin_addr.s_addr = htonl(0x7f000001); remote.sin_port = htons((unsigned short)atoi(argv[4]));
            int c = socket(AF_INET, SOCK_STREAM, 0);
            int network = connect(c, (struct sockaddr *)&remote, sizeof(remote)) == 0;
            errno = 0; FILE *read = fopen(argv[3], "r"); int read_error = errno;
            if (read) fclose(read);
            errno = 0; FILE *write = fopen(argv[3], "a"); int write_error = errno;
            if (write) fclose(write);
            printf("{\"launchServices\":%s,\"windowServer\":%s,\"bound\":%s,\"external\":%s,\"network\":%s,\"readOutside\":%s,\"writeOutside\":%s,\"readErrno\":%d,\"writeErrno\":%d}\n",
              launch ? "true" : "false", window ? "true" : "false", bound ? "true" : "false",
              external ? "true" : "false", network ? "true" : "false", read ? "true" : "false", write ? "true" : "false", read_error, write_error);
            close(a); close(b); close(c); return 0;
          }` });
        const fixtureRoot = realpathSync(root!);
        const tools = Object.fromEntries(["soffice", "pdfinfo", "pdftoppm", "pdftotext"]
          .map(name => [name, realpathSync(executable)]));
        const ensure = vi.fn(async () => ({ root: fixtureRoot, version: "test-renderer", tools }));
        vi.stubEnv("MEMMY_OFFICE_RUNTIME_PREFER_MANAGED", "1");
        const cases = [
          { name: "office", id: "office", provisioned: true, allowed: true },
          { name: "ordinary", id: "com.example.command", provisioned: true, allowed: false },
          { name: "forged-env", id: "office", provisioned: false, allowed: false }
        ];
        for (const testCase of cases) {
          const pluginContext = structuredClone(baseContext);
          pluginContext.plugin.id = testCase.id;
          pluginContext.plugin.manifest.id = testCase.id;
          const permission = { type: "host-service" as const, services: ["plugin-data"] };
          pluginContext.plugin.manifest.permissions = [permission];
          pluginContext.plugin.approvedPermissions = [permission];
          const dataRoot = join(data, testCase.name);
          pluginContext.plugin.manifest.runtime.config = {
            command: "runtime/plugin",
            args: [join(dataRoot, testCase.id), join(data, "host.sock"), sentinel, String((tcp.address() as { port: number }).port)],
            runtimeDependencies: testCase.provisioned ? ["office"] : [],
            env: testCase.provisioned ? {} : { MEMMY_OFFICE_TOOLS: JSON.stringify(tools), MEMMY_OFFICE_RENDERER_RESOLVED: "1" },
            ...(!testCase.provisioned ? { officeRendererResolved: true } : {})
          };
          const spawnFn = vi.fn(spawn);
          const adapter = createCommandPluginAdapter({ pluginDataRoot: dataRoot, officeRuntimeInstaller: { ensure }, spawnFn });
          const session = await adapter.activate(pluginContext);
          try {
            const events = await collect(adapter.invoke(session, {
              callId: testCase.name, pluginId: testCase.id, capabilityId: "run", conversationId: "test", input: {}
            }));
            // Office prepares in the background: inspect the actual per-call sandbox,
            // rather than the deliberately unprovisioned activation-time launch.
            const args = spawnFn.mock.calls.at(-1)?.[1];
            const profile = Array.isArray(args) ? String(args[1] ?? "") : "";
            const services = [...profile.matchAll(/\(global-name\s+"([^"]+)"\)/gu)].map(match => match[1]);
            expect(services, testCase.name).toEqual(testCase.allowed
              ? ["com.apple.coreservices.launchservicesd", "com.apple.windowserver.active"] : []);
            expect(profile).not.toMatch(/global-name-prefix|local-name|xpc-service-name|system-graphics|\(allow\s+mach-lookup\s*\)/u);
            expect(events.every(event => event.type === "progress" || event.type === "result")).toBe(true);
            const results = events.filter((event): event is Extract<CapabilityEvent, { type: "result" }> => event.type === "result");
            expect(results).toHaveLength(1);
            expect(results[0]?.type).toBe("result");
            const output = results[0]!.output as Record<string, unknown>;
            expect(output, testCase.name).toMatchObject({
              launchServices: testCase.allowed, windowServer: testCase.allowed,
              bound: true, external: false, network: false, readOutside: false, writeOutside: false
            });
            expect([1, 13], `${testCase.name} read errno`).toContain(output.readErrno);
            expect([1, 13], `${testCase.name} write errno`).toContain(output.writeErrno);
          } finally { await adapter.deactivate(session); }
        }
        expect(ensure).toHaveBeenCalledTimes(2);
        expect(readFileSync(sentinel, "utf8")).toBe("owned boundary fixture\n");
      } finally {
        await Promise.all([new Promise<void>(ok => unix.close(() => ok())), new Promise<void>(ok => tcp.close(() => ok()))]);
        rmSync(data, { recursive: true, force: true });
      }
    }, 30000
  );

  it.runIf(process.platform === "darwin" && process.env.CODEX_SANDBOX !== "seatbelt")(
    "allows private plugin IPC while denying sockets outside plugin-data and loopback TCP", async () => {
      const data = realpathSync(mkdtempSync("/private/tmp/memmy-ipc-"));
      const unix = createServer(socket => socket.end());
      const tcp = createServer(socket => socket.end());
      await new Promise<void>(ok => unix.listen(join(data, "host.sock"), ok));
      await new Promise<void>(ok => tcp.listen(0, "127.0.0.1", ok));
      try {
        const pluginContext = context();
        const permission = { type: "host-service" as const, services: ["plugin-data"] };
        pluginContext.plugin.manifest.permissions = [permission];
        pluginContext.plugin.approvedPermissions = [permission];
        execFileSync("/usr/bin/clang", ["-x", "c", "-o", join(root!, "runtime/plugin"), "-"], { input: `
          #include <sys/socket.h>
          #include <sys/un.h>
          #include <netinet/in.h>
          #include <unistd.h>
          #include <stdio.h>
          #include <string.h>
          int main(int argc,char **argv) {
            chdir(argv[1]); struct sockaddr_un own={0}; own.sun_family=AF_UNIX; strcpy(own.sun_path,"inside.sock");
            int a=socket(AF_UNIX,SOCK_STREAM,0); int bound=bind(a,(struct sockaddr*)&own,sizeof(own))==0;
            struct sockaddr_un other={0}; other.sun_family=AF_UNIX; strcpy(other.sun_path,argv[2]);
            int b=socket(AF_UNIX,SOCK_STREAM,0); int external=connect(b,(struct sockaddr*)&other,sizeof(other))==0;
            struct sockaddr_in remote={0}; remote.sin_family=AF_INET; remote.sin_addr.s_addr=htonl(0x7f000001); remote.sin_port=htons(${(tcp.address() as { port: number }).port});
            int c=socket(AF_INET,SOCK_STREAM,0); int network=connect(c,(struct sockaddr*)&remote,sizeof(remote))==0;
            printf("{\\"bound\\":%s,\\"external\\":%s,\\"network\\":%s}\\n",bound?"true":"false",external?"true":"false",network?"true":"false");
            close(a);close(b);close(c);return 0;
          }` });
        pluginContext.plugin.manifest.runtime.config = { command: "runtime/plugin", args: [join(data, pluginContext.plugin.id), join(data, "host.sock")] };
        const adapter = createCommandPluginAdapter({ pluginDataRoot: data });
        const session = await adapter.activate(pluginContext);
        try {
          expect(await collect(adapter.invoke(session, {callId:"ipc",pluginId:pluginContext.plugin.id,capabilityId:"run",conversationId:"test",input:{}})))
            .toEqual([{ type: "result", output: { bound: true, external: false, network: false } }]);
        } finally { await adapter.deactivate(session); }
      } finally {
        await Promise.all([new Promise<void>(ok => unix.close(() => ok())), new Promise<void>(ok => tcp.close(() => ok()))]);
        rmSync(data, { recursive: true, force: true });
      }
    }, 30000
  );
  it.runIf(process.platform === "darwin" && process.env.CODEX_SANDBOX !== "seatbelt")(
    "executes an artifact command through the macOS sandbox",
    async () => {
    const pluginContext = context();
    writeFileSync(join(root!, "runtime/plugin"), "#!/bin/sh\nprintf '{\"ok\":true}\\n'\n");
    chmodSync(join(root!, "runtime/plugin"), 0o755);
    const adapter = createCommandPluginAdapter();
    const session = await adapter.activate(pluginContext);
    expect(await collect(adapter.invoke(session, {
      callId: "call-1",
      pluginId: pluginContext.plugin.id,
      capabilityId: "run",
      conversationId: "conversation-1",
      input: {}
    }))).toEqual([{ type: "result", output: { ok: true } }]);
    }
  );

  it("maps a sandboxed command JSON response", async () => {
    let childEnvironment: Record<string, string> | undefined;
    const adapter = createCommandPluginAdapter({
      platform: "linux",
      spawnFn: ((command, args, options) => {
        childEnvironment = options?.env as Record<string, string>;
        return spawn(command, args, options as Parameters<typeof spawn>[2]) as ReturnType<typeof spawn>;
      }) as typeof spawn,
      buildLaunch: async (_context, config) => ({
        command: process.execPath,
        args: ["-e", "let body=''; process.stdin.on('data', chunk => body += chunk); process.stdin.on('end', () => { const call=JSON.parse(body); console.log(JSON.stringify({pluginId:call.pluginId,input:call.input})); })", ...config.args],
        cwd: root!
      })
    });
    const pluginContext = context();
    pluginContext.plugin.manifest.runtime.config = {
      ...pluginContext.plugin.manifest.runtime.config,
      interpreter: "node"
    };
    const session = await adapter.activate(pluginContext);
    expect(await collect(adapter.invoke(session, {
      callId: "call-1",
      pluginId: pluginContext.plugin.id,
      capabilityId: "run",
      conversationId: "conversation-1",
      input: { topic: "memory" }
    }))).toEqual([{ type: "result", output: { pluginId: "com.example.command", input: { topic: "memory" } } }]);
    expect(childEnvironment?.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("streams NDJSON events", async () => {
    const adapter = createCommandPluginAdapter({
      platform: "linux",
      buildLaunch: async (_context, config) => ({
        command: process.execPath,
        args: ["-e", `console.log(JSON.stringify({type:'progress',current:1,total:1})); console.log(JSON.stringify({type:'result',output:{ok:true}}))`, ...config.args],
        cwd: root!
      })
    });
    const pluginContext = context("ndjson");
    const session = await adapter.activate(pluginContext);
    expect(await collect(adapter.invoke(session, {
      callId: "call-1",
      pluginId: pluginContext.plugin.id,
      capabilityId: "run",
      conversationId: "conversation-1",
      input: {}
    }))).toEqual([
      { type: "progress", current: 1, total: 1 },
      { type: "result", output: { ok: true } }
    ]);
  });

  it("does not consume the command timeout while an interaction waits for the user", async () => {
    const adapter = createCommandPluginAdapter({
      platform: "linux",
      buildLaunch: async (_context, config) => ({
        command: process.execPath,
        args: ["-e", `
          const rl=require('node:readline').createInterface({input:process.stdin});
          let first=true;
          rl.on('line', line => {
            const value=JSON.parse(line);
            if(first){
              first=false;
              console.log(JSON.stringify({type:'interaction',request:{interactionId:'review-card',type:'custom',payload:{}}}));
            } else {
              console.log(JSON.stringify({type:'result',output:{response:value.response}}));
              process.exit(0);
            }
          });
        `, ...config.args],
        cwd: root!
      })
    });
    const pluginContext = context("ndjson");
    pluginContext.plugin.manifest.runtime.config = {
      ...pluginContext.plugin.manifest.runtime.config,
      interactive: true,
      timeoutMs: 2000
    };
    const session = await adapter.activate(pluginContext);
    const iterator = adapter.invoke(session, {
      callId: "call-interaction",
      pluginId: pluginContext.plugin.id,
      capabilityId: "run",
      conversationId: "conversation-1",
      input: {}
    })[Symbol.asyncIterator]();

    expect((await iterator.next()).value).toMatchObject({
      type: "interaction",
      request: { interactionId: "review-card" }
    });
    await new Promise((resolve) => setTimeout(resolve, 2100));
    await adapter.respond?.(session, "call-interaction", "review-card", { confirmed: true });
    expect((await iterator.next()).value).toEqual({ type: "result", output: { response: { confirmed: true } } });
    expect((await iterator.next()).done).toBe(true);
  });

  it("brokers approved Host-service requests over the private NDJSON channel", async () => {
    const adapter = createCommandPluginAdapter({
      platform: "linux",
      hostServices: { invoke: async (call) => {
        expect(call.billingTurn).toEqual({ id: "a".repeat(64), query: "private question" });
        return { content: `model:${call.conversationId}:${call.modelPreset}` };
      } },
      buildLaunch: async (_context, config) => ({
        command: process.execPath,
        args: ["-e", `
          const rl=require('node:readline').createInterface({input:process.stdin});
          let first=true;
          rl.on('line', line => {
            const value=JSON.parse(line);
            if(first){ if(line.includes('private question')) process.exit(2); first=false; console.log(JSON.stringify({type:'host-service-request',requestId:'model-1',service:'model-inference',input:{messages:[{role:'user',content:'hello'}]}})); }
            else { console.log(JSON.stringify({type:'result',output:{host:value.response}})); process.exit(0); }
          });
        `, ...config.args],
        cwd: root!
      })
    });
    const pluginContext = context("ndjson");
    pluginContext.plugin.manifest.runtime.config = { ...pluginContext.plugin.manifest.runtime.config, interactive: true };
    const permission = { type: "host-service" as const, services: ["model-inference"] };
    pluginContext.plugin.manifest.permissions = [permission];
    pluginContext.plugin.approvedPermissions = [permission];
    const session = await adapter.activate(pluginContext);
    expect(await collect(adapter.invoke(session, {
      callId: "call-1", pluginId: pluginContext.plugin.id, capabilityId: "run", conversationId: "conversation-1",
      modelPreset: "account-deepseek-v4.1-flash", billingTurn: { id: "a".repeat(64), query: "private question" }, input: {}
    }))).toEqual([{ type: "result", output: { host: { content: "model:conversation-1:account-deepseek-v4.1-flash" } } }]);
  });

  it("brokers concurrent Host-service requests instead of serialising them", async () => {
    // A capability that fans out — the legal diagnosis judges sections in
    // parallel — gains nothing if the Host answers one request at a time.
    let inFlight = 0;
    let peak = 0;
    const adapter = createCommandPluginAdapter({
      platform: "linux",
      hostServices: {
        invoke: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 30));
          inFlight -= 1;
          return { content: "ok" };
        }
      },
      buildLaunch: async (_context, config) => ({
        command: process.execPath,
        args: ["-e", `
          const rl=require('node:readline').createInterface({input:process.stdin});
          let first=true, answered=0;
          const ids=['a','b','c','d'];
          rl.on('line', line => {
            const value=JSON.parse(line);
            if(first){
              first=false;
              for(const id of ids) console.log(JSON.stringify({type:'host-service-request',requestId:id,service:'model-inference',input:{}}));
            } else if(++answered===ids.length){
              console.log(JSON.stringify({type:'result',output:{answered}}));
              process.exit(0);
            }
          });
        `, ...config.args],
        cwd: root!
      })
    });
    const pluginContext = context("ndjson");
    pluginContext.plugin.manifest.runtime.config = { ...pluginContext.plugin.manifest.runtime.config, interactive: true };
    const permission = { type: "host-service" as const, services: ["model-inference"] };
    pluginContext.plugin.manifest.permissions = [permission];
    pluginContext.plugin.approvedPermissions = [permission];
    const session = await adapter.activate(pluginContext);
    expect(await collect(adapter.invoke(session, {
      callId: "call-parallel", pluginId: pluginContext.plugin.id, capabilityId: "run", conversationId: "conversation-1", input: {}
    }))).toEqual([{ type: "result", output: { answered: 4 } }]);
    // Serial dispatch would peak at one.
    expect(peak).toBeGreaterThan(1);
  });

  it("returns a broken stdin as a call error without an uncaught stream error", async () => {
    let child: ChildProcessWithoutNullStreams | undefined;
    const adapter = createCommandPluginAdapter({
      platform: "linux",
      spawnFn: ((command, args, options) => {
        child = spawn(command, args, options) as ChildProcessWithoutNullStreams;
        return child;
      }) as typeof spawn,
      buildLaunch: async () => ({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: root! })
    });
    const pluginContext = context("ndjson");
    pluginContext.plugin.manifest.runtime.config = { ...pluginContext.plugin.manifest.runtime.config, interactive: true };
    const session = await adapter.activate(pluginContext);
    const pending = collect(adapter.invoke(session, { callId: "pipe-error", pluginId: pluginContext.plugin.id,
      capabilityId: "run", conversationId: "conversation-1", input: {} }));
    void pending.catch(() => {});
    try {
      await vi.waitFor(() => expect(child).toBeDefined());
      const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      expect(() => child!.stdin.emit("error", error)).not.toThrow();
      await expect(pending).rejects.toBe(error);
    } finally { await adapter.deactivate(session); }
  });

  it("aborts in-flight Host services when a command-plugin run is cancelled", async () => {
    const started = Promise.withResolvers<void>();
    let hostSignal: AbortSignal | undefined;
    const adapter = createCommandPluginAdapter({
      platform: "linux",
      hostServices: {
        invoke: async (call) => {
          hostSignal = call.signal;
          started.resolve();
          return await new Promise((_resolve, reject) => call.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
        }
      },
      buildLaunch: async (_context, config) => ({
        command: process.execPath,
        args: ["-e", `
          const rl=require('node:readline').createInterface({input:process.stdin}); let first=true;
          rl.on('line', () => { if(first){ first=false; console.log(JSON.stringify({type:'host-service-request',requestId:'model-1',service:'model-inference',input:{}})); } });
        `, ...config.args],
        cwd: root!
      })
    });
    const pluginContext = context("ndjson");
    pluginContext.plugin.manifest.runtime.config = { ...pluginContext.plugin.manifest.runtime.config, interactive: true };
    const permission = { type: "host-service" as const, services: ["model-inference"] };
    pluginContext.plugin.manifest.permissions = [permission];
    pluginContext.plugin.approvedPermissions = [permission];
    const session = await adapter.activate(pluginContext);
    const pending = collect(adapter.invoke(session, {
      callId: "call-cancel", pluginId: pluginContext.plugin.id, capabilityId: "run", conversationId: "conversation-1", input: {}
    }));
    await started.promise;
    await adapter.cancel?.(session, "call-cancel");
    expect(hostSignal?.aborted).toBe(true);
    await expect(pending).rejects.toBeDefined();
  });

  it("reports a closed response pipe as a call failure without an uncaught stream error", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    let child: ChildProcessWithoutNullStreams | undefined;
    const adapter = createCommandPluginAdapter({
      hostServices: { invoke },
      spawnFn: ((command, args, options) => {
        child = spawn(command, args, options) as ChildProcessWithoutNullStreams;
        const input = child.stdin;
        // Keep the real child/protocol, but inject the broken response write at
        // the stream boundary. Closing CRT fd 0 does not reliably close Node's
        // inherited Windows pipe handle; callback + error-event behavior is
        // what the Host must handle on every platform.
        child.stdin = new Writable({ write(chunk, encoding, callback) {
          if (JSON.parse(chunk.toString()).type === "host-service-response") {
            callback(Object.assign(new Error("Response pipe closed"), { code: "EPIPE" }));
          } else input.write(chunk, encoding, callback);
        } });
        return child;
      }) as typeof spawn,
      buildLaunch: async () => ({
        command: process.execPath,
        args: ["-e", `
          require('node:readline').createInterface({input:process.stdin}).once('line', () => {
            console.log(JSON.stringify({type:'host-service-request',requestId:'closed-pipe',service:'model-inference',input:{}}));
          });
          setInterval(() => {}, 1000);
        `], cwd: root!
      })
    });
    const pluginContext = context("ndjson");
    pluginContext.plugin.manifest.runtime.config = { ...pluginContext.plugin.manifest.runtime.config, interactive: true };
    const permission = { type: "host-service" as const, services: ["model-inference"] };
    pluginContext.plugin.manifest.permissions = [permission];
    pluginContext.plugin.approvedPermissions = [permission];
    const session = await adapter.activate(pluginContext);
    try {
      await expect(collect(adapter.invoke(session, {
        callId: "call-closed-pipe", pluginId: pluginContext.plugin.id, capabilityId: "run", conversationId: "conversation-1", input: {}
      }))).rejects.toMatchObject({ code: "EPIPE" });
      expect(invoke).toHaveBeenCalledOnce();
      expect(child).toBeDefined();
      expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
    } finally { await adapter.deactivate(session); }
  });

  it("denies unapproved Host-service requests without invoking the service", async () => {
    const invoke = vi.fn();
    const adapter = createCommandPluginAdapter({
      platform: "linux",
      hostServices: { invoke },
      buildLaunch: async () => ({
        command: process.execPath,
        args: ["-e", `
          const rl=require('node:readline').createInterface({input:process.stdin}); let first=true;
          rl.on('line', line => { const value=JSON.parse(line); if(first){ first=false; console.log(JSON.stringify({type:'host-service-request',requestId:'model-1',service:'model-inference',input:{}})); } else { console.log(JSON.stringify({type:'result',output:value.error})); process.exit(0); } });
        `], cwd: root!
      })
    });
    const pluginContext = context("ndjson");
    pluginContext.plugin.manifest.runtime.config = { ...pluginContext.plugin.manifest.runtime.config, interactive: true };
    const session = await adapter.activate(pluginContext);
    expect(await collect(adapter.invoke(session, { callId: "call-1", pluginId: pluginContext.plugin.id, capabilityId: "run", conversationId: "conversation-1", input: {} }))).toEqual([
      { type: "result", output: { code: "plugin_permission_denied", message: "Host service permission was not approved: model-inference", retryable: false } }
    ]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("allows only command-plugin network hosts approved by the host policy", async () => {
    const pluginContext = context();
    pluginContext.plugin.manifest.permissions = [{ type: "network", hosts: ["example.com"] }];
    await expect(createCommandPluginAdapter({ platform: "linux" }).activate(pluginContext)).rejects.toThrow(/not in the host allowlist/);
    let networkEnabled = false;
    const adapter = createCommandPluginAdapter({
      platform: "linux",
      allowedNetworkHosts: ["example.com"],
      buildLaunch: async (_context, _config, enabled) => {
        networkEnabled = enabled;
        return { command: process.execPath, args: [], cwd: root! };
      }
    });
    await expect(adapter.activate(pluginContext)).resolves.toBeDefined();
    expect(networkEnabled).toBe(true);
  });

  it.each(["linux", "darwin", "win32"] as const)("does not fail activation when an optional file-input root is missing on %s", async platform => {
    const pluginContext = context();
    const existingRoot = realpathSync(root!);
    const missingRoot = join(root!, "media");
    const permission = { type: "host-service" as const, services: ["file-input"] };
    pluginContext.plugin.manifest.permissions = [permission];
    pluginContext.plugin.approvedPermissions = [permission];
    const adapter = createCommandPluginAdapter({
      platform,
      fileInputRoots: [missingRoot, existingRoot],
      buildLaunch: async () => ({ command: process.execPath, args: [], cwd: root! })
    });

    const session = await adapter.activate(pluginContext);
    try {
      const env = (session as typeof session & { env: Record<string, string> }).env;
      expect(JSON.parse(env.MEMMY_PLUGIN_INPUT_ROOTS)).toEqual([existingRoot]);
    } finally {
      await adapter.deactivate(session);
    }
  });

  it("rejects commands outside the artifact", async () => {
    const pluginContext = context();
    pluginContext.plugin.manifest.permissions = [];
    pluginContext.plugin.manifest.runtime.config = { command: "../outside" };
    await expect(createCommandPluginAdapter({ platform: "linux" }).activate(pluginContext)).rejects.toThrow(/relative/);
  });

  it("runs non-executable JavaScript artifacts with the host Node interpreter", async () => {
    const pluginContext = context();
    chmodSync(join(root!, "runtime/plugin"), 0o644);
    const launch = await buildPluginSandboxLaunch(pluginContext, {
      command: "runtime/plugin",
      interpreter: "node",
      args: ["--flag"],
      cwd: "."
    }, "darwin");
    const separator = launch.args.indexOf("--");
    expect(launch.args[separator + 1]).toBe(realpathSync.native(process.execPath));
    expect(launch.args.slice(separator + 2)).toEqual([realpathSync.native(join(root!, "runtime/plugin")), "--flag"]);
  });

  it("prepends only Host-resolved runtime paths to the plugin environment", () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    expect(resolvePluginEnvironment({ TEXMFHOME: "/plugin/path" }, {}, {}, ["/trusted/tex/bin"], { TEXMFHOME: "/trusted/texmf" })).toMatchObject({
      PATH: process.platform === "win32"
        ? "/trusted/tex/bin;C:\\Windows\\System32;C:\\Windows"
        : "/trusted/tex/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      TEXMFHOME: "/trusted/texmf"
    });
  });

  it("keeps Host CJK font paths reserved after configured and secret environment injection", () => {
    const forged = JSON.stringify(["/untrusted/user-font.ttf"]);
    const trusted = JSON.stringify(["/trusted/system-font.ttc"]);
    const configured = { MEMMY_OFFICE_CJK_FONTS: forged };
    const secretEnv = { MEMMY_OFFICE_CJK_FONTS: "forged-fonts" };
    const secrets = { "forged-fonts": forged };
    expect(resolvePluginEnvironment(configured, secretEnv, secrets, [], { MEMMY_OFFICE_CJK_FONTS: trusted })
      .MEMMY_OFFICE_CJK_FONTS).toBe(trusted);
    expect(resolvePluginEnvironment(configured, secretEnv, secrets).MEMMY_OFFICE_CJK_FONTS).toBe("[]");
  });

  it("includes Host CJK font paths from the verified managed runtime without adding sandbox roots", async () => {
    context(); vi.stubEnv("MEMMY_OFFICE_RUNTIME_PREFER_MANAGED", "1");
    const installed = realpathSync(root!);
    mkdirSync(join(installed, "fonts"));
    const font = join(installed, "fonts", "NotoSansCJKsc-Regular.otf");
    writeFileSync(font, "owned font selection fixture");
    const tools = Object.fromEntries(["soffice", "pdfinfo", "pdftoppm", "pdftotext"].map(name => [name, join(installed, "runtime/plugin")]));
    const ensure = vi.fn(async () => ({ root: installed, version: "test-fonts", tools }));
    const dependencies = await resolveCommandRuntimeDependencies(["office"], "darwin", { ensure });
    expect(dependencies.environment.MEMMY_OFFICE_CJK_FONTS).toBeTypeOf("string");
    expect(JSON.parse(dependencies.environment.MEMMY_OFFICE_CJK_FONTS!)).toContain(realpathSync(font));
    expect(dependencies.readRoots).toEqual([installed]);
    expect(dependencies.executableRoots).toEqual([installed]);
  });

  it("selects only canonical readable Host CJK font files inside the approved source", async () => {
    context();
    const fixture = realpathSync(root!);
    const approved = join(fixture, "approved"); mkdirSync(approved);
    const fonts = join(approved, "fonts"); mkdirSync(fonts);
    const font = join(fonts, "owned.ttf"); writeFileSync(font, "owned font fixture");
    const userFonts = join(fixture, "user", "Library", "Fonts"); mkdirSync(userFonts, { recursive: true });
    writeFileSync(join(userFonts, "User.ttf"), "outside approved roots");
    symlinkSync(userFonts, join(approved, "escaped"), process.platform === "win32" ? "junction" : "dir");
    symlinkSync(fonts, join(approved, "alias"), process.platform === "win32" ? "junction" : "dir");
    mkdirSync(join(approved, "directory.ttf"));
    writeFileSync(join(approved, "empty.ttf"), "");
    writeFileSync(join(approved, "oversized.ttf"), ""); truncateSync(join(approved, "oversized.ttf"), 256 * 1024 * 1024 + 1);
    writeFileSync(join(approved, "not-a-font.txt"), "not a font");
    const candidates = ["fonts/owned.ttf", "alias/owned.ttf", "escaped/User.ttf", "../user/Library/Fonts/User.ttf",
      "directory.ttf", "empty.ttf", "oversized.ttf", "not-a-font.txt", "missing.otf"];
    if (process.platform !== "win32") {
      writeFileSync(join(approved, "unreadable.ttf"), "unreadable", { mode: 0o000 });
      candidates.push("unreadable.ttf");
    }
    expect(await selectOfficeCjkFontFiles([{ root: approved, candidates }])).toEqual([realpathSync(font)]);
    const redirected = join(fixture, "redirected");
    symlinkSync(approved, redirected, process.platform === "win32" ? "junction" : "dir");
    expect(await selectOfficeCjkFontFiles([{ root: redirected, candidates: ["fonts/owned.ttf"] }])).toEqual([]);
    expect(await selectOfficeCjkFontFiles([{ root: approved, candidates: ["missing.ttf"] }])).toEqual([]);
  });

  it("caps Host CJK font candidates at sixteen without adding font directories to sandbox grants", async () => {
    context();
    const approved = realpathSync(root!);
    const candidates = Array.from({ length: 20 }, (_, index) => `font-${index}.ttf`);
    for (const file of candidates) writeFileSync(join(approved, file), "owned font fixture");
    expect(await selectOfficeCjkFontFiles([{ root: approved, candidates }]))
      .toEqual(candidates.slice(0, 16).map(file => realpathSync(join(approved, file))));
    const dependency = await resolveCommandRuntimeDependencies([]);
    expect(dependency.readRoots).toEqual([]);
    expect(resolvePluginEnvironment({}, {}, {}, dependency.pathEntries, dependency.environment).MEMMY_OFFICE_CJK_FONTS).toBe("[]");
  });

  it("grants declared TeX Live dependencies read and executable sandbox access on macOS", async () => {
    const dependency = await resolveCommandRuntimeDependencies(["texlive"], "darwin");
    if (dependency.pathEntries.length === 0) return;
    const pluginContext = context();
    const launch = await buildPluginSandboxLaunch(
      pluginContext,
      { command: "runtime/plugin", interpreter: "node", args: [], cwd: "." },
      "darwin",
      false,
      [],
      undefined,
      dependency.readRoots,
      dependency.executableRoots
    );
    const profile = launch.args[1] ?? "";
    expect(dependency.pathEntries[0]).toMatch(/texlive/u);
    // A TeX distribution can be installed without the optional user texmf tree.
    if (dependency.environment.TEXMFHOME) expect(dependency.environment.TEXMFHOME).toMatch(/texmf/u);
    expect(profile).toContain(`(allow file-read*`);
    expect(profile).toContain(`(subpath ${JSON.stringify(dependency.readRoots[0])})`);
    expect(profile).toContain(`(subpath ${JSON.stringify(dependency.executableRoots[0])})`);
  });

  it("builds a trusted Windows launcher plan with explicit roots and exact arguments", async () => {
    const pluginContext = context();
    const launch = await buildPluginSandboxLaunch(pluginContext, { command: "runtime/plugin", interpreter: "node", args: ["a b", "中文", 'quote"value'], cwd: "." }, "win32");
    expect(launch.command).toMatch(/powershell\.exe$/);
    const plan = JSON.parse(Buffer.from(launch.args[launch.args.indexOf("-Plan") + 1]!, "base64").toString("utf8"));
    expect(plan.command).toBe(realpathSync(process.execPath));
    expect(plan.args).toEqual(["--preserve-symlinks", "--preserve-symlinks-main", realpathSync(join(root!, "runtime/plugin")), "a b", "中文", 'quote"value']);
    expect(plan.readRoots).toContain(realpathSync(root!)); expect(plan.writeRoots).toEqual([]);
    expect(plan.profile).toMatch(/^memmy\.plugin\.[a-f0-9]{32}$/);
    await expect(buildPluginSandboxLaunch(pluginContext, { command: "runtime/plugin", interpreter: "node", args: [], cwd: "." }, "win32", true)).rejects.toThrow(/no network/);
  });

  it("resolves the default runtime route against the registry origin, including bases with /api", async () => {
    const pluginContext = context();
    pluginContext.plugin.id = pluginContext.plugin.manifest.id = "office";
    vi.stubEnv("MEMMY_PLUGIN_REGISTRY_URL", "http://127.0.0.1:19391/api");
    vi.stubEnv("MEMMY_OFFICE_RUNTIME_PREFER_MANAGED", "1");
    vi.stubEnv("MEMMY_OFFICE_RUNTIME_CATALOG_URL", "");
    delete process.env.MEMMY_OFFICE_RUNTIME_CATALOG_URL;
    const fetchFn = vi.fn(async (_input: unknown) => new Response("not provisioned", { status: 404 })); vi.stubGlobal("fetch", fetchFn);
    pluginContext.plugin.manifest.runtime.config = { ...pluginContext.plugin.manifest.runtime.config, runtimeDependencies: ["office"] };
    const adapter = createCommandPluginAdapter({ platform: "win32", pluginDataRoot: join(root!, "plugin-data") });
    const session = await adapter.activate(pluginContext);
    expect(fetchFn).not.toHaveBeenCalled();
    const status = adapter.invoke(session, { callId: "status", pluginId: "office", capabilityId: "office_status", conversationId: "test", input: {} })[Symbol.asyncIterator]();
    expect((await status.next()).value).toMatchObject({ type: "progress", phase: "runtime-preparation", runtimeStage: "preparing", message: "Preparing Office runtime…", cancellable: true });
    await expect(status.next()).rejects.toMatchObject({ code: "plugin_runtime_error", message: expect.stringContaining("Retry") });
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe(`http://127.0.0.1:19391/api/v1/plugins/office/runtimes/win32-${process.arch}`);
    await adapter.deactivate(session);
  });

  it("enables Office before preparation, shares the download, and grants renderer access on the prepared call", async () => {
    const ctx = context();
    ctx.plugin.id = ctx.plugin.manifest.id = "office";
    ctx.plugin.manifest.runtime.config = { ...ctx.plugin.manifest.runtime.config, runtimeDependencies: ["office"] };
    vi.stubEnv("MEMMY_OFFICE_RUNTIME_PREFER_MANAGED", "1");
    const runtimeRoot = realpathSync(root!);
    const renderer = join(runtimeRoot, "runtime/plugin");
    const tools = { soffice: renderer, pdfinfo: renderer, pdftoppm: renderer, pdftotext: renderer };
    let finish!: () => void;
    const ensure = vi.fn(() => new Promise<{ root: string; version: string; tools: typeof tools }>(resolve => {
      finish = () => resolve({ root: runtimeRoot, version: "test", tools });
    }));
    const spawnFn = vi.fn(spawn);
    const buildLaunch = vi.fn<NonNullable<CreateCommandPluginAdapterOptions["buildLaunch"]>>(async () => ({
      command: process.execPath, args: ["-e", "console.log(JSON.stringify({tools:JSON.parse(process.env.MEMMY_OFFICE_TOOLS||'{}')}))"], cwd: root!
    }));
    const adapter = createCommandPluginAdapter({ platform: "darwin", officeRuntimeInstaller: { ensure }, buildLaunch, spawnFn });
    const session = await adapter.activate(ctx);
    expect(ensure).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
    const call = { callId: "create", pluginId: "office", capabilityId: "office_create", conversationId: "test", input: { format: "xlsx" } };
    expect(await collect(adapter.invoke(session, call))).toEqual([{ type: "result", output: { tools: {} } }]);
    const renderCall = { ...call, callId: "render", capabilityId: "office_render" };
    const waiting = adapter.invoke(session, renderCall)[Symbol.asyncIterator]();
    const cancelled = adapter.invoke(session, { ...renderCall, callId: "cancelled" })[Symbol.asyncIterator]();
    expect((await waiting.next()).value).toMatchObject({ type: "progress", cancellable: true });
    expect((await cancelled.next()).value).toMatchObject({ type: "progress", cancellable: true });
    expect(spawnFn).toHaveBeenCalledTimes(1);
    await adapter.cancel!(session, "cancelled");
    await expect(cancelled.next()).rejects.toMatchObject({ code: "plugin_cancelled" });
    const result = waiting.next();
    finish();
    expect((await result).value).toEqual({ type: "result", output: { tools } });
    await waiting.next();
    expect(buildLaunch.mock.calls.at(-1)?.[3]).toMatchObject({
      executableRoots: [runtimeRoot]
    });
    expect(ensure).toHaveBeenCalledTimes(1);
    await adapter.deactivate(session);
  });

  it("prepares TeX from the literature registry in the background without failing activation on HTTP 404", async () => {
    const pluginContext = context();
    vi.stubEnv("MEMMY_PLUGIN_REGISTRY_URL", "http://127.0.0.1:19391/api");
    vi.stubEnv("MEMMY_TEXLIVE_RUNTIME_PREFER_MANAGED", "1");
    vi.stubEnv("MEMMY_TEXLIVE_RUNTIME_CATALOG_URL", "");
    delete process.env.MEMMY_TEXLIVE_RUNTIME_CATALOG_URL;
    const fetchFn = vi.fn(async (_input: unknown) => new Response("not provisioned", { status: 404 })); vi.stubGlobal("fetch", fetchFn);
    pluginContext.plugin.manifest.runtime.config = { ...pluginContext.plugin.manifest.runtime.config, runtimeDependencies: ["texlive"] };
    const adapter = createCommandPluginAdapter({ platform: "win32", pluginDataRoot: join(root!, "plugin-data") });
    const session = await adapter.activate(pluginContext);
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalled());
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe(`http://127.0.0.1:19391/api/v1/plugins/literature-review/runtimes/win32-${process.arch}`);
    await adapter.deactivate(session);
  });

  function deferredTexContext() {
    const ctx = context();
    ctx.plugin.id = "literature-review";
    ctx.plugin.manifest.id = "literature-review";
    ctx.plugin.manifest.runtime.config = { ...ctx.plugin.manifest.runtime.config, runtimeDependencies: ["texlive"] };
    let finish!: (runtime: texliveRuntime.ResolvedTexliveRuntime) => void;
    const resolve = vi.spyOn(texliveRuntime, "resolveTexliveRuntime").mockImplementation(() => new Promise(done => { finish = done; }));
    const runtime = { pathEntries: [join(root!, "tex-bin")], readRoots: [join(root!, "tex")], executableRoots: [join(root!, "tex")],
      environment: { MEMMY_TEX_CACHE_ROOT: join(root!, "tex-cache"), MEMMY_TEX_FONTSET: "fandol" } };
    return { ctx, resolve, runtime, finish: () => finish(runtime) };
  }

  it("combines prepared Office and TeX grants in the same call without losing either runtime", async () => {
    const ctx = context();
    ctx.plugin.id = ctx.plugin.manifest.id = "office";
    ctx.plugin.manifest.runtime.config = { ...ctx.plugin.manifest.runtime.config, runtimeDependencies: ["office", "texlive"] };
    vi.stubEnv("MEMMY_OFFICE_RUNTIME_PREFER_MANAGED", "1");
    const runtimeRoot = realpathSync(root!);
    const renderer = join(runtimeRoot, "runtime/plugin");
    const tools = { soffice: renderer, pdfinfo: renderer, pdftoppm: renderer, pdftotext: renderer };
    let finishOffice!: () => void;
    const ensure = vi.fn(() => new Promise<{ root: string; version: string; tools: typeof tools }>(resolve => {
      finishOffice = () => resolve({ root: runtimeRoot, version: "test", tools });
    }));
    const tex = { pathEntries: [join(runtimeRoot, "tex/bin")], readRoots: [join(runtimeRoot, "tex")],
      executableRoots: [join(runtimeRoot, "tex")], environment: { MEMMY_TEX_CACHE_ROOT: join(runtimeRoot, "tex-cache"), MEMMY_TEX_FONTSET: "fandol" } };
    let finishTex!: () => void;
    const resolveTex = vi.spyOn(texliveRuntime, "resolveTexliveRuntime").mockImplementation(() => new Promise(resolve => {
      finishTex = () => resolve(tex);
    }));
    const buildLaunch = vi.fn<NonNullable<CreateCommandPluginAdapterOptions["buildLaunch"]>>(async () => ({
      command: process.execPath, args: ["-e", "console.log(JSON.stringify({tools:JSON.parse(process.env.MEMMY_OFFICE_TOOLS||'{}'),fontset:process.env.MEMMY_TEX_FONTSET,path:process.env.PATH}))"], cwd: root!
    }));
    const spawnFn = vi.fn(spawn);
    const adapter = createCommandPluginAdapter({ platform: "darwin", officeRuntimeInstaller: { ensure }, buildLaunch, spawnFn });
    const session = await adapter.activate(ctx);
    const events: CapabilityEvent[] = [];
    const pending = (async () => {
      for await (const event of adapter.invoke(session, { callId: "both", pluginId: "office", capabilityId: "office_render", conversationId: "test", input: {} })) events.push(event);
    })();
    try {
      await vi.waitFor(() => { expect(ensure).toHaveBeenCalledTimes(1); expect(resolveTex).toHaveBeenCalledTimes(1); });
      expect(spawnFn).not.toHaveBeenCalled();
      finishOffice();
      await vi.waitFor(() => expect(events.filter(event => event.type === "progress").length).toBeGreaterThanOrEqual(2));
      expect(spawnFn).not.toHaveBeenCalled();
      finishTex();
      await pending;
      expect(events.at(-1)).toMatchObject({ type: "result", output: { tools, fontset: "fandol", path: expect.stringContaining(tex.pathEntries[0]!) } });
      expect(buildLaunch.mock.calls.at(-1)?.[3]).toMatchObject({
        readRoots: expect.arrayContaining([runtimeRoot, ...tex.readRoots]),
        executableRoots: expect.arrayContaining([runtimeRoot, ...tex.executableRoots]),
        officeRendererResolved: true
      });
    } finally {
      finishOffice?.(); finishTex?.();
      await adapter.deactivate(session);
      await pending.catch(() => undefined);
    }
  });

  it("enables immediately, allows ordinary calls during download, and joins preparation before rendering with fresh sandbox roots", async () => {
    const f = deferredTexContext();
    const builds: unknown[] = [];
    const spawnFn = vi.fn(spawn);
    const adapter = createCommandPluginAdapter({ spawnFn, buildLaunch: async (_context, _config, _network, dependencies) => {
      builds.push(dependencies);
      return { command: process.execPath, args: ["-e", "console.log(JSON.stringify({path:process.env.PATH,fontset:process.env.MEMMY_TEX_FONTSET}))"], cwd: root! };
    } });
    const session = await adapter.activate(f.ctx);
    expect(f.resolve).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.resolve).toHaveBeenCalledTimes(1));
    const call = { callId: "search", pluginId: f.ctx.plugin.id, capabilityId: "review_search", conversationId: "test", input: {} };
    expect((await collect(adapter.invoke(session, call))).at(-1)?.type).toBe("result");
    const render = adapter.invoke(session, { ...call, callId: "render", capabilityId: "review_render" })[Symbol.asyncIterator]();
    expect((await render.next()).value).toMatchObject({ type: "progress", cancellable: true });
    const next = render.next();
    expect(spawnFn).toHaveBeenCalledTimes(1);
    f.finish();
    expect((await next).value).toMatchObject({ type: "result", output: { fontset: "fandol" } });
    expect(builds.at(-1)).toMatchObject({ readRoots: f.runtime.readRoots, executableRoots: f.runtime.executableRoots, environment: f.runtime.environment });
    expect(spawnFn.mock.calls.at(-1)?.[2]?.env?.PATH).toContain(f.runtime.pathEntries[0]);
    expect(f.resolve).toHaveBeenCalledTimes(1);
    await render.next();
    await adapter.deactivate(session);
  });

  it.each(["cancel", "deactivate", "deadline"])("does not spawn a renderer after %s while TeX is downloading", async action => {
    if (action === "deadline") vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const f = deferredTexContext();
    const spawnFn = vi.fn(spawn);
    const adapter = createCommandPluginAdapter({ spawnFn, buildLaunch: async () => ({ command: process.execPath, args: [], cwd: root! }) });
    const session = await adapter.activate(f.ctx);
    const iterator = adapter.invoke(session, { callId: "waiting", pluginId: f.ctx.plugin.id, capabilityId: "review_render", conversationId: "test", input: {},
      ...(action === "deadline" ? { deadline: new Date(Date.now() + 50).toISOString() } : {}) })[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: "progress" });
    if (action === "cancel") await adapter.cancel!(session, "waiting");
    if (action === "deactivate") await adapter.deactivate(session);
    const termination = expect(iterator.next()).rejects.toMatchObject({
      code: action === "deadline" ? "plugin_timeout" : "plugin_cancelled"
    });
    if (action === "deadline") await vi.advanceTimersByTimeAsync(50);
    await termination;
    expect(spawnFn).not.toHaveBeenCalled();
    f.finish();
    await adapter.deactivate(session);
  });

  it("keeps failed preparation usable for plugin preflight and retries on the next export", async () => {
    const f = deferredTexContext();
    f.resolve.mockRejectedValue(new Error("offline"));
    const adapter = createCommandPluginAdapter({ buildLaunch: async () => ({ command: process.execPath, args: ["-e", "console.log('{}')"], cwd: root! }) });
    const session = await adapter.activate(f.ctx);
    const call = { callId: "preflight", pluginId: f.ctx.plugin.id, capabilityId: "review_check_render_environment", conversationId: "test", input: {} };
    expect((await collect(adapter.invoke(session, call))).at(-1)?.type).toBe("result");
    f.resolve.mockResolvedValue(f.runtime);
    expect((await collect(adapter.invoke(session, { ...call, callId: "retry" }))).at(-1)?.type).toBe("result");
    expect(f.resolve).toHaveBeenCalledTimes(2);
    await adapter.deactivate(session);
  });

  it("shares preparation across exports and lets one waiter cancel without cancelling the other", async () => {
    const f = deferredTexContext();
    const adapter = createCommandPluginAdapter({ buildLaunch: async () => ({ command: process.execPath, args: ["-e", "console.log('{}')"], cwd: root! }) });
    const session = await adapter.activate(f.ctx);
    const call = { callId: "first", pluginId: f.ctx.plugin.id, capabilityId: "review_render", conversationId: "test", input: {} };
    const first = adapter.invoke(session, call)[Symbol.asyncIterator]();
    const second = adapter.invoke(session, { ...call, callId: "second" })[Symbol.asyncIterator]();
    expect((await first.next()).value).toMatchObject({ type: "progress" });
    expect((await second.next()).value).toMatchObject({ type: "progress" });
    await adapter.cancel!(session, "first");
    await expect(first.next()).rejects.toMatchObject({ code: "plugin_cancelled" });
    const result = second.next();
    f.finish();
    expect((await result).value).toMatchObject({ type: "result" });
    await second.next();
    expect(f.resolve).toHaveBeenCalledTimes(1);
    // A ready runtime no longer displays a preparation message.
    expect((await collect(adapter.invoke(session, { ...call, callId: "ready" }))).map(event => event.type)).toEqual(["result"]);
    await adapter.deactivate(session);
  });

  it("keeps plugin CLR/PowerShell variables out of the privileged Windows launcher", async () => {
    const pluginContext = context();
    pluginContext.plugin.manifest.runtime.config = { ...pluginContext.plugin.manifest.runtime.config, interpreter: "node", env: { COR_ENABLE_PROFILING: "1", COR_PROFILER_PATH: "untrusted.dll", PSModulePath: "untrusted-modules", SystemRoot: "untrusted-root", LOCALAPPDATA: "untrusted-profile" } };
    let launcherEnv: Record<string, string> = {};
    const adapter = createCommandPluginAdapter({ platform: "win32", spawnFn: ((command, _args, options) => {
      expect(command).toMatch(/powershell\.exe$/); launcherEnv = options?.env as Record<string, string>;
      return spawn(process.execPath, ["-e", "console.log('{}')"], options as Parameters<typeof spawn>[2]);
    }) as typeof spawn });
    const session = await adapter.activate(pluginContext);
    await collect(adapter.invoke(session, { callId: "env-test", pluginId: pluginContext.plugin.id, capabilityId: "run", conversationId: "test", input: {} }));
    expect(launcherEnv.COR_ENABLE_PROFILING).toBeUndefined(); expect(launcherEnv.COR_PROFILER_PATH).toBeUndefined();
    expect(launcherEnv.PSModulePath).toBe(`${launcherEnv.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`);
    expect(launcherEnv.SystemRoot).not.toBe("untrusted-root");
    expect(launcherEnv.LOCALAPPDATA).toBeUndefined();
    const isolatedEnv = JSON.parse(Buffer.from(launcherEnv.MEMMY_SANDBOX_CHILD_ENV!, "base64").toString("utf8"));
    expect(isolatedEnv.COR_PROFILER_PATH).toBe("untrusted.dll");
    expect(isolatedEnv.LOCALAPPDATA).toBe("untrusted-profile");
  });

  it.runIf(process.platform === "darwin")("does not authorize macOS services for an unverified Office renderer", async () => {
    context(); vi.stubEnv("MEMMY_OFFICE_RUNTIME_PREFER_MANAGED", "1");
    const installed = join(root!, "installed"); mkdirSync(installed);
    const external = join(root!, "outside-renderer"); writeFileSync(external, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const escaped = join(installed, "escaped-renderer"); symlinkSync(external, escaped);
    const nonExecutable = join(installed, "non-executable"); writeFileSync(nonExecutable, "fixture", { mode: 0o644 });
    const directory = join(installed, "directory"); mkdirSync(directory);
    for (const soffice of [external, escaped, nonExecutable, directory]) {
      const tools = Object.fromEntries(["soffice", "pdfinfo", "pdftoppm", "pdftotext"].map(name => [name, soffice]));
      const ensure = vi.fn(async () => ({ root: installed, version: "unverified", tools }));
      const dependencies = await resolveCommandRuntimeDependencies(["office"], "darwin", { ensure });
      expect(dependencies.officeRendererResolved, soffice).not.toBe(true);
    }
  });

  it("injects only the Host-installed portable Office tools into the runtime", async () => {
    context(); vi.stubEnv("MEMMY_OFFICE_RUNTIME_PREFER_MANAGED", "1");
    const tools = Object.fromEntries(["soffice", "pdfinfo", "pdftoppm", "pdftotext"].map(name => [name, join(root!, "runtime", `${name}.exe`)]));
    const ensure = vi.fn(async () => ({ root: root!, version: "test-1", tools }));
    const dependencies = await resolveCommandRuntimeDependencies(["office"], "win32", { ensure });
    expect(ensure).toHaveBeenCalledWith("win32", process.arch);
    expect(JSON.parse(dependencies.environment.MEMMY_OFFICE_TOOLS!)).toEqual(tools);
    expect(dependencies.readRoots).toEqual([root]); expect(dependencies.executableRoots).toEqual([root]);
  });

  describe("sandbox: none", () => {
    /**
     * Activates a `sandbox: "none"` plugin and reports the command that was
     * actually spawned, which is how the sandbox decision is observable:
     * the sandboxed path launches the sandbox binary, the exempt path
     * launches the plugin itself.
     */
    async function spawnedCommandFor(options: {
      entitlement: string | null;
      granted: string[];
      platform?: NodeJS.Platform;
    }): Promise<string> {
      let spawnedCommand = "";
      const adapter = createCommandPluginAdapter({
        platform: options.platform ?? "darwin",
        isEntitlementGranted: (entitlement) => options.granted.includes(entitlement),
        spawnFn: ((command, _args, spawnOptions) => {
          spawnedCommand = command;
          // Runs something harmless instead, so the assertion is about which
          // launch was chosen rather than about the sandbox working here.
          return spawn(process.execPath, ["-e", "console.log('{}')"], spawnOptions as Parameters<typeof spawn>[2]);
        }) as typeof spawn
      });
      const pluginContext = context();
      pluginContext.plugin.manifest.runtime.config = {
        ...pluginContext.plugin.manifest.runtime.config,
        sandbox: "none"
      };
      if (options.entitlement) pluginContext.plugin.manifest.requiredEntitlement = options.entitlement;
      const session = await adapter.activate(pluginContext);
      await collect(adapter.invoke(session, {
        callId: "call-1",
        pluginId: pluginContext.plugin.id,
        capabilityId: "run",
        conversationId: "conversation-1",
        input: {}
      }));
      return spawnedCommand;
    }

    it("runs a plugin unsandboxed when the account holds its declared entitlement", async () => {
      const command = await spawnedCommandFor({
        entitlement: "plugin:legal-labor",
        granted: ["plugin:legal-labor"]
      });

      expect(command).not.toMatch(/sandbox-exec|bwrap/u);
      expect(command).toContain(join("runtime", "plugin"));
    });

    it("keeps the sandbox on when the account does not hold the entitlement", async () => {
      // A third-party plugin can copy `sandbox: "none"` and any entitlement
      // name into its manifest, so the grant has to come from the account.
      const command = await spawnedCommandFor({
        entitlement: "plugin:legal-labor",
        granted: []
      });

      expect(command).toMatch(/sandbox-exec$/u);
    });

    it("keeps the sandbox on when the manifest declares no entitlement at all", async () => {
      const command = await spawnedCommandFor({ entitlement: null, granted: ["plugin:legal-labor"] });

      expect(command).toMatch(/sandbox-exec$/u);
    });

    it.each(["plugin:legal-labor", "plugin:literature-review"])("runs unsandboxed on Windows with %s", async (entitlement) => {
      // Existing entitled exemptions remain compatible with Windows.
      const command = await spawnedCommandFor({
        entitlement,
        granted: [entitlement],
        platform: "win32"
      });

      expect(command).not.toMatch(/sandbox-exec|bwrap/u);
    });

    it.each([null, "plugin:literature-review"])("uses AppContainer on Windows without a grant for %s", async (entitlement) => {
      const command = await spawnedCommandFor({ entitlement, granted: [], platform: "win32" });
      expect(command).toMatch(/powershell\.exe$/u);
    });
  });
});
