import { describe, expect, it } from "vitest";
import {
  codexProjectGroup,
  createSessionGrouper,
  cursorWorkspaceGroup,
  directoryGroup,
  mainCheckoutOf
} from "../session-group.js";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { isSameWorkspace } from "../local-session-rank.js";
import type { LocalSession } from "../local-session-reader.js";

describe("local session groups", () => {
  it("groups by working directory, named after the folder", () => {
    expect(directoryGroup("/Users/a/MemOS-WorkSpace/")).toEqual({ id: "/Users/a/MemOS-WorkSpace", label: "MemOS-WorkSpace", path: "/Users/a/MemOS-WorkSpace" });
    expect(directoryGroup(null)).toBeNull();
  });

  it("names a Cursor multi-folder workspace after its .code-workspace file", () => {
    expect(cursorWorkspaceGroup("/Users/a/.cursor/glassMultiRootWorkspaces/Memmy-Dev.code-workspace")).toMatchObject({ label: "Memmy-Dev" });
    expect(cursorWorkspaceGroup(null)).toBeNull();
  });

  it("puts a Codex session in the project with the longest matching root", () => {
    const projects = [
      { id: "p-product", name: "MemOS产品", roots: ["/w/MemOS_Product"] },
      { id: "p-lenovo", name: "联想", roots: ["/w/MemOS_Product/企业合作项目/联想/lenovo_chat"] }
    ];
    expect(codexProjectGroup(projects, "/w/MemOS_Product/企业合作项目/联想/lenovo_chat/docs")).toEqual({ id: "p-lenovo", label: "联想", path: null });
    expect(codexProjectGroup(projects, "/w/MemOS_Product/Product_Doc")).toMatchObject({ id: "p-product" });
    expect(codexProjectGroup(projects, "/w/MemOS_Products")).toBeNull();
    expect(codexProjectGroup(projects, null)).toBeNull();
  });

  it("leaves WorkBuddy one-off tasks outside every workspace", () => {
    const grouper = createSessionGrouper(adapter("workbuddy"));
    expect(grouper({ workspacePath: "/Users/a/WorkBuddy/2026-10-14-23-49-28", conversationId: "w-1" })).toBeNull();
    expect(grouper({ workspacePath: "/Users/a/MemOS-CLI", conversationId: "w-2" })).toMatchObject({ label: "MemOS-CLI" });
  });

  it("falls back to directories when the Codex state database cannot be read", () => {
    expect(createSessionGrouper(adapter("codex"))({ workspacePath: "/repo/app", conversationId: "c-1" })).toMatchObject({ id: "/repo/app", label: "app" });
  });

  it("files a git worktree under the repository it was created from", () => {
    expect(mainCheckoutOf("gitdir: /Users/a/GitHub/Project-Drive/.git/worktrees/main-2c81a4de\n")).toBe("/Users/a/GitHub/Project-Drive");
    expect(mainCheckoutOf("gitdir: /Users/a/repo/.git/modules/sub\n")).toBeNull();
    expect(mainCheckoutOf("not a git file")).toBeNull();
  });

  it("leaves Cursor chats outside every workspace when the global store cannot be read", () => {
    const grouper = createSessionGrouper(adapter("cursor"));
    expect(grouper({ workspacePath: null, conversationId: "composer-1" })).toBeNull();
    expect(grouper({ workspacePath: "/w/MemOS_Product", conversationId: "composer-2" })).toMatchObject({ label: "MemOS_Product" });
  });

  it("reads Windows paths the same way, so a session keeps its project and folder", () => {
    // Windows paths use backslashes: taking the last segment by `/` returns the whole path, and comparing a prefix
    // joined with `/` never matches.
    const projects = [
      { id: "p-memos", name: "MemOS产品", roots: ["C:\\work\\MemOS_Product"] },
      { id: "p-lenovo", name: "联想", roots: ["C:\\work\\MemOS_Product\\企业合作项目\\联想\\lenovo_chat"] }
    ];
    expect(codexProjectGroup(projects, "C:\\work\\MemOS_Product\\企业合作项目\\联想\\lenovo_chat\\docs")).toMatchObject({ id: "p-lenovo" });
    expect(codexProjectGroup(projects, "C:\\work\\MemOS_Product_Doc")).toBeNull();
    // The trailing backslash has to go, otherwise the same directory yields two different group ids; the path itself
    // keeps its style.
    expect(directoryGroup("C:\\work\\MemOS_Product\\")).toEqual({
      id: "C:\\work\\MemOS_Product",
      label: "MemOS_Product",
      path: "C:\\work\\MemOS_Product"
    });
  });

  it("matches a Windows long-path session against a plainly recorded project root", () => {
    // Project directories the Codex desktop client creates for itself are recorded in the index cwd as `\\?\C:\…`,
    // while the registered project root is `C:\…`.
    const projects = [{ id: "p-test", name: "测试", roots: ["C:\\Users\\sunq\\Documents\\ChatGPT\\测试"] }];
    expect(codexProjectGroup(projects, "\\\\?\\C:\\Users\\sunq\\Documents\\ChatGPT\\测试")).toEqual({ id: "p-test", label: "测试", path: null });
    expect(codexProjectGroup(projects, "\\\\?\\C:\\Users\\sunq\\Documents\\ChatGPT\\测试\\src")).toMatchObject({ id: "p-test" });
    // The UNC long-path form has to resolve to the `\\server\share` root as well.
    expect(codexProjectGroup([{ id: "p-share", name: "share", roots: ["\\\\server\\share\\proj"] }], "\\\\?\\UNC\\server\\share\\proj")).toMatchObject({ id: "p-share" });
    // Neither the group id nor the displayed path should carry the prefix.
    expect(directoryGroup("\\\\?\\C:\\work\\MemOS_Product")).toMatchObject({ id: "C:\\work\\MemOS_Product" });
  });

  it("ranks Windows sessions ran in the asking directory first", () => {
    const session = { workspacePath: "C:\\work\\MemOS_Product\\docs", conversationId: "c-1" } as LocalSession;
    expect(isSameWorkspace(session, "C:\\work\\MemOS_Product\\")).toBe(true);
    expect(isSameWorkspace(session, "C:\\work\\MemOS_Product_Doc")).toBe(false);
  });
});

function adapter(sourceId: string): SourceAdapter {
  return {
    descriptor: { sourceId, displayName: sourceId, builtin: true, dataPath: `/nonexistent-memmy-test/${sourceId}/sessions` },
    detect: async () => false,
    scan: async function* () {}
  };
}
