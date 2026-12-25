import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const distributionDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(distributionDirectory, "..");
const assetsDirectory = path.join(distributionDirectory, "docs-assets");
await rm(assetsDirectory, { recursive: true, force: true });
await mkdir(assetsDirectory, { recursive: true });
await build({
  entryPoints: [path.join(projectDirectory, "src", "project", "docs-browser.ts")],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  minify: true,
  outfile: path.join(assetsDirectory, "app.js"),
});

await cp(path.join(projectDirectory, "src", "project", "state-proto"), path.join(distributionDirectory, "project", "state-proto"), { recursive: true });
