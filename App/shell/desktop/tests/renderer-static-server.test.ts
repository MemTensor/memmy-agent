import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { startPackagedRendererStaticServer } from "../src/main/renderer-static-server.js";

const servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("packaged renderer static server", () => {
  it.each([true, false])("handles a busy Windows port without taking over its listener (released=%s)", async (released) => {
    const rootDirectory = await mkdtemp(join(tmpdir(), "memmy-renderer-port-"));
    await writeFile(join(rootDirectory, "index.html"), "original");
    const original = await startPackagedRendererStaticServer({ rootDirectory, port: 0 });
    const port = Number(new URL(original.baseUrl).port);
    const start = () => startPackagedRendererStaticServer({ rootDirectory, port, platform: "win32" });
    try {
      if (released) {
        const closing = delay(350).then(() => original.close());
        const [replacement] = await Promise.all([start(), closing]);
        servers.push(replacement);
        expect(replacement.baseUrl).toBe(original.baseUrl);
      } else {
        await expect(start()).rejects.toThrow(`127.0.0.1:${port} 仍被占用`);
        const response = await fetch(original.baseUrl, { headers: { connection: "close" } });
        expect(await response.text()).toBe("original");
      }
    } finally {
      if (!released) await original.close();
      await rm(rootDirectory, { recursive: true, force: true });
    }
  });

  it("serves renderer assets over loopback HTTP", async () => {
    const root = await mkdtemp(join(tmpdir(), "memmy-renderer-static-"));
    await writeFile(join(root, "index.html"), "<!doctype html><title>Memmy</title>", "utf8");
    await writeFile(join(root, "app.js"), "console.log('memmy');", "utf8");
    await writeFile(join(root, "pdf.worker.min.mjs"), "export default 1;", "utf8");
    await writeFile(join(root, "module.wasm"), Buffer.from([0, 97, 115, 109]));

    const server = await startPackagedRendererStaticServer({
      rootDirectory: root,
      port: 0
    });
    servers.push(server);

    const parsed = new URL(server.baseUrl);
    expect(parsed.hostname).toBe("127.0.0.1");
    expect(parsed.port).not.toBe("");

    const indexResponse = await fetch(`${server.baseUrl}/index.html`);
    expect(indexResponse.status).toBe(200);
    expect(await indexResponse.text()).toContain("Memmy");

    const assetResponse = await fetch(`${server.baseUrl}/app.js`);
    expect(assetResponse.status).toBe(200);
    expect(await assetResponse.text()).toContain("memmy");

    const workerResponse = await fetch(`${server.baseUrl}/pdf.worker.min.mjs`);
    expect(workerResponse.status).toBe(200);
    expect(workerResponse.headers.get("content-type")).toContain("text/javascript");
    const wasmResponse = await fetch(server.baseUrl + "/module.wasm");
    expect(wasmResponse.status).toBe(200);
    expect(wasmResponse.headers.get("content-type")).toContain("application/wasm");
  });
});
