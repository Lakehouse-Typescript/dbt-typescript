import { dbtConsole } from "../core/logging.js";
import { copyFile, cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createReadStream } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { isDbtPathIgnored, loadDbtIgnore } from "../project/dbt-ignore.js";
import type { DiscoveredProject } from "../project/discover.js";
import type { DbtAdapter, DbtNode, DbtProfile, DbtProject, DbtSourceNode } from "../core/types.js";
import type { CliArguments } from "./arguments.js";

export interface DocumentationSiteOptions {
  args: CliArguments;
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  discovered: DiscoveredProject;
}

export interface DocumentationSiteDependencies {
  regenerate(options: DocumentationSiteOptions, artifactDirectory: string): Promise<void>;
  writeJsonEnabled(args: CliArguments, project: DbtProject, profile?: DbtProfile): boolean;
}

function htmlEscape(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function markdownHtml(value: string): string {
  return value
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean)
    .map((block) => {
      const heading = /^(#{1,6})\s+(.+)$/.exec(block.trim());
      if (heading) {
        const level = heading[1]?.length ?? 1;
        return `<h${level}>${htmlEscape(heading[2])}</h${level}>`;
      }
      const lines = block.split("\n");
      if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
        return `<ul>${lines.map((line) => `<li>${htmlEscape(line.replace(/^\s*[-*]\s+/, ""))}</li>`).join("")}</ul>`;
      }
      return `<p>${lines.map(htmlEscape).join("<br>")}</p>`;
    })
    .join("\n");
}

