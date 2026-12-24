import { describe, expect, it } from "vitest";
import { resolveHermesHomeCandidates, resolveHermesHomeDirectory } from "../src/agent-source/agent-paths.js";

describe("resolveHermesHomeDirectory", () => {
  const windowsHome = "C:\\Users\\alice";
  const localAppData = "D:\\LocalData";
  const official = "D:\\LocalData\\hermes";
  const legacy = "C:\\Users\\alice\\.hermes";

  it("only offers both retry locations for Windows without an explicit profile", () => {
    const options = { platform: "win32" as const, homeDirectory: windowsHome };
    expect(resolveHermesHomeCandidates({ ...options, environment: { LOCALAPPDATA: localAppData } })).toEqual([official, legacy]);
    expect(resolveHermesHomeCandidates({ ...options, environment: { HERMES_HOME: official } })).toEqual([official]);
    expect(resolveHermesHomeCandidates({ platform: "linux", homeDirectory: "/home/alice", environment: {} }))
      .toEqual(["/home/alice/.hermes"]);
  });

  it.each([
    { layout: "fresh install", existing: [], expected: official },
    { layout: "official install", existing: [official], expected: official },
    { layout: "legacy install", existing: [legacy], expected: legacy },
    { layout: "both installs", existing: [legacy, official], expected: official }
  ])("resolves the Windows Hermes home for $layout", ({ existing, expected }) => {
    expect(resolveHermesHomeDirectory({
      platform: "win32",
      homeDirectory: windowsHome,
      environment: { LOCALAPPDATA: localAppData },
      exists: (directory) => existing.includes(directory)
    })).toBe(expected);
  });

  it("uses AppData under the Windows user profile when LOCALAPPDATA is unset", () => {
    expect(resolveHermesHomeDirectory({
      platform: "win32",
      homeDirectory: windowsHome,
      environment: {},
      exists: () => false
    })).toBe("C:\\Users\\alice\\AppData\\Local\\hermes");
  });

  it("prefers HERMES_HOME even when both Windows install directories exist", () => {
    const override = "E:\\Custom\\Hermes";
    expect(resolveHermesHomeDirectory({
      platform: "win32",
      homeDirectory: windowsHome,
      environment: { LOCALAPPDATA: localAppData, HERMES_HOME: override },
      exists: (directory) => [official, legacy].includes(directory)
    })).toBe(override);
  });

  it.each(["darwin", "linux"] as const)("uses ~/.hermes on %s", (platform) => {
    expect(resolveHermesHomeDirectory({
      platform,
      homeDirectory: "/home/alice",
      environment: { LOCALAPPDATA: "/data/local" },
      exists: () => true
    })).toBe("/home/alice/.hermes");
  });
});
