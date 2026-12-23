/** Account channel tests. */
import { describe, expect, it } from "vitest";
import { resolveDesktopAccountChannel } from "../account-channel.js";

describe("resolveDesktopAccountChannel", () => {
  it("默认使用手机号通道，国际版可切换邮箱通道", () => {
    expect(resolveDesktopAccountChannel()).toBe("phone");
    expect(resolveDesktopAccountChannel("phone")).toBe("phone");
    expect(resolveDesktopAccountChannel("email")).toBe("email");
    expect(resolveDesktopAccountChannel(" EMAIL ")).toBe("email");
  });
});