export function documentationHtml(project: DbtProject, discovered: DiscoveredProject): string {
  const overview = discovered.docs.find((doc) => doc.packageName === project.config.name && doc.name === "__overview__");
  const nodes = discovered.nodes.filter((node) => node.resourceType !== "macro");
  const resources: Array<DbtNode | DbtSourceNode> = [...nodes, ...discovered.sources];
  const sections = resources
    .map((node) => {
      const columns = node.columns
        .map(
          (column) =>
            `<li><code>${htmlEscape(column.name)}</code>${column.dataType ? ` <span>${htmlEscape(column.dataType)}</span>` : ""}${column.description ? markdownHtml(column.description) : ""}</li>`,
        )
        .join("");
      const dependencies = "dependsOn" in node ? node.dependsOn : [];
      return `<article id="${htmlEscape(node.uniqueId)}"><p class="kind">${htmlEscape(node.resourceType)} · ${htmlEscape(node.packageName)}</p><h2>${htmlEscape(node.name)}</h2><p class="relation">${htmlEscape(node.database ? `${node.database}.` : "")}${htmlEscape(node.schema)}.${htmlEscape(node.alias)}</p>${node.description ? `<div class="description">${markdownHtml(node.description)}</div>` : ""}${columns ? `<h3>Columns</h3><ul>${columns}</ul>` : ""}${dependencies.length ? `<h3>Dependencies</h3><ul>${dependencies.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("")}</ul>` : ""}</article>`;
    })
    .join("\n");
  const exposureSections = discovered.exposures
    .map((exposure) => {
      const owner = [exposure.owner.name, ...(Array.isArray(exposure.owner.email) ? exposure.owner.email : [exposure.owner.email])]
        .filter((value): value is string => typeof value === "string")
        .join(" · ");
      const details = [exposure.label, exposure.maturity ? `Maturity: ${exposure.maturity}` : undefined, exposure.url]
        .filter(Boolean)
        .map((value) => `<p>${htmlEscape(value)}</p>`)
        .join("");
      const dependencies = exposure.dependsOn.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("");
      return `<article id="${htmlEscape(exposure.uniqueId)}"><p class="kind">exposure · ${htmlEscape(exposure.type)} · ${htmlEscape(exposure.packageName)}</p><h2>${htmlEscape(exposure.name)}</h2>${owner ? `<p class="relation">${htmlEscape(owner)}</p>` : ""}${details}${exposure.description ? `<div class="description">${markdownHtml(exposure.description)}</div>` : ""}${dependencies ? `<h3>Dependencies</h3><ul>${dependencies}</ul>` : ""}</article>`;
    })
    .join("\n");
  const semanticModelSections = discovered.semanticModels
    .map((semanticModel) => {
      const entries = [
        ...semanticModel.entities.map((entity) => ({ kind: "Entity", entry: entity })),
        ...semanticModel.dimensions.map((dimension) => ({ kind: "Dimension", entry: dimension })),
        ...semanticModel.measures.map((measure) => ({ kind: "Measure", entry: measure })),
      ]
        .map(
          ({ kind, entry }) =>
            `<li><strong>${htmlEscape(kind)}</strong> <code>${htmlEscape(String(entry.name ?? ""))}</code>${entry.type ? ` · ${htmlEscape(String(entry.type))}` : ""}${entry.description ? markdownHtml(String(entry.description)) : ""}</li>`,
        )
        .join("");
      const dependencies = semanticModel.dependsOn.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("");
      return `<article id="${htmlEscape(semanticModel.uniqueId)}"><p class="kind">semantic model · ${htmlEscape(semanticModel.packageName)}</p><h2>${htmlEscape(semanticModel.name)}</h2><p class="relation">Model: ${htmlEscape(semanticModel.modelName)}</p>${semanticModel.description ? `<div class="description">${markdownHtml(semanticModel.description)}</div>` : ""}${entries ? `<h3>Entities, dimensions, and measures</h3><ul>${entries}</ul>` : ""}${dependencies ? `<h3>Dependencies</h3><ul>${dependencies}</ul>` : ""}</article>`;
    })
    .join("\n");
  const metricSections = discovered.metrics
    .map((metric) => {
      const details = [metric.type, typeof metric.definition.agg === "string" ? `Aggregation: ${metric.definition.agg}` : undefined, metric.label]
        .filter(Boolean)
        .map((value) => `<p>${htmlEscape(value)}</p>`)
        .join("");
      const dependencies = metric.dependsOn.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("");
      return `<article id="${htmlEscape(metric.uniqueId)}"><p class="kind">metric · ${htmlEscape(metric.packageName)}</p><h2>${htmlEscape(metric.name)}</h2>${details}${metric.description ? `<div class="description">${markdownHtml(metric.description)}</div>` : ""}${dependencies ? `<h3>Dependencies</h3><ul>${dependencies}</ul>` : ""}</article>`;
    })
    .join("\n");
  const savedQuerySections = discovered.savedQueries
    .map((savedQuery) => {
      const metrics = savedQuery.metricNames.map((name) => `<li><code>${htmlEscape(name)}</code></li>`).join("");
      const exports = savedQuery.exports
        .map((entry) => `<li><code>${htmlEscape(entry.name)}</code>${entry.config.export_as ? ` · ${htmlEscape(entry.config.export_as)}` : ""}</li>`)
        .join("");
      const dependencies = savedQuery.dependsOn.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("");
      return `<article id="${htmlEscape(savedQuery.uniqueId)}"><p class="kind">saved query · ${htmlEscape(savedQuery.packageName)}</p><h2>${htmlEscape(savedQuery.name)}</h2>${savedQuery.label ? `<p>${htmlEscape(savedQuery.label)}</p>` : ""}${savedQuery.description ? `<div class="description">${markdownHtml(savedQuery.description)}</div>` : ""}${metrics ? `<h3>Metrics</h3><ul>${metrics}</ul>` : ""}${exports ? `<h3>Exports</h3><ul>${exports}</ul>` : ""}${dependencies ? `<h3>Dependencies</h3><ul>${dependencies}</ul>` : ""}</article>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(project.config.name)} documentation</title>
<style>body{margin:0;background:#f5f7fa;color:#182230;font:16px/1.55 system-ui,sans-serif}header{background:#14243a;color:#fff;padding:2.5rem max(5vw,1.5rem)}main{max-width:1100px;margin:auto;padding:2rem 1.5rem}article{background:#fff;border:1px solid #dce3eb;border-radius:12px;margin:1rem 0;padding:1.5rem;scroll-margin-top:1rem}h1,h2,h3{line-height:1.2}.kind,.relation{color:#52647a}.kind{text-transform:uppercase;font-size:.78rem;letter-spacing:.08em}code{background:#edf1f6;padding:.1rem .3rem;border-radius:4px}a{color:#1561a9}li{margin:.3rem 0}.overview{max-width:1100px;margin:auto;padding:1rem 1.5rem}.overview section{background:#fff;border-radius:12px;padding:1rem 1.5rem}</style></head>
<body><header><h1>${htmlEscape(project.config.name)}</h1><p>Project documentation</p></header>${overview ? `<div class="overview"><section>${markdownHtml(overview.contents)}</section></div>` : ""}<main><h2>Resources</h2>${sections || "<p>No documented resources were found.</p>"}<h2>Semantic models</h2>${semanticModelSections || "<p>No semantic models were defined.</p>"}<h2>Metrics</h2>${metricSections || "<p>No metrics were defined.</p>"}<h2>Saved queries</h2>${savedQuerySections || "<p>No saved queries were defined.</p>"}<h2>Exposures</h2>${exposureSections || "<p>No exposures were defined.</p>"}</main></body></html>`;
}

export function docsAppHtml(project: DbtProject): string {
  const name = htmlEscape(project.config.name);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${name} documentation</title>
<style>
:root{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#172333;background:#f5f7fa;font-synthesis:none;text-rendering:optimizeLegibility}*{box-sizing:border-box}body{margin:0;min-width:320px}header{display:flex;align-items:center;gap:1rem;background:#10233d;color:#fff;padding:.9rem 1.35rem}header h1{font-size:1.15rem;margin:0}header p{margin:0;color:#c8d5e3;font-size:.86rem}.layout{display:grid;grid-template-columns:minmax(250px,340px) minmax(0,1fr);min-height:calc(100vh - 58px)}aside{background:#fff;border-right:1px solid #dce3eb;padding:1rem;min-width:0}main{padding:clamp(1rem,3vw,2.5rem);max-width:1200px;width:100%;margin:0 auto}label{display:block;font-size:.8rem;color:#52647a;font-weight:600}input{display:block;width:100%;margin-top:.4rem;padding:.75rem .85rem;border:1px solid #cbd5e1;border-radius:8px;font:inherit;color:#182230}#status{min-height:2.5rem;margin:.8rem 0;color:#52647a;font-size:.82rem}.filter-list{display:flex;flex-wrap:wrap;gap:.35rem;margin:.65rem 0}.filter{border:0;background:#edf1f6;color:#41546a;padding:.35rem .55rem;border-radius:999px;font:inherit;font-size:.76rem;cursor:pointer}.filter.active{background:#174e85;color:#fff}#result-count{color:#66788b;font-size:.77rem;margin:.85rem 0 .4rem}.resource-list{display:grid;gap:.3rem;max-height:calc(100vh - 245px);overflow:auto}.resource{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.1rem .5rem;text-align:left;background:transparent;border:0;border-radius:7px;padding:.6rem;cursor:pointer;color:inherit}.resource:hover,.resource.active{background:#edf4fb}.resource strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.resource span{color:#52647a;font-size:.75rem}.resource small{grid-column:1/-1;color:#6c7d90;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.detail-section{border-top:1px solid #e1e7ee;padding-top:1.1rem;margin-top:1.5rem}.detail-section h3{margin:.1rem 0 .8rem}.detail-section h4{margin:.8rem 0 .3rem;color:#52647a}.metadata-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(185px,1fr));gap:.2rem 1.1rem;margin:1.2rem 0}.metadata-item{margin:0}.metadata-item dt{font-size:.74rem;color:#6c7d90}.metadata-item dd{margin:.15rem 0 .6rem;overflow-wrap:anywhere}.description-text{white-space:pre-wrap;color:#34465b;line-height:1.65}.table-scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:.86rem}th,td{text-align:left;padding:.55rem .65rem;border-bottom:1px solid #e4e9ef;vertical-align:top}th{color:#52647a;font-weight:600}td{overflow-wrap:anywhere}pre{background:#122033;color:#e8eef5;border-radius:9px;padding:1rem;overflow:auto;white-space:pre-wrap}.related-link{display:inline-block;margin:0 .35rem .4rem 0;padding:.35rem .55rem;border:1px solid #cbd5e1;background:#fff;border-radius:6px;color:#174e85;cursor:pointer}.related-link:disabled{color:#52647a;cursor:default}@media(max-width:760px){.layout{grid-template-columns:1fr}aside{border-right:0;border-bottom:1px solid #dce3eb}.resource-list{max-height:40vh}header{align-items:flex-start;flex-direction:column;gap:.1rem}}
.content-area{max-width:none;min-width:0;margin:0}.content-tabs{display:flex;gap:.35rem;border-bottom:1px solid #dce3eb;margin:0 0 1.2rem}.content-tab{border:0;border-bottom:2px solid transparent;background:transparent;color:#52647a;padding:.65rem .85rem;font:inherit;font-weight:600;cursor:pointer}.content-tab.active{border-bottom-color:#17629f;color:#174e85}.content-tab:focus-visible,.graph-control:focus-visible{outline:2px solid #17629f;outline-offset:2px}#details[hidden],#graph[hidden]{display:none}.graph-controls{display:flex;align-items:center;gap:.45rem;margin:.25rem 0 .7rem}.graph-counts{flex:1;margin:0;color:#52647a;font-size:.85rem}.graph-control{border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#174e85;padding:.35rem .65rem;font:inherit;cursor:pointer}.graph-legend{display:flex;flex-wrap:wrap;gap:.35rem .9rem;margin:0 0 .8rem}.graph-legend span{display:inline-flex;align-items:center;gap:.4rem;color:#52647a;font-size:.76rem}.graph-legend i{width:.65rem;height:.65rem;border-radius:50%}.lineage-canvas{max-height:calc(100vh - 230px);overflow:auto;border:1px solid #dce3eb;border-radius:9px;background:#fff}.lineage-svg{display:block;max-width:none}.graph-node{cursor:pointer}.graph-node:focus{outline:none}.graph-node:focus rect{stroke:#174e85;stroke-width:3}.graph-node-name{fill:#172333;font-size:14px;font-weight:650}.graph-node-type{fill:#52647a;font-size:11px}@media(max-width:760px){.lineage-canvas{max-height:60vh}}
</style><style>.content-tab:disabled{cursor:wait;opacity:.55}</style></head>
<body><header><h1 id="project-name">${name}</h1><p>Project documentation</p></header>
<div class="layout"><aside><label for="search">Find a project resource<input id="search" type="search" autocomplete="off" placeholder="Search names, descriptions, and relations"></label><p id="status" role="status">Opening project index…</p><nav id="filters" class="filter-list" aria-label="Filter resources"></nav><p id="result-count"></p><div id="resources" class="resource-list"></div></aside><main class="content-area"><nav class="content-tabs" role="tablist" aria-label="Documentation views"><button id="details-tab" class="content-tab active" type="button" role="tab" aria-selected="true" aria-controls="details">Details</button><button id="graph-tab" class="content-tab" type="button" role="tab" aria-selected="false" aria-controls="graph">Lineage graph</button></nav><div id="details" role="tabpanel" aria-labelledby="details-tab" aria-live="polite"><h2>Project overview</h2></div><section id="graph" role="tabpanel" aria-labelledby="graph-tab" hidden></section></main></div>
<script src="assets/app.js" defer></script></body></html>`;
}

export async function refreshDocumentationAssets(directory: string): Promise<void> {
  const resolve = createRequire(import.meta.url).resolve;
  const runtime = ["duckdb-browser-mvp.worker.js", "duckdb-mvp.wasm"].map((name) => {
    try {
      return { name, file: resolve(`@duckdb/duckdb-wasm/dist/${name}`) };
    } catch (cause) {
      throw new DbtError("For interactive docs, run npm install @duckdb/duckdb-wasm alongside dbt-typescript.", { cause });
    }
  });
  const destination = path.join(directory, "assets");
  await rm(destination, { recursive: true, force: true });
  await cp(new URL("../docs-assets/", import.meta.url), destination, { recursive: true, force: true });
  for (const { name, file } of runtime) await copyFile(file, path.join(destination, name));
}

export async function copyProjectAssets(project: DbtProject, targetDirectory: string): Promise<void> {
  const projectRoot = path.resolve(project.root);
  const targetRoot = path.resolve(targetDirectory);
  const ignoreMatcher = await loadDbtIgnore(projectRoot);
  const copyAssetTree = async (source: string, destination: string): Promise<void> => {
    await mkdir(destination, { recursive: true });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      const sourcePath = path.join(source, entry.name);
      const destinationPath = path.join(destination, entry.name);
      if (isDbtPathIgnored(projectRoot, sourcePath, ignoreMatcher, entry.isDirectory())) {
        await rm(destinationPath, { recursive: true, force: true });
        continue;
      }
      if (entry.isDirectory()) await copyAssetTree(sourcePath, destinationPath);
      else if (entry.isFile()) await copyFile(sourcePath, destinationPath);
      else if (entry.isSymbolicLink()) await cp(sourcePath, destinationPath, { recursive: true, force: true });
    }
  };
  for (const assetPath of project.config.assetPaths) {
    const source = path.resolve(projectRoot, assetPath);
    const projectRelativePath = path.relative(projectRoot, source);
    if (
      projectRelativePath.length === 0 ||
      projectRelativePath === ".." ||
      projectRelativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(projectRelativePath)
    ) {
      throw new DbtError(`asset-paths entry ${JSON.stringify(assetPath)} must point to a directory inside the project`, {
        code: "INVALID_ASSET_PATH",
        filePath: project.configPath,
      });
    }
    const destination = path.resolve(targetRoot, projectRelativePath);
    const destinationFromSource = path.relative(source, destination);
    if (
      destinationFromSource.length === 0 ||
      (destinationFromSource !== ".." && !destinationFromSource.startsWith(`..${path.sep}`) && !path.isAbsolute(destinationFromSource))
    ) {
      throw new DbtError(`asset-paths entry ${JSON.stringify(assetPath)} cannot contain the documentation target directory`, {
        code: "INVALID_ASSET_PATH",
        filePath: project.configPath,
      });
    }
    if (isDbtPathIgnored(projectRoot, source, ignoreMatcher, true)) {
      await rm(destination, { recursive: true, force: true });
      continue;
    }
    let sourceStats: Stats;
    try {
      sourceStats = await stat(source);
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!sourceStats.isDirectory()) {
      throw new DbtError(`asset-paths entry ${JSON.stringify(assetPath)} must name a directory`, { code: "INVALID_ASSET_PATH", filePath: project.configPath });
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await copyAssetTree(source, destination);
  }
}

export async function syncDocumentationIndex(sourceDirectory: string, targetDirectory: string): Promise<void> {
  const source = path.resolve(sourceDirectory);
  const destination = path.join(targetDirectory, "index");
  if (source === path.resolve(destination)) return;
  const sourceRelativeToIndex = path.relative(destination, source);
  const sourceIsInsideIndex = sourceRelativeToIndex.length > 0 && !sourceRelativeToIndex.startsWith("..") && !path.isAbsolute(sourceRelativeToIndex);
  const copySource = sourceIsInsideIndex ? path.join(targetDirectory, `.index-staging-${randomUUID()}`) : source;
  if (sourceIsInsideIndex) await cp(source, copySource, { recursive: true, force: true });
  await rm(destination, { recursive: true, force: true });
  try {
    await cp(copySource, destination, { recursive: true, force: true });
  } finally {
    if (sourceIsInsideIndex) await rm(copySource, { recursive: true, force: true });
  }
}

export async function copyDocumentationArtifacts(sourceDirectory: string, outputDirectory: string, writeJson = true): Promise<void> {
  if (path.resolve(sourceDirectory) === path.resolve(outputDirectory)) return;
  await mkdir(outputDirectory, { recursive: true });
  await rm(path.join(outputDirectory, "assets"), { recursive: true, force: true });
  await rm(path.join(outputDirectory, "index"), { recursive: true, force: true });
  for (const artifactName of ["index.html", "catalog.json", ...(writeJson ? ["manifest.json"] : [])]) {
    try {
      await copyFile(path.join(sourceDirectory, artifactName), path.join(outputDirectory, artifactName));
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT" && artifactName !== "index.html") continue;
      throw error;
    }
  }
  for (const artifactName of ["assets", "index"]) {
    try {
      await cp(path.join(sourceDirectory, artifactName), path.join(outputDirectory, artifactName), { recursive: true, force: true });
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}

export async function serveDocumentation(options: DocumentationSiteOptions, dependencies: DocumentationSiteDependencies): Promise<number> {
  const { args, project } = options;
  const configuredPort = args.port ?? process.env.DBT_DOCS_PORT?.trim();
  const port = configuredPort === undefined || configuredPort.length === 0 ? 8580 : Number(configuredPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DbtError("--port must be an integer between 1 and 65535", { code: "CLI_USAGE" });
  const host = args.host?.trim() || process.env.DBT_DOCS_HOST?.trim() || "127.0.0.1";
  const targetPath = args.targetPath?.trim() || process.env.DBT_DOCS_TARGET_PATH?.trim() || project.config.targetPath;
  const artifactDirectory = path.resolve(project.root, targetPath);
  const outputDirectory = args.outputDirectory ? path.resolve(project.root, args.outputDirectory) : artifactDirectory;
  const indexPath = path.join(artifactDirectory, "index.html");
  let shouldGenerate = false;
  try {
    const indexStats = await stat(indexPath);
    try {
      const manifestStats = await stat(path.join(artifactDirectory, "manifest.json"));
      shouldGenerate = manifestStats.mtimeMs > indexStats.mtimeMs;
    } catch (error) {
      if (typeof error !== "object" || error === null || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  } catch (error) {
    if (typeof error !== "object" || error === null || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    shouldGenerate = true;
  }
  for (const relativePath of ["assets/app.js", "assets/duckdb-browser-mvp.worker.js", "assets/duckdb-mvp.wasm", "index/dbt.models.parquet"]) {
    try {
      await stat(path.join(artifactDirectory, relativePath));
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") shouldGenerate = true;
      else throw error;
    }
  }
  if (shouldGenerate) await dependencies.regenerate(options, artifactDirectory);
  if (outputDirectory !== artifactDirectory)
    await copyDocumentationArtifacts(artifactDirectory, outputDirectory, dependencies.writeJsonEnabled(args, project, options.profile));
  await copyProjectAssets(project, artifactDirectory);
  if (outputDirectory !== artifactDirectory) await copyProjectAssets(project, outputDirectory);
  const root = path.resolve(outputDirectory);
  const server = createServer(async (request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" }).end("Method not allowed");
      return;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
    } catch {
      response.writeHead(400).end("Bad request");
      return;
    }
    const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const filePath = path.resolve(root, relativePath);
    const relation = path.relative(root, filePath);
    if (relation.startsWith("..") || path.isAbsolute(relation)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    try {
      const fileStats = await stat(filePath);
      if (!fileStats.isFile()) {
        response.writeHead(404).end("Not found");
        return;
      }
      const contentType = filePath.endsWith(".html")
        ? "text/html; charset=utf-8"
        : filePath.endsWith(".json")
          ? "application/json; charset=utf-8"
          : filePath.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : filePath.endsWith(".css")
              ? "text/css; charset=utf-8"
              : filePath.endsWith(".wasm")
                ? "application/wasm"
                : "application/octet-stream";
      const headers = { "content-type": contentType, "accept-ranges": "bytes" };
      const rangeHeader = request.headers.range;
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        if (!match || (!match[1] && !match[2]) || fileStats.size === 0) {
          response.writeHead(416, { "content-range": `bytes */${fileStats.size}` }).end();
          return;
        }
        const suffixSize = match[1] ? undefined : Number(match[2]);
        const start = suffixSize === undefined ? Number(match[1]) : Math.max(0, fileStats.size - suffixSize);
        const requestedEnd = suffixSize === undefined && match[2] ? Number(match[2]) : fileStats.size - 1;
        const end = Math.min(requestedEnd, fileStats.size - 1);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= fileStats.size || end < start) {
          response.writeHead(416, { "content-range": `bytes */${fileStats.size}` }).end();
          return;
        }
        response.writeHead(206, {
          ...headers,
          "content-length": end - start + 1,
          "content-range": `bytes ${start}-${end}/${fileStats.size}`,
        });
        if (request.method === "HEAD") response.end();
        else createReadStream(filePath, { start, end }).pipe(response);
        return;
      }
      response.writeHead(200, { ...headers, "content-length": fileStats.size });
      if (request.method === "HEAD") response.end();
      else createReadStream(filePath).pipe(response);
    } catch {
      response.writeHead(404).end("Not found");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const urlHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${urlHost}:${port}`;
  dbtConsole.log(`Serving documentation at ${url}`);
  if (args.noOpen !== true) openBrowser(url);
  return 0;
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
  const commandArgs = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, commandArgs, { detached: true, stdio: "ignore" });
  child.once("error", () => {
    dbtConsole.warn("Open this URL in your browser to view documentation:");
    dbtConsole.warn(url);
  });
  child.unref();
}
