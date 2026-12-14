import { copyFile, cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const distributionDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(distributionDirectory, "..");
const assetsDirectory = path.join(distributionDirectory, "docs-assets");
const wasmPackageDirectory = path.join(projectDirectory, "node_modules", "@duckdb", "duckdb-wasm", "dist");

await mkdir(assetsDirectory, { recursive: true });
await build({
  entryPoints: [path.join(projectDirectory, "src", "project", "docs-browser.ts")],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  minify: true,
  outfile: path.join(assetsDirectory, "app.js")
});

for (const asset of ["duckdb-browser-mvp.worker.js", "duckdb-mvp.wasm"]) {
  await copyFile(path.join(wasmPackageDirectory, asset), path.join(assetsDirectory, asset));
}

await cp(
  path.join(projectDirectory, "src", "project", "state-proto"),
  path.join(distributionDirectory, "project", "state-proto"),
  { recursive: true }
);
