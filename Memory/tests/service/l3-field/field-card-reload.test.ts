import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { MemoryDb } from "../../../src/index.js";
import { enqueueFieldWork, planCards } from "../../../src/service/l3-field/field-generation.js";
import { accountRuntimeConfig, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";
import { machine, setup } from "./field-reader-fixture.js";

const zh = ["上线前先做什么？", "必须先确认，再发布。"];
const en = ["What happens before release?", "Confirm first, then release."];
const repair = ["Release order", en[1]];

for (const flag of ["enableMemoryAdd", "l3FieldCognition"] as const) {
  it.each(["first", "partial", "repair", "invalid-repair"])(
    `keeps accepted text when ${flag} is disabled during the %s response`,
    async (stage) => {
      const x = setup(true);
      const fixture = createMemoryServiceFixture();
      const config = structuredClone(accountRuntimeConfig());
      config.algorithm.l3FieldCognition.enabled = true;
      let settings = structuredClone(config);
      const pauseAt = stage.endsWith("repair") ? 2 : 1;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let calls = 0;
      vi.stubGlobal("fetch", async (url: string) => {
        if (String(url).endsWith("/credits/v1/summary"))
          return Response.json({ code: 0, data: { account: { spendable: "20.00" } } });
        const call = ++calls;
        if (call === pauseAt) await gate;
        const values = call === 1
          ? [...zh, ...(stage === "first" ? en : ["", ""])]
          : stage === "invalid-repair" ? [] : repair;
        const content = JSON.stringify({ A: values });
        return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
      });
      try {
        x.repos.db.exec("UPDATE episodes SET title=''");
        x.item(["side"], "上线前必须先确认，再发布。");
        x.scan();
        planCards(x.repos, Date.now(), true);
        const scope = (await x.catalog())[0]!.id;
        expect(enqueueFieldWork(x.repos)).toBeDefined();
        const service = fixture.createTestMemoryService({
          config, configLoader: () => ({ config: settings }),
          db: new MemoryDb({ path: join(x.homeDir, "field.sqlite") }), mode: "dev",
          l3FieldEnvironment: () => ({ homeDir: x.homeDir, machineId: machine, tempRoots: [] })
        });
        const reload = (enabled: boolean) => {
          settings = structuredClone(config);
          if (flag === "enableMemoryAdd") settings.algorithm.enableMemoryAdd = enabled;
          else settings.algorithm.l3FieldCognition.enabled = enabled;
          expect(service.reloadConfig({ restartFailedProcessing: false })).toMatchObject({
            changed: true, requiresRestart: false
          });
        };
        const read = async () => {
          const refs = (await service.panelFields({ op: "open", scope })).refs!;
          return (await service.panelFields({ op: "page", scope, refs })).cards![0]!.values;
        };

        if (pauseAt === 2) {
          await service.runWorkerOnce(1);
          expect(await read()).toEqual([...zh, null, null]);
        }
        const pending = service.runWorkerOnce(1);
        await vi.waitFor(() => expect(calls).toBe(pauseAt), { interval: 5 });
        reload(false);
        release();
        expect(await pending).toMatchObject({ succeeded: 1, failed: 0 });
        await service.reconcileFields();
        await service.runWorkerOnce(1);
        expect(calls).toBe(pauseAt);
        reload(true);
        if (stage === "partial") expect(await read()).toEqual([...zh, null, null]);
        await service.reconcileFields();
        await service.runWorkerOnce(2);
        const english = stage === "first" ? en : stage === "invalid-repair" ? [null, null] : repair;
        expect(await read()).toEqual([...zh, ...english]);
        expect(calls).toBe(stage === "first" ? 1 : 2);
        expect(enqueueFieldWork(x.repos, Date.now() + 8 * 86400000)).toBeUndefined();
      } finally {
        release();
        await fixture.cleanup();
        vi.unstubAllGlobals();
        x.close();
      }
    }
  );
}
