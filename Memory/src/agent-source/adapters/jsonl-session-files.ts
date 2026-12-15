import { join } from "node:path";
import { readDirectoryIfExists } from "./read-directory.js";
import { statSessionFile } from "./session-file-io.js";
import type { ScanOptions } from "./types.js";

export interface JsonlSessionFile {
  sessionFilePath: string;
}

export interface DiscoverJsonlSessionFilesOptions extends Pick<ScanOptions, "signal" | "sessionFiles"> {
  root: string;
  order?: "path_asc" | "recent_first";
  maxSessions?: number;
}

export async function discoverJsonlSessionFiles(
  options: DiscoverJsonlSessionFilesOptions
): Promise<JsonlSessionFile[]> {
  const files: Array<{ path: string; mtimeMs: number }> = [];
  const directories = [options.root];
  const fileOptions = { ...options, sourceRoot: options.root };

  for (let index = 0; index < directories.length; index += 1) {
    const directory = directories[index]!;
    const entries = await readDirectoryIfExists(directory, options.signal);

    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        directories.push(path);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl") && !/\.jsonl\.bak-/u.test(entry.name)) {
        const file = await statSessionFile(path, fileOptions);
        if (file?.isFile()) files.push({ path, mtimeMs: file.mtimeMs });
      }
    }
  }

  return files
    .sort((left, right) => options.order === "recent_first"
      ? right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path)
      : left.path.localeCompare(right.path))
    .slice(0, options.maxSessions ?? files.length)
    .map((file) => ({ sessionFilePath: file.path }));
}
