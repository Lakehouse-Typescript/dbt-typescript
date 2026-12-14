import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { buildManifest } from "./manifest.js";
import type { DiscoveredProject } from "./discover.js";
import { adapterTypeForStateRecord, macroDependenciesFor, type MacroDispatchContext } from "./macro-dependencies.js";

export interface StateSelectorNodeData {
  node_unique_id: string;
  node_hash: string;
  node_body_hash?: string;
  node_configs_hash?: string;
  node_persisted_descriptions_hash?: string;
  node_macros_hash?: string;
  node_contract_hash?: string;
  node_database_representation?: string;
}

function mapping(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function hash(value: string | Buffer, algorithm: "md5" | "sha256" = "md5"): string {
  return createHash(algorithm).update(value).digest("hex");
}

function hashParts(parts: Array<string | undefined>): string {
  return hash(parts.filter((part): part is string => part !== undefined).join(""));
}

function pythonString(value: string): string {
  let result = '"';
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (character === '"') result += '\\"';
    else if (character === "\\") result += "\\\\";
    else if (character === "\b") result += "\\b";
    else if (character === "\f") result += "\\f";
    else if (character === "\n") result += "\\n";
    else if (character === "\r") result += "\\r";
    else if (character === "\t") result += "\\t";
    else if (codePoint < 0x20 || codePoint > 0x7e) {
      if (codePoint <= 0xffff) result += `\\u${codePoint.toString(16).padStart(4, "0")}`;
      else {
        const adjusted = codePoint - 0x10000;
        const high = 0xd800 + (adjusted >> 10);
        const low = 0xdc00 + (adjusted & 0x3ff);
        result += `\\u${high.toString(16)}\\u${low.toString(16)}`;
      }
    } else result += character;
  }
  return `${result}"`;
}

function pythonJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return pythonString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (value === Number.POSITIVE_INFINITY) return "Infinity";
    if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
    if (Object.is(value, -0)) return "-0.0";
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map((entry) => (entry === undefined ? "null" : pythonJson(entry))).join(", ")}]`;
  const record = mapping(value);
  if (!record) return "null";
  const entries = Object.entries(record)
    .filter((entry): entry is [string, unknown] => entry[1] !== undefined)
    .sort(([left], [right]) => lexical(left, right));
  return `{${entries.map(([key, entry]) => `${pythonString(key)}: ${pythonJson(entry)}`).join(", ")}}`;
}

function hashPythonJson(value: unknown): string {
  return hash(pythonJson(value));
}

function lexical(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function nodeConfig(node: Record<string, unknown>): Record<string, unknown> {
  return mapping(node.unrendered_config) ?? mapping(node.config) ?? {};
}

function configsHash(node: Record<string, unknown>, resourceType: string): string | undefined {
  const config = nodeConfig(node);
  const excludedConfigKeys =
    resourceType === "model" || resourceType === "snapshot"
      ? new Set(["tags", "group", "static_analysis", "static_analysis_config", "schema", "database", "alias"])
      : resourceType === "seed" || resourceType === "function" || resourceType === "test"
        ? new Set(["tags", "group", "static_analysis", "schema", "database", "alias"])
        : new Set<string>();
  const comparable = Object.fromEntries(Object.entries(config).filter(([key]) => !excludedConfigKeys.has(key)));
  return Object.keys(comparable).length > 0 ? hashPythonJson(comparable) : undefined;
}

function persistedDescriptionsHash(node: Record<string, unknown>): string | undefined {
  const persistDocs = mapping(nodeConfig(node).persist_docs);
  if (!persistDocs) return undefined;
  const parts: Record<string, unknown> = {};
  if (persistDocs.relation === true) parts.description = typeof node.description === "string" ? node.description : "";
  if (persistDocs.columns === true) {
    const columns = mapping(node.columns) ?? {};
    parts.columns = Object.fromEntries(
      Object.entries(columns).map(([name, value]) => [name, typeof mapping(value)?.description === "string" ? mapping(value)?.description : ""]),
    );
  }
  return Object.keys(parts).length > 0 ? hashPythonJson(parts) : undefined;
}

function macroHash(node: Record<string, unknown>, macros: Record<string, unknown>, context: MacroDispatchContext): string | undefined {
  const dependencies = macroDependenciesFor(node, macros, context);
  if (dependencies.size === 0) return undefined;
  const resolved = new Map<string, Record<string, unknown>>();
  const pending = new Set(dependencies);
  while (pending.size > 0) {
    const id = [...pending].sort()[0];
    if (!id) break;
    pending.delete(id);
    if (resolved.has(id)) continue;
    const macro = mapping(macros[id]);
    if (!macro) continue;
    resolved.set(id, macro);
    for (const dependency of macroDependenciesFor(macro, macros, context)) {
      if (!resolved.has(dependency)) pending.add(dependency);
    }
  }
  if (resolved.size === 0) return hash("");
  return hash(
    [...resolved.entries()]
      .sort(([left], [right]) => lexical(left, right))
      .map(([, macro]) => (typeof macro.macro_sql === "string" ? macro.macro_sql : ""))
      .join(""),
  );
}

export interface StateSelectorNodeDataOptions {
  adapterType?: string;
}

function contractHash(node: Record<string, unknown>): string {
  const contract = mapping(mapping(node.config)?.contract);
  let value = "enforced:false";
  if (contract?.enforced === true) {
    let checksum = contract.checksum;
    if (checksum === null || checksum === undefined) {
      const columns = mapping(node.columns) ?? {};
      let contractState = "";
      for (const [name, columnValue] of Object.entries(columns).sort(([left], [right]) => lexical(left, right))) {
        const column = mapping(columnValue) ?? {};
        const type = typeof column.data_type === "string" ? column.data_type : "None";
        contractState += `|${name}${type}${JSON.stringify(column.constraints ?? [])}`;
      }
      const materialized = mapping(node.config)?.materialized;
      if (materialized === "table" || materialized === "incremental") {
        contractState += `${String(materialized)}${JSON.stringify(node.constraints ?? [])}`;
      }
      checksum = hash(contractState, "sha256");
    } else if (typeof checksum !== "string") {
      checksum = JSON.stringify(checksum);
    }
    if (typeof checksum === "string") value = `enforced:true|checksum:${checksum}`;
  }
  return hashParts([value]);
}

function modelRefRepresentationHash(node: Record<string, unknown>): string {
  return hashPythonJson({
    access: typeof node.access === "string" ? node.access : "None",
    deprecation_date: typeof node.deprecation_date === "string" ? node.deprecation_date : "None",
    latest_version: node.latest_version ?? null,
  });
}

async function nodeBodyHash(
  node: Record<string, unknown>,
  resourceType: string,
  originalFilePath: string | undefined,
  projectRoot: string,
): Promise<string | undefined> {
  if (resourceType === "seed") {
    const relativePath = originalFilePath ?? (typeof node.path === "string" ? node.path : undefined);
    if (!relativePath) return undefined;
    const filePath = path.resolve(projectRoot, relativePath);
    try {
      return hash(await readFile(filePath));
    } catch (error) {
      throw new DbtError(`Could not read seed while calculating dbt State hashes: ${error instanceof Error ? error.message : String(error)}`, {
        code: "STATE_HASH_FILE_READ_FAILED",
        filePath,
        cause: error,
      });
    }
  }
  const rawCode = node.raw_code;
  return typeof rawCode === "string" && rawCode.length > 0 ? hash(rawCode) : undefined;
}

export async function buildStateSelectorNodeData(
  discovered: DiscoveredProject,
  uniqueIds?: ReadonlySet<string>,
  options: StateSelectorNodeDataOptions = {},
): Promise<StateSelectorNodeData[]> {
  const manifest = buildManifest(discovered, options.adapterType ? { adapterType: options.adapterType } : {});
  const manifestNodes = { ...manifest.nodes, ...manifest.functions };
  const macroRecords = mapping(manifest.macros) ?? {};
  const result: StateSelectorNodeData[] = [];
  for (const discoveredNode of discovered.nodes) {
    if (uniqueIds && !uniqueIds.has(discoveredNode.uniqueId)) continue;
    const node = mapping(manifestNodes[discoveredNode.uniqueId]);
    if (!node) continue;
    const resourceType = typeof node.resource_type === "string" ? node.resource_type : discoveredNode.resourceType;
    const body = await nodeBodyHash(node, resourceType, discoveredNode.originalFilePath, discovered.project.root);
    const configs = configsHash(node, resourceType);
    const persistedDescriptions = persistedDescriptionsHash(node);
    const macroContext: MacroDispatchContext = {
      adapterType: adapterTypeForStateRecord(node, options.adapterType ?? "duckdb"),
      rootPackageName: discovered.project.config.name,
      dispatch: discovered.project.config.dispatch,
    };
    const macros = macroHash(node, macroRecords, macroContext);
    const fqn = Array.isArray(node.fqn) ? node.fqn.filter((part): part is string => typeof part === "string").join(".") : "";
    const modelContract = resourceType === "model" ? contractHash(node) : undefined;
    const modelRef = resourceType === "model" ? modelRefRepresentationHash(node) : undefined;
    const genericTest = resourceType === "test" && mapping(node.test_metadata) !== undefined;
    const nodeHash =
      resourceType === "seed"
        ? (body ?? "")
        : resourceType === "model"
          ? hashParts([body, configs, persistedDescriptions, macros, fqn, modelContract, modelRef])
          : genericTest
            ? hashParts([configs, fqn])
            : hashParts([body, configs, persistedDescriptions, macros, fqn]);
    const nodeData: StateSelectorNodeData = { node_unique_id: discoveredNode.uniqueId, node_hash: nodeHash };
    if (body !== undefined) nodeData.node_body_hash = body;
    if (configs !== undefined) nodeData.node_configs_hash = configs;
    if (persistedDescriptions !== undefined) nodeData.node_persisted_descriptions_hash = persistedDescriptions;
    if (macros !== undefined) nodeData.node_macros_hash = macros;
    if (modelContract !== undefined) nodeData.node_contract_hash = modelContract;
    const database = node.database;
    const schema = node.schema;
    const alias = node.alias;
    if ([database, schema, alias].every((part) => typeof part === "string" && part.length > 0)) {
      nodeData.node_database_representation = `${database as string}.${schema as string}.${alias as string}`;
    }
    result.push(nodeData);
  }
  return result;
}
