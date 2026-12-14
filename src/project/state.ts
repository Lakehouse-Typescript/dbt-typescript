import { readFile } from "node:fs/promises";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import type { DbtManifest, DeferredRelation } from "../core/types.js";
import type { StateSelectorMap } from "../graph/dependency-graph.js";
import { adapterTypeForStateRecord, macroDependenciesFor, type MacroDispatchContext } from "./macro-dependencies.js";

const SEED_CONTENT_COMPARISON_LIMIT_BYTES = 1024 * 1024;

export interface LoadedState {
  manifestPath: string;
  manifest: Record<string, unknown>;
  resources: ReadonlyMap<string, Record<string, unknown>>;
  deferredRelations: ReadonlyMap<string, DeferredRelation>;
  resultStatuses?: ReadonlyMap<string, ReadonlySet<string>>;
  sourceFreshness?: ReadonlyMap<string, number>;
}

function mapping(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stateManifestPath(statePath: string): string {
  const resolvedPath = path.resolve(statePath);
  return path.extname(resolvedPath).toLowerCase() === ".json" ? resolvedPath : path.join(resolvedPath, "manifest.json");
}

function resourcesFromManifest(manifest: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const resources = new Map<string, Record<string, unknown>>();
  for (const section of ["nodes", "sources", "functions", "exposures", "metrics", "semantic_models", "unit_tests"]) {
    const entries = mapping(manifest[section]);
    if (!entries) continue;
    for (const [key, value] of Object.entries(entries)) {
      const resource = mapping(value);
      if (!resource) continue;
      const uniqueId = typeof resource.unique_id === "string" ? resource.unique_id : key;
      resources.set(uniqueId, resource);
    }
  }
  return resources;
}

function deferredRelationsFromManifest(manifest: Record<string, unknown>): Map<string, DeferredRelation> {
  const nodes = mapping(manifest.nodes);
  const functions = mapping(manifest.functions);
  const relations = new Map<string, DeferredRelation>();
  for (const [uniqueId, value] of Object.entries(nodes ?? {})) {
    const node = mapping(value);
    if (!node || !["model", "seed", "snapshot"].includes(String(node.resource_type))) continue;
    const config = mapping(node.config);
    if (node.resource_type === "model" && config?.materialized === "ephemeral") continue;
    const identifier = typeof node.alias === "string" ? node.alias : typeof node.name === "string" ? node.name : "";
    if (!identifier) continue;
    const database = typeof node.database === "string" || node.database === null ? node.database : null;
    const relation: DeferredRelation["relation"] = { identifier };
    if (typeof node.database === "string" || node.database === null) relation.database = database;
    if (typeof node.schema === "string") relation.schema = node.schema;
    const relationName = typeof node.relation_name === "string" ? node.relation_name : undefined;
    const materialized = config?.materialized;
    const type =
      materialized === "metric_view"
        ? "metric_view"
        : materialized === "view" || materialized === "external" || materialized === "table_function"
          ? "view"
          : materialized === "materialized_view"
            ? "materialized_view"
            : materialized === "dictionary"
              ? "dictionary"
              : materialized === "streaming_table"
                ? "streaming_table"
                : "table";
    const tags = Array.isArray(node.tags) ? node.tags.filter((tag): tag is string => typeof tag === "string") : undefined;
    const meta = mapping(node.meta);
    relations.set(uniqueId, {
      relation,
      ...(relationName ? { relationName } : {}),
      type,
      ...(typeof node.description === "string" ? { description: node.description } : {}),
      ...(Object.hasOwn(node, "compiled_code") ? { compiledCode: typeof node.compiled_code === "string" ? node.compiled_code : null } : {}),
      ...(meta ? { meta } : {}),
      ...(tags === undefined ? {} : { tags }),
      ...(config ? { config } : {}),
    });
  }
  for (const [uniqueId, value] of Object.entries(functions ?? {})) {
    const fn = mapping(value);
    if (!fn) continue;
    const identifier = typeof fn.alias === "string" ? fn.alias : typeof fn.name === "string" ? fn.name : "";
    if (!identifier) continue;
    const relation: DeferredRelation["relation"] = { identifier };
    if (typeof fn.database === "string" || fn.database === null) relation.database = fn.database;
    if (typeof fn.schema === "string") relation.schema = fn.schema;
    const relationName = typeof fn.relation_name === "string" ? fn.relation_name : undefined;
    relations.set(uniqueId, {
      relation,
      ...(relationName ? { relationName } : {}),
      type: "function",
      ...(typeof fn.name === "string" ? { name: fn.name } : {}),
      ...(typeof fn.package_name === "string" ? { packageName: fn.package_name } : {}),
    });
  }
  return relations;
}

async function loadResultStatuses(manifestPath: string): Promise<Map<string, Set<string>> | undefined> {
  const resultPath = path.join(path.dirname(manifestPath), "run_results.json");
  let source: string;
  try {
    source = await readFile(resultPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new DbtError("Could not read state run results: " + (error instanceof Error ? error.message : String(error)), {
      code: "STATE_RUN_RESULTS_INVALID",
      filePath: resultPath,
      cause: error,
    });
  }
  let results: unknown;
  try {
    const parsed: unknown = JSON.parse(source);
    const record = mapping(parsed);
    if (!record || !Array.isArray(record.results)) throw new Error("Run results must contain a results array");
    results = record.results;
  } catch (error) {
    throw new DbtError("State run results are invalid: " + (error instanceof Error ? error.message : String(error)), {
      code: "STATE_RUN_RESULTS_INVALID",
      filePath: resultPath,
      cause: error,
    });
  }
  const statuses = new Map<string, Set<string>>(["success", "error", "skipped", "no-op", "pass", "fail", "warn"].map((status) => [status, new Set<string>()]));
  for (const entry of results as unknown[]) {
    const result = mapping(entry);
    if (!result || typeof result.unique_id !== "string" || typeof result.status !== "string") continue;
    const ids = statuses.get(result.status) ?? new Set<string>();
    ids.add(result.unique_id);
    statuses.set(result.status, ids);
  }
  return statuses;
}

export async function loadSourceFreshnessTimestamps(statePath: string): Promise<Map<string, number> | undefined> {
  const resultPath = path.join(path.dirname(stateManifestPath(statePath)), "sources.json");
  let source: string;
  try {
    source = await readFile(resultPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new DbtError("Could not read state source freshness: " + (error instanceof Error ? error.message : String(error)), {
      code: "STATE_SOURCE_RESULTS_INVALID",
      filePath: resultPath,
      cause: error,
    });
  }

  let entries: unknown[];
  try {
    const parsed: unknown = JSON.parse(source);
    const record = mapping(parsed);
    if (!record || !Array.isArray(record.results)) throw new Error("Source results must contain a results array");
    entries = record.results;
  } catch (error) {
    throw new DbtError("State source freshness is invalid: " + (error instanceof Error ? error.message : String(error)), {
      code: "STATE_SOURCE_RESULTS_INVALID",
      filePath: resultPath,
      cause: error,
    });
  }

  const timestamps = new Map<string, number>();
  for (const entry of entries) {
    const result = mapping(entry);
    if (!result || typeof result.unique_id !== "string" || typeof result.max_loaded_at !== "string") continue;
    const timestamp = Date.parse(result.max_loaded_at);
    if (Number.isFinite(timestamp)) timestamps.set(result.unique_id, timestamp);
  }
  return timestamps;
}

export async function loadState(statePath: string): Promise<LoadedState> {
  const manifestPath = stateManifestPath(statePath);
  let source: string;
  try {
    source = await readFile(manifestPath, "utf8");
  } catch (error) {
    throw new DbtError("Could not read state manifest: " + (error instanceof Error ? error.message : String(error)), {
      code: "STATE_MANIFEST_NOT_FOUND",
      filePath: manifestPath,
      cause: error,
    });
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(source);
    const record = mapping(parsed);
    if (!record) throw new Error("Manifest must be a JSON object");
    manifest = record;
  } catch (error) {
    throw new DbtError("State manifest is invalid: " + (error instanceof Error ? error.message : String(error)), {
      code: "STATE_MANIFEST_INVALID",
      filePath: manifestPath,
      cause: error,
    });
  }
  if (!mapping(manifest.nodes)) {
    throw new DbtError("State manifest does not contain a nodes mapping", { code: "STATE_MANIFEST_INVALID", filePath: manifestPath });
  }
  const resultStatuses = await loadResultStatuses(manifestPath);
  const sourceFreshness = await loadSourceFreshnessTimestamps(manifestPath);
  return {
    manifestPath,
    manifest,
    resources: resourcesFromManifest(manifest),
    deferredRelations: deferredRelationsFromManifest(manifest),
    ...(resultStatuses ? { resultStatuses } : {}),
    ...(sourceFreshness ? { sourceFreshness } : {}),
  };
}

export async function loadDeferredRelations(statePath: string): Promise<Map<string, DeferredRelation>> {
  return new Map((await loadState(statePath)).deferredRelations);
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const record = mapping(value);
  if (record)
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

function configWithoutMetadata(value: unknown): Record<string, unknown> {
  const config = { ...(mapping(value) ?? {}) };
  for (const key of ["database", "schema", "alias", "tags", "meta"]) delete config[key];
  return config;
}

function artifactConfigKey(key: string): string {
  if (key === "preHook") return "pre-hook";
  if (key === "postHook") return "post-hook";
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function artifactConfig(value: unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(mapping(value) ?? {}).map(([key, entry]) => [artifactConfigKey(key), entry]));
}

function configForState(resource: Record<string, unknown>): Record<string, unknown> {
  return {
    ...artifactConfig(resource.config),
    ...artifactConfig(resource.unrendered_config),
  };
}

function relationValue(resource: Record<string, unknown>, key: string): unknown {
  const unrenderedKey = `unrendered_${key}`;
  if ((key === "database" || key === "schema") && Object.hasOwn(resource, unrenderedKey)) {
    return resource[unrenderedKey];
  }
  const config = configForState(resource);
  if (Object.hasOwn(config, key)) return config[key];
  return resource[key];
}

function relationChanged(current: Record<string, unknown>, previous: Record<string, unknown>): boolean {
  return ["database", "schema", "alias", "identifier"].some((key) => stable(relationValue(current, key)) !== stable(relationValue(previous, key)));
}

function contractColumns(value: unknown): Array<[string, unknown]> {
  const columns = mapping(value) ?? {};
  return Object.entries(columns)
    .map(([name, definition]): [string, unknown] => {
      const column = mapping(definition);
      return [
        name,
        {
          data_type: column?.data_type ?? column?.dataType ?? null,
          codec: column?.codec ?? null,
          ttl: column?.ttl ?? null,
          constraints: column?.constraints ?? [],
        },
      ];
    })
    .sort((left, right) => left[0].localeCompare(right[0]));
}

function bodyChanged(current: Record<string, unknown>, previous: Record<string, unknown>): boolean {
  if (current.resource_type === "seed") {
    const rawCode = typeof current.raw_code === "string" ? current.raw_code : undefined;
    if (rawCode !== undefined && Buffer.byteLength(rawCode, "utf8") >= SEED_CONTENT_COMPARISON_LIMIT_BYTES) {
      const currentPath = current.original_file_path ?? current.path;
      const previousPath = previous.original_file_path ?? previous.path;
      return stable(currentPath) !== stable(previousPath);
    }
  }
  return stable(current.checksum) !== stable(previous.checksum) || stable(current.raw_code) !== stable(previous.raw_code);
}

function descriptionsChanged(current: Record<string, unknown>, previous: Record<string, unknown>): boolean {
  const currentConfig = mapping(current.config) ?? {};
  const previousConfig = mapping(previous.config) ?? {};
  const currentPersist = mapping(currentConfig.persist_docs) ?? {};
  const previousPersist = mapping(previousConfig.persist_docs) ?? {};
  const type = current.resource_type;
  const compareRelation = currentPersist.relation === true || previousPersist.relation === true || type === "source" || type === "exposure";
  if (compareRelation && stable(current.description ?? current.source_description) !== stable(previous.description ?? previous.source_description)) return true;
  const compareColumns = currentPersist.columns === true || previousPersist.columns === true;
  if (!compareColumns) return false;
  const descriptions = (value: unknown): Array<[string, unknown]> =>
    Object.entries(mapping(value) ?? {})
      .map(([name, column]): [string, unknown] => [name, mapping(column)?.description ?? ""])
      .sort((left, right) => left[0].localeCompare(right[0]));
  return stable(descriptions(current.columns)) !== stable(descriptions(previous.columns));
}

function otherChanged(current: Record<string, unknown>, previous: Record<string, unknown>): boolean {
  const ignored = new Set([
    "name",
    "resource_type",
    "package_name",
    "path",
    "original_file_path",
    "unique_id",
    "fqn",
    "created_at",
    "database",
    "schema",
    "alias",
    "identifier",
    "relation_name",
    "checksum",
    "raw_code",
    "compiled_code",
    "config",
    "unrendered_config",
    "tags",
    "meta",
    "description",
    "source_description",
    "unrendered_database",
    "unrendered_schema",
    "columns",
    "depends_on",
    "build_path",
    "root_path",
    "docs",
    "patch_path",
    "group",
  ]);
  const comparable = (value: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(value).filter(([key]) => !ignored.has(key)));
  return stable(comparable(current)) !== stable(comparable(previous));
}

function macroIds(manifest: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const macros = mapping(manifest.macros) ?? {};
  return new Map(
    Object.entries(macros).flatMap(([id, value]) => {
      const macro = mapping(value);
      return macro ? [[id, macro] as const] : [];
    }),
  );
}

function macroChanges(currentManifest: Record<string, unknown>, previousManifest: Record<string, unknown>, context: MacroDispatchContext): Set<string> {
  const current = macroIds(currentManifest);
  const previous = macroIds(previousManifest);
  const currentRecords = mapping(currentManifest.macros) ?? {};
  const previousRecords = mapping(previousManifest.macros) ?? {};
  const changed = new Set<string>();
  for (const [id, macro] of current) {
    const old = previous.get(id);
    if (!old) {
      changed.add(id);
      continue;
    }
    const currentDependencies = macroDependenciesFor(macro, currentRecords, context);
    const previousDependencies = macroDependenciesFor(old, previousRecords, context);
    const dependenciesChanged =
      currentDependencies.size !== previousDependencies.size || [...currentDependencies].some((dependency) => !previousDependencies.has(dependency));
    if (stable(macro.macro_sql) !== stable(old.macro_sql) || stable(macro.depends_on) !== stable(old.depends_on) || dependenciesChanged) changed.add(id);
  }
  for (const id of previous.keys()) if (!current.has(id)) changed.add(id);
  let changedCount = -1;
  while (changedCount !== changed.size) {
    changedCount = changed.size;
    for (const [id, macro] of current) {
      const dependencies = macroDependenciesFor(macro, currentRecords, context);
      if ([...dependencies].some((dependency) => changed.has(dependency))) changed.add(id);
    }
  }
  return changed;
}

export interface StateMacroDispatchOptions {
  adapterType?: string;
  dispatch?: MacroDispatchContext["dispatch"];
}

export function buildStateSelectors(
  currentManifest: DbtManifest,
  previousManifest: Record<string, unknown>,
  resultStatuses?: ReadonlyMap<string, ReadonlySet<string>>,
  sourceFreshness?: { current: ReadonlyMap<string, number>; previous: ReadonlyMap<string, number> },
  macroDispatch?: StateMacroDispatchOptions,
): StateSelectorMap {
  const currentManifestRecord = currentManifest as unknown as Record<string, unknown>;
  const currentResources = resourcesFromManifest(currentManifestRecord);
  const previousResources = resourcesFromManifest(previousManifest);
  const currentMacroRecords = mapping(currentManifestRecord.macros) ?? {};
  const previousMacroRecords = mapping(previousManifest.macros) ?? {};
  const metadata = mapping(currentManifestRecord.metadata) ?? {};
  const rootPackageName = typeof metadata.project_name === "string" ? metadata.project_name : "";
  const defaultAdapterType = macroDispatch?.adapterType ?? (typeof metadata.adapter_type === "string" ? metadata.adapter_type : "duckdb");
  const changedMacrosByAdapter = new Map<string, Set<string>>();
  const selectors = new Map<string, Set<string>>([
    ["new", new Set()],
    ["old", new Set()],
    ["modified", new Set()],
    ["unmodified", new Set()],
    ["modified.body", new Set()],
    ["modified.configs", new Set()],
    ["modified.relation", new Set()],
    ["modified.contract", new Set()],
    ["modified.persisted_descriptions", new Set()],
    ["modified.macros", new Set()],
  ]);
  for (const [status, ids] of resultStatuses ?? []) selectors.set(`result:${status}`, new Set(ids));
  if (sourceFreshness) {
    const fresher = new Set<string>();
    for (const [uniqueId, currentTimestamp] of sourceFreshness.current) {
      const previousTimestamp = sourceFreshness.previous.get(uniqueId);
      if (previousTimestamp === undefined || currentTimestamp > previousTimestamp) fresher.add(uniqueId);
    }
    selectors.set("source_status:fresher", fresher);
  }

  for (const [uniqueId, current] of currentResources) {
    const previous = previousResources.get(uniqueId);
    if (!previous) {
      selectors.get("new")?.add(uniqueId);
      selectors.get("modified")?.add(uniqueId);
      continue;
    }
    selectors.get("old")?.add(uniqueId);
    const context: MacroDispatchContext = {
      adapterType: adapterTypeForStateRecord(current, defaultAdapterType),
      rootPackageName,
      ...(macroDispatch?.dispatch ? { dispatch: macroDispatch.dispatch } : {}),
    };
    let changedMacros = changedMacrosByAdapter.get(context.adapterType);
    if (!changedMacros) {
      changedMacros = macroChanges(currentManifestRecord, previousManifest, context);
      changedMacrosByAdapter.set(context.adapterType, changedMacros);
    }
    const body = bodyChanged(current, previous);
    const currentConfig = configForState(current);
    const previousConfig = configForState(previous);
    const configs = stable(configWithoutMetadata(currentConfig)) !== stable(configWithoutMetadata(previousConfig));
    const relation = relationChanged(current, previous);
    const contract =
      stable(currentConfig.contract) !== stable(previousConfig.contract) ||
      stable(contractColumns(current.columns)) !== stable(contractColumns(previous.columns)) ||
      stable(current.constraints ?? []) !== stable(previous.constraints ?? []);
    const descriptions = descriptionsChanged(current, previous);
    const currentMacros = macroDependenciesFor(current, currentMacroRecords, context);
    const previousMacros = macroDependenciesFor(previous, previousMacroRecords, context);
    const macros = stable([...currentMacros].sort()) !== stable([...previousMacros].sort()) || [...currentMacros].some((id) => changedMacros.has(id));
    const other = otherChanged(current, previous);
    if (body) selectors.get("modified.body")?.add(uniqueId);
    if (configs) selectors.get("modified.configs")?.add(uniqueId);
    if (relation) selectors.get("modified.relation")?.add(uniqueId);
    if (contract) selectors.get("modified.contract")?.add(uniqueId);
    if (descriptions) selectors.get("modified.persisted_descriptions")?.add(uniqueId);
    if (macros) selectors.get("modified.macros")?.add(uniqueId);
    if (body || configs || relation || contract || descriptions || macros || other) selectors.get("modified")?.add(uniqueId);
    else selectors.get("unmodified")?.add(uniqueId);
  }
  return selectors;
}
