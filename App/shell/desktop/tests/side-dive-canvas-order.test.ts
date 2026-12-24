import { describe, expect, it, vi } from "vitest";
import { presentCanvas } from "../src/main/side-dive/canvas-order.js";

function fixture(ordered = true) {
  const handle = Buffer.alloc(8);
  const win = {
    isDestroyed: vi.fn(() => false),
    show: vi.fn(),
    showInactive: vi.fn(),
    getMediaSourceId: vi.fn(() => "window:21345:1"),
    getNativeWindowHandle: vi.fn(() => handle),
    moveTop: vi.fn(),
  };
  const orderCanvas = vi.fn(() => ordered);
  const surface = vi.fn(() => ({ orderCanvas }));
  return { win, surface, orderCanvas, handle };
}

describe("ordering normal SideDive canvas windows", () => {
  it("raises a launcher-created canvas without activating or pinning it", () => {
    const { win, surface, orderCanvas, handle } = fixture();
    presentCanvas(win, false, surface);
    expect(win.showInactive).toHaveBeenCalledBefore(orderCanvas);
    expect(orderCanvas).toHaveBeenCalledWith(handle, 21345);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.moveTop).not.toHaveBeenCalled();
  });
  it("lets an explicit canvas window switch take keyboard focus", () => {
    const { win, surface } = fixture();
    presentCanvas(win, true, surface);
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.showInactive).not.toHaveBeenCalled();
    expect(surface).not.toHaveBeenCalled();
  });
  it.each(["screen:0:1", "window:0:0", "window:98765432101:0"])("rejects unbound source %s", (source) => {
    const { win, surface } = fixture();
    win.getMediaSourceId.mockReturnValue(source);
    presentCanvas(win, false, surface);
    expect(win.moveTop).toHaveBeenCalledOnce();
    expect(surface).not.toHaveBeenCalled();
    expect(win.getNativeWindowHandle).not.toHaveBeenCalled();
    expect(win.show).not.toHaveBeenCalled();
  });
  it("uses the existing fallback if native ordering is unavailable", () => {
    const { win, surface } = fixture(false);
    presentCanvas(win, false, surface);
    expect(win.moveTop).toHaveBeenCalledOnce();
    expect(win.show).not.toHaveBeenCalled();
    presentCanvas(win, false, () => {
      throw new Error("missing component");
    });
    expect(win.moveTop).toHaveBeenCalledTimes(2);
  });
  it("does not touch handles for a window closed on show", () => {
    const { win, surface } = fixture();
    win.isDestroyed.mockReturnValueOnce(false).mockReturnValue(true);
    presentCanvas(win, false, surface);
    expect(win.moveTop).not.toHaveBeenCalled();
    expect(win.getNativeWindowHandle).not.toHaveBeenCalled();
    expect(surface).not.toHaveBeenCalled();
  });
});
