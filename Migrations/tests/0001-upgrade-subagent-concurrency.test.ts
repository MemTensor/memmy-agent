import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, expect, it, vi } from "vitest";
import { upgradeSubagentConcurrencyV129 } from "../src/migrations/v1.2.9/0001-upgrade-subagent-concurrency.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
it.each([1, 2, 5, 8, undefined])("migrates only the legacy concurrency value %s and is idempotent", async value => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "subagent-concurrency-migration-"));
  roots.push(root);
  const runtimeConfigFile = path.join(root, "config.yaml");
  const defaults = { maxConcurrentSubagents: value, maxToolIterations: 30 };
  await fs.writeFile(runtimeConfigFile, YAML.stringify({ agents: { defaults } }));
  const ctx = { profileWorkspace: root, sessionsDir: path.join(root, "sessions"), runtimeConfigFile,
    sessionDagDir: path.join(root, "dag"), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } };
  expect((await upgradeSubagentConcurrencyV129.up(ctx)).changed).toBe(value === 1 ? 1 : 0);
  expect(YAML.parse(await fs.readFile(runtimeConfigFile, "utf8")).agents.defaults).toEqual({
    ...defaults, maxConcurrentSubagents: value === 1 ? 5 : value,
  });
  expect((await upgradeSubagentConcurrencyV129.up(ctx)).changed).toBe(0);
});
