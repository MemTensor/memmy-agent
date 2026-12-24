import { describe, expect, it, vi } from "vitest";
import { checkDesktop } from "../src/main/side-dive/desktop-check.js";

const allowed = { screenRecording: true, accessibility: true, postEventAccess: true };
const current = () => true;
function harness() {
  const reader = { permissions: vi.fn().mockResolvedValue(allowed) };
  const desktop = { next: vi.fn().mockResolvedValue({ current }), reset: vi.fn() };
  return { reader, desktop };
}

describe("SideDive first desktop frame", () => {
  it.each([
    [undefined, "unavailable"],
    [{ ...allowed, screenRecording: false }, "unavailable"],
    [{ ...allowed, accessibility: false }, "control"],
  ] as const)("does not capture while the reader reports %o", async (grants, result) => {
    const { reader, desktop } = harness();
    reader.permissions.mockResolvedValue(grants);
    expect(await checkDesktop(reader, desktop, current)).toBe(result);
    expect(desktop.next).not.toHaveBeenCalled();
  });
  it("blocks shortcuts and retries when 27.3.x no longer has full control", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "getSystemVersion");
    try {
      Object.defineProperty(process, "getSystemVersion", { configurable: true, value: () => "27.3.1" });
      const { reader, desktop } = harness();
      for (const restriction of [{ allApplications: false }, { allApplications: true, postEventAccess: false }, {}]) {
        reader.permissions.mockResolvedValueOnce({ ...allowed, ...restriction });
        expect(await checkDesktop(reader, desktop, current)).toBe("control");
      }
      expect(desktop.next).not.toHaveBeenCalled();
      reader.permissions.mockResolvedValueOnce({ ...allowed, allApplications: true });
      expect(await checkDesktop(reader, desktop, current)).toBe("verified");
    } finally {
      if (descriptor) Object.defineProperty(process, "getSystemVersion", descriptor);
      else Reflect.deleteProperty(process, "getSystemVersion");
    }
  });
  it("requires a fresh frame, allows a retry and releases the test frame immediately", async () => {
    const { reader, desktop } = harness();
    desktop.next.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ current: () => false })
      .mockRejectedValueOnce(Error("decoder"));
    for (let i = 0; i < 3; i++) expect(await checkDesktop(reader, desktop, current)).toBe("unavailable");
    expect(desktop.reset).not.toHaveBeenCalled();
    expect(await checkDesktop(reader, desktop, current)).toBe("verified");
    expect(desktop.next).toHaveBeenLastCalledWith(expect.any(AbortSignal), "panel-open");
    expect(desktop.reset).toHaveBeenCalledOnce();
    expect(reader.permissions).toHaveBeenCalledTimes(4);
  });
  it("does not certify a sample from a cancelled session or a previous reader", async () => {
    const { reader, desktop } = harness();
    expect(await checkDesktop(reader, desktop, () => false)).toBe("cancelled");
    expect(desktop.next).not.toHaveBeenCalled();
    let active = true;
    desktop.next.mockImplementation(async () => { active = false; return { current }; });
    expect(await checkDesktop(reader, desktop, () => active)).toBe("cancelled");
    expect(desktop.reset).not.toHaveBeenCalled();
  });
});
