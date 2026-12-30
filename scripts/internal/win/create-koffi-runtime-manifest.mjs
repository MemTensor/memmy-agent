import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// The host install may be macOS. Use the exact native package paired with
// the desktop JS wrapper, including its integrity hash, for the x64 installer.
const [destination] = process.argv.slice(2);
const { packages } = JSON.parse(await readFile(new URL("../../../package-lock.json", import.meta.url), "utf8"));
const name = "@koromix/koffi-win32-x64";
const version = packages["App/shell/desktop"].dependencies.koffi;
const key = `node_modules/${name}`;
const binary = packages[key];
if (!binary?.integrity || binary.version !== version || packages["node_modules/koffi"].version !== version) {
  throw new Error("Windows Koffi binary must match the locked desktop wrapper");
}
const manifest = { name: "memmy-windows-power", private: true, optionalDependencies: { [name]: version } };
const lock = { lockfileVersion: 3, packages: { "": manifest, [key]: binary } };
await mkdir(destination, { recursive: true });
await writeFile(join(destination, "package.json"), JSON.stringify(manifest));
await writeFile(join(destination, "package-lock.json"), JSON.stringify(lock));
