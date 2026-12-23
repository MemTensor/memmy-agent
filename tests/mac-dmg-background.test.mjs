import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const mac = { skip: process.platform !== "darwin" };
const desktop = resolve(import.meta.dirname, "../App/shell/desktop");
const patcher = resolve(import.meta.dirname, "../scripts/internal/shared/fix-dmg-window-bounds.sh");

function run(cwd, file, ...args) {
  return execFileSync(file, args, { cwd, stdio: "pipe", timeout: 90000 });
}

test("the installer preserves existing files and installs both background resolutions without opening Finder", mac, () => {
  const dir = mkdtempSync(join(tmpdir(), "memmy image "));
  const image = "release/Sample Installer.dmg";
  const volume = join(dir, "check");
  const mounted = join(dir, "verified");
  try {
    mkdirSync(join(dir, "release"));
    mkdirSync(volume);
    mkdirSync(mounted);
    run(dir, "hdiutil", "create", "-quiet", "-size", "24m", "-fs", "HFS+", "-volname", "Sample Installer",
      "input.dmg");
    run(dir, "hdiutil", "attach", "input.dmg", "-mountpoint", volume, "-nobrowse", "-noautoopen", "-quiet");
    try {
      writeFileSync(join(volume, ".background.tiff"), "placeholder");
      writeFileSync(join(volume, "layout-probe"), "layout");
    } finally {
      run(dir, "hdiutil", "detach", volume, "-quiet");
    }
    run(dir, "hdiutil", "convert", "input.dmg", "-format", "UDZO", "-o", image, "-quiet");
    run(dir, "bash", patcher, image, "Sample Installer", desktop);
    run(dir, "hdiutil", "verify", image);
    run(dir, "hdiutil", "attach", image, "-mountpoint", mounted, "-nobrowse", "-noautoopen", "-readonly", "-quiet");
    try {
      const background = join(mounted, ".background.tiff");
      assert.equal(readFileSync(join(mounted, "layout-probe"), "utf8"), "layout");
      assert.ok(existsSync(background));
      run(dir, "tiffutil", "-cathidpicheck", join(desktop, "build/dmg-background-large.png"),
        join(desktop, "build/dmg-background-large@2x.png"), "-out", "expected.tiff");
      assert.deepEqual(readFileSync(background), readFileSync(join(dir, "expected.tiff")));
    } finally {
      run(dir, "hdiutil", "detach", mounted, "-quiet");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conversion failure leaves the original image in place", mac, () => {
  const dir = mkdtempSync(join(tmpdir(), "memmy-image-invalid-"));
  try {
    writeFileSync(join(dir, "bad.dmg"), "invalid image");
    assert.throws(() => run(dir, "bash", patcher, "bad.dmg", "Sample Installer", desktop));
    assert.equal(readFileSync(join(dir, "bad.dmg"), "utf8"), "invalid image");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
