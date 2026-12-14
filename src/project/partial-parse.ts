import type { Dirent } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { deserialize, serialize } from "node:v8";
import { DbtError } from "../core/errors.js";
import { ENGINE_VERSION } from "../core/version.js";
import type { DbtNode, DbtProject, DbtProfile, DbtSourceNode } from "../core/types.js";
import type { DiscoveredProject } from "./discover.js";
import { isDbtPathIgnored, loadDbtIgnore } from "./dbt-ignore.js";
import type { DbtIgnoreMatcher } from "./dbt-ignore.js";

const CACHE_VERSION = 4;
const SKIPPED_DIRECTORY_NAMES = new Set([".git", "node_modules", "target", "dbt_packages"]);
const VOLATILE_PARSE_CONTEXT = /\b(?:invocation_id|run_started_at)\b/;
const GRAPH_CONTEXT = /\bgraph\b/;

export interface CachedParsedNode {
  signature: string;
  node: DbtNode | DbtSourceNode;
}

export interface PartialParseCacheRecord {
  version: typeof CACHE_VERSION;
  inputKey: string;
  discovered?: DiscoveredProject;
  nodeContextKey?: string;
  nodes?: Record<string, CachedParsedNode>;
}

export interface PartialParseProjectContext {
  cachePath: string;
  inputKey: string;
  contextKey: string;
  enabled: boolean;
}

export interface PartialParseRenderContext {
  project: DbtProject;
  profile?: DbtProfile;
  adapterType?: string;
  variables?: Record<string, unknown>;
  fullRefresh?: boolean;
  failFast?: boolean;
  empty?: boolean;
  storeFailures?: boolean;
  which?: string;
  runtimeFlags?: Readonly<Record<string, unknown>>;
  invocationId?: string;
  invocationStartedAt?: Date;
}

export interface PartialParseNodeCacheSession {
  context: PartialParseRenderContext;
  contextKey: string;
  entries: Readonly<Record<string, CachedParsedNode>>;
  signatures: ReadonlyMap<string, string>;
}

const projectContexts = new WeakMap<object, PartialParseProjectContext>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDiscoveredProject(value: unknown): value is DiscoveredProject {
  if (!isRecord(value) || !isRecord(value.project)) return false;
  const arrayFields = [
    "resourceProjects",
    "projectEnvVars",
    "catalogs",
    "selectors",
    "nodes",
    "disabledNodes",
    "sources",
    "macroFiles",
    "schemaFiles",
    "analysisFiles",
    "seedFiles",
    "testFiles",
    "genericTests",
    "docs",
    "unitTests",
    "exposures",
    "disabledExposures",
    "groups",
    "semanticModels",
    "disabledSemanticModels",
    "metrics",
    "disabledMetrics",
    "savedQueries",
    "disabledSavedQueries",
    "checks",
    "disabledChecks",
    "warnings",
  ];
  if (arrayFields.some((field) => !Array.isArray(value[field]))) return false;
  if (!(value.projectEnvVars as unknown[]).every((name) => typeof name === "string")) return false;
  return value.sourceDefinitions instanceof Map && value.macroProperties instanceof Map;
}

function isCachedParsedNodes(value: unknown): value is Record<string, CachedParsedNode> {
  if (!isRecord(value)) return false;
  return Object.values(value).every(
    (entry) =>
      isRecord(entry) &&
      typeof entry.signature === "string" &&
      isRecord(entry.node) &&
      typeof entry.node.uniqueId === "string" &&
      Array.isArray(entry.node.dependsOn) &&
      entry.node.dependsOn.every((dependency) => typeof dependency === "string"),
  );
}

export function partialParseFromEnvironment(): boolean | undefined {
  const name = process.env.DBT_ENGINE_PARTIAL_PARSE !== undefined ? "DBT_ENGINE_PARTIAL_PARSE" : "DBT_PARTIAL_PARSE";
  const value = process.env[name];
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes"].includes(normalized)) return true;
  if (["0", "false", "no"].includes(normalized)) return false;
  throw new DbtError(`${name} must be true or false`, { code: "CLI_USAGE" });
}

