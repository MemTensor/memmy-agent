/**
 * Codex's listing reads the index database (the `threads` table of `state_<N>.sqlite`) instead of session files.
 *
 * <p>These cases pin down three things: the fields read match the file scan (title, directory, group, last activity
 * time), records Codex started itself never enter the list, and a session file compressed into `.jsonl.zst` can
 * still be found.</p>
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createSourceRegistry } from "@memmy/agent-source-readers/adapters/source-registry";
import { createLocalSessionReader } from "../local-session-reader.js";
import { createSessionGrouper, readCodexProjects } from "../session-group.js";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { codexSessionFileFor, listCodexIndexSessions } from "../session-metadata/codex-index.js";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

interface ThreadSeed {
  id: string;
  name?: string | null;
  title?: string;
  firstUserMessage?: string;
  cwd?: string | null;
  updatedAt?: number;
  threadSource?: string;
  archived?: number;
  rolloutPath?: string;
}

describe("codex index listing", () => {
  it("uses sidebar assignments even when the original cwd is also registered in the destination", async () => {
    const { adapter, root } = setup({
      threads: ["moved", "stays", "detached", "native", "unknown"].map(id => thread({ id, name: id, cwd: "/B" })),
      projectRoots: [["A", "Alpha", "/A"], ["B", "Beta", "/B"]]
    });
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    db.exec(`
      ALTER TABLE threads ADD COLUMN project_id TEXT;
      UPDATE threads SET project_id = 'A' WHERE id = 'native';
      INSERT INTO project_roots VALUES ('A', '/B', 1);
    `);
    db.close();
    const desktop = new DatabaseSync(join(root, ".codex-global-state.sqlite"));
    desktop.exec("PRAGMA journal_mode=WAL; CREATE TABLE settings(scope TEXT, key TEXT PRIMARY KEY, value TEXT)");
    const set = (key: string, value: unknown) =>
      desktop.prepare("INSERT OR REPLACE INTO settings VALUES ('global', ?, ?)").run(key, JSON.stringify(value));
    try {
      set("app-server-project-id-by-legacy-project-id-by-host", { [`local:${root}`]: { oldA: "A" } });
      set("thread-project-assignments", {
        moved: { projectKind: "local", projectId: "oldA" },
        unknown: { projectKind: "local", projectId: "removed" }
      });
      set("projectless-thread-ids", ["detached"]);
      const reader = createLocalSessionReader({ registry: createSourceRegistry([adapter]), now: () => 0 });
      const groups = async () => Object.fromEntries((await reader.available({})).sessions.map(s => [s.conversationId, s.group?.id]));
      expect(await groups()).toEqual({ moved: "A", stays: "B", detached: undefined, native: "A", unknown: undefined });
      expect(createSessionGrouper(adapter)({ conversationId: "moved", workspacePath: "/B" })).toEqual({
        id: "A", label: "Alpha", path: null
      });
      // No new turn, no rollout mtime change, and still inside the normal snapshot TTL.
      set("thread-project-assignments", { moved: { projectKind: "local", projectId: "B" } });
      expect((await groups()).moved).toBe("B");
      set("projectless-thread-ids", ["moved"]);
      expect((await groups()).moved).toBeUndefined();
    } finally {
      desktop.close();
    }
  });

  it("honors older JSON assignments and does not use sidebar order to resolve identical roots", async () => {
    const { adapter, root } = setup({
      threads: ["linked", "ambiguous"].map(id => thread({ id, name: id, cwd: "/shared" })),
      projectRoots: [["A", "Alpha", "/shared"], ["B", "Beta", "/shared"]]
    });
    writeFileSync(join(root, ".codex-global-state.json"), JSON.stringify({
      "thread-project-assignments": { linked: { projectKind: "local", projectId: "B" } }
    }));
    const sessions = await listCodexIndexSessions(adapter, 100);
    expect(sessions?.find(s => s.conversationId === "linked")?.group?.id).toBe("B");
    expect(sessions?.find(s => s.conversationId === "ambiguous")?.group).toBeNull();
  });

  it("uses the sidebar ID for both the picker and live recall even when an app-server ID exists", async () => {
    const { adapter, root } = setup({
      threads: ["picked", "outside"].map(id => thread({ id, name: id, cwd: "/repo" })),
      projectRoots: [["server", "Old name", "/repo"]]
    });
    const db = new DatabaseSync(join(root, ".codex-global-state.sqlite"));
    try {
      db.exec("CREATE TABLE settings(scope TEXT, key TEXT, value TEXT)");
      const save = db.prepare("INSERT INTO settings VALUES ('global', ?, ?)");
      save.run("local-projects", JSON.stringify({ desktop: { name: "Renamed", rootPaths: ["/repo"] } }));
      save.run("app-server-project-id-by-legacy-project-id-by-host", JSON.stringify({ [`local:${root}`]: { desktop: "server" } }));
      save.run("thread-project-assignments", JSON.stringify({ picked: { projectKind: "local", projectId: "desktop" } }));
      const reader = createLocalSessionReader({ registry: createSourceRegistry([adapter]) });
      const index = await reader.indexedCodexSessions!();
      expect(index?.get("picked")?.group).toEqual({ id: "desktop", label: "Renamed", path: null });
      expect(reader.codexAssignment!("picked")).toEqual({ groupId: "desktop" });
      expect(index?.get("outside")?.group).toBeNull();
      expect(reader.codexAssignment!("outside")).toEqual({ groupId: null });
      db.exec("UPDATE settings SET value='broken' WHERE key='thread-project-assignments'");
      expect(reader.codexAssignment!("picked")).toBe("unavailable");
    } finally {
      db.close();
    }
  });

  it("uses the sidebar name for a linked rollout even when the transcript only contains a question", async () => {
    const { adapter, root } = setup({
      threads: [thread({ id: "task", name: "优化全部事项加载速度", cwd: "/repo", firstUserMessage: "全部事项的加载还是有点慢" })]
    });
    const timestamp = "2026-12-29T04:05:00.000Z";
    writeFileSync(join(root, "sessions/2026/11/24/rollout-task.jsonl"), [
      JSON.stringify({ type: "session_meta", timestamp, payload: { id: "task", cwd: "/repo" } }),
      JSON.stringify({ type: "response_item", timestamp, payload: {
        type: "message", role: "user", content: [{ type: "input_text", text: "全部事项的加载还是有点慢" }]
      } })
    ].join("\n"));
    const reader = createLocalSessionReader({ registry: createSourceRegistry([adapter]) });
    const batch = await reader.readMany({ sourceId: "codex", conversationIds: ["task"], linked: true });
    expect(batch.sessions[0]).toMatchObject({ title: "优化全部事项加载速度", lastQuestion: "全部事项的加载还是有点慢" });
  });

  it("lists people's own threads with the title Codex gave them and the project they ran in", async () => {
    const { adapter } = setup({
      threads: [
        thread({ id: "t-1", name: "评估项目追加文件夹需求", firstUserMessage: "帮我看下追加文件夹怎么做", cwd: "/repo/App", updatedAt: 1_795_514_529 }),
        thread({ id: "t-2", name: null, firstUserMessage: "没有起名的一问", cwd: "/repo/App", updatedAt: 1_795_500_000 })
      ],
      projectRoots: [["p-1", "Memmy", "/repo"]]
    });

    const sessions = await listCodexIndexSessions(adapter, 100);

    expect(sessions?.map((session) => session.conversationId)).toEqual(["t-1", "t-2"]);
    // The name is the title Codex generated itself; an untitled thread uses the first sentence it recorded.
    expect(sessions?.[0]?.title).toBe("评估项目追加文件夹需求");
    expect(sessions?.[0]?.lastQuestion).toBe("帮我看下追加文件夹怎么做");
    expect(sessions?.[1]?.title).toBe("没有起名的一问");
    // A directory under a Codex project's root belongs to that project, using the same grouping rule as the file
    // scan.
    expect(sessions?.[0]?.group).toEqual({ id: "p-1", label: "Memmy", path: null });
    expect(sessions?.[0]?.updatedAt).toBe(new Date(1_795_514_529_000).toISOString());
  });

  it("respects desktop assignments even with shared roots and a stale legacy project", async () => {
    const { root, adapter } = setup({
      threads: ["web", "memory", "removed", "missing", "remote", "unknown"].map(id =>
        thread({ id, name: id, cwd: "/repo" })),
      projectRoots: [["old", "Old", "/repo"]]
    });
    const db = new DatabaseSync(join(root, ".codex-global-state.sqlite"));
    try {
      db.exec("CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY (scope,key))");
      const save = db.prepare("INSERT OR REPLACE INTO settings VALUES ('global', ?, ?)");
      const projects = {
        a: { id: "a", name: "Website", rootPaths: ["/repo"] },
        b: { id: "b", name: "Memory", rootPaths: ["/repo", "/docs"] }
      };
      const local = (projectId: string) => ({ projectKind: "local", projectId });
      save.run("local-projects", JSON.stringify(projects));
      save.run("thread-project-assignments", JSON.stringify({
        web: local("a"), memory: local("b"), removed: local("a"), unknown: local("deleted"),
        remote: { projectKind: "remote", projectId: "a" }
      }));
      save.run("projectless-thread-ids", JSON.stringify(["removed"]));
      const indexed = await listCodexIndexSessions(adapter, 100);
      expect(Object.fromEntries(indexed!.map(s => [s.conversationId, s.group?.id ?? null]))).toEqual({
        web: "a", memory: "b", removed: null, missing: null, remote: null, unknown: null
      });
      expect(readCodexProjects(root)).toEqual([
        { id: "a", name: "Website", roots: ["/repo"] }, { id: "b", name: "Memory", roots: ["/repo", "/docs"] }
      ]);
      expect(createSessionGrouper(adapter)({ workspacePath: null, conversationId: "web" })?.id).toBe("a");

      const reader = createLocalSessionReader({
        registry: createSourceRegistry([adapter]), snapshotTtlMs: 60_000,
        offloadScan: async () => new Map([["codex", indexed!]])
      });
      const groups = async () => (await reader.available({})).sessions.filter(s => s.group)
        .map(s => [s.conversationId, s.group?.id, s.group?.label]);
      expect(await groups()).toHaveLength(2);
      projects.b.name = "Renamed";
      save.run("local-projects", JSON.stringify(projects));
      save.run("thread-project-assignments", JSON.stringify({ web: local("b") }));
      expect(await groups()).toEqual([["web", "b", "Renamed"]]);
      save.run("thread-project-assignments", "{}");
      expect(await groups()).toEqual([]);
      save.run("thread-project-assignments", "broken");
      expect(await groups()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("does not choose a legacy project by order when both have the same longest root", async () => {
    const { adapter } = setup({
      threads: [thread({ id: "same", name: "same", cwd: "/repo" }), thread({ id: "nested", name: "nested", cwd: "/repo/web" })],
      projectRoots: [["a", "A", "/repo"], ["b", "B", "/repo/"], ["web", "Web", "/repo/web"]]
    });
    const sessions = await listCodexIndexSessions(adapter, 10);
    expect(sessions?.find(s => s.conversationId === "same")?.group).toBeNull();
    expect(sessions?.find(s => s.conversationId === "nested")?.group?.id).toBe("web");
  });

  it("leaves out archived threads and the ones Codex started itself", async () => {
    const { adapter } = setup({
      threads: [
        thread({ id: "mine", name: "我的任务", cwd: "/repo" }),
        thread({ id: "archived", name: "归档的", cwd: "/repo", archived: 1 }),
        thread({ id: "review", name: "Guardian review", cwd: "/repo", threadSource: "guardian_review" }),
        thread({ id: "sub", name: "子 Agent 的记录", cwd: "/repo", threadSource: "subagent" })
      ]
    });

    const sessions = await listCodexIndexSessions(adapter, 100);

    expect(sessions?.map((session) => session.conversationId)).toEqual(["mine"]);
  });

  it("finds a session file Codex compressed, and forgets one it removed", async () => {
    const { adapter, root } = setup({
      threads: [
        thread({ id: "compressed", name: "压过的会话", cwd: "/repo", rolloutPath: join("sessions", "2026", "11", "24", "rollout-old.jsonl") }),
        thread({ id: "gone", name: "文件不见了", cwd: "/repo", rolloutPath: join("sessions", "2026", "11", "24", "rollout-gone.jsonl") })
      ]
    });
    // Codex compresses the rollout into `.jsonl.zst` after writing it, while the index still records `.jsonl`.
    writeFileSync(join(root, "sessions", "2026", "11", "24", "rollout-old.jsonl.zst"), Buffer.from("KLUv/QRogQAAeyJhIjoxfQp7ImIiOjJ9ChNHTEg=", "base64"));

    const sessions = await listCodexIndexSessions(adapter, 100);

    // An archived session is still listed (title and time live in the index), and reading its body must know it is an
    // archive rather than "missing", carrying the directory the index recorded.
    expect(sessions?.map((session) => session.conversationId)).toEqual(["compressed"]);
    await expect(codexSessionFileFor(adapter, "compressed")).resolves.toEqual({
      path: join(root, "sessions", "2026", "11", "24", "rollout-old.jsonl.zst"),
      nativeTitle: "压过的会话",
      compressed: true,
      workspacePath: "/repo"
    });
    await expect(codexSessionFileFor(adapter, "gone")).resolves.toBeNull();
  });

  it("refuses to locate a session the person archived, so it is never read or shared", async () => {
    const { adapter } = setup({
      threads: [
        thread({ id: "kept", name: "留着的", cwd: "/repo", rolloutPath: join("sessions", "2026", "11", "24", "rollout-kept.jsonl") }),
        // Archived the way Codex does it: the marker is set and the file has been moved into `archived_sessions/`.
        thread({
          id: "put-away",
          name: "收起来的",
          cwd: "/repo",
          archived: 1,
          rolloutPath: join("archived_sessions", "rollout-put-away.jsonl")
        })
      ]
    });
    writeFileSync(join(tempDir!, "sessions", "2026", "11", "24", "rollout-kept.jsonl.zst"), Buffer.from("KLUv/QRogQAAeyJhIjoxfQp7ImIiOjJ9ChNHLg==", "base64"));
    mkdirSync(join(tempDir!, "archived_sessions"), { recursive: true });
    writeFileSync(join(tempDir!, "archived_sessions", "rollout-put-away.jsonl.zst"), Buffer.from("KLUv/QRogQAAeyJhIjoxfQp7ImIiOjJ9ChNHLg==", "base64"));

    // Listed: an archived session is already excluded from the list.
    const sessions = await listCodexIndexSessions(adapter, 100);
    expect(sessions?.map((session) => session.conversationId)).toEqual(["kept"]);

    // Read: refused rather than decompressed, even though its file is still on disk.
    await expect(codexSessionFileFor(adapter, "put-away")).resolves.toEqual({ blocked: "userArchived" });
    await expect(codexSessionFileFor(adapter, "kept")).resolves.toEqual({
      path: join(tempDir!, "sessions", "2026", "11", "24", "rollout-kept.jsonl.zst"),
      nativeTitle: "留着的",
      compressed: true,
      workspacePath: "/repo"
    });
  });

  it("treats a file under archived_sessions as archived even when the index marker is not set", async () => {
    const { adapter } = setup({
      threads: [
        // A restore or a manual move can leave the marker at 0 while the file already sits in `archived_sessions/`.
        thread({ id: "moved", name: "移过去的", cwd: "/repo", archived: 0, rolloutPath: join("archived_sessions", "rollout-moved.jsonl") })
      ]
    });
    mkdirSync(join(tempDir!, "archived_sessions"), { recursive: true });
    writeFileSync(join(tempDir!, "archived_sessions", "rollout-moved.jsonl.zst"), Buffer.from("KLUv/QRogQAAeyJhIjoxfQp7ImIiOjJ9ChNHLg==", "base64"));

    await expect(codexSessionFileFor(adapter, "moved")).resolves.toEqual({ blocked: "userArchived" });
  });

  it("answers null when this Codex keeps no index, so the caller can scan the files instead", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "codex-index-"));
    const sessionsRoot = join(tempDir, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });
    const adapter = codexAdapter(sessionsRoot);

    await expect(listCodexIndexSessions(adapter, 100)).resolves.toBeNull();
  });
});

function thread(seed: ThreadSeed): ThreadSeed {
  return seed;
}

/** A Codex home with an index database, its session files present, and an adapter pointing at the sessions folder. */
function setup(options: { threads: ThreadSeed[]; projectRoots?: Array<[string, string, string]> }): {
  adapter: SourceAdapter;
  root: string;
} {
  tempDir = mkdtempSync(join(tmpdir(), "codex-index-"));
  const root = tempDir;
  const sessionsRoot = join(root, "sessions");
  const rolloutDir = join(sessionsRoot, "2026", "11", "24");
  mkdirSync(rolloutDir, { recursive: true });

  const database = new DatabaseSync(join(root, "state_5.sqlite"));
  database.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT,
      name TEXT,
      first_user_message TEXT,
      cwd TEXT,
      updated_at INTEGER,
      updated_at_ms INTEGER,
      created_at INTEGER,
      thread_source TEXT,
      archived INTEGER DEFAULT 0,
      rollout_path TEXT
    );
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, position INTEGER DEFAULT 0);
    CREATE TABLE project_roots (project_id TEXT, path TEXT, position INTEGER DEFAULT 0);
  `);
  for (const [projectId, name, path] of options.projectRoots ?? []) {
    database.prepare("INSERT INTO projects (id, name) VALUES (?, ?)").run(projectId, name);
    database.prepare("INSERT INTO project_roots (project_id, path) VALUES (?, ?)").run(projectId, path);
  }
  for (const seed of options.threads) {
    const file = seed.rolloutPath === undefined ? join("sessions", "2026", "11", "24", `rollout-${seed.id}.jsonl`) : seed.rolloutPath;
    // Session files are created here, so every seeded thread has one on disk unless the test writes its own later
    // (the compressed one) or wants it missing on purpose (the gone one).
    if (seed.id !== "gone" && seed.id !== "compressed") {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "");
    }
    database.prepare(`
      INSERT INTO threads (id, title, name, first_user_message, cwd, updated_at, updated_at_ms, created_at, thread_source, archived, rollout_path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      seed.id,
      seed.title ?? seed.firstUserMessage ?? "",
      seed.name ?? null,
      seed.firstUserMessage ?? seed.title ?? "",
      seed.cwd ?? null,
      seed.updatedAt ?? 1_795_514_529,
      (seed.updatedAt ?? 1_795_514_529) * 1000,
      (seed.updatedAt ?? 1_795_514_529) - 3_600,
      seed.threadSource ?? "user",
      seed.archived ?? 0,
      file
    );
  }
  database.close();

  return { adapter: codexAdapter(sessionsRoot), root };
}

function codexAdapter(sessionsRoot: string): SourceAdapter {
  return {
    descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: sessionsRoot },
    detect: async () => true,
    async *scan() {
      return;
    }
  };
}
