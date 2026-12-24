import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Sandboxed preloads can require Electron but can't load local dependencies.
const root = import.meta.dirname;
mkdirSync(resolve(root, "dist/main"), { recursive: true });
// Keep the overlay self-contained and its data-only image policy intact.
const reader = readFileSync(resolve(root, "../../frontend/desktop/src/assets/mascot/memmy-read.png"));
const page = readFileSync(resolve(root, "src/main/side-dive.html"), "utf8");
writeFileSync(resolve(root, "dist/main/side-dive.html"), page.replace("__MEMMY_READER_PNG__", reader.toString("base64")));
for (const asset of ["side-dive-canvas.html", "side-dive-pcm.js", "side-dive-memory.html"]) {
  copyFileSync(resolve(root, "src/main", asset), resolve(root, "dist/main", asset));
}
mkdirSync(resolve(root, "dist/main/permission-guide"), { recursive: true });
for (const asset of ["index.html", "card.css", "memmy.png"]) {
  copyFileSync(resolve(root, "src/main/permission-guide", asset), resolve(root, "dist/main/permission-guide", asset));
}
for (const name of ["side-dive-preload", "side-dive-canvas", "side-dive-memory"]) {
  await build({
    entryPoints: [resolve(root, "src/preload", name + ".cts")],
    // tsc also emits <name>.cjs during incremental builds and type checks.
    outfile: resolve(root, "dist/preload", name + ".bundle.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
    sourcemap: true,
  });
}

// Compile the original live focus path into its own worker. The ordinary
// Memmy agent keeps its own input debounce and permission handling.
if (process.platform === "darwin" && process.env.MEMMY_WINDOWS_CROSS_BUILD !== "1") {
  const { execFileSync } = await import("node:child_process");
  const arch = process.env.MEMMY_DESKTOP_NATIVE_ARCH || process.arch;
  if (!["x64", "arm64"].includes(arch)) throw Error("Unsupported macOS architecture");
  mkdirSync(resolve(root, "dist/native"), { recursive: true });
  execFileSync(
    "xcrun",
    [
      "--sdk",
      "macosx",
      "clang",
      "-O2",
      "-fobjc-arc",
      "-arch",
      arch === "x64" ? "x86_64" : "arm64",
      "-mmacosx-version-min=11.0",
      "-framework",
      "AppKit",
      "-framework",
      "CoreGraphics",
      "-framework",
      "IOKit",
      "-o",
      resolve(root, "dist/native/side-dive-focus-guard"),
      resolve(root, "native/side-dive-focus-guard.m"),
    ],
    { stdio: "inherit" },
  );
  await build({
    entryPoints: [resolve(root, "desktop-tools/worker.ts")],
    outfile: resolve(root, "dist/desktop-tools/side-dive-worker.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: 'import { createRequire as createWorkerRequire } from "node:module"; const require = createWorkerRequire(import.meta.url);',
    },
    plugins: [
      {
        name: "side-dive-mac-focus",
        setup(plugin) {
          plugin.onLoad({ filter: /[/\\]computer-use[/\\]mac-focus-guard\.ts$/ }, ({ path }) => {
            let contents = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
            function adapt(before, after) {
              if (contents.split(before).length !== 2)
                throw Error("Review the changed macOS focus guard before building SideDive");
              contents = contents.replace(before, after);
            }
            adapt(
              "export const MAC_USER_INPUT_DEBOUNCE_SECONDS = 5;",
              "export const MAC_USER_INPUT_DEBOUNCE_SECONDS = 0.45;",
            );
            adapt("  inputIdle: number;", "  inputIdle: number;\n  inputSequence?: number;");
            adapt(
              "  return after.inputIdle < durationSeconds + 0.1",
              [
                "  if (Number.isSafeInteger(before.inputSequence) && Number.isSafeInteger(after.inputSequence))",
                "    return before.inputSequence !== after.inputSequence;",
                "  return after.inputIdle < durationSeconds + 0.1",
              ].join("\n"),
            );
            // The native helper is already in the app. Never invoke a compiler on the user's Mac.
            const runtime = /async function binary\([^]*?\n\}/;
            const body = contents.match(runtime)?.[0];
            if (!body?.includes("clang")) throw Error("Missing macOS focus helper resolver");
            adapt(
              body,
              [
                "async function binary(signal?: AbortSignal | null): Promise<string> {",
                "  signal?.throwIfAborted();",
                "  const helper = process.env.MEMMATE_FOCUS_GUARD_BINARY;",
                "  if (!helper || !path.isAbsolute(helper) || !fs.existsSync(helper)) throw Error('SideDive focus helper unavailable');",
                "  return helper;",
                "}",
              ].join("\n"),
            );
            return { contents, loader: "ts" };
          });
        },
      },
    ],
  });
}