function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function partialParseCachePath(project: DbtProject): string {
  return path.resolve(project.root, project.config.targetPath, "partial_parse.bin");
}

function pathIsWithin(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function inputFiles(root: string, ignoredPaths: ReadonlySet<string>, projectRoot: string, ignoreMatcher: DbtIgnoreMatcher): Promise<string[]> {
  const absoluteRoot = path.resolve(root);
  if ([...ignoredPaths].some((ignored) => pathIsWithin(ignored, absoluteRoot))) return [];
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const absolutePath = path.resolve(absoluteRoot, entry.name);
    if (entry.isDirectory()) {
      if (
        SKIPPED_DIRECTORY_NAMES.has(entry.name) ||
        [...ignoredPaths].some((ignored) => pathIsWithin(ignored, absolutePath)) ||
        isDbtPathIgnored(projectRoot, absolutePath, ignoreMatcher, true)
      )
        continue;
      files.push(...(await inputFiles(absolutePath, ignoredPaths, projectRoot, ignoreMatcher)));
    } else if (
      entry.isFile() &&
      ![...ignoredPaths].some((ignored) => pathIsWithin(ignored, absolutePath)) &&
      !isDbtPathIgnored(projectRoot, absolutePath, ignoreMatcher)
    ) {
      files.push(absolutePath);
    }
  }
  return files;
}

export async function projectInputKey(projects: readonly DbtProject[], context: unknown, targetPaths: readonly string[]): Promise<string> {
  const ignoredPaths = new Set(targetPaths.map((targetPath) => path.resolve(targetPath)));
  const hasher = createHash("sha256");
  hasher.update(ENGINE_VERSION);
  hasher.update(process.versions.node);
  hasher.update(process.versions.v8);
  hasher.update(serialize(context));
  hasher.update(serialize(Object.fromEntries(Object.entries(process.env).sort(([left], [right]) => left.localeCompare(right)))));

  const directories = new Map<string, Set<string>>();
  const ignoreMatchers = new Map<string, DbtIgnoreMatcher>();
  const directFiles = new Set<string>();
  for (const project of projects) {
    const root = path.resolve(project.root);
    directFiles.add(path.resolve(project.configPath));
    directFiles.add(path.join(root, ".dbtignore"));
    if (!ignoreMatchers.has(root)) ignoreMatchers.set(root, await loadDbtIgnore(root));
    if (project === projects[0]) {
      for (const name of ["selectors.yml", "packages.yml", "dependencies.yml", "package-lock.yml", "vars.yml", "catalogs.yml"])
        directFiles.add(path.join(root, name));
    }
    for (const resourcePath of [
      ...project.config.modelPaths,
      ...project.config.seedPaths,
      ...project.config.testPaths,
      ...project.config.macroPaths,
      ...project.config.analysisPaths,
      ...project.config.snapshotPaths,
      ...project.config.functionPaths,
      ...project.config.checkPaths,
      ...project.config.docsPaths,
      ...(project === projects[0] ? project.config.osiPaths : []),
    ]) {
      const directory = path.resolve(root, resourcePath);
      const projectRoots = directories.get(directory) ?? new Set<string>();
      projectRoots.add(root);
      directories.set(directory, projectRoots);
    }
  }
  const files = new Set<string>(directFiles);
  for (const [directory, projectRoots] of [...directories].sort(([left], [right]) => left.localeCompare(right))) {
    for (const projectRoot of [...projectRoots].sort()) {
      const matcher = ignoreMatchers.get(projectRoot);
      if (!matcher) continue;
      for (const filePath of await inputFiles(directory, ignoredPaths, projectRoot, matcher)) files.add(filePath);
    }
  }
  const orderedFiles = [...files].sort();
  for (let offset = 0; offset < orderedFiles.length; offset += 32) {
    const batch = orderedFiles.slice(offset, offset + 32);
    const fingerprints = await Promise.all(
      batch.map(async (filePath) => {
        try {
          const contents = await readFile(filePath);
          return [filePath, hashBytes(contents)] as const;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return [filePath, "missing"] as const;
          throw error;
        }
      }),
    );
    for (const [filePath, fingerprint] of fingerprints) {
      hasher.update(filePath);
      hasher.update(fingerprint);
    }
  }
  return hasher.digest("hex");
}

