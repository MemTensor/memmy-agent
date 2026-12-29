import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { defineConfig } from "vitest/config";

// Load optional repository test settings before test modules are evaluated, then pin the required
// service addresses to reserved test origins so local .env files and an installed
// Memory daemon cannot affect unrelated unit tests. Integration fixtures can
// explicitly stub their own connection settings.
const moduleDir = dirname(fileURLToPath(import.meta.url));

/**
 * Walk upward from the given directory to find the repository root .env.
 *
 * @param startDir Starting directory.
 * @returns Absolute .env path when found; otherwise null.
 */
function findRepoEnvFile(startDir: string): string | null {
  let current = startDir;
  for (;;) {
    const candidate = join(current, ".env");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

const envPath = findRepoEnvFile(moduleDir);
const parsed = envPath ? (loadDotenv({ path: envPath, processEnv: {} }).parsed ?? {}) : {};
const testEnv = {
  ...parsed,
  MEMMY_INTERACTIVE_RETRIEVAL_TIMEOUT_MS: "",
  MEMMY_CLOUD_SERVICE: "https://cloud.test.invalid",
  MEMMY_MEMORY_URL: "http://memory.test.invalid",
  MEMORY_SERVICE_URL: "http://memory.test.invalid",
  MEMMY_MEMORY_TOKEN: "",
  MEMORY_SERVICE_TOKEN: "",
  MEMMY_AGENT_TASKS_DIR: join(tmpdir(), "memmy-agent-tests", "task-workspaces"),
};

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.{ts,tsx}"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    restoreMocks: true,
    env: testEnv,
  },
  resolve: {
    alias: {
      "memmy-agent": fileURLToPath(new URL("./src/index.ts", import.meta.url)),
      // Repository tests must use current contracts even when App builds are skipped.
      "@memmy/local-api-contracts": fileURLToPath(new URL("../backend/local-api-contracts/src/index.ts", import.meta.url)),
    },
  },
});
