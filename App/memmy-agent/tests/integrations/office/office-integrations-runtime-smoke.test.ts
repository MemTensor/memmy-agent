import { afterEach, expect, it } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureOfficeRuntime, officeProcessEnvironment, runOfficeProcess } from "../../../src/integrations/office/cli-runtime.js";
import type { OfficeProvider } from "@memmy/local-api-contracts";

// Explicit opt-in: downloads official runtimes/Skills into a disposable directory, never logs in.
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });
it.runIf(process.env.MEMMATE_OFFICE_RUNTIME_SMOKE === "1").each<OfficeProvider>(["feishu", "dingtalk", "wecom"])("installs or reuses the real official %s CLI with isolated Skills", async provider => {
  const root = await mkdtemp(path.join(tmpdir(), "memmate-office-real-")); directories.push(root);
  const controller = new AbortController();
  const installed = await ensureOfficeRuntime({ root, provider, fetchImpl: fetch, run: runOfficeProcess, signal: controller.signal });
  const result = await runOfficeProcess(installed.executable, ["--version"], { cwd: root, env: officeProcessEnvironment(provider, path.join(root, "config")), timeoutMs: 15_000 });
  expect(result.code).toBe(0); expect(result.stdout).toContain(installed.version);
  expect((await readdir(installed.skillsDirectory)).some(name => /^(lark-|dingtalk-|wecomcli-)/.test(name))).toBe(true);
}, 240_000);
