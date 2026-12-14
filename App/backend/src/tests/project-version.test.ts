import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { postAnalyticsEvents } from "../analytics/analytics-transport.js";
import { MEMMY_VERSION } from "../project-version.js";

describe("project version", () => {
  it("matches the release metadata consumed by Desktop and Agent", () => {
    const repoRoot = resolve(import.meta.dirname, "../../../..");
    const rootManifest = JSON.parse(
      readFileSync(resolve(repoRoot, "package.json"), "utf8"),
    );

    expect(MEMMY_VERSION).toBe(rootManifest.version);
    expect(MEMMY_VERSION).toMatch(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
    expect(readFileSync(resolve(repoRoot, "App/backend/src/project-version.ts"), "utf8"))
      .toContain(`MEMMY_VERSION = ${JSON.stringify(rootManifest.version)}`);
    for (const path of ["App/shell/desktop/package.json", "App/memmy-agent/package.json"]) {
      const consumer = JSON.parse(readFileSync(resolve(repoRoot, path), "utf8"));
      expect(MEMMY_VERSION, path).toBe(consumer.version);
    }
  });

  it("reports the installed release version for every event in a batch", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    await postAnalyticsEvents({
      baseUrl: "https://analytics.test",
      installationId: "test-installation",
      events: [
        { eventName: "app_started" },
        { eventName: "update_checked", params: { app_version: "stale-version" } },
      ],
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.events).toMatchObject([
      { eventName: "app_started", params: { app_version: MEMMY_VERSION } },
      { eventName: "update_checked", params: { app_version: MEMMY_VERSION } },
    ]);
  });
});
