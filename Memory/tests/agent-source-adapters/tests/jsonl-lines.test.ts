/** Jsonl lines tests. */
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readJsonlObjects } from "../../../src/agent-source/adapters/jsonl-lines.js";

let tempDir: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("readJsonlObjects", () => {
  it("streams JSON objects and skips empty lines", async () => {
    const filePath = writeJsonl(['{"a":1}', "", '{"b":2}']);

    await expect(collect(readJsonlObjects(filePath))).resolves.toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("skips malformed and non-object rows while continuing with later records", async () => {
    const filePath = writeJsonl([
      '{"a":1}',
      "not-json",
      "[]",
      '{"truncated":',
      '{"b":2}'
    ]);

    await expect(collect(readJsonlObjects(filePath))).resolves.toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("tags a read failure after open with the failed file path and preserves its errno", async () => {
    const filePath = writeJsonl(['{"a":1}', '{"b":2}']);
    const error = Object.assign(new Error("read denied"), { code: "EACCES" });
    const create = fs.createReadStream;
    const reads = vi.spyOn(fs, "createReadStream").mockImplementation((path, options) =>
      create(path, {
        ...(typeof options === "object" ? options : {}),
        highWaterMark: 8,
        fs: {
          open: fs.open, close: fs.close,
          read(fd, buffer, offset, length, position, callback) {
            if (++readCount > 1) callback(error, 0, buffer);
            else fs.read(fd, buffer, offset, length, position, callback);
          }
        }
      })
    );
    let readCount = 0;
    syncBuiltinESMExports();
    const reader = readJsonlObjects(filePath)[Symbol.asyncIterator]();
    expect((await reader.next()).value).toEqual({ a: 1 });
    await expect(reader.next()).rejects.toMatchObject({ code: "EACCES", path: filePath });
    expect(reads).toHaveBeenCalledOnce();
  });

  it("keeps format diagnostics separate from a reader failure and stops on active cancellation", async () => {
    const filePath = writeJsonl(["[]", "not-json", '{"a":1}', '{"b":2}']);
    const controller = new AbortController();
    const onInvalidRecord = vi.fn();
    const reader = readJsonlObjects(filePath, controller.signal, onInvalidRecord)[Symbol.asyncIterator]();
    expect((await reader.next()).value).toEqual({ a: 1 });
    expect(onInvalidRecord.mock.calls).toEqual([["source_record_invalid"], ["source_record_invalid"]]);
    controller.abort();
    await expect(reader.next()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("honors an already aborted signal", async () => {
    const filePath = writeJsonl(['{"a":1}']);
    const controller = new AbortController();
    controller.abort();

    await expect(collect(readJsonlObjects(filePath, controller.signal))).rejects.toMatchObject({
      name: "AbortError"
    });
  });
});

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) {
    values.push(value);
  }

  return values;
}

function writeJsonl(lines: readonly string[]): string {
  tempDir = mkdtempSync(join(tmpdir(), "memmy-jsonl-"));
  const filePath = join(tempDir, "sample.jsonl");
  writeFileSync(filePath, lines.join("\n"), "utf8");
  return filePath;
}
