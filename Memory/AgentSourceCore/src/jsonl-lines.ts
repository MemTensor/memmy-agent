/** Jsonl lines module. */
import { createReadStream } from "node:fs";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { readonly [key: string]: JsonValue };

/**
 * Streams valid object rows from a JSONL file.
 * Malformed and non-object rows are skipped without interrupting the stream.
 *
 * @param filePath JSONL file path.
 * @param signal Optional abort signal.
 * @returns The JSON objects parsed line by line.
 */
export async function* readJsonlObjects(filePath: string, signal?: AbortSignal, onInvalidRecord?: (reason: string) => void): AsyncIterable<JsonObject> {
  const stream = createReadStream(filePath);
  const maxRecordBytes = 64 * 1024 * 1024;
  let segments: Buffer[] = [];
  let recordBytes = 0;
  let overLimit = false;
  const append = (segment: Buffer): void => {
    if (overLimit || segment.length === 0) return;
    recordBytes += segment.length;
    if (recordBytes > maxRecordBytes) {
      segments = [];
      overLimit = true;
      return;
    }
    segments.push(segment);
  };
  const reset = (): void => {
    segments = [];
    recordBytes = 0;
    overLimit = false;
  };
  const parseSegments = (): JsonObject | null => {
    if (overLimit) {
      onInvalidRecord?.("source_record_over_limit");
      return null;
    }
    const line = segments.length === 1 ? segments[0]! : Buffer.concat(segments, recordBytes);
    const text = line.toString("utf8").trim();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (isJsonObject(parsed)) return parsed;
      onInvalidRecord?.("source_record_invalid");
      return null;
    } catch {
      onInvalidRecord?.("source_record_invalid");
      return null;
    }
  };

  try {
    for await (const chunk of stream) {
      throwIfAborted(signal, filePath);
      const buffer = chunk as Buffer;
      let start = 0;
      while (start <= buffer.length) {
        const newline = buffer.indexOf(0x0a, start);
        if (newline < 0) {
          append(buffer.subarray(start));
          break;
        }
        append(buffer.subarray(start, newline));
        const parsed = parseSegments();
        reset();
        if (parsed) yield parsed;
        start = newline + 1;
      }
    }
    const parsed = parseSegments();
    if (parsed) yield parsed;
  } catch (error) {
    // A stream read after open can fail without reporting the file path.
    if (stream.errored === error && error instanceof Error) {
      const failure = error as NodeJS.ErrnoException;
      if (failure.code === "ENOENT" || failure.code === "EACCES" || failure.code === "EPERM") {
        failure.path ??= filePath;
      }
    }
    throw error;
  } finally {
    stream.destroy();
  }
}

/**
 * Abort-signal check.
 *
 * @param signal Optional abort signal.
 * @param filePath Current file path.
 */
function throwIfAborted(signal: AbortSignal | undefined, filePath: string): void {
  if (signal?.aborted) {
    throw new DOMException(`JSONL read aborted: ${filePath}`, "AbortError");
  }
}

/**
 * JSON object type guard.
 *
 * @param value Unknown value.
 * @returns Whether it is a non-array object.
 */
function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
