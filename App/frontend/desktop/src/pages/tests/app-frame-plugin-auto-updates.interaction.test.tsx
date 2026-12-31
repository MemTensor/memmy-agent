// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AppClients } from "../../api/client-types.js";
import { ApiClientsContext, AppProviders } from "../../app/providers.js";
import { PLUGIN_CHANGE_EVENT } from "../../lib/plugin-change-event.js";
import { AppFrame } from "../app-frame.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("updates an eligible plugin from the desktop shell without rendering a sidebar update dot", async () => {
  const catalog = vi.fn(async () => [{
    manifest: { id: "review", version: "2.0.0" },
    eligibility: { canInstall: true },
    autoUpdateFromVersion: "1.0.0"
  }]);
  const update = vi.fn(async () => undefined);
  const clients = {
    runtimeConfig: { baseUrl: "http://127.0.0.1:1", localToken: "test-token" },
    plugins: { catalog, list: async () => [{ id: "review", version: "1.0.0" }], update }
  } as unknown as AppClients;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <AppProviders>
        <ApiClientsContext.Provider value={{ clients, setClients: () => undefined }}>
          <AppFrame title="Workspace"><div>Workspace</div></AppFrame>
        </ApiClientsContext.Provider>
      </AppProviders>
    ));
    expect(update).toHaveBeenCalledExactlyOnceWith("review", "2.0.0", "1.0.0");
    expect(container.querySelector("nav")).not.toBeNull();
    expect(container.querySelector('nav [role="status"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
  const calls = catalog.mock.calls.length;
  window.dispatchEvent(new Event(PLUGIN_CHANGE_EVENT));
  expect(catalog).toHaveBeenCalledTimes(calls);
});