export async function readPartialParseCache(cachePath: string): Promise<PartialParseCacheRecord | undefined> {
  try {
    const value: unknown = deserialize(await readFile(cachePath));
    if (!isRecord(value)) return undefined;
    const cache = value as unknown as PartialParseCacheRecord;
    if (cache.version !== CACHE_VERSION || typeof cache.inputKey !== "string") return undefined;
    if (cache.discovered !== undefined && !isDiscoveredProject(cache.discovered)) return undefined;
    if (cache.nodeContextKey !== undefined && typeof cache.nodeContextKey !== "string") return undefined;
    if (cache.nodes !== undefined && !isCachedParsedNodes(cache.nodes)) return undefined;
    return cache;
  } catch {
    return undefined;
  }
}

export async function writePartialParseCache(cachePath: string, cache: PartialParseCacheRecord): Promise<void> {
  const directory = path.dirname(cachePath);
  const temporaryPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(temporaryPath, serialize(cache), { mode: 0o600 });
    await rename(temporaryPath, cachePath);
  } catch {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

export function registerPartialParseContext(discovered: DiscoveredProject, context: PartialParseProjectContext): void {
  projectContexts.set(discovered, context);
}

export function getPartialParseContext(discovered: DiscoveredProject): PartialParseProjectContext | undefined {
  return projectContexts.get(discovered);
}

function hashValue(value: unknown): string {
  return hashBytes(serialize(value));
}

export function partialParseProjectContextKey(projects: readonly DbtProject[], context: unknown): string {
  return hashValue({
    engineVersion: ENGINE_VERSION,
    nodeVersion: process.versions.node,
    v8Version: process.versions.v8,
    projects,
    context,
    environment: Object.fromEntries(Object.entries(process.env).sort(([left], [right]) => left.localeCompare(right))),
  });
}

export function partialParseNodeSignature(node: DbtNode | DbtSourceNode, context: PartialParseRenderContext): string {
  const rawCode = "rawCode" in node ? node.rawCode : "";
  const volatileContext = VOLATILE_PARSE_CONTEXT.test(rawCode)
    ? [context.invocationId ?? process.env.DBT_INVOCATION_ID ?? "", context.invocationStartedAt ?? new Date()]
    : undefined;
  return hashValue([node, volatileContext]);
}

export function partialParseNodeContextKey(discovered: DiscoveredProject, context: PartialParseRenderContext): string {
  const nodeInventory = [...discovered.nodes, ...discovered.disabledNodes]
    .map((node) => [node.uniqueId, node.name, node.resourceType, node.packageName, node.version, node.latestVersion])
    .sort(([left], [right]) => String(left).localeCompare(String(right)));
  const sourceInventory = [...discovered.sources].sort((left, right) => left.uniqueId.localeCompare(right.uniqueId));
  const volatileMacro = discovered.macroFiles.some((macro) => VOLATILE_PARSE_CONTEXT.test(macro.source));
  const graphUsed = [
    ...discovered.macroFiles.map((macro) => macro.source),
    ...discovered.nodes.map((node) => node.rawCode),
    ...discovered.disabledNodes.map((node) => node.rawCode),
  ].some((source) => GRAPH_CONTEXT.test(source));
  return hashValue({
    engineVersion: ENGINE_VERSION,
    nodeVersion: process.versions.node,
    v8Version: process.versions.v8,
    discoveryContextKey: getPartialParseContext(discovered)?.contextKey,
    project: context.project,
    resourceProjects: discovered.resourceProjects,
    profile: context.profile,
    adapterType: context.adapterType,
    variables: context.variables,
    fullRefresh: context.fullRefresh,
    failFast: context.failFast,
    empty: context.empty,
    storeFailures: context.storeFailures,
    which: context.which,
    runtimeFlags: context.runtimeFlags,
    environment: Object.fromEntries(Object.entries(process.env).sort(([left], [right]) => left.localeCompare(right))),
    macros: discovered.macroFiles.map((macro) => [macro.absolutePath, macro.source]),
    docs: discovered.docs,
    nodeInventory,
    sourceInventory,
    graphInput: graphUsed ? serialize(discovered) : undefined,
    volatileContext:
      volatileMacro || graphUsed ? [context.invocationId ?? process.env.DBT_INVOCATION_ID ?? "", context.invocationStartedAt ?? new Date()] : undefined,
  });
}

export function partialParseReuseIsSafe(node: DbtNode | DbtSourceNode, discovered: DiscoveredProject): boolean {
  const rawCode = "rawCode" in node ? node.rawCode : "";
  const volatileNode = VOLATILE_PARSE_CONTEXT.test(rawCode);
  const volatileMacros = discovered.macroFiles.some((macro) => VOLATILE_PARSE_CONTEXT.test(macro.source));
  return !volatileNode && !volatileMacros;
}

export async function preparePartialParseNodeCache(
  discovered: DiscoveredProject,
  context: PartialParseRenderContext,
): Promise<PartialParseNodeCacheSession | undefined> {
  const projectContext = getPartialParseContext(discovered);
  if (!projectContext) return undefined;
  const contextKey = partialParseNodeContextKey(discovered, context);
  const inputNodes: Array<DbtNode | DbtSourceNode> = [...discovered.nodes, ...discovered.disabledNodes, ...discovered.sources];
  const signatures = new Map(inputNodes.map((node) => [node.uniqueId, partialParseNodeSignature(node, context)]));
  const cache = projectContext.enabled ? await readPartialParseCache(projectContext.cachePath) : undefined;
  const cachedNodes = cache?.inputKey === projectContext.inputKey && cache.nodeContextKey === contextKey ? cache.nodes : undefined;
  if (!cachedNodes) return { context, contextKey, entries: {}, signatures };

  const changed = new Set<string>();
  const currentIds = new Set(inputNodes.map((node) => node.uniqueId));
  for (const node of inputNodes) {
    const cached = cachedNodes[node.uniqueId];
    if (!cached || cached.signature !== signatures.get(node.uniqueId) || !partialParseReuseIsSafe(node, discovered)) changed.add(node.uniqueId);
  }
  if (Object.keys(cachedNodes).some((uniqueId) => !currentIds.has(uniqueId))) {
    return { context, contextKey, entries: {}, signatures };
  }

  const dependents = new Map<string, Set<string>>();
  for (const cached of Object.values(cachedNodes)) {
    for (const dependency of cached.node.dependsOn) {
      const children = dependents.get(dependency) ?? new Set<string>();
      children.add(cached.node.uniqueId);
      dependents.set(dependency, children);
    }
  }
  const pending = [...changed];
  while (pending.length > 0) {
    const changedId = pending.pop()!;
    for (const dependent of dependents.get(changedId) ?? []) {
      if (changed.has(dependent)) continue;
      changed.add(dependent);
      pending.push(dependent);
    }
  }
  const entries = Object.fromEntries(Object.entries(cachedNodes).filter(([uniqueId]) => !changed.has(uniqueId)));
  return { context, contextKey, entries, signatures };
}

export async function saveParsedNodeCache(
  discovered: DiscoveredProject,
  session: PartialParseNodeCacheSession,
  nodes: readonly (DbtNode | DbtSourceNode)[],
): Promise<void> {
  const projectContext = getPartialParseContext(discovered);
  if (!projectContext) return;
  const cache = await readPartialParseCache(projectContext.cachePath);
  if (!cache || cache.inputKey !== projectContext.inputKey) return;
  const nodeCache: Record<string, CachedParsedNode> = {};
  for (const node of nodes) {
    const signature = session.signatures.get(node.uniqueId) ?? partialParseNodeSignature(node, session.context);
    nodeCache[node.uniqueId] = { signature, node };
  }
  await writePartialParseCache(projectContext.cachePath, {
    ...cache,
    discovered,
    nodeContextKey: session.contextKey,
    nodes: nodeCache,
  });
}

export { CACHE_VERSION as PARTIAL_PARSE_CACHE_VERSION };
