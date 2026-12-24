import { existsSync } from "node:fs";
import { join } from "node:path";

// Reuse a pre-rename store in place. Never merge profiles or retry a corrupt
// current store with credentials or conversations from a different one.
export function sideDiveStoragePath(parent: string): string {
  const current = join(parent, "side-dive");
  const legacy = join(parent, "sky-dive");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}
