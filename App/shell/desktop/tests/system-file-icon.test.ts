import { beforeEach, describe, expect, it, vi } from "vitest";
import { systemFileIcon } from "../src/main/system-file-icon.js";

const { thumbnail, getFileIcon } = vi.hoisted(() => ({ thumbnail: vi.fn(), getFileIcon: vi.fn() }));
vi.mock("electron", () => ({
  app: { getFileIcon },
  nativeImage: { createThumbnailFromPath: thumbnail }
}));

const finder = "/System/Library/CoreServices/Finder.app";
const icon = (data: string) => ({ isEmpty: () => !data, toDataURL: () => data });

describe("system file icons", () => {
  beforeEach(() => {
    getFileIcon.mockReset().mockResolvedValue(icon("system"));
    thumbnail.mockReset().mockResolvedValue(icon("finder"));
  });

  it("reads Finder's own resource when expanding directories", async () => {
    expect(await systemFileIcon(finder, "darwin")).toBe("finder");
    expect(thumbnail).toHaveBeenCalledWith(finder + "/Contents/Resources/Finder.icns", {
      width: 32,
      height: 32
    });
    expect(getFileIcon).not.toHaveBeenCalled();
  });

  it("uses only normal size on macOS, including missing or empty Finder thumbnails", async () => {
    thumbnail.mockRejectedValueOnce(Error("missing")).mockResolvedValueOnce(icon(""));
    for (const path of [finder, finder, "/tmp/image.png"]) {
      expect(await systemFileIcon(path, "darwin")).toBe("system");
      expect(getFileIcon).toHaveBeenLastCalledWith(path, { size: "normal" });
    }
    expect(getFileIcon).toHaveBeenCalledTimes(3);
  });

  it("preserves Explorer's large icon and tolerates unavailable icons", async () => {
    const path = "C:\\Windows\\explorer.exe";
    expect(await systemFileIcon(path, "win32")).toBe("system");
    expect(getFileIcon).toHaveBeenCalledWith(path, { size: "large" });
    expect(thumbnail).not.toHaveBeenCalled();
    getFileIcon.mockResolvedValueOnce(icon("")).mockRejectedValueOnce(Error("unavailable"));
    expect(await systemFileIcon(path, "win32")).toBeNull();
    expect(await systemFileIcon("/tmp/test", "darwin")).toBeNull();
  });
});
