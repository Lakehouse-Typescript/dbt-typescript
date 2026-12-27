import path from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { DuckDBInstance, DuckDBConnection } from "@duckdb/node-api";
import { createDuckDbInstance } from "./duckdb-runtime.js";
import { redactDbtSecretValues } from "../../config/environment.js";
import { DbtError } from "../../core/errors.js";
import { expandedColumnType } from "../../core/relation.js";
import { renderContractTableSchema } from "../../core/model-contract.js";
import { incrementalMergeUpdateColumns, resolveIncrementalPredicates } from "../incremental-config.js";
import { normalizeSeedCsv, seedCsvNeedsNormalization } from "../seed-csv.js";
import { renderCreateFunctionSql } from "../function-sql.js";
import { buildSnapshotSqlPlan, normalizeSnapshotConfig } from "../snapshot-sql.js";
import { renderDuckDbExternalViewQuery, resolveDuckDbExternalMaterialization } from "./external-materialization.js";
import { duckDbFlightsConfig, duckDbPythonSubmissionMethod, MotherDuckFlightRunner } from "./motherduck-flights.js";
import type { DuckDbFlightsConfig } from "./motherduck-flights.js";
import type {
  DbtAdapter,
  DbtAdapterColumn,
  DbtCachedRelation,
  DbtCatalogDefinition,
  DbtFunctionMetadata,
  DbtIncrementalStrategySqlRenderer,
  DbtMicrobatchExecution,
  DbtModelConstraintSupport,
  DbtModelContract,
  DbtProfile,
  DbtQueryCommentRuntime,
  DbtRelationMetadata,
  Materialization,
  ModelConfig,
  PythonModelOptions,
  QueryResult,
  RelationParts,
  SnapshotOptions,
} from "../../core/types.js";

const execFile = promisify(execFileCallback);

const duckDbPythonModelRunner = `
import json
import os
import sys
import types
import duckdb

def quote_identifier(value):
    return '"' + value.replace('"', '""') + '"'

def quote_literal(value):
    return "'" + value.replace("'", "''") + "'"

with open(sys.argv[1], "r", encoding="utf-8") as config_file:
    config = json.load(config_file)

session = duckdb.connect(database=":memory:")

def register_parquet_views(entries, prefix):
    names = {}
    for index, (key, parquet_path) in enumerate(entries):
        name = f"{prefix}{index}"
        session.execute(
            f"CREATE VIEW {quote_identifier(name)} AS SELECT * FROM read_parquet({quote_literal(parquet_path)})"
        )
        names[key] = name
    return names

refs = register_parquet_views(config.get("refs", []), "__dbt_ref_")
sources = register_parquet_views(config.get("sources", []), "__dbt_source_")
this_path = config.get("thisPath")
if this_path:
    session.execute(
        f"CREATE VIEW {quote_identifier('__dbt_this')} AS SELECT * FROM read_parquet({quote_literal(this_path)})"
    )

class ModelConfig:
    def __init__(self, values):
        self.values = dict(values or {})

    def __call__(self, **values):
        self.values.update(values)

    def get(self, name, default=None):
        return self.values.get(name, default)

    def meta_get(self, name, default=None):
        meta = self.values.get("meta") or {}
        return meta.get(name, default)

class ThisRelation:
    def __init__(self, relation):
        self.database = relation.get("database")
        self.schema = relation.get("schema")
        self.identifier = relation.get("identifier")

    def __call__(self):
        return self

    def __str__(self):
        return quote_identifier("__dbt_this")

class DbtContext:
    def __init__(self):
        self.config = ModelConfig(config.get("modelConfig"))
        self.this = ThisRelation(config.get("relation", {}))
        self.is_incremental = bool(config.get("isIncremental"))

    def ref(self, model_name, package=None, version=None, v=None):
        selected_version = version if version is not None else v
        key = ".".join(
            part for part in (
                package,
                model_name,
                None if selected_version is None else f"v{selected_version}",
            ) if part is not None
        )
        if key not in refs:
            raise KeyError(f"Python model ref {key!r} was not resolved during project discovery")
        return session.sql(f"SELECT * FROM {quote_identifier(refs[key])}")

    def source(self, source_name, table_name):
        key = f"{source_name}.{table_name}"
        if key not in sources:
            raise KeyError(f"Python model source {key!r} was not resolved during project discovery")
        return session.sql(f"SELECT * FROM {quote_identifier(sources[key])}")

model_path = config["modelPath"]
model_directory = os.path.dirname(model_path)
if model_directory not in sys.path:
    sys.path.insert(0, model_directory)
module = types.ModuleType("__dbt_python_model__")
module.__file__ = model_path
sys.modules[module.__name__] = module
exec(compile(config["modelCode"], model_path, "exec"), module.__dict__)
model_function = getattr(module, "model", None)
if not callable(model_function):
    raise RuntimeError("Python model must define a callable model(dbt, session)")

result = model_function(DbtContext(), session)
if result is None:
    raise RuntimeError("Python model returned None; return a DuckDB relation, dataframe, or Arrow table")
session.register("__dbt_model_result", result)
session.execute(
    f"COPY (SELECT * FROM {quote_identifier('__dbt_model_result')}) "
    f"TO {quote_literal(config['outputPath'])} (FORMAT PARQUET)"
)
`;

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

type DuckDbProfileMapping = Record<string, unknown>;

interface DuckDbExtensionConfig {
  name: string;
  repo?: string;
}

interface DuckDbExtensionRepositoryConfig {
  name: string;
  prefix?: string;
  publicKey?: string;
}

interface DuckDbRetryConfig {
  connectAttempts: number;
  queryAttempts: number;
  retryableExceptions: string[];
}

interface DuckDbCatalogCapabilities {
  supportsRename: boolean;
  supportsDropCascade: boolean;
  supportsTransactions: boolean;
  supportsForeignKeys: boolean;
  rebuildIndexesOnAlter: boolean;
  nativePartitionedBy: boolean;
  usesRemoteTempSchema: boolean;
}

interface DuckDbAttachmentConfig {
  sql: string;
  databaseName: string;
  type: string;
  alias?: string;
  motherDuckDatabaseName?: string;
  isDuckLake: boolean;
  isIceberg: boolean;
  isMotherDuck: boolean;
  capabilities: Partial<DuckDbCatalogCapabilities>;
}

const duckDbCapabilityKeys: Record<string, keyof DuckDbCatalogCapabilities> = {
  supports_rename: "supportsRename",
  supports_drop_cascade: "supportsDropCascade",
  supports_transactions: "supportsTransactions",
  supports_foreign_keys: "supportsForeignKeys",
  rebuild_indexes_on_alter: "rebuildIndexesOnAlter",
  native_partitioned_by: "nativePartitionedBy",
  uses_remote_temp_schema: "usesRemoteTempSchema",
};

function duckDbCapabilityOverrides(value: unknown, field: string): Partial<DuckDbCatalogCapabilities> {
  const mapping = duckDbProfileMapping(value, field);
  const result: Partial<DuckDbCatalogCapabilities> = {};
  for (const [key, entry] of Object.entries(mapping)) {
    const capability = duckDbCapabilityKeys[key];
    if (!capability) throw new DbtError(`DuckDB profile ${field} contains unknown capability ${JSON.stringify(key)}`, { code: "INVALID_PROFILE" });
    if (typeof entry !== "boolean") throw new DbtError(`DuckDB profile ${field}.${key} must be a boolean`, { code: "INVALID_PROFILE" });
    result[capability] = entry;
  }
  return result;
}

function duckDbCatalogName(databasePath: string, alias?: string): string {
  if (alias) return alias;
  let source = databasePath.split("?", 1)[0]!;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(source);
  if (scheme && !/^[A-Za-z]:[\\/]/.test(source)) {
    source = scheme[2]!;
    if (source.startsWith("//")) {
      try {
        source = new URL(databasePath).pathname;
      } catch {
        source = source.slice(2);
      }
    }
  }
  const base = /^[A-Za-z]:[\\/]/.test(source) ? path.win32.basename(source) : path.basename(source);
  return path.parse(base).name || "memory";
}

function duckDbDefaultCapabilities(isDuckLake: boolean, isMotherDuck: boolean): DuckDbCatalogCapabilities {
  return {
    supportsRename: !isDuckLake,
    supportsDropCascade: !isDuckLake,
    supportsTransactions: !isMotherDuck,
    supportsForeignKeys: !isDuckLake,
    rebuildIndexesOnAlter: false,
    nativePartitionedBy: false,
    usesRemoteTempSchema: isMotherDuck,
  };
}

function duckDbResolvedCapabilities(isDuckLake: boolean, isMotherDuck: boolean, overrides: Partial<DuckDbCatalogCapabilities>): DuckDbCatalogCapabilities {
  return { ...duckDbDefaultCapabilities(isDuckLake, isMotherDuck), ...overrides };
}

function duckDbProfileMapping(value: unknown, field: string): DuckDbProfileMapping {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new DbtError(`DuckDB profile ${field} must be a mapping`, { code: "INVALID_PROFILE" });
  }
  return value as DuckDbProfileMapping;
}

function duckDbProfileString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DbtError(`DuckDB profile ${field} must be a non-empty string`, { code: "INVALID_PROFILE" });
  }
  return value;
}

function duckDbProfileSqlValue(value: unknown, field: string): string {
  if (typeof value === "string") return quoteLiteral(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" || (typeof entry === "number" && Number.isFinite(entry)) || typeof entry === "boolean")
  ) {
    return `[${value.map((entry) => duckDbProfileSqlValue(entry, field)).join(", ")}]`;
  }
  throw new DbtError(`DuckDB profile ${field} must contain strings, numbers, booleans, or lists of those values`, { code: "INVALID_PROFILE" });
}

function duckDbProfileOptions(value: unknown, field: string): Record<string, string> {
  const mapping = duckDbProfileMapping(value, field);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(mapping)) {
    if (!key.trim()) throw new DbtError(`DuckDB profile ${field} contains an empty option name`, { code: "INVALID_PROFILE" });
    if (typeof entry === "string") result[key] = entry;
    else if (typeof entry === "boolean" || (typeof entry === "number" && Number.isFinite(entry))) result[key] = String(entry);
    else if (Array.isArray(entry)) result[key] = duckDbProfileSqlValue(entry, `${field}.${key}`);
    else throw new DbtError(`DuckDB profile ${field}.${key} must be a string, number, boolean, or list`, { code: "INVALID_PROFILE" });
  }
  return result;
}

function duckDbRetryConfig(value: unknown): DuckDbRetryConfig {
  const config = duckDbProfileMapping(value, "retries");
  const connectAttempts = config.connect_attempts ?? 1;
  if (typeof connectAttempts !== "number" || !Number.isSafeInteger(connectAttempts) || connectAttempts < 1) {
    throw new DbtError("DuckDB profile retries.connect_attempts must be a positive integer", { code: "INVALID_PROFILE" });
  }
  const queryAttempts = config.query_attempts ?? 0;
  if (typeof queryAttempts !== "number" || !Number.isSafeInteger(queryAttempts) || queryAttempts < 0) {
    throw new DbtError("DuckDB profile retries.query_attempts must be a non-negative integer", { code: "INVALID_PROFILE" });
  }
  const retryableExceptions = config.retryable_exceptions ?? ["IOException"];
  if (!Array.isArray(retryableExceptions) || retryableExceptions.some((name) => typeof name !== "string" || name.trim().length === 0)) {
    throw new DbtError("DuckDB profile retries.retryable_exceptions must be a list of exception names", { code: "INVALID_PROFILE" });
  }
  return {
    connectAttempts,
    queryAttempts,
    retryableExceptions: retryableExceptions.map((name) => (name as string).trim()),
  };
}

function duckDbRetryableError(error: unknown, exceptionTypes: string[]): boolean {
  const errorName = error instanceof Error ? error.name.toLowerCase() : "";
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return exceptionTypes.some((exception) => {
    const normalized = exception.toLowerCase();
    if (errorName === normalized || message.includes(normalized)) return true;
    const stem = exception
      .replace(/Exception$/, "")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase();
    const duckDbPrefix = normalized === "ioexception" ? "io error" : `${stem} error`;
    return message.includes(duckDbPrefix);
  });
}

function duckDbExtensions(value: unknown): DuckDbExtensionConfig[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new DbtError("DuckDB profile extensions must be a list", { code: "INVALID_PROFILE" });
  return value.map((entry, index) => {
    if (typeof entry === "string") return { name: duckDbProfileString(entry, `extensions[${index}]`) };
    const config = duckDbProfileMapping(entry, `extensions[${index}]`);
    const name = duckDbProfileString(config.name, `extensions[${index}].name`);
    const repo = config.repo === undefined || config.repo === null ? undefined : duckDbProfileString(config.repo, `extensions[${index}].repo`);
    return { name, ...(repo ? { repo } : {}) };
  });
}

function duckDbExtensionRepositories(value: unknown): DuckDbExtensionRepositoryConfig[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new DbtError("DuckDB profile extension_repositories must be a list", { code: "INVALID_PROFILE" });
  const repositories = value.map((entry, index): DuckDbExtensionRepositoryConfig => {
    if (typeof entry === "string") return { name: duckDbProfileString(entry, `extension_repositories[${index}]`) };
    const config = duckDbProfileMapping(entry, `extension_repositories[${index}]`);
    const name = duckDbProfileString(config.name, `extension_repositories[${index}].name`);
    const prefix =
      config.prefix === undefined || config.prefix === null ? undefined : duckDbProfileString(config.prefix, `extension_repositories[${index}].prefix`);
    const publicKeyValue = config.public_key ?? config.publicKey;
    const publicKey =
      publicKeyValue === undefined || publicKeyValue === null ? undefined : duckDbProfileString(publicKeyValue, `extension_repositories[${index}].public_key`);
    if (publicKey && !prefix) {
      throw new DbtError(`DuckDB profile extension_repositories[${index}].public_key requires prefix`, { code: "INVALID_PROFILE" });
    }
    return { name, ...(prefix ? { prefix } : {}), ...(publicKey ? { publicKey } : {}) };
  });
  const seen = new Map<string, DuckDbExtensionRepositoryConfig>();
  for (const repository of repositories) {
    const key = repository.name.toLowerCase();
    const existing = seen.get(key);
    if (existing && (existing.prefix !== repository.prefix || existing.publicKey !== repository.publicKey)) {
      throw new DbtError(`DuckDB profile configures extension repository ${JSON.stringify(repository.name)} more than once with different settings`, {
        code: "INVALID_PROFILE",
      });
    }
    seen.set(key, repository);
  }
  return [...seen.values()];
}

function duckDbAttachments(value: unknown): DuckDbAttachmentConfig[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new DbtError("DuckDB profile attach must be a list", { code: "INVALID_PROFILE" });
  return value.map((entry, index) => {
    const field = `attach[${index}]`;
    const config = duckDbProfileMapping(entry, field);
    const originalPath = duckDbProfileString(config.path, `${field}.path`);
    let databasePath = originalPath;
    const alias = config.alias === undefined || config.alias === null ? undefined : duckDbProfileString(config.alias, `${field}.alias`);
    const directType = config.type === undefined || config.type === null ? undefined : duckDbProfileString(config.type, `${field}.type`);
    const secret = config.secret === undefined || config.secret === null ? undefined : duckDbProfileString(config.secret, `${field}.secret`);
    if (config.is_ducklake !== undefined && typeof config.is_ducklake !== "boolean") {
      throw new DbtError(`DuckDB profile ${field}.is_ducklake must be a boolean`, { code: "INVALID_PROFILE" });
    }
    if (config.read_only !== undefined && typeof config.read_only !== "boolean") {
      throw new DbtError(`DuckDB profile ${field}.read_only must be a boolean`, { code: "INVALID_PROFILE" });
    }
    const additionalOptions = duckDbProfileMapping(config.options, `${field}.options`);
    const normalizedOptionNames = new Set(Object.keys(additionalOptions).map((key) => key.toLowerCase()));
    const conflicts = [
      ...(directType && normalizedOptionNames.has("type") ? ["type"] : []),
      ...(secret && normalizedOptionNames.has("secret") ? ["secret"] : []),
      ...(config.read_only === true && normalizedOptionNames.has("read_only") ? ["read_only"] : []),
    ];
    if (conflicts.length > 0) {
      throw new DbtError(`DuckDB profile ${field} specifies ${conflicts.join(", ")} both directly and in options`, { code: "INVALID_PROFILE" });
    }
    const optionType = Object.entries(additionalOptions).find(([key]) => key.toLowerCase() === "type")?.[1];
    if (optionType !== undefined && typeof optionType !== "string") {
      throw new DbtError(`DuckDB profile ${field}.options.type must be a string`, { code: "INVALID_PROFILE" });
    }
    const type = directType ?? (optionType === undefined ? "duckdb" : duckDbProfileString(optionType, `${field}.options.type`));
    if (/^(?:md|motherduck):/i.test(databasePath)) databasePath = databasePath.split("?", 1)[0]!;
    const options: string[] = [];
    if (directType) options.push(`TYPE ${quoteLiteral(directType)}`);
    if (secret) options.push(`SECRET ${quoteLiteral(secret)}`);
    if (config.read_only === true) options.push("READ_ONLY");
    for (const [key, optionValue] of Object.entries(additionalOptions)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new DbtError(`DuckDB profile ${field}.options contains invalid option name ${JSON.stringify(key)}`, { code: "INVALID_PROFILE" });
      }
      if (key.toLowerCase() === "type" && directType !== undefined) continue;
      options.push(`${key.toUpperCase()} ${duckDbProfileSqlValue(optionValue, `${field}.options.${key}`)}`);
    }
    const aliasSql = alias ? ` AS ${quoteIdentifier(alias)}` : "";
    const optionsSql = options.length > 0 ? ` (${options.join(", ")})` : "";
    const isMotherDuck = /^(?:md|motherduck):/i.test(originalPath);
    const isDuckLake = config.is_ducklake === true || type.toLowerCase() === "ducklake" || /^ducklake:/i.test(originalPath);
    return {
      sql: `ATTACH IF NOT EXISTS ${quoteLiteral(databasePath)}${aliasSql}${optionsSql}`,
      databaseName: duckDbCatalogName(originalPath, alias),
      type,
      ...(alias === undefined ? {} : { alias }),
      ...(isMotherDuck ? { motherDuckDatabaseName: duckDbCatalogName(originalPath) } : {}),
      isDuckLake,
      isIceberg: type.toLowerCase() === "iceberg",
      isMotherDuck,
      capabilities: duckDbCapabilityOverrides(config.capabilities, `${field}.capabilities`),
    };
  });
}

interface DuckDbProjectCatalogAttachment {
  sql: string;
  databaseName: string;
  filePath: string;
  isDuckLake: boolean;
  isIceberg: boolean;
  extensions: string[];
}

function duckDbCatalogConfigString(config: Record<string, unknown>, key: string, catalog: DbtCatalogDefinition): string | undefined {
  const value = config[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} duckdb.${key} must be a non-empty string`, {
      code: "INVALID_CATALOG_CONFIG",
      filePath: catalog.originalFilePath,
    });
  }
  return value.trim();
}

function duckDbCatalogConfigBoolean(config: Record<string, unknown>, key: string, catalog: DbtCatalogDefinition): boolean | undefined {
  const value = config[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} duckdb.${key} must be a boolean`, {
      code: "INVALID_CATALOG_CONFIG",
      filePath: catalog.originalFilePath,
    });
  }
  return value;
}

function duckDbProjectCatalogAttachments(catalogs: readonly DbtCatalogDefinition[]): DuckDbProjectCatalogAttachment[] {
  const attachments: DuckDbProjectCatalogAttachment[] = [];
  const aliases = new Set<string>();
  for (const catalog of catalogs) {
    const rawConfig = catalog.config.duckdb ?? catalog.config.default;
    if (rawConfig === undefined) continue;
    if (typeof rawConfig !== "object" || rawConfig === null || Array.isArray(rawConfig)) {
      throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} config.duckdb must be a mapping`, {
        code: "INVALID_CATALOG_CONFIG",
        filePath: catalog.originalFilePath,
      });
    }
    const config = rawConfig as Record<string, unknown>;
    const type = catalog.type.toLowerCase();
    if (type === "local_filesystem") continue;
    const duckLake = type === "ducklake";
    if (!duckLake && !["horizon", "unity", "iceberg_rest", "glue", "s3_tables"].includes(type)) {
      throw new DbtError(`DuckDB does not support catalog type ${JSON.stringify(catalog.type)}`, {
        code: "UNSUPPORTED_CATALOG_TYPE",
        filePath: catalog.originalFilePath,
      });
    }
    const allowedKeys = duckLake
      ? new Set([
          "metadata_path",
          "data_path",
          "attach_as",
          "metadata_schema",
          "metadata_catalog",
          "data_inlining_row_limit",
          "create_if_not_exists",
          "read_only",
          "encrypted",
          "automatic_migration",
          "override_data_path",
        ])
      : new Set([
          "endpoint",
          "endpoint_type",
          "warehouse",
          "secret",
          "attach_as",
          "default_region",
          "default_schema",
          "max_table_staleness",
          "authorization_type",
          "access_delegation_mode",
          "read_only",
          "support_nested_namespaces",
          "stage_create_tables",
          "disable_multi_table_commit",
          "skip_create_table_metadata_updates",
          "remove_files_on_delete",
          "purge_requested",
          "encode_entire_prefix",
        ]);
    const unknownKey = Object.keys(config).find((key) => !allowedKeys.has(key));
    if (unknownKey !== undefined) {
      throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} has unsupported DuckDB config key ${JSON.stringify(unknownKey)}`, {
        code: "INVALID_CATALOG_CONFIG",
        filePath: catalog.originalFilePath,
      });
    }
    const attachAs = duckDbCatalogConfigString(config, "attach_as", catalog) ?? catalog.name;
    const normalizedAlias = attachAs.toLowerCase();
    if (aliases.has(normalizedAlias))
      throw new DbtError(`DuckDB catalog alias ${JSON.stringify(attachAs)} is configured more than once`, {
        code: "INVALID_CATALOG_CONFIG",
        filePath: catalog.originalFilePath,
      });
    aliases.add(normalizedAlias);

    const options: string[] = [];
    let source: string;
    if (duckLake) {
      const metadataPath = duckDbCatalogConfigString(config, "metadata_path", catalog);
      if (!metadataPath)
        throw new DbtError(`DuckLake catalog ${JSON.stringify(catalog.name)} requires duckdb.metadata_path`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      if (catalog.tableFormat !== "default")
        throw new DbtError(`DuckLake catalog ${JSON.stringify(catalog.name)} must use table_format: default`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      source = metadataPath.startsWith("ducklake:") ? metadataPath : `ducklake:${metadataPath}`;
      const stringFields: Array<[string, string]> = [
        ["data_path", "DATA_PATH"],
        ["metadata_schema", "METADATA_SCHEMA"],
        ["metadata_catalog", "METADATA_CATALOG"],
      ];
      for (const [key, sqlKey] of stringFields) {
        const value = duckDbCatalogConfigString(config, key, catalog);
        if (value !== undefined) options.push(`${sqlKey} ${quoteLiteral(value)}`);
      }
      const rowLimit = config.data_inlining_row_limit;
      if (rowLimit !== undefined && rowLimit !== null) {
        if (typeof rowLimit !== "number" || !Number.isSafeInteger(rowLimit) || rowLimit < 0) {
          throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} duckdb.data_inlining_row_limit must be a non-negative integer`, {
            code: "INVALID_CATALOG_CONFIG",
            filePath: catalog.originalFilePath,
          });
        }
        options.push(`DATA_INLINING_ROW_LIMIT ${rowLimit}`);
      }
      for (const key of ["create_if_not_exists", "read_only", "encrypted", "automatic_migration", "override_data_path"] as const) {
        const value = duckDbCatalogConfigBoolean(config, key, catalog);
        if (value === undefined || (key === "read_only" && !value)) continue;
        options.push(key === "read_only" ? "READ_ONLY" : `${key.toUpperCase()} ${value ? "TRUE" : "FALSE"}`);
      }
    } else {
      if (catalog.tableFormat !== "iceberg")
        throw new DbtError(`DuckDB Iceberg catalog ${JSON.stringify(catalog.name)} must use table_format: iceberg`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      const endpoint = duckDbCatalogConfigString(config, "endpoint", catalog);
      const configuredEndpointType = duckDbCatalogConfigString(config, "endpoint_type", catalog);
      if (endpoint && configuredEndpointType)
        throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} cannot set both endpoint and endpoint_type`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      const endpointType = configuredEndpointType ?? (!endpoint ? (type === "glue" ? "GLUE" : type === "s3_tables" ? "S3_TABLES" : undefined) : undefined);
      if (endpointType !== undefined && !["GLUE", "S3_TABLES"].includes(endpointType.toUpperCase())) {
        throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} endpoint_type must be GLUE or S3_TABLES`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      }
      if (type === "glue" && endpointType !== undefined && endpointType.toUpperCase() !== "GLUE") {
        throw new DbtError(`Glue catalog ${JSON.stringify(catalog.name)} requires endpoint_type: GLUE`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      }
      if (type === "s3_tables" && endpointType !== undefined && endpointType.toUpperCase() !== "S3_TABLES") {
        throw new DbtError(`S3 Tables catalog ${JSON.stringify(catalog.name)} requires endpoint_type: S3_TABLES`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      }
      if (!endpoint && !endpointType)
        throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} requires duckdb.endpoint or duckdb.endpoint_type`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      if (endpointType && !["iceberg_rest", "glue", "s3_tables"].includes(type)) {
        throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} endpoint_type is supported for Iceberg REST, Glue, and S3 Tables catalogs`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      }
      const warehouse = duckDbCatalogConfigString(config, "warehouse", catalog);
      if (type === "horizon" && !warehouse)
        throw new DbtError(`Horizon catalog ${JSON.stringify(catalog.name)} requires duckdb.warehouse`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      if ((endpointType?.toUpperCase() === "S3_TABLES" || type === "s3_tables") && !warehouse)
        throw new DbtError(`S3 Tables catalog ${JSON.stringify(catalog.name)} requires duckdb.warehouse`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      const isS3Tables = endpointType?.toUpperCase() === "S3_TABLES" || type === "s3_tables";
      source = warehouse ?? (type === "glue" || endpointType?.toUpperCase() === "GLUE" ? ":" : catalog.name);
      options.push("TYPE iceberg");
      if (endpoint) options.push(`URI ${quoteLiteral(endpoint)}`);
      if (endpointType) options.push(`ENDPOINT_TYPE ${quoteLiteral(endpointType.toUpperCase())}`);
      const stringFields: Array<[string, string]> = [
        ["secret", "SECRET"],
        ["default_region", "DEFAULT_REGION"],
        ["default_schema", "DEFAULT_SCHEMA"],
        ["max_table_staleness", "MAX_TABLE_STALENESS"],
        ["access_delegation_mode", "ACCESS_DELEGATION_MODE"],
      ];
      for (const [key, sqlKey] of stringFields) {
        const value = duckDbCatalogConfigString(config, key, catalog);
        if (value === undefined) continue;
        if (key === "secret") options.push(`${sqlKey} ${quoteIdentifier(value)}`);
        else {
          if (key === "access_delegation_mode" && !["VENDED_CREDENTIALS", "NONE"].includes(value.toUpperCase())) {
            throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} access_delegation_mode must be VENDED_CREDENTIALS or NONE`, {
              code: "INVALID_CATALOG_CONFIG",
              filePath: catalog.originalFilePath,
            });
          }
          options.push(`${sqlKey} ${quoteLiteral(key === "access_delegation_mode" ? value.toUpperCase() : value)}`);
        }
      }
      const authorizationType = duckDbCatalogConfigString(config, "authorization_type", catalog);
      if (authorizationType !== undefined) {
        const normalizedAuthorizationType = authorizationType.toUpperCase();
        if (!["OAUTH2", "SIGV4", "NONE"].includes(normalizedAuthorizationType)) {
          throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} authorization_type must be OAUTH2, SIGV4, or NONE`, {
            code: "INVALID_CATALOG_CONFIG",
            filePath: catalog.originalFilePath,
          });
        }
        if (endpointType)
          throw new DbtError(`Catalog ${JSON.stringify(catalog.name)} cannot combine endpoint_type and authorization_type`, {
            code: "INVALID_CATALOG_CONFIG",
            filePath: catalog.originalFilePath,
          });
        if (isS3Tables && endpoint && normalizedAuthorizationType !== "SIGV4") {
          throw new DbtError(`S3 Tables catalog ${JSON.stringify(catalog.name)} requires authorization_type: SIGV4`, {
            code: "INVALID_CATALOG_CONFIG",
            filePath: catalog.originalFilePath,
          });
        }
        options.push(`AUTHORIZATION_TYPE ${quoteLiteral(normalizedAuthorizationType)}`);
      } else if (isS3Tables && endpointType === undefined) {
        options.push(`AUTHORIZATION_TYPE 'SIGV4'`);
      }
      const booleanFields = [
        ["read_only", "READ_ONLY", true],
        ["support_nested_namespaces", "SUPPORT_NESTED_NAMESPACES", false],
        ["stage_create_tables", "STAGE_CREATE_TABLES", false],
        ["disable_multi_table_commit", "DISABLE_MULTI_TABLE_COMMIT", false],
        ["skip_create_table_metadata_updates", "SKIP_CREATE_TABLE_METADATA_UPDATES", false],
        ["remove_files_on_delete", "REMOVE_FILES_ON_DELETE", false],
        ["purge_requested", "PURGE_REQUESTED", false],
        ["encode_entire_prefix", "ENCODE_ENTIRE_PREFIX", false],
      ] as const;
      for (const [key, sqlKey, standalone] of booleanFields) {
        let value = duckDbCatalogConfigBoolean(config, key, catalog);
        if (value === undefined && isS3Tables && ["stage_create_tables", "disable_multi_table_commit", "purge_requested"].includes(key)) {
          value = key !== "stage_create_tables";
        }
        if (value === undefined && type === "unity" && key === "disable_multi_table_commit") value = true;
        if (value === undefined) continue;
        if (standalone) {
          if (value) options.push(sqlKey);
        } else options.push(`${sqlKey} ${value ? "TRUE" : "FALSE"}`);
      }
    }
    const aliasSql = ` AS ${quoteIdentifier(attachAs)}`;
    const optionsSql = options.length > 0 ? ` (${options.join(", ")})` : "";
    const requiredExtensions = duckLake
      ? ["ducklake", ...(typeof config.data_path === "string" && /^(?:s3|s3a|gs|gcs|http|https):/i.test(config.data_path) ? ["httpfs", "aws"] : [])]
      : [
          "iceberg",
          "httpfs",
          ...(["glue", "s3_tables"].includes(type) ||
          typeof config.endpoint_type === "string" ||
          String(config.authorization_type ?? "").toUpperCase() === "SIGV4"
            ? ["aws"]
            : []),
        ];
    attachments.push({
      sql: `ATTACH IF NOT EXISTS ${quoteLiteral(source)}${aliasSql}${optionsSql}`,
      databaseName: attachAs,
      filePath: catalog.originalFilePath,
      isDuckLake: duckLake,
      isIceberg: !duckLake,
      extensions: requiredExtensions,
    });
  }
  return attachments;
}

function duckDbSecrets(value: unknown, credentialProvider: unknown): string[] {
  if (value !== undefined && value !== null && !Array.isArray(value)) {
    throw new DbtError("DuckDB profile secrets must be a list", { code: "INVALID_PROFILE" });
  }
  const configs = Array.isArray(value) ? [...value] : [];
  if (credentialProvider !== undefined && credentialProvider !== null && credentialProvider !== "") {
    if (credentialProvider !== "aws") {
      throw new DbtError("DuckDB profile use_credential_provider only supports aws", { code: "INVALID_PROFILE" });
    }
    configs.push({ type: "s3", provider: "credential_chain" });
  }
  return configs.map((entry, index) => {
    const field = `secrets[${index}]`;
    const config = duckDbProfileMapping(entry, field);
    const kwargs = duckDbProfileMapping(config.secret_kwargs, `${field}.secret_kwargs`);
    const secret = { ...config, ...kwargs };
    const type = duckDbProfileString(secret.type, `${field}.type`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(type)) {
      throw new DbtError(`DuckDB profile ${field}.type must be a SQL keyword value`, { code: "INVALID_PROFILE" });
    }
    const nameValue = secret.name;
    const name = nameValue === undefined || nameValue === null ? `_dbt_secret_${index + 1}` : duckDbProfileString(nameValue, `${field}.name`);
    if (secret.persistent !== undefined && secret.persistent !== null && typeof secret.persistent !== "boolean") {
      throw new DbtError(`DuckDB profile ${field}.persistent must be a boolean`, { code: "INVALID_PROFILE" });
    }
    const rawScope = secret.scope;
    const scopes =
      rawScope === undefined || rawScope === null
        ? []
        : typeof rawScope === "string"
          ? [rawScope]
          : Array.isArray(rawScope) && rawScope.every((scope) => typeof scope === "string")
            ? (rawScope as string[])
            : (() => {
                throw new DbtError(`DuckDB profile ${field}.scope must be a string or list of strings`, { code: "INVALID_PROFILE" });
              })();
    const params: string[] = [`TYPE ${type}`];
    for (const [key, optionValue] of Object.entries(secret)) {
      if (["name", "persistent", "scope", "secret_kwargs", "type"].includes(key) || optionValue === undefined || optionValue === null) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new DbtError(`DuckDB profile ${field} contains invalid option name ${JSON.stringify(key)}`, { code: "INVALID_PROFILE" });
      }
      const normalizedKey = key.toLowerCase();
      if (normalizedKey === "type" || normalizedKey === "provider") {
        const rawValue = duckDbProfileString(optionValue, `${field}.${key}`);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawValue)) {
          throw new DbtError(`DuckDB profile ${field}.${key} must be a SQL keyword value`, { code: "INVALID_PROFILE" });
        }
        params.push(`${key.toUpperCase()} ${rawValue}`);
      } else if (typeof optionValue === "object" && !Array.isArray(optionValue)) {
        const entries = Object.entries(optionValue as DuckDbProfileMapping);
        const items = entries.map(([mapKey, mapValue]) => `${quoteLiteral(mapKey)}: ${quoteLiteral(String(mapValue))}`);
        params.push(`${key.toUpperCase()} MAP {${items.join(", ")}}`);
      } else if (Array.isArray(optionValue)) {
        const items = optionValue.map((item) => {
          if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") {
            throw new DbtError(`DuckDB profile ${field}.${key} must contain scalar values`, { code: "INVALID_PROFILE" });
          }
          return typeof item === "string" ? quoteLiteral(item) : String(item);
        });
        params.push(`${key.toUpperCase()} ARRAY [${items.join(", ")}]`);
      } else {
        params.push(`${key.toUpperCase()} ${duckDbProfileSqlValue(optionValue, `${field}.${key}`)}`);
      }
    }
    for (const scope of scopes) params.push(`SCOPE ${quoteLiteral(scope)}`);
    if (params.length === 0) throw new DbtError(`DuckDB profile ${field} must define secret options`, { code: "INVALID_PROFILE" });
    const persistent = secret.persistent === true ? " PERSISTENT" : "";
    return `CREATE OR REPLACE${persistent} SECRET ${quoteIdentifier(name)} (\n  ${params.join(",\n  ")}\n)`;
  });
}

function duckDbFileSystemConfigs(value: unknown): { secrets: DuckDbProfileMapping[]; requiresHttpfs: boolean } {
  if (value === undefined || value === null) return { secrets: [], requiresHttpfs: false };
  if (!Array.isArray(value)) throw new DbtError("DuckDB profile filesystems must be a list", { code: "INVALID_PROFILE" });

  const secretConfigs: DuckDbProfileMapping[] = [];
  const scopeKeys = new Set<string>();
  const secretNames = new Set<string>();
  let hasUnscopedS3Secret = false;
  for (const [index, entry] of value.entries()) {
    const field = `filesystems[${index}]`;
    const config = duckDbProfileMapping(entry, field);
    const allowedFields = new Set([
      "fs",
      "name",
      "anon",
      "key",
      "access_key_id",
      "secret",
      "secret_access_key",
      "token",
      "session_token",
      "provider",
      "scope",
      "endpoint_url",
      "region",
      "region_name",
      "use_ssl",
      "verify",
      "url_style",
      "requester_pays",
      "client_kwargs",
      "config_kwargs",
    ]);
    const unknownFields = Object.keys(config).filter((key) => !allowedFields.has(key));
    if (unknownFields.length > 0) {
      throw new DbtError(
        `DuckDB profile ${field} contains unsupported S3 filesystem option${unknownFields.length === 1 ? "" : "s"} ${unknownFields.map((key) => JSON.stringify(key)).join(", ")}`,
        { code: "INVALID_PROFILE" },
      );
    }
    const filesystem = duckDbProfileString(config.fs, `${field}.fs`).toLowerCase();
    if (filesystem !== "s3") {
      throw new DbtError(`DuckDB profile ${field}.fs must be s3 for native DuckDB filesystem support`, { code: "UNSUPPORTED_FILESYSTEM" });
    }
    const clientOptions = duckDbProfileMapping(config.client_kwargs, `${field}.client_kwargs`);
    const unknownClientOptions = Object.keys(clientOptions).filter((key) => !["endpoint_url", "region_name", "use_ssl", "verify"].includes(key));
    if (unknownClientOptions.length > 0) {
      throw new DbtError(
        `DuckDB profile ${field}.client_kwargs contains unsupported S3 option${unknownClientOptions.length === 1 ? "" : "s"} ${unknownClientOptions.map((key) => JSON.stringify(key)).join(", ")}`,
        { code: "INVALID_PROFILE" },
      );
    }
    const configOptions = duckDbProfileMapping(config.config_kwargs, `${field}.config_kwargs`);
    const unknownConfigOptions = Object.keys(configOptions).filter((key) => !["s3", "signature_version"].includes(key));
    if (unknownConfigOptions.length > 0) {
      throw new DbtError(
        `DuckDB profile ${field}.config_kwargs contains unsupported S3 option${unknownConfigOptions.length === 1 ? "" : "s"} ${unknownConfigOptions.map((key) => JSON.stringify(key)).join(", ")}`,
        { code: "INVALID_PROFILE" },
      );
    }
    const s3ConfigOptions = duckDbProfileMapping(configOptions.s3, `${field}.config_kwargs.s3`);
    const unknownS3ConfigOptions = Object.keys(s3ConfigOptions).filter((key) => key !== "addressing_style");
    if (unknownS3ConfigOptions.length > 0) {
      throw new DbtError(
        `DuckDB profile ${field}.config_kwargs.s3 contains unsupported option${unknownS3ConfigOptions.length === 1 ? "" : "s"} ${unknownS3ConfigOptions.map((key) => JSON.stringify(key)).join(", ")}`,
        { code: "INVALID_PROFILE" },
      );
    }

    const signatureVersion = configOptions.signature_version;
    if (signatureVersion !== undefined && !["s3v4", "v4", "aws4-hmac-sha256"].includes(String(signatureVersion).toLowerCase())) {
      throw new DbtError(`DuckDB profile ${field}.config_kwargs.signature_version must use S3 v4 signing`, { code: "INVALID_PROFILE" });
    }
    const anon = config.anon ?? false;
    if (typeof anon !== "boolean") throw new DbtError(`DuckDB profile ${field}.anon must be a boolean`, { code: "INVALID_PROFILE" });
    const keyIdValue = config.key ?? config.access_key_id;
    const secretValue = config.secret ?? config.secret_access_key;
    const tokenValue = config.token ?? config.session_token;
    const keyId = keyIdValue === undefined || keyIdValue === null ? undefined : duckDbProfileString(keyIdValue, `${field}.key`);
    const secret = secretValue === undefined || secretValue === null ? undefined : duckDbProfileString(secretValue, `${field}.secret`);
    const sessionToken = tokenValue === undefined || tokenValue === null ? undefined : duckDbProfileString(tokenValue, `${field}.token`);
    if ((keyId === undefined) !== (secret === undefined)) {
      throw new DbtError(`DuckDB profile ${field} must provide both key and secret`, { code: "INVALID_PROFILE" });
    }
    if (anon && (keyId !== undefined || secret !== undefined || sessionToken !== undefined)) {
      throw new DbtError(`DuckDB profile ${field}.anon cannot be combined with credentials`, { code: "INVALID_PROFILE" });
    }

    const directEndpoint = config.endpoint_url;
    const clientEndpoint = clientOptions.endpoint_url;
    if (directEndpoint !== undefined && clientEndpoint !== undefined && directEndpoint !== clientEndpoint) {
      throw new DbtError(`DuckDB profile ${field} defines endpoint_url more than once with different values`, { code: "INVALID_PROFILE" });
    }
    const endpointValue = directEndpoint ?? clientEndpoint;
    let endpoint: string | undefined;
    let endpointUsesSsl: boolean | undefined;
    if (endpointValue !== undefined && endpointValue !== null) {
      const rawEndpoint = duckDbProfileString(endpointValue, `${field}.endpoint_url`);
      let parsed: URL;
      try {
        parsed = new URL(rawEndpoint);
      } catch (error) {
        throw new DbtError(`DuckDB profile ${field}.endpoint_url must be an http or https URL`, { code: "INVALID_PROFILE", cause: error });
      }
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
        throw new DbtError(`DuckDB profile ${field}.endpoint_url must contain an http or https host without credentials or a path`, {
          code: "INVALID_PROFILE",
        });
      }
      endpoint = `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
      endpointUsesSsl = parsed.protocol === "https:";
    }

    const regionValue = config.region ?? config.region_name ?? clientOptions.region_name;
    const region = regionValue === undefined || regionValue === null ? undefined : duckDbProfileString(regionValue, `${field}.region`);
    const explicitUseSsl = config.use_ssl ?? clientOptions.use_ssl;
    const explicitVerifySsl = config.verify ?? clientOptions.verify;
    const urlStyleValue = config.url_style ?? s3ConfigOptions.addressing_style;
    const urlStyle = urlStyleValue === undefined || urlStyleValue === null ? (endpoint ? "path" : "vhost") : String(urlStyleValue).toLowerCase();
    if (!["path", "virtual", "vhost"].includes(urlStyle)) {
      throw new DbtError(`DuckDB profile ${field}.url_style must be path or virtual`, { code: "INVALID_PROFILE" });
    }
    const scope = config.scope;
    const scopeList =
      scope === undefined || scope === null
        ? []
        : typeof scope === "string"
          ? [scope]
          : Array.isArray(scope) && scope.every((item) => typeof item === "string")
            ? (scope as string[])
            : (() => {
                throw new DbtError(`DuckDB profile ${field}.scope must be a string or list of strings`, { code: "INVALID_PROFILE" });
              })();
    for (const scopedPath of scopeList) {
      if (!scopedPath.trim()) throw new DbtError(`DuckDB profile ${field}.scope entries must be non-empty strings`, { code: "INVALID_PROFILE" });
      const key = scopedPath.toLowerCase();
      if (scopeKeys.has(key)) throw new DbtError(`DuckDB profile ${field}.scope duplicates another filesystem scope`, { code: "INVALID_PROFILE" });
      scopeKeys.add(key);
    }
    if (anon) {
      if (
        endpoint ||
        region ||
        scopeList.length > 0 ||
        explicitUseSsl !== undefined ||
        explicitVerifySsl !== undefined ||
        urlStyle !== "vhost" ||
        config.requester_pays !== undefined
      ) {
        throw new DbtError(`DuckDB profile ${field} uses anonymous S3 access without a custom endpoint, region, scope, or TLS override`, {
          code: "UNSUPPORTED_FILESYSTEM",
        });
      }
      continue;
    }
    if (scopeList.length === 0) {
      if (hasUnscopedS3Secret)
        throw new DbtError("DuckDB profile filesystems requires scope values for multiple S3 configurations", { code: "INVALID_PROFILE" });
      hasUnscopedS3Secret = true;
    }
    if (explicitUseSsl !== undefined && typeof explicitUseSsl !== "boolean") {
      throw new DbtError(`DuckDB profile ${field}.use_ssl must be a boolean`, { code: "INVALID_PROFILE" });
    }
    if (explicitVerifySsl !== undefined && typeof explicitVerifySsl !== "boolean") {
      throw new DbtError(`DuckDB profile ${field}.verify must be a boolean`, { code: "INVALID_PROFILE" });
    }
    const providerValue = config.provider ?? (keyId === undefined ? "credential_chain" : "config");
    const provider = duckDbProfileString(providerValue, `${field}.provider`).toLowerCase();
    if (provider !== "credential_chain" && provider !== "config") {
      throw new DbtError(`DuckDB profile ${field}.provider must be config or credential_chain`, { code: "INVALID_PROFILE" });
    }
    if (provider === "config" && keyId === undefined) {
      throw new DbtError(`DuckDB profile ${field} requires key and secret with provider: config`, { code: "INVALID_PROFILE" });
    }
    if (provider === "credential_chain" && (keyId !== undefined || secret !== undefined || sessionToken !== undefined)) {
      throw new DbtError(`DuckDB profile ${field} cannot provide static credentials with provider: credential_chain`, { code: "INVALID_PROFILE" });
    }
    if (config.requester_pays !== undefined && typeof config.requester_pays !== "boolean") {
      throw new DbtError(`DuckDB profile ${field}.requester_pays must be a boolean`, { code: "INVALID_PROFILE" });
    }
    const name = config.name === undefined || config.name === null ? `_dbt_filesystem_${index + 1}` : duckDbProfileString(config.name, `${field}.name`);
    if (secretNames.has(name.toLowerCase()))
      throw new DbtError(`DuckDB profile ${field}.name duplicates another filesystem secret`, { code: "INVALID_PROFILE" });
    secretNames.add(name.toLowerCase());
    secretConfigs.push({
      type: "s3",
      name,
      provider,
      ...(keyId === undefined ? {} : { key_id: keyId }),
      ...(secret === undefined ? {} : { secret }),
      ...(sessionToken === undefined ? {} : { session_token: sessionToken }),
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(region === undefined ? {} : { region }),
      ...((explicitUseSsl as boolean | undefined) === undefined && endpointUsesSsl === undefined ? {} : { use_ssl: explicitUseSsl ?? endpointUsesSsl }),
      ...(explicitVerifySsl === undefined ? {} : { verify_ssl: explicitVerifySsl }),
      url_style: urlStyle === "virtual" ? "vhost" : urlStyle,
      ...(config.requester_pays === undefined ? {} : { requester_pays: config.requester_pays }),
      ...(scopeList.length === 0 ? {} : { scope: scopeList }),
    });
  }

  return { secrets: secretConfigs, requiresHttpfs: value.length > 0 };
}

function cleanSql(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "");
}

function withSqlHeader(sqlHeader: string | undefined, sql: string): string {
  const header = sqlHeader?.trim();
  return header ? `${header}\n${sql}` : sql;
}

function tableFunctionParameters(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value) || value.some((parameter) => typeof parameter !== "string" || parameter.trim().length === 0)) {
    throw new DbtError("DuckDB table_function parameters must be a comma-separated string or a list of non-empty strings", { code: "INVALID_MODEL_CONFIG" });
  }
  return value.map((parameter) => (parameter as string).trim()).join(", ");
}

interface DuckDbIndexConfig {
  columns: string[];
  unique: boolean;
}

function duckDbIndexConfigs(value: unknown, modelName: string): DuckDbIndexConfig[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new DbtError(`DuckDB model ${modelName} indexes must be a list`, { code: "INVALID_INDEX_CONFIG" });
  }
  return value.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new DbtError(`DuckDB model ${modelName} index ${index + 1} must be a mapping`, { code: "INVALID_INDEX_CONFIG" });
    }
    const config = entry as Record<string, unknown>;
    if (
      !Array.isArray(config.columns) ||
      config.columns.length === 0 ||
      config.columns.some((column) => typeof column !== "string" || column.trim().length === 0)
    ) {
      throw new DbtError(`DuckDB model ${modelName} index ${index + 1} requires a non-empty columns list`, { code: "INVALID_INDEX_CONFIG" });
    }
    if (config.unique !== undefined && typeof config.unique !== "boolean") {
      throw new DbtError(`DuckDB model ${modelName} index ${index + 1} unique must be a boolean`, { code: "INVALID_INDEX_CONFIG" });
    }
    return {
      columns: (config.columns as string[]).map((column) => column.trim()),
      unique: config.unique === true,
    };
  });
}

function duckDbModelExpressions(value: unknown, field: string): string[] {
  const entries = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  if (entries.length === 0 || entries.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
    throw new DbtError(`DuckDB model ${field} must be a non-empty string or list of expressions`, { code: "INVALID_MODEL_CONFIG" });
  }
  return entries.map((entry) => (entry as string).trim());
}

export class DuckDbAdapter implements DbtAdapter {
  readonly tracksAdapterQueriesAtConnection = true;
  readonly type = "duckdb";
  readonly maxConcurrentNodes = 1;
  readonly supportsIncrementalContracts = true;
  readonly supportsModelConstraints = true;
  private instance: DuckDBInstance | undefined;
  private connection: DuckDBConnection | undefined;
  private externalRoot: string | undefined;
  private queryCommentRuntime: DbtQueryCommentRuntime | undefined;
  private readonly queryCommentConnections = new WeakSet<object>();
  private pythonModelAbortController: AbortController | undefined;
  private executionInterrupted = false;
  private transactionsAutoBegin = true;
  private pythonInterpreter = "python3";
  private flightsConfig: DuckDbFlightsConfig = duckDbFlightsConfig(undefined);
  private readonly motherDuckDatabases = new Set<string>();
  private motherDuckConnection = false;
  private motherDuckFlightRunner: MotherDuckFlightRunner | undefined;
  private flightSettingsSql: string[] = [];
  private retries: DuckDbRetryConfig = { connectAttempts: 1, queryAttempts: 0, retryableExceptions: ["IOException"] };
  private defaultDatabaseName = "memory";
  private projectQuotingPolicy: Readonly<Record<string, boolean | null>> = {};
  private currentTargetCapabilities = duckDbDefaultCapabilities(false, false);
  private transactionActive = false;
  private contractConstraintRelation: RelationParts | undefined;
  private readonly catalogCapabilities = new Map<string, DuckDbCatalogCapabilities>();
  private readonly duckLakeCatalogs = new Set<string>();
  private readonly icebergCatalogs = new Set<string>();

  get autoBeginTransactions(): boolean {
    return this.transactionsAutoBegin && this.currentTargetCapabilities.supportsTransactions;
  }

  autoBeginTransactionsForRelation(relation: RelationParts): boolean {
    return this.transactionsAutoBegin && this.capabilitiesFor(relation).supportsTransactions;
  }

  getModelConstraintSupport(constraintType: string): DbtModelConstraintSupport {
    const relation = this.contractConstraintRelation;
    if (this.isDuckLakeRelation(relation)) return constraintType === "not_null" ? "enforced" : "unsupported";
    if (this.isIcebergRelation(relation)) return "unsupported";
    if (constraintType === "foreign_key" && !this.capabilitiesFor(relation).supportsForeignKeys) return "unsupported";
    return "enforced";
  }

  private capabilitiesFor(relation?: RelationParts): DuckDbCatalogCapabilities {
    const database = relation?.database ?? this.defaultDatabaseName;
    return this.catalogCapabilities.get(database.toLowerCase()) ?? this.currentTargetCapabilities;
  }

  private isDuckLakeRelation(relation?: RelationParts): boolean {
    const database = relation?.database ?? this.defaultDatabaseName;
    return this.duckLakeCatalogs.has(database.toLowerCase());
  }

  private isIcebergRelation(relation?: RelationParts): boolean {
    const database = relation?.database ?? this.defaultDatabaseName;
    return this.icebergCatalogs.has(database.toLowerCase());
  }

  private async withCatalogTransaction<T>(relation: RelationParts, action: () => Promise<T>): Promise<T> {
    if (!this.capabilitiesFor(relation).supportsTransactions || this.transactionActive) return action();
    const connection = this.requireConnection();
    await connection.run("BEGIN TRANSACTION");
    this.transactionActive = true;
    try {
      const result = await action();
      await connection.run("COMMIT");
      return result;
    } catch (error) {
      await connection.run("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      this.transactionActive = false;
    }
  }

  private async createStagingTable(
    relation: RelationParts,
    namePrefix: string,
    sql: string,
    sqlHeader?: string,
  ): Promise<{ relation: RelationParts; sqlName: string; drop: () => Promise<void> }> {
    const identifier = `${namePrefix}${randomUUID().replaceAll("-", "")}`;
    const remote = this.capabilitiesFor(relation).usesRemoteTempSchema;
    const stagingRelation: RelationParts = remote
      ? { database: relation.database ?? this.defaultDatabaseName, schema: "dbt_temp", identifier }
      : { identifier };
    const sqlName = remote ? this.renderRelation(stagingRelation) : quoteIdentifier(identifier);
    if (remote) {
      const schemaName = this.renderRelation({
        database: stagingRelation.database ?? this.defaultDatabaseName,
        schema: stagingRelation.schema ?? "dbt_temp",
        identifier: "",
      });
      await this.requireConnection().run(`CREATE SCHEMA IF NOT EXISTS ${schemaName}`);
      await this.requireConnection().run(withSqlHeader(sqlHeader, `CREATE TABLE ${sqlName} AS\n${sql}`));
    } else {
      await this.requireConnection().run(withSqlHeader(sqlHeader, `CREATE TEMP TABLE ${sqlName} AS\n${sql}`));
    }
    return {
      relation: stagingRelation,
      sqlName,
      drop: async () => {
        await this.requireConnection().run(`DROP TABLE IF EXISTS ${sqlName}`);
      },
    };
  }

  private nativePartitionClause(relation: RelationParts, modelConfig?: ModelConfig): string {
    const value = modelConfig?.partitioned_by ?? modelConfig?.partition_by ?? modelConfig?.partitionedBy ?? modelConfig?.partitionBy;
    if (value === undefined || value === null || this.isDuckLakeRelation(relation) || !this.capabilitiesFor(relation).nativePartitionedBy) return "";
    return ` PARTITIONED BY (${duckDbModelExpressions(value, "partitioned_by").join(", ")})`;
  }

  private duckLakeLayout(relation: RelationParts, modelConfig?: ModelConfig): { partitionedBy: string[]; sortedBy: string[] } | undefined {
    if (!this.isDuckLakeRelation(relation)) return undefined;
    const partitionedBy = modelConfig?.partitioned_by ?? modelConfig?.partition_by ?? modelConfig?.partitionedBy ?? modelConfig?.partitionBy;
    const sortedBy = modelConfig?.sorted_by ?? modelConfig?.sort_by ?? modelConfig?.sortedBy ?? modelConfig?.sortBy;
    return {
      partitionedBy: partitionedBy === undefined || partitionedBy === null ? [] : duckDbModelExpressions(partitionedBy, "partitioned_by"),
      sortedBy: sortedBy === undefined || sortedBy === null ? [] : duckDbModelExpressions(sortedBy, "sorted_by"),
    };
  }

  private async applyDuckLakeLayout(relation: RelationParts, modelConfig?: ModelConfig): Promise<void> {
    const layout = this.duckLakeLayout(relation, modelConfig);
    if (!layout) return;
    const relationName = this.renderRelation(relation);
    if (layout.partitionedBy.length > 0) {
      await this.requireConnection().run(`ALTER TABLE ${relationName} SET PARTITIONED BY (${layout.partitionedBy.join(", ")})`);
    }
    if (layout.sortedBy.length > 0) {
      await this.requireConnection().run(`ALTER TABLE ${relationName} SET SORTED BY (${layout.sortedBy.join(", ")})`);
    }
  }

  private async createTableFromQuery(relation: RelationParts, sql: string, modelConfig?: ModelConfig, sqlHeader?: string): Promise<void> {
    const relationName = this.renderRelation(relation);
    const layout = this.duckLakeLayout(relation, modelConfig);
    if (layout && (layout.partitionedBy.length > 0 || layout.sortedBy.length > 0)) {
      const query = cleanSql(sql);
      await this.requireConnection().run(
        withSqlHeader(sqlHeader, `CREATE TABLE ${relationName} AS SELECT * FROM (\n${query}\n) AS __dbt_initial_load WHERE FALSE`),
      );
      await this.applyDuckLakeLayout(relation, modelConfig);
      await this.requireConnection().run(withSqlHeader(sqlHeader, `INSERT INTO ${relationName} BY NAME\n${query}`));
      return;
    }
    await this.requireConnection().run(
      withSqlHeader(sqlHeader, `CREATE TABLE ${relationName}${this.nativePartitionClause(relation, modelConfig)} AS\n${cleanSql(sql)}`),
    );
  }

  private duckDbIndexName(relation: RelationParts, index: number): string {
    const stableKey = [relation.database ?? "", relation.schema ?? "main", relation.identifier, String(index)].map((part) => part.toLowerCase()).join("\u0000");
    return `__dbt_${createHash("sha256").update(stableKey).digest("hex").slice(0, 24)}`;
  }

  private async withDuckDbIndexesRebuilt<T>(relation: RelationParts, modelConfig: ModelConfig | undefined, action: () => Promise<T>): Promise<T> {
    if (!this.capabilitiesFor(relation).rebuildIndexesOnAlter || this.isDuckLakeRelation(relation)) return action();
    const indexes = duckDbIndexConfigs(modelConfig?.indexes, relation.identifier ?? "relation");
    if (indexes.length === 0) return action();
    const connection = this.requireConnection();
    for (const [index] of indexes.entries()) {
      const indexName = this.duckDbIndexName(relation, index);
      const indexRelation: RelationParts = {
        database: relation.database ?? this.defaultDatabaseName,
        schema: relation.schema ?? "main",
        identifier: indexName,
      };
      await connection.run(`DROP INDEX IF EXISTS ${this.renderRelation(indexRelation)}`);
    }
    try {
      return await action();
    } finally {
      await this.ensureDuckDbIndexes(relation, modelConfig);
    }
  }

  setQueryCommentRuntime(runtime: DbtQueryCommentRuntime): void {
    this.queryCommentRuntime = runtime;
    if (this.connection) this.installQueryCommentRuntime(this.connection);
  }

  private installQueryCommentRuntime(connection: DuckDBConnection): void {
    if (this.queryCommentConnections.has(connection)) return;
    const run = connection.run.bind(connection);
    connection.run = (sql, values, types) => {
      return this.retryQuery(() => {
        const execute = () => run(this.decorateQuery(sql), values, types);
        const runtime = this.queryCommentRuntime;
        return runtime?.trackAdapterQuery ? runtime.trackAdapterQuery(sql, execute) : execute();
      });
    };
    this.queryCommentConnections.add(connection);
  }

  private async retryQuery<T>(query: () => Promise<T>): Promise<T> {
    for (let retry = 0; ; retry += 1) {
      try {
        return await query();
      } catch (error) {
        if (retry >= this.retries.queryAttempts || !duckDbRetryableError(error, this.retries.retryableExceptions)) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  private decorateQuery(sql: string): string {
    if (this.executionInterrupted) throw new DbtError("The dbt command was interrupted", { code: "COMMAND_INTERRUPTED" });
    return this.queryCommentRuntime?.decorate(sql) ?? sql;
  }

  async connect(profile: DbtProfile, catalogs: readonly DbtCatalogDefinition[] = []): Promise<void> {
    const projectCatalogAttachments = duckDbProjectCatalogAttachments(catalogs);
    if (this.connection) return;
    const profilePythonInterpreter = profile.target.python_interpreter;
    this.pythonInterpreter =
      profilePythonInterpreter === undefined || profilePythonInterpreter === null
        ? "python3"
        : duckDbProfileString(profilePythonInterpreter, "python_interpreter");
    const environmentPythonInterpreter = process.env.DBT_PYTHON_EXECUTABLE?.trim();
    if (environmentPythonInterpreter) this.pythonInterpreter = environmentPythonInterpreter;
    const databasePath = profile.path ?? ":memory:";
    const disableTransactions = profile.target.disable_transactions;
    if (disableTransactions !== undefined && typeof disableTransactions !== "boolean") {
      throw new DbtError("DuckDB profile disable_transactions must be a boolean", { code: "INVALID_PROFILE" });
    }
    this.transactionsAutoBegin = disableTransactions !== true;
    if (profile.target.is_ducklake !== undefined && typeof profile.target.is_ducklake !== "boolean") {
      throw new DbtError("DuckDB profile is_ducklake must be a boolean", { code: "INVALID_PROFILE" });
    }
    const targetIsMotherDuck = /^(?:md|motherduck):/i.test(databasePath);
    this.flightsConfig = duckDbFlightsConfig(profile.target.flights);
    this.motherDuckDatabases.clear();
    this.motherDuckFlightRunner = undefined;
    this.motherDuckConnection = targetIsMotherDuck;
    if (targetIsMotherDuck) this.motherDuckDatabases.add(duckDbCatalogName(databasePath).toLowerCase());
    const targetIsDuckLake = profile.target.is_ducklake === true || /^ducklake:/i.test(databasePath);
    const targetCapabilities = duckDbResolvedCapabilities(
      targetIsDuckLake,
      targetIsMotherDuck,
      duckDbCapabilityOverrides(profile.target.capabilities, "capabilities"),
    );
    this.defaultDatabaseName = profile.database ?? duckDbCatalogName(databasePath);
    this.catalogCapabilities.clear();
    this.duckLakeCatalogs.clear();
    this.currentTargetCapabilities = targetCapabilities;
    this.catalogCapabilities.set(this.defaultDatabaseName.toLowerCase(), targetCapabilities);
    this.catalogCapabilities.set(duckDbCatalogName(databasePath).toLowerCase(), targetCapabilities);
    if (targetIsDuckLake) {
      this.duckLakeCatalogs.add(this.defaultDatabaseName.toLowerCase());
      this.duckLakeCatalogs.add(duckDbCatalogName(databasePath).toLowerCase());
    }
    this.retries = duckDbRetryConfig(profile.target.retries);
    this.externalRoot =
      typeof profile.target.external_root === "string" && profile.target.external_root.trim() ? profile.target.external_root.trim() : undefined;
    const options: Record<string, string> = {};
    const reservedFields = new Set([
      "type",
      "path",
      "schema",
      "database",
      "threads",
      "external_root",
      "settings",
      "config_options",
      "extensions",
      "extension_repositories",
      "attach",
      "secrets",
      "use_credential_provider",
      "filesystems",
      "disable_transactions",
      "retries",
      "capabilities",
      "is_ducklake",
      "python_interpreter",
      "flights",
    ]);
    for (const [key, value] of Object.entries(profile.target)) {
      if (reservedFields.has(key) || value === undefined || value === null) continue;
      if (["string", "number", "boolean"].includes(typeof value)) options[key] = String(value);
    }
    Object.assign(options, duckDbProfileOptions(profile.target.config_options, "config_options"));
    const extensions = duckDbExtensions(profile.target.extensions);
    const configuredExtensionNames = new Set(extensions.map((extension) => extension.name.toLowerCase()));
    for (const extensionName of new Set(projectCatalogAttachments.flatMap((attachment) => attachment.extensions))) {
      if (configuredExtensionNames.has(extensionName.toLowerCase())) continue;
      extensions.push({ name: extensionName });
      configuredExtensionNames.add(extensionName.toLowerCase());
    }
    const fileSystemConfigs = duckDbFileSystemConfigs(profile.target.filesystems);
    if (fileSystemConfigs.requiresHttpfs && !extensions.some((extension) => extension.name.toLowerCase() === "httpfs")) {
      extensions.push({ name: "httpfs" });
    }
    const extensionRepositories = duckDbExtensionRepositories(profile.target.extension_repositories);
    const settings = duckDbProfileMapping(profile.target.settings, "settings");
    const secrets = [...duckDbSecrets(profile.target.secrets, profile.target.use_credential_provider), ...duckDbSecrets(fileSystemConfigs.secrets, undefined)];
    const attachments = duckDbAttachments(profile.target.attach);
    const occupiedCatalogAliases = new Set([this.defaultDatabaseName.toLowerCase(), ...attachments.map((attachment) => attachment.databaseName.toLowerCase())]);
    for (const attachment of projectCatalogAttachments) {
      if (occupiedCatalogAliases.has(attachment.databaseName.toLowerCase())) {
        throw new DbtError(`DuckDB catalog alias ${JSON.stringify(attachment.databaseName)} is already in use`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: attachment.filePath,
        });
      }
      occupiedCatalogAliases.add(attachment.databaseName.toLowerCase());
    }
    this.motherDuckConnection ||= attachments.some((attachment) => attachment.isMotherDuck);
    for (const attachment of attachments) {
      if (!attachment.isMotherDuck || !attachment.motherDuckDatabaseName) continue;
      if (attachment.alias === undefined || attachment.alias.toLowerCase() === attachment.motherDuckDatabaseName.toLowerCase()) {
        this.motherDuckDatabases.add(attachment.motherDuckDatabaseName.toLowerCase());
      }
    }
    this.flightSettingsSql = Object.entries(settings)
      .map(([key, value]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          throw new DbtError(`DuckDB profile settings contains invalid setting name ${JSON.stringify(key)}`, { code: "INVALID_PROFILE" });
        }
        if (/^(?:motherduck_)?token$/i.test(key)) return undefined;
        return `SET ${quoteIdentifier(key)} = ${duckDbProfileSqlValue(value, `settings.${key}`)}`;
      })
      .filter((statement): statement is string => statement !== undefined);
    for (const attachment of attachments) {
      const capabilities = duckDbResolvedCapabilities(attachment.isDuckLake, attachment.isMotherDuck, attachment.capabilities);
      this.catalogCapabilities.set(attachment.databaseName.toLowerCase(), capabilities);
      if (attachment.isDuckLake) this.duckLakeCatalogs.add(attachment.databaseName.toLowerCase());
      if (attachment.isIceberg) this.icebergCatalogs.add(attachment.databaseName.toLowerCase());
    }
    for (const attachment of projectCatalogAttachments) {
      const capabilities = attachment.isDuckLake
        ? duckDbDefaultCapabilities(true, false)
        : { ...duckDbDefaultCapabilities(false, false), supportsTransactions: false, supportsForeignKeys: false, rebuildIndexesOnAlter: false };
      this.catalogCapabilities.set(attachment.databaseName.toLowerCase(), capabilities);
      if (attachment.isDuckLake) this.duckLakeCatalogs.add(attachment.databaseName.toLowerCase());
      if (attachment.isIceberg) this.icebergCatalogs.add(attachment.databaseName.toLowerCase());
    }
    this.currentTargetCapabilities = this.catalogCapabilities.get(this.defaultDatabaseName.toLowerCase()) ?? targetCapabilities;
    for (const [key, value] of Object.entries(settings)) duckDbProfileSqlValue(value, `settings.${key}`);
    if (extensionRepositories.length > 0) options.allow_extension_repositories = "allowed";
    for (let attempt = 1; attempt <= this.retries.connectAttempts; attempt += 1) {
      let instance: DuckDBInstance | undefined;
      let connection: DuckDBConnection | undefined;
      try {
        instance = await createDuckDbInstance(databasePath, options);
        connection = await instance.connect();
        this.instance = instance;
        this.connection = connection;
        break;
      } catch (error) {
        try {
          connection?.disconnectSync();
        } catch {
          /* Preserve the connection error. */
        }
        try {
          instance?.closeSync();
        } catch {
          /* Preserve the connection error. */
        }
        if (attempt >= this.retries.connectAttempts || !duckDbRetryableError(error, this.retries.retryableExceptions)) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      }
    }
    if (!this.instance || !this.connection) throw new DbtError("Could not connect to DuckDB", { code: "DUCKDB_CONNECTION_FAILED" });
    this.installQueryCommentRuntime(this.connection);
    try {
      await this.configureProfile(this.connection, extensionRepositories, extensions, settings, secrets, attachments);
      for (const attachment of projectCatalogAttachments) await this.connection.run(attachment.sql);
    } catch (error) {
      this.connection.disconnectSync();
      this.connection = undefined;
      this.instance.closeSync();
      this.instance = undefined;
      this.externalRoot = undefined;
      this.catalogCapabilities.clear();
      this.duckLakeCatalogs.clear();
      this.icebergCatalogs.clear();
      throw error;
    }
  }

  private async configureProfile(
    connection: DuckDBConnection,
    repositories: DuckDbExtensionRepositoryConfig[],
    extensions: DuckDbExtensionConfig[],
    settings: DuckDbProfileMapping,
    secrets: string[],
    attachments: DuckDbAttachmentConfig[],
  ): Promise<void> {
    if (repositories.length > 0) {
      await connection.run("SET allow_extension_repositories = 'allowed'");
      const result = await connection.runAndReadAll("SELECT repository_name, prefix, type, public_keys FROM duckdb_extension_repositories()");
      const columns = result.columnNames();
      const rows = await result.getRowsJS();
      const nameIndex = columns.indexOf("repository_name");
      const prefixIndex = columns.indexOf("prefix");
      const typeIndex = columns.indexOf("type");
      const publicKeysIndex = columns.indexOf("public_keys");
      for (const repository of repositories) {
        const existing = rows.find((row) => String(row[nameIndex] ?? "").toLowerCase() === repository.name.toLowerCase());
        if (existing) {
          const existingPrefix = String(existing[prefixIndex] ?? "");
          const existingType = String(existing[typeIndex] ?? "").toUpperCase();
          const existingPublicKeys = Array.isArray(existing[publicKeysIndex]) ? (existing[publicKeysIndex] as unknown[]) : [];
          const normalizePrefix = (value: string): string => value.replace(/\/+$/, "");
          const normalizePublicKey = (value: string): string => value.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----/g, "").replace(/\s+/g, "");
          const prefixMatches = repository.prefix === undefined || normalizePrefix(existingPrefix) === normalizePrefix(repository.prefix);
          const keyMatches =
            repository.publicKey === undefined ||
            existingPublicKeys.some((key) => normalizePublicKey(String(key)) === normalizePublicKey(repository.publicKey!));
          if (existingType === "USER_PROVIDED" && prefixMatches && keyMatches) continue;
          if (repository.prefix === undefined && repository.publicKey === undefined && existingType !== "USER_PROVIDED") continue;
          throw new DbtError(`DuckDB extension repository ${JSON.stringify(repository.name)} already exists with different trust settings`, {
            code: "INVALID_PROFILE",
          });
        }
        const prefixClause =
          repository.prefix === undefined
            ? ""
            : ` WITH PREFIX ${quoteLiteral(repository.prefix)}${repository.publicKey === undefined ? "" : ` USING PUBLIC KEY ${quoteLiteral(repository.publicKey)}`}`;
        await connection.run(`CREATE EXTENSION REPOSITORY ${quoteIdentifier(repository.name)}${prefixClause}`);
      }
    }

    for (const extension of extensions) {
      const repositoryClause = extension.repo === undefined ? "" : ` FROM ${quoteLiteral(extension.repo)}`;
      await connection.run(`INSTALL AND LOAD ${quoteIdentifier(extension.name)}${repositoryClause}`);
    }

    for (const [key, value] of Object.entries(settings)) {
      await connection.run(`SET ${quoteIdentifier(key)} = ${duckDbProfileSqlValue(value, `settings.${key}`)}`);
    }

    for (const secret of secrets) await connection.run(secret);

    for (const attachment of attachments) await connection.run(attachment.sql);
  }

  /** Calls `close()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async close(): Promise<void> {
    this.pythonModelAbortController?.abort();
    this.pythonModelAbortController = undefined;
    this.connection?.disconnectSync();
    this.connection = undefined;
    this.transactionActive = false;
    this.instance?.closeSync();
    this.instance = undefined;
    this.externalRoot = undefined;
    this.executionInterrupted = false;
    this.catalogCapabilities.clear();
    this.duckLakeCatalogs.clear();
    this.icebergCatalogs.clear();
    this.defaultDatabaseName = "memory";
    this.currentTargetCapabilities = duckDbDefaultCapabilities(false, false);
    this.pythonInterpreter = "python3";
    this.flightsConfig = duckDbFlightsConfig(undefined);
    this.motherDuckDatabases.clear();
    this.motherDuckConnection = false;
    this.motherDuckFlightRunner = undefined;
    this.flightSettingsSql = [];
  }

  async cancelActiveQuery(): Promise<boolean> {
    this.executionInterrupted = true;
    const pythonModelActive = this.pythonModelAbortController !== undefined;
    this.pythonModelAbortController?.abort();
    if (!this.connection) return pythonModelActive;
    this.connection.interrupt();
    return true;
  }

  async beginTransaction(): Promise<void> {
    if (!this.currentTargetCapabilities.supportsTransactions) return;
    await this.requireConnection().run("BEGIN TRANSACTION");
    this.transactionActive = true;
  }

  async commitTransaction(): Promise<void> {
    if (!this.currentTargetCapabilities.supportsTransactions) return;
    try {
      await this.requireConnection().run("COMMIT");
    } finally {
      this.transactionActive = false;
    }
  }

  async rollbackTransaction(): Promise<void> {
    if (!this.currentTargetCapabilities.supportsTransactions) return;
    try {
      await this.requireConnection().run("ROLLBACK");
    } finally {
      this.transactionActive = false;
    }
  }

  async beginTransactionForRelation(relation: RelationParts): Promise<void> {
    if (!this.capabilitiesFor(relation).supportsTransactions) return;
    await this.requireConnection().run("BEGIN TRANSACTION");
    this.transactionActive = true;
  }

  async commitTransactionForRelation(relation: RelationParts): Promise<void> {
    if (!this.capabilitiesFor(relation).supportsTransactions) return;
    try {
      await this.requireConnection().run("COMMIT");
    } finally {
      this.transactionActive = false;
    }
  }

  async rollbackTransactionForRelation(relation: RelationParts): Promise<void> {
    if (!this.capabilitiesFor(relation).supportsTransactions) return;
    try {
      await this.requireConnection().run("ROLLBACK");
    } finally {
      this.transactionActive = false;
    }
  }

  async execute(sql: string, options: { fetch?: boolean } = {}): Promise<QueryResult> {
    const connection = this.requireConnection();
    if (options.fetch) {
      const result = await connection.runAndReadAll(sql);
      return {
        columns: result.columnNames(),
        columnTypes: result.columnTypes().map((type) => type.toString()),
        rows: await result.getRowsJS(),
        rowCount: result.currentRowCount,
      };
    }
    const result = await connection.run(sql);
    return { columns: result.columnNames(), rows: [], rowCount: result.rowCount };
  }

  quote(identifier: string): string {
    return quoteIdentifier(identifier);
  }

  setProjectQuotingPolicy(policy: Readonly<Record<string, boolean | null>>): void {
    this.projectQuotingPolicy = { ...policy };
  }

  private quoteRelationPart(identifier: string, part: "database" | "schema" | "identifier"): string {
    return (this.projectQuotingPolicy[part] ?? true) ? this.quote(identifier) : identifier;
  }

  renderRelation(relation: RelationParts): string {
    const parts: Array<[string | null | undefined, "database" | "schema" | "identifier"]> = [
      [relation.database, "database"],
      [relation.schema, "schema"],
      [relation.identifier, "identifier"],
    ];
    return parts
      .filter((entry): entry is [string, "database" | "schema" | "identifier"] => typeof entry[0] === "string" && entry[0].length > 0)
      .map(([part, name]) => this.quoteRelationPart(part, name))
      .join(".");
  }

  async createSchema(schema: string, database = this.defaultDatabaseName): Promise<void> {
    const schemaRelation = this.renderRelation({ database, schema, identifier: "" });
    await this.requireConnection().run(`CREATE SCHEMA IF NOT EXISTS ${schemaRelation}`);
  }

  async dropSchema(schema: string): Promise<void> {
    const database = this.defaultDatabaseName;
    const schemaRelation = this.renderRelation({ database, schema, identifier: "" });
    if (this.capabilitiesFor({ database, schema, identifier: "" }).supportsDropCascade) {
      await this.requireConnection().run(`DROP SCHEMA IF EXISTS ${schemaRelation} CASCADE`);
      return;
    }
    const result = await this.requireConnection().runAndReadAll(
      "SELECT table_name FROM information_schema.tables WHERE table_catalog = ? AND table_schema = ? ORDER BY table_name",
      [database, schema],
    );
    for (const row of await result.getRowsJS()) {
      await this.dropRelation({ database, schema, identifier: String(row[0] ?? "") });
    }
    const macros = await this.requireConnection().runAndReadAll(
      "SELECT function_name, function_type FROM duckdb_functions() WHERE database_name = ? AND schema_name = ? AND internal = false AND function_type IN ('macro', 'table_macro')",
      [database, schema],
    );
    for (const row of await macros.getRowsJS()) {
      const name = String(row[0] ?? "");
      const kind = String(row[1] ?? "").toLowerCase() === "table_macro" ? "MACRO TABLE" : "MACRO";
      await this.requireConnection().run(`DROP ${kind} IF EXISTS ${this.renderRelation({ database, schema, identifier: name })}`);
    }
    await this.requireConnection().run(`DROP SCHEMA IF EXISTS ${schemaRelation}`);
  }

  async dropRelation(relation: RelationParts): Promise<void> {
    const connection = this.requireConnection();
    const schema = relation.schema ?? "main";
    const relationResult = await connection.runAndReadAll(
      relation.database
        ? "SELECT table_type FROM information_schema.tables WHERE table_catalog = ? AND table_schema = ? AND table_name = ? LIMIT 1"
        : "SELECT table_type FROM information_schema.tables WHERE table_catalog = current_database() AND table_schema = ? AND table_name = ? LIMIT 1",
      relation.database ? [relation.database, schema, relation.identifier] : [schema, relation.identifier],
    );
    const relationRow = (await relationResult.getRowsJS())[0];
    if (relationRow) {
      const relationType = String(relationRow[0] ?? "TABLE").toUpperCase();
      const objectType = relationType.includes("VIEW") ? "VIEW" : "TABLE";
      await connection.run(`DROP ${objectType} IF EXISTS ${this.renderRelation(relation)}`);
    }
    const macroResult = await connection.runAndReadAll(
      relation.database
        ? "SELECT 1 FROM duckdb_functions() WHERE database_name = ? AND schema_name = ? AND function_name = ? AND function_type = 'table_macro' AND internal = false LIMIT 1"
        : "SELECT 1 FROM duckdb_functions() WHERE database_name = current_database() AND schema_name = ? AND function_name = ? AND function_type = 'table_macro' AND internal = false LIMIT 1",
      relation.database ? [relation.database, schema, relation.identifier] : [schema, relation.identifier],
    );
    if ((await macroResult.getRowsJS())[0]) await connection.run(`DROP MACRO TABLE IF EXISTS ${this.renderRelation(relation)}`);
  }

  async renameRelation(from: RelationParts, to: RelationParts): Promise<void> {
    if ((from.database ?? null) !== (to.database ?? null) || (from.schema ?? "main") !== (to.schema ?? "main")) {
      throw new DbtError("DuckDB relation renames must stay within the same database and schema", { code: "UNSUPPORTED_RELATION_RENAME" });
    }
    if (!this.capabilitiesFor(from).supportsRename) {
      throw new DbtError(`Catalog ${JSON.stringify(from.database ?? this.defaultDatabaseName)} does not support relation renames`, {
        code: "UNSUPPORTED_RELATION_RENAME",
      });
    }
    const metadata = await this.getRelationMetadata(from);
    if (!metadata) return;
    const objectType = metadata.type === "view" ? "VIEW" : "TABLE";
    const sql = "ALTER " + objectType + " " + this.renderRelation(from) + " RENAME TO " + this.quoteRelationPart(to.identifier, "identifier");
    await this.requireConnection().run(sql);
  }

  async expandTargetColumnTypes(from: RelationParts, to: RelationParts): Promise<void> {
    const sourceColumns = await this.getColumnsInRelation(from);
    const targetColumns = await this.getColumnsInRelation(to);
    const targetByName = new Map(targetColumns.map((column) => [column.name, column]));
    const expansions = sourceColumns.flatMap((source) => {
      const target = targetByName.get(source.name);
      const expandedType = target ? expandedColumnType(source.type, target.type) : undefined;
      return expandedType ? [{ name: source.name, type: expandedType }] : [];
    });
    if (expansions.length === 0) return;
    await this.withCatalogTransaction(to, async () => {
      const connection = this.requireConnection();
      for (const column of expansions) {
        const sql = "ALTER TABLE " + this.renderRelation(to) + " ALTER COLUMN " + quoteIdentifier(column.name) + " TYPE " + column.type;
        await connection.run(sql);
      }
    });
  }

  async createPythonModel(options: PythonModelOptions): Promise<void> {
    const modelPath = options.modelPath;
    const outputRelation = options.outputRelation;
    if (!modelPath) {
      throw new DbtError("DuckDB Python models require a resolved model file path", { code: "PYTHON_MODEL_PATH_MISSING" });
    }
    if (!outputRelation) {
      throw new DbtError("DuckDB Python models require an output relation", { code: "PYTHON_MODEL_OUTPUT_MISSING", filePath: modelPath });
    }

    const submissionMethod = duckDbPythonSubmissionMethod(options.config, this.flightsConfig);
    if (submissionMethod === "flight") {
      const modelDatabase = outputRelation.database ?? options.relation.database ?? this.defaultDatabaseName;
      if (!this.motherDuckDatabases.has(modelDatabase.toLowerCase())) {
        const reachable = [...this.motherDuckDatabases].sort().join(", ");
        const destination = reachable
          ? `This model targets '${modelDatabase}', while this connection exposes these MotherDuck databases to Flights: ${reachable}.`
          : "Python model Flights require a MotherDuck database on the DuckDB profile path or as an unaliased MotherDuck attachment.";
        throw new DbtError(`${destination} Use submission_method: local for this model or target a MotherDuck database that Flights can reach.`, {
          code: "FLIGHT_TARGET_UNAVAILABLE",
          filePath: modelPath,
        });
      }
      const versionResult = await this.execute("SELECT version()", { fetch: true });
      const duckdbVersion = String(versionResult.rows[0]?.[0] ?? "").trim();
      if (!duckdbVersion)
        throw new DbtError("DuckDB did not return its version for MotherDuck Flight requirements", { code: "DUCKDB_VERSION_UNAVAILABLE", filePath: modelPath });
      const thisSql = (await this.relationExists(options.relation)) ? this.renderRelation(options.relation) : "";
      this.motherDuckFlightRunner ??= new MotherDuckFlightRunner(
        this.flightsConfig,
        (sql) => this.execute(sql, { fetch: true }),
        (level, message) => (level === "warn" ? process.stderr.write(`[WARN] ${message}\n`) : console.debug(message)),
      );
      await this.motherDuckFlightRunner.submit(options, {
        thisSql,
        outputSql: this.renderRelation(outputRelation),
        outputSchemaSql: this.renderRelation({
          database: outputRelation.database ?? this.defaultDatabaseName,
          schema: outputRelation.schema ?? "main",
          identifier: "",
        }),
        settingsSql: this.flightSettingsSql,
        duckdbVersion,
      });
      return;
    }

    if (this.motherDuckConnection) {
      const saasMode = await this.execute("SELECT value FROM duckdb_settings() WHERE name = 'motherduck_saas_mode'", { fetch: true });
      if (["true", "1"].includes(String(saasMode.rows[0]?.[0] ?? "").toLowerCase())) {
        throw new DbtError(
          "Local DuckDB Python models cannot access host files in MotherDuck SaaS mode. Set submission_method: flight on the model or enable flights.enabled_by_default in the profile.",
          { code: "MOTHERDUCK_SAAS_PYTHON_MODEL_UNAVAILABLE", filePath: modelPath },
        );
      }
    }

    const connection = this.requireConnection();
    const temporaryDirectory = path.join(tmpdir(), `dbt-ts-python-${randomUUID()}`);
    await mkdir(temporaryDirectory, { mode: 0o700 });
    const pythonFilePath = path.join(temporaryDirectory, "runner.py");
    const configFilePath = path.join(temporaryDirectory, "run.json");
    const outputFilePath = path.join(temporaryDirectory, "result.parquet");

    try {
      const exportedRelations = new Map<string, string>();
      const exportRelation = async (relationSql: string): Promise<string> => {
        const existingPath = exportedRelations.get(relationSql);
        if (existingPath) return existingPath;
        const parquetPath = path.join(temporaryDirectory, `input-${exportedRelations.size}.parquet`);
        await connection.run(`COPY (SELECT * FROM ${relationSql}) TO ${quoteLiteral(parquetPath)} (FORMAT PARQUET)`);
        exportedRelations.set(relationSql, parquetPath);
        return parquetPath;
      };

      const refs: Array<[string, string]> = [];
      for (const [key, relationSql] of Object.entries(options.refs)) {
        refs.push([key, await exportRelation(relationSql)]);
      }
      const sources: Array<[string, string]> = [];
      for (const [key, relationSql] of Object.entries(options.sources)) {
        sources.push([key, await exportRelation(relationSql)]);
      }
      const thisPath = (await this.relationExists(options.relation)) ? await exportRelation(this.renderRelation(options.relation)) : undefined;

      const runnerConfig = {
        modelPath,
        modelCode: options.code,
        modelConfig: options.config,
        relation: options.relation,
        outputPath: outputFilePath,
        refs,
        sources,
        isIncremental: options.isIncremental,
        ...(thisPath ? { thisPath } : {}),
      };
      await writeFile(pythonFilePath, duckDbPythonModelRunner, { encoding: "utf8", mode: 0o600 });
      await writeFile(configFilePath, JSON.stringify(runnerConfig), { encoding: "utf8", mode: 0o600 });

      const abortController = new AbortController();
      this.pythonModelAbortController = abortController;
      try {
        const { stdout, stderr } = await execFile(this.pythonInterpreter, ["-u", pythonFilePath, configFilePath], {
          encoding: "utf8",
          maxBuffer: 50 * 1024 * 1024,
          signal: abortController.signal,
        });
        if (stdout.trim()) console.log(stdout.trimEnd());
        if (stderr.trim()) process.stderr.write(redactDbtSecretValues(stderr));
      } catch (error) {
        const childError = error as Error & { code?: string; stderr?: string; stdout?: string };
        if (this.executionInterrupted || childError.code === "ABORT_ERR") {
          throw new DbtError("The dbt command was interrupted", { code: "COMMAND_INTERRUPTED", filePath: modelPath, cause: error });
        }
        const stderr = childError.stderr?.trim();
        let message: string;
        if (childError.code === "ENOENT") {
          message = `Python interpreter ${JSON.stringify(this.pythonInterpreter)} was not found`;
        } else if (stderr?.includes("No module named 'duckdb'")) {
          message = `Python model execution requires the DuckDB Python package in ${JSON.stringify(this.pythonInterpreter)}; install duckdb in that environment`;
        } else {
          message = stderr || childError.message || String(error);
        }
        throw new DbtError(`DuckDB Python model ${path.basename(modelPath)} failed: ${message}`, {
          code: "PYTHON_MODEL_EXECUTION_FAILED",
          filePath: modelPath,
          cause: error,
        });
      } finally {
        if (this.pythonModelAbortController === abortController) this.pythonModelAbortController = undefined;
      }

      await this.createSchema(outputRelation.schema ?? "main", outputRelation.database ?? this.defaultDatabaseName);
      const outputRelationSql = this.renderRelation(outputRelation);
      await connection.run(`DROP TABLE IF EXISTS ${outputRelationSql}`);
      await connection.run(`CREATE TABLE ${outputRelationSql} AS SELECT * FROM read_parquet(${quoteLiteral(outputFilePath)})`);
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }

  async createFunction(options: { relation: RelationParts; body: string; metadata: DbtFunctionMetadata; config?: ModelConfig }): Promise<void> {
    await this.createSchema(options.relation.schema ?? "main", options.relation.database ?? this.defaultDatabaseName);
    await this.execute(
      renderCreateFunctionSql({
        adapterType: this.type,
        relation: this.renderRelation(options.relation),
        body: options.body,
        metadata: options.metadata,
        config: options.config ?? {},
        quote: (identifier) => this.quote(identifier),
      }),
    );
  }

  async createModel(options: {
    relation: RelationParts;
    sql: string;
    materialized: Materialization;
    sqlHeader?: string;
    modelConfig?: ModelConfig;
    incrementalStrategy?: string;
    renderIncrementalStrategySql?: DbtIncrementalStrategySqlRenderer;
    nullSafeKeyEquality?: boolean;
    onSchemaChange?: string;
    uniqueKey?: string | string[];
    fullRefresh?: boolean;
    microbatch?: DbtMicrobatchExecution;
    contractEnforced?: boolean;
    contract?: DbtModelContract;
  }): Promise<void> {
    const connection = this.requireConnection();
    const sql = cleanSql(options.sql);
    if (!sql) throw new DbtError(`Model ${options.relation.identifier} compiled to an empty query`, { code: "EMPTY_MODEL" });
    if (options.materialized === "ephemeral") return;
    if (this.isIcebergRelation(options.relation) && options.materialized !== "table" && options.materialized !== "incremental") {
      throw new DbtError(`DuckDB Iceberg models support table and incremental materializations`, { code: "UNSUPPORTED_MATERIALIZATION" });
    }
    await this.createSchema(options.relation.schema ?? "main", options.relation.database ?? this.defaultDatabaseName);
    const relation = this.renderRelation(options.relation);
    if (options.materialized === "external") {
      await this.createExternalModel({
        relation: options.relation,
        sql,
        ...(options.modelConfig === undefined ? {} : { modelConfig: options.modelConfig }),
      });
      return;
    }
    if (options.materialized === "table_function") {
      const parameters = tableFunctionParameters(options.modelConfig?.parameters);
      await this.dropRelation(options.relation);
      await connection.run(`CREATE OR REPLACE FUNCTION ${relation}(${parameters}) AS TABLE (${sql})`);
      return;
    }
    if (options.materialized === "view") {
      await this.dropRelation(options.relation);
      await connection.run(withSqlHeader(options.sqlHeader, `CREATE VIEW ${relation} AS\n${sql}`));
      return;
    }
    if (options.materialized === "materialized_view") {
      throw new DbtError("DuckDB does not support materialized_view models", { code: "UNSUPPORTED_MATERIALIZATION" });
    }
    if (options.materialized === "table") {
      if (options.contract) await this.createContractTable(options.relation, sql, options.contract, options.modelConfig, options.sqlHeader);
      else {
        await this.dropRelation(options.relation);
        await this.createTableFromQuery(options.relation, sql, options.modelConfig, options.sqlHeader);
      }
      await this.ensureDuckDbIndexes(options.relation, options.modelConfig);
      return;
    }
    if (options.materialized === "incremental") {
      const configuredStrategy = options.incrementalStrategy ?? "append";
      const customMicrobatchWithoutBatch =
        configuredStrategy === "microbatch" && options.microbatch === undefined && options.renderIncrementalStrategySql !== undefined;
      let batchQueryColumns: DbtAdapterColumn[] | undefined;
      if (configuredStrategy === "microbatch" && !customMicrobatchWithoutBatch) {
        if (!options.microbatch) throw new DbtError("DuckDB microbatch execution requires a batch context", { code: "INVALID_MICROBATCH_CONFIG" });
        const eventTime = options.microbatch.eventTime.trim();
        batchQueryColumns = await this.getColumnsInQuery(sql, options.sqlHeader);
        if (!eventTime || !batchQueryColumns.some((column) => column.name.toLowerCase() === eventTime.toLowerCase())) {
          throw new DbtError(`DuckDB microbatch event_time ${JSON.stringify(eventTime)} must be returned by the model query`, {
            code: "INVALID_INCREMENTAL_CONFIG",
          });
        }
      } else if (options.microbatch) {
        throw new DbtError("DuckDB batch context requires incremental_strategy='microbatch'", { code: "INVALID_MICROBATCH_CONFIG" });
      }
      if (options.fullRefresh || !(await this.relationExists(options.relation))) {
        if (options.contract) await this.createContractTable(options.relation, sql, options.contract, options.modelConfig, options.sqlHeader);
        else {
          await this.dropRelation(options.relation);
          await this.createTableFromQuery(options.relation, sql, options.modelConfig, options.sqlHeader);
        }
        await this.ensureDuckDbIndexes(options.relation, options.modelConfig);
        return;
      }
      const strategy = configuredStrategy;
      const incrementalPredicates = ["merge", "delete+insert", "microbatch"].includes(strategy) ? resolveIncrementalPredicates(options.modelConfig) : [];
      if (strategy === "microbatch" && options.renderIncrementalStrategySql) {
        await this.executeCustomIncrementalStrategy({
          relation: options.relation,
          sql,
          ...(options.uniqueKey === undefined ? {} : { uniqueKey: options.uniqueKey }),
          ...(options.modelConfig === undefined ? {} : { modelConfig: options.modelConfig }),
          ...(options.onSchemaChange === undefined ? {} : { onSchemaChange: options.onSchemaChange }),
          ...(options.microbatch === undefined ? {} : { microbatch: options.microbatch }),
          ...(options.sqlHeader === undefined ? {} : { sqlHeader: options.sqlHeader }),
          renderSql: options.renderIncrementalStrategySql,
        });
        await this.ensureDuckDbIndexes(options.relation, options.modelConfig);
        return;
      }
      if (strategy === "microbatch") {
        const batch = options.microbatch!;
        const eventTime = batch.eventTime.trim();
        const targetColumns = await this.getColumnsInRelation(options.relation);
        if (!targetColumns.some((column) => column.name.toLowerCase() === eventTime.toLowerCase())) {
          throw new DbtError(`DuckDB microbatch event_time ${JSON.stringify(eventTime)} does not exist in the target table`, {
            code: "INVALID_INCREMENTAL_CONFIG",
          });
        }
        const sourceColumns = batchQueryColumns ?? [];
        const sourceByName = new Map(sourceColumns.map((column) => [column.name, column]));
        const targetByName = new Map(targetColumns.map((column) => [column.name, column]));
        const newColumns = sourceColumns.filter((column) => !targetByName.has(column.name));
        const removedColumns = targetColumns.filter((column) => !sourceByName.has(column.name));
        const changedTypes = targetColumns.filter(
          (column) => sourceByName.has(column.name) && sourceByName.get(column.name)?.type.toLowerCase() !== column.type.toLowerCase(),
        );
        const schemaChange = options.onSchemaChange ?? "ignore";
        if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange)) {
          throw new DbtError(`DuckDB incremental schema change mode ${JSON.stringify(schemaChange)} is not supported`, {
            code: "UNSUPPORTED_SCHEMA_CHANGE_MODE",
          });
        }
        if (schemaChange === "fail" && (newColumns.length > 0 || removedColumns.length > 0 || changedTypes.length > 0)) {
          throw new DbtError(`Incremental model ${options.relation.identifier} has a changed column set`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
        }
        if (schemaChange === "append_new_columns" || schemaChange === "sync_all_columns") {
          await this.withDuckDbIndexesRebuilt(options.relation, options.modelConfig, async () => {
            for (const column of newColumns) await connection.run(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`);
            if (schemaChange === "sync_all_columns") {
              for (const column of changedTypes) {
                const type = sourceByName.get(column.name)?.type;
                if (type) await connection.run(`ALTER TABLE ${relation} ALTER ${quoteIdentifier(column.name)} TYPE ${type}`);
              }
              for (const column of removedColumns) await connection.run(`ALTER TABLE ${relation} DROP COLUMN ${quoteIdentifier(column.name)}`);
            }
          });
        }
        const start = batch.eventTimeStart.replaceAll("'", "''");
        const end = batch.eventTimeEnd.replaceAll("'", "''");
        const eventTimeColumn = quoteIdentifier(eventTime);
        const targetEventTime = `DBT_INTERNAL_DEST.${eventTimeColumn}`;
        const predicateSql = incrementalPredicates.map((predicate) => ` AND (${predicate})`).join("");
        await this.withCatalogTransaction(options.relation, async () => {
          await connection.run(
            `DELETE FROM ${relation} AS DBT_INTERNAL_DEST WHERE ${targetEventTime} >= '${start}' AND ${targetEventTime} < '${end}'${predicateSql}`,
          );
          await connection.run(withSqlHeader(options.sqlHeader, `INSERT INTO ${relation} BY NAME\n${sql}`));
        });
        await this.ensureDuckDbIndexes(options.relation, options.modelConfig);
        return;
      }
      if (strategy === "append") {
        if (options.contractEnforced) {
          const queryColumns = await this.getColumnsInQuery(sql, options.sqlHeader);
          const targetColumns = await this.getColumnsInRelation(options.relation);
          const targetNames = new Set(targetColumns.map((column) => column.name));
          if (options.onSchemaChange === "append_new_columns") {
            for (const column of queryColumns) {
              if (!targetNames.has(column.name)) await connection.run(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`);
            }
          }
          const queryNames = new Set(queryColumns.map((column) => column.name));
          if (targetColumns.some((column) => !queryNames.has(column.name))) {
            throw new DbtError(`Incremental model ${options.relation.identifier} has columns outside its enforced contract`, {
              code: "MODEL_CONTRACT_MISMATCH",
            });
          }
          await connection.run(withSqlHeader(options.sqlHeader, `INSERT INTO ${relation} BY NAME\n${sql}`));
        } else {
          await connection.run(withSqlHeader(options.sqlHeader, `INSERT INTO ${relation}\n${sql}`));
        }
        await this.ensureDuckDbIndexes(options.relation, options.modelConfig);
        return;
      }
      if (strategy === "merge" && options.uniqueKey) {
        const keys = Array.isArray(options.uniqueKey) ? options.uniqueKey : [options.uniqueKey];
        if (keys.length === 0 || keys.some((key) => key.trim().length === 0)) {
          throw new DbtError(`Incremental model ${options.relation.identifier} requires non-empty unique_key columns`, { code: "INVALID_INCREMENTAL_CONFIG" });
        }
        const staging = await this.createStagingTable(options.relation, "__dbt_incremental_", sql, options.sqlHeader);
        const stagingName = staging.sqlName;
        try {
          const stageDescription = await connection.runAndReadAll(`DESCRIBE ${stagingName}`);
          const stageColumns = (await stageDescription.getRowsJS()).map((row) => ({ name: String(row[0] ?? ""), type: String(row[1] ?? "") }));
          const targetDescription = await connection.runAndReadAll(`DESCRIBE ${relation}`);
          let targetColumns = (await targetDescription.getRowsJS()).map((row) => ({ name: String(row[0] ?? ""), type: String(row[1] ?? "") }));
          const sourceNames = new Set(stageColumns.map((column) => column.name));
          const targetNames = new Set(targetColumns.map((column) => column.name));
          const newColumns = stageColumns.filter((column) => !targetNames.has(column.name));
          const removedColumns = targetColumns.filter((column) => !sourceNames.has(column.name));
          const stageTypes = new Map(stageColumns.map((column) => [column.name, column.type.toLowerCase()]));
          const changedTypes = targetColumns.filter((column) => stageTypes.has(column.name) && stageTypes.get(column.name) !== column.type.toLowerCase());
          const schemaChange = options.onSchemaChange ?? "ignore";
          if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange)) {
            throw new DbtError(`DuckDB incremental schema change mode ${JSON.stringify(schemaChange)} is not supported`, {
              code: "UNSUPPORTED_SCHEMA_CHANGE_MODE",
            });
          }
          if (schemaChange === "fail" && (newColumns.length > 0 || removedColumns.length > 0 || changedTypes.length > 0)) {
            throw new DbtError(`Incremental model ${options.relation.identifier} has a changed column set`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
          }
          if (schemaChange === "append_new_columns" || schemaChange === "sync_all_columns") {
            await this.withDuckDbIndexesRebuilt(options.relation, options.modelConfig, async () => {
              for (const column of newColumns) await connection.run(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`);
              if (schemaChange === "sync_all_columns") {
                for (const column of changedTypes) {
                  const type = stageColumns.find((entry) => entry.name === column.name)?.type;
                  if (type) await connection.run(`ALTER TABLE ${relation} ALTER ${quoteIdentifier(column.name)} TYPE ${type}`);
                }
                for (const column of removedColumns) await connection.run(`ALTER TABLE ${relation} DROP COLUMN ${quoteIdentifier(column.name)}`);
              }
            });
          }
          const stageNameSet = new Set(stageColumns.map((column) => column.name));
          const targetNow = await connection.runAndReadAll(`DESCRIBE ${relation}`);
          targetColumns = (await targetNow.getRowsJS()).map((row) => ({ name: String(row[0] ?? ""), type: String(row[1] ?? "") }));
          const mergeColumns = targetColumns.filter((column) => stageNameSet.has(column.name)).map((column) => column.name);
          if (keys.some((key) => !mergeColumns.includes(key)))
            throw new DbtError(`Incremental model ${options.relation.identifier} is missing a unique key column`, { code: "INVALID_INCREMENTAL_CONFIG" });
          const matchPredicates = [
            ...keys.map((key) =>
              options.nullSafeKeyEquality === true
                ? `DBT_INTERNAL_DEST.${quoteIdentifier(key)} IS NOT DISTINCT FROM DBT_INTERNAL_SOURCE.${quoteIdentifier(key)}`
                : `DBT_INTERNAL_DEST.${quoteIdentifier(key)} = DBT_INTERNAL_SOURCE.${quoteIdentifier(key)}`,
            ),
            ...incrementalPredicates.map((predicate) => `(${predicate})`),
          ].join(" AND ");
          const updateColumns = incrementalMergeUpdateColumns(mergeColumns, options.modelConfig);
          const matched =
            updateColumns.length > 0
              ? `WHEN MATCHED THEN UPDATE SET ${updateColumns.map((column) => `${quoteIdentifier(column)} = DBT_INTERNAL_SOURCE.${quoteIdentifier(column)}`).join(", ")}`
              : "";
          const sourceColumns = mergeColumns.map(quoteIdentifier).join(", ");
          await connection.run(
            `MERGE INTO ${relation} AS DBT_INTERNAL_DEST USING (SELECT ${sourceColumns} FROM ${stagingName}) AS DBT_INTERNAL_SOURCE ON ${matchPredicates} ${matched} WHEN NOT MATCHED THEN INSERT BY NAME`,
          );
        } finally {
          await staging.drop();
        }
        await this.ensureDuckDbIndexes(options.relation, options.modelConfig);
        return;
      }
      if (strategy === "delete+insert" && options.uniqueKey) {
        const keys = Array.isArray(options.uniqueKey) ? options.uniqueKey : [options.uniqueKey];
        if (keys.length === 0 || keys.some((key) => key.trim().length === 0)) {
          throw new DbtError(`Incremental model ${options.relation.identifier} requires non-empty unique_key columns`, { code: "INVALID_INCREMENTAL_CONFIG" });
        }
        const staging = await this.createStagingTable(options.relation, "__dbt_incremental_", sql, options.sqlHeader);
        const stagingName = staging.sqlName;
        try {
          if (options.contractEnforced && options.onSchemaChange === "append_new_columns") {
            const stageDescription = await connection.runAndReadAll(`DESCRIBE ${stagingName}`);
            const stageColumns = (await stageDescription.getRowsJS()).map((row) => ({ name: String(row[0] ?? ""), type: String(row[1] ?? "") }));
            const targetColumns = await this.getColumnsInRelation(options.relation);
            const targetNames = new Set(targetColumns.map((column) => column.name));
            const newColumns = stageColumns.filter((column) => !targetNames.has(column.name));
            if (newColumns.length > 0) {
              await this.withDuckDbIndexesRebuilt(options.relation, options.modelConfig, async () => {
                for (const column of newColumns) await connection.run(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`);
              });
            }
          }
          const matchPredicates = [
            ...keys.map((key) => `DBT_INTERNAL_DEST.${quoteIdentifier(key)} = DBT_INTERNAL_SOURCE.${quoteIdentifier(key)}`),
            ...incrementalPredicates.map((predicate) => `(${predicate})`),
          ].join(" AND ");
          await connection.run(
            `DELETE FROM ${relation} AS DBT_INTERNAL_DEST WHERE EXISTS (SELECT 1 FROM ${stagingName} AS DBT_INTERNAL_SOURCE WHERE ${matchPredicates})`,
          );
          await connection.run(`INSERT INTO ${relation} BY NAME SELECT * FROM ${stagingName}`);
        } finally {
          await staging.drop();
        }
        await this.ensureDuckDbIndexes(options.relation, options.modelConfig);
        return;
      }
      if (options.renderIncrementalStrategySql) {
        await this.executeCustomIncrementalStrategy({
          relation: options.relation,
          sql,
          ...(options.uniqueKey === undefined ? {} : { uniqueKey: options.uniqueKey }),
          ...(options.modelConfig === undefined ? {} : { modelConfig: options.modelConfig }),
          ...(options.onSchemaChange === undefined ? {} : { onSchemaChange: options.onSchemaChange }),
          ...(options.sqlHeader === undefined ? {} : { sqlHeader: options.sqlHeader }),
          renderSql: options.renderIncrementalStrategySql,
        });
        await this.ensureDuckDbIndexes(options.relation, options.modelConfig);
        return;
      }
      throw new DbtError(`DuckDB incremental strategy ${JSON.stringify(strategy)} requires implementation support`, {
        code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
      });
    }
    throw new DbtError(`DuckDB materialization ${JSON.stringify(options.materialized)} is not implemented`, { code: "UNSUPPORTED_MATERIALIZATION" });
  }

  private async ensureDuckDbIndexes(relation: RelationParts, modelConfig?: ModelConfig): Promise<void> {
    if (this.isDuckLakeRelation(relation) || this.isIcebergRelation(relation)) return;
    const indexes = duckDbIndexConfigs(modelConfig?.indexes, relation.identifier);
    if (indexes.length === 0) return;
    const connection = this.requireConnection();
    for (const [index, config] of indexes.entries()) {
      const indexName = this.duckDbIndexName(relation, index);
      const unique = config.unique ? "UNIQUE " : "";
      const columns = config.columns.map(quoteIdentifier).join(", ");
      await connection.run(`CREATE ${unique}INDEX IF NOT EXISTS ${quoteIdentifier(indexName)} ON ${this.renderRelation(relation)} (${columns})`);
    }
  }

  private async createExternalModel(options: { relation: RelationParts; sql: string; modelConfig?: ModelConfig }): Promise<void> {
    const connection = this.requireConnection();
    const materialization = resolveDuckDbExternalMaterialization({
      modelName: options.relation.identifier,
      ...(options.modelConfig === undefined ? {} : { modelConfig: options.modelConfig }),
      ...(this.externalRoot === undefined ? {} : { externalRoot: this.externalRoot }),
    });
    const stagingName = quoteIdentifier(`__dbt_external_${randomUUID().replaceAll("-", "")}`);
    const intermediateRelation: RelationParts = {
      ...options.relation,
      identifier: `__dbt_external_view_${randomUUID().replaceAll("-", "")}`,
    };
    const backupRelation: RelationParts = {
      ...options.relation,
      identifier: `__dbt_external_backup_${randomUUID().replaceAll("-", "")}`,
    };
    let intermediateCreated = false;
    let targetBackedUp = false;
    try {
      await connection.run(`CREATE TEMP TABLE ${stagingName} AS\n${options.sql}`);
      const description = await connection.runAndReadAll(`DESCRIBE ${stagingName}`);
      const columns = (await description.getRowsJS()).map((row) => ({
        name: String(row[0] ?? ""),
        type: String(row[1] ?? ""),
      }));
      if (columns.length === 0) {
        throw new DbtError(`External model ${options.relation.identifier} must return at least one column`, { code: "EMPTY_MODEL_COLUMNS" });
      }

      let empty = false;
      if (materialization.needsSentinel) {
        const countResult = await connection.runAndReadAll(`SELECT COUNT(*) FROM ${stagingName}`);
        const count = Number((await countResult.getRowsJS())[0]?.[0] ?? 0);
        empty = count === 0;
        if (empty) await connection.run(`INSERT INTO ${stagingName} VALUES (${columns.map(() => "NULL").join(", ")})`);
      }

      if (materialization.localPath) {
        if (materialization.readLocation !== materialization.location) {
          await rm(materialization.localPath, { recursive: true, force: true });
        }
        await mkdir(path.dirname(materialization.localPath), { recursive: true });
      }
      const copyOptions = materialization.copyOptionsSql ? ` (${materialization.copyOptionsSql})` : "";
      await connection.run(`COPY ${stagingName} TO ${quoteLiteral(materialization.location)}${copyOptions}`);

      await this.createSchema(options.relation.schema ?? "main", options.relation.database ?? this.defaultDatabaseName);
      const viewQuery = renderDuckDbExternalViewQuery(materialization, columns, empty);
      const supportsRename = this.capabilitiesFor(options.relation).supportsRename;
      if (supportsRename) {
        await connection.run(`CREATE VIEW ${this.renderRelation(intermediateRelation)} AS\n${viewQuery}`);
        intermediateCreated = true;
      }
      try {
        await this.withCatalogTransaction(options.relation, async () => {
          if (supportsRename) {
            if (await this.relationExists(options.relation)) {
              await this.renameRelation(options.relation, backupRelation);
              targetBackedUp = true;
            }
            await this.renameRelation(intermediateRelation, options.relation);
          } else {
            await this.dropRelation(options.relation);
            await connection.run(`CREATE VIEW ${this.renderRelation(options.relation)} AS\n${viewQuery}`);
          }
        });
        intermediateCreated = false;
      } catch (error) {
        if (targetBackedUp && !this.capabilitiesFor(options.relation).supportsTransactions) {
          await this.renameRelation(backupRelation, options.relation).catch(() => undefined);
          targetBackedUp = false;
        }
        throw error;
      }
      if (targetBackedUp) await this.dropRelation(backupRelation);
    } finally {
      await connection.run(`DROP TABLE IF EXISTS ${stagingName}`).catch(() => undefined);
      if (intermediateCreated) await this.dropRelation(intermediateRelation).catch(() => undefined);
    }
  }

  private async executeCustomIncrementalStrategy(options: {
    relation: RelationParts;
    sql: string;
    uniqueKey?: string | string[];
    modelConfig?: ModelConfig;
    onSchemaChange?: string;
    microbatch?: DbtMicrobatchExecution;
    sqlHeader?: string;
    renderSql: DbtIncrementalStrategySqlRenderer;
  }): Promise<void> {
    const connection = this.requireConnection();
    const staging = await this.createStagingTable(options.relation, "__dbt_incremental_", options.sql, options.sqlHeader);
    const stagingName = staging.sqlName;
    const relation = this.renderRelation(options.relation);
    try {
      const stageDescription = await connection.runAndReadAll(`DESCRIBE ${stagingName}`);
      const stageColumns = (await stageDescription.getRowsJS()).map((row) => ({ name: String(row[0] ?? ""), type: String(row[1] ?? "") }));
      let targetColumns = await this.getColumnsInRelation(options.relation);
      const stageNames = new Set(stageColumns.map((column) => column.name));
      const sourceNames = new Set(stageColumns.map((column) => column.name));
      const targetNames = new Set(targetColumns.map((column) => column.name));
      const newColumns = stageColumns.filter((column) => !targetNames.has(column.name));
      const removedColumns = targetColumns.filter((column) => !sourceNames.has(column.name));
      const stageTypes = new Map(stageColumns.map((column) => [column.name, column.type.toLowerCase()]));
      const changedTypes = targetColumns.filter((column) => stageTypes.has(column.name) && stageTypes.get(column.name) !== column.type.toLowerCase());
      const schemaChange = options.onSchemaChange ?? "ignore";
      if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange)) {
        throw new DbtError(`DuckDB incremental schema change mode ${JSON.stringify(schemaChange)} is not supported`, {
          code: "UNSUPPORTED_SCHEMA_CHANGE_MODE",
        });
      }
      if (schemaChange === "fail" && (newColumns.length > 0 || removedColumns.length > 0 || changedTypes.length > 0)) {
        throw new DbtError(`Incremental model ${options.relation.identifier} has a changed column set`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
      }
      if (schemaChange === "append_new_columns" || schemaChange === "sync_all_columns") {
        await this.withDuckDbIndexesRebuilt(options.relation, options.modelConfig, async () => {
          for (const column of newColumns) await connection.run(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`);
          if (schemaChange === "sync_all_columns") {
            for (const column of changedTypes) {
              const type = stageColumns.find((entry) => entry.name === column.name)?.type;
              if (type) await connection.run(`ALTER TABLE ${relation} ALTER ${quoteIdentifier(column.name)} TYPE ${type}`);
            }
            for (const column of removedColumns) await connection.run(`ALTER TABLE ${relation} DROP COLUMN ${quoteIdentifier(column.name)}`);
          }
        });
      }
      const targetNow = await this.getColumnsInRelation(options.relation);
      targetColumns = targetNow.filter((column) => stageNames.has(column.name));
      if (targetColumns.length === 0)
        throw new DbtError(`Incremental model ${options.relation.identifier} has no shared columns with its existing table`, {
          code: "INCREMENTAL_SCHEMA_CHANGED",
        });
      const customSql = await options.renderSql({
        targetRelation: options.relation,
        tempRelation: staging.relation,
        ...(options.uniqueKey === undefined ? {} : { uniqueKey: options.uniqueKey }),
        destColumns: targetColumns,
        incrementalPredicates: resolveIncrementalPredicates(options.modelConfig),
        ...(options.microbatch === undefined ? {} : { microbatch: options.microbatch }),
      });
      await connection.run(customSql);
    } finally {
      await staging.drop();
    }
  }

  private async createContractTable(
    relation: RelationParts,
    sql: string,
    contract: DbtModelContract,
    modelConfig?: ModelConfig,
    sqlHeader?: string,
  ): Promise<void> {
    const connection = this.requireConnection();
    const staging: RelationParts = { ...relation, identifier: `__dbt_contract_${randomUUID().replaceAll("-", "")}` };
    const stagingName = this.renderRelation(staging);
    const targetName = this.renderRelation(relation);
    const columns = contract.columns.map((column) => quoteIdentifier(column.name)).join(", ");
    this.contractConstraintRelation = relation;
    let tableSchema: string;
    try {
      tableSchema = renderContractTableSchema(this, contract);
    } finally {
      this.contractConstraintRelation = undefined;
    }
    const partitionClause = this.nativePartitionClause(relation, modelConfig);
    await this.withCatalogTransaction(relation, async () => {
      if (this.capabilitiesFor(relation).supportsRename) {
        await connection.run(`CREATE TABLE ${stagingName} (\n${tableSchema}\n)${partitionClause}`);
        await this.applyDuckLakeLayout(staging, modelConfig);
        await connection.run(withSqlHeader(sqlHeader, `INSERT INTO ${stagingName} (${columns})\n${sql}`));
        if (this.capabilitiesFor(relation).supportsTransactions) {
          await this.dropRelation(relation);
          await connection.run(`ALTER TABLE ${stagingName} RENAME TO ${this.quoteRelationPart(relation.identifier, "identifier")}`);
        } else {
          const backup: RelationParts = { ...relation, identifier: `__dbt_contract_backup_${randomUUID().replaceAll("-", "")}` };
          const targetExists = await this.relationExists(relation);
          if (targetExists) await this.renameRelation(relation, backup);
          try {
            await connection.run(`ALTER TABLE ${stagingName} RENAME TO ${this.quoteRelationPart(relation.identifier, "identifier")}`);
          } catch (error) {
            if (targetExists) await this.renameRelation(backup, relation).catch(() => undefined);
            throw error;
          }
          if (targetExists) await this.dropRelation(backup);
        }
      } else {
        await this.dropRelation(relation);
        await connection.run(`CREATE TABLE ${targetName} (\n${tableSchema}\n)${partitionClause}`);
        await this.applyDuckLakeLayout(relation, modelConfig);
        await connection.run(withSqlHeader(sqlHeader, `INSERT INTO ${targetName} (${columns})\n${sql}`));
      }
    });
  }

  async createSnapshot(options: SnapshotOptions): Promise<void> {
    const connection = this.requireConnection();
    const sql = cleanSql(options.sql);
    if (!sql) throw new DbtError(`Snapshot ${options.relation.identifier} compiled to an empty query`, { code: "EMPTY_SNAPSHOT" });

    const config = options.config as ModelConfig & Record<string, unknown>;
    const staging = await this.createStagingTable(options.relation, "__dbt_snapshot_", sql);
    const stageName = staging.sqlName;
    const relation = this.renderRelation(options.relation);
    await this.createSchema(options.relation.schema ?? "main", options.relation.database ?? this.defaultDatabaseName);

    try {
      const description = await connection.runAndReadAll(`DESCRIBE ${stageName}`);
      const sourceColumns = (await description.getRowsJS()).map((row) => ({
        name: String(row[0] ?? ""),
        type: String(row[1] ?? ""),
      }));
      const snapshot = normalizeSnapshotConfig(
        config,
        sourceColumns.map((column) => column.name),
        options.relation.identifier,
      );
      await this.withCatalogTransaction(options.relation, async () => {
        if (!(await this.relationExists(options.relation))) {
          const plan = buildSnapshotSqlPlan({
            ...snapshot,
            relation,
            stage: stageName,
            sourceColumns: sourceColumns.map((column) => column.name),
            stringType: "VARCHAR",
            nullTimestamp: "CAST(NULL AS TIMESTAMP)",
            nullSafeKeyEquality: options.nullSafeKeyEquality === true,
          });
          await connection.run(plan.createTable);
        } else {
          const targetColumns = await this.getColumnsInRelation(options.relation);
          const targetNames = new Set(targetColumns.map((column) => column.name));
          const requiredMetadata = [snapshot.validFrom, snapshot.validTo, snapshot.scdId, snapshot.updatedAtColumn];
          const missingMetadata = requiredMetadata.filter((name) => !targetNames.has(name));
          if (missingMetadata.length > 0) {
            throw new DbtError(`Snapshot target ${options.relation.identifier} is missing metadata columns: ${missingMetadata.join(", ")}`, {
              code: "INVALID_SNAPSHOT_TARGET",
            });
          }
          for (const column of sourceColumns) {
            if (targetNames.has(column.name)) continue;
            await connection.run(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`);
            targetNames.add(column.name);
          }
          if (snapshot.hardDeletes === "new_record") {
            if (!targetNames.has(snapshot.isDeleted)) {
              await connection.run(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(snapshot.isDeleted)} BOOLEAN`);
            }
            await connection.run(`UPDATE ${relation} SET ${quoteIdentifier(snapshot.isDeleted)} = FALSE WHERE ${quoteIdentifier(snapshot.isDeleted)} IS NULL`);
          }
          const plan = buildSnapshotSqlPlan({
            ...snapshot,
            relation,
            stage: stageName,
            sourceColumns: sourceColumns.map((column) => column.name),
            stringType: "VARCHAR",
            nullTimestamp: "CAST(NULL AS TIMESTAMP)",
            nullSafeKeyEquality: options.nullSafeKeyEquality === true,
          });
          await connection.run(plan.closeChangedRows);
          await connection.run(plan.insertSourceRows);
          if (plan.insertDeletedRows) await connection.run(plan.insertDeletedRows);
          if (plan.closeDeletedRows) await connection.run(plan.closeDeletedRows);
        }
      });
    } finally {
      await staging.drop();
    }
  }

  async loadSeed(options: { relation: RelationParts; filePath: string; config?: ModelConfig; empty?: boolean; fullRefresh?: boolean }): Promise<void> {
    const relation = this.renderRelation(options.relation);
    const config = options.config ?? {};
    const header = config.header === false ? "false" : "true";
    const delimiter = typeof config.delimiter === "string" ? config.delimiter : ",";
    const quote = typeof config.quote === "string" ? config.quote : '"';
    const escape = typeof config.escape === "string" ? config.escape : quote;
    const readOptions = [`header = ${header}`, `delim = ${quoteLiteral(delimiter)}`, `quote = ${quoteLiteral(quote)}`, `escape = ${quoteLiteral(escape)}`];
    const columnTypesValue = config.columnTypes ?? config.column_types;
    if (typeof columnTypesValue === "object" && columnTypesValue !== null && !Array.isArray(columnTypesValue)) {
      const columns = Object.entries(columnTypesValue as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string")
        .map(([name, type]) => `${quoteLiteral(name)}: ${quoteLiteral(type)}`);
      if (columns.length > 0) readOptions.push(`types = {${columns.join(", ")}}`);
    }
    let temporarySeedPath: string | undefined;
    try {
      let seedPath = options.filePath;
      if (header === "true" && (await seedCsvNeedsNormalization(options.filePath, delimiter, quote, escape))) {
        const source = await readFile(options.filePath, "utf8");
        const normalized = normalizeSeedCsv(source, delimiter, quote, escape);
        if (normalized !== undefined) {
          temporarySeedPath = path.join(tmpdir(), `dbt-seed-${randomUUID()}.csv`);
          await writeFile(temporarySeedPath, normalized, { encoding: "utf8", flag: "wx" });
          seedPath = temporarySeedPath;
        }
      }
      const emptyFilter = options.empty ? " WHERE FALSE" : "";
      const select = `SELECT * FROM read_csv_auto(${quoteLiteral(seedPath)}, ${readOptions.join(", ")})${emptyFilter}`;
      await this.withCatalogTransaction(options.relation, async () => {
        await this.createSchema(options.relation.schema ?? "main", options.relation.database ?? this.defaultDatabaseName);
        const metadata = await this.getRelationMetadata(options.relation);
        let recreate = metadata?.type !== "table";
        if (!recreate && options.fullRefresh) {
          const connection = this.requireConnection();
          const current = await (await connection.runAndReadAll(`DESCRIBE SELECT * FROM ${relation}`)).getRowsJS();
          const incoming = await (await connection.runAndReadAll(`DESCRIBE ${select}`)).getRowsJS();
          const shape = (rows: unknown[][]) => JSON.stringify(rows.map((row) => [row[0], row[1]]));
          recreate = shape(current) !== shape(incoming);
        }
        if (recreate) {
          if (metadata) await this.dropRelation(options.relation);
          await this.requireConnection().run(`CREATE TABLE ${relation} AS ${select}`);
        } else {
          await this.requireConnection().run(`DELETE FROM ${relation}`);
          if (!options.empty) await this.requireConnection().run(`INSERT INTO ${relation} BY NAME ${select}`);
        }
      });
    } finally {
      if (temporarySeedPath) await rm(temporarySeedPath, { force: true });
    }
  }

  async relationExists(relation: RelationParts): Promise<boolean> {
    return (await this.getRelationMetadata(relation)) !== null;
  }

  async getRelationMetadata(relation: RelationParts): Promise<DbtRelationMetadata | null> {
    const database = relation.database;
    const query = database
      ? "SELECT table_type FROM information_schema.tables WHERE table_catalog = ? AND table_schema = ? AND table_name = ? LIMIT 1"
      : "SELECT table_type FROM information_schema.tables WHERE table_schema = ? AND table_name = ? LIMIT 1";
    const parameters = database ? [database, relation.schema ?? "main", relation.identifier] : [relation.schema ?? "main", relation.identifier];
    const result = await this.requireConnection().runAndReadAll(query, parameters);
    const row = (await result.getRowsJS())[0];
    if (row) {
      const tableType = String(row[0] ?? "BASE TABLE").toUpperCase();
      return { type: tableType.includes("MATERIALIZED") ? "materialized_view" : tableType.includes("VIEW") ? "view" : "table" };
    }
    const functionQuery = database
      ? "SELECT 1 FROM duckdb_functions() WHERE database_name = ? AND schema_name = ? AND function_name = ? AND function_type = 'table_macro' AND internal = false LIMIT 1"
      : "SELECT 1 FROM duckdb_functions() WHERE database_name = current_database() AND schema_name = ? AND function_name = ? AND function_type = 'table_macro' AND internal = false LIMIT 1";
    const functionParameters = database ? [database, relation.schema ?? "main", relation.identifier] : [relation.schema ?? "main", relation.identifier];
    const functionResult = await this.requireConnection().runAndReadAll(functionQuery, functionParameters);
    return (await functionResult.getRowsJS())[0] ? { type: "table_function" } : null;
  }

  async listRelationsInSchema(schema: Pick<RelationParts, "database" | "schema">): Promise<DbtCachedRelation[]> {
    const database = schema.database;
    const query = database
      ? "SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_catalog = ? AND table_schema = ?"
      : "SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema = ?";
    const parameters = database ? [database, schema.schema ?? "main"] : [schema.schema ?? "main"];
    const result = await this.requireConnection().runAndReadAll(query, parameters);
    const rows = await result.getRowsJS();
    const relations = rows.flatMap((row) => {
      const tableSchema = String(row[0] ?? "");
      const identifier = String(row[1] ?? "");
      if (!tableSchema || !identifier) return [];
      const tableType = String(row[2] ?? "BASE TABLE").toUpperCase();
      return [
        {
          database: database ?? null,
          schema: tableSchema,
          identifier,
          type: tableType.includes("MATERIALIZED") ? "materialized_view" : tableType.includes("VIEW") ? "view" : "table",
        },
      ];
    });
    const functionQuery = database
      ? "SELECT schema_name, function_name FROM duckdb_functions() WHERE database_name = ? AND schema_name = ? AND function_type = 'table_macro' AND internal = false"
      : "SELECT schema_name, function_name FROM duckdb_functions() WHERE database_name = current_database() AND schema_name = ? AND function_type = 'table_macro' AND internal = false";
    const functionParameters = database ? [database, schema.schema ?? "main"] : [schema.schema ?? "main"];
    const functionResult = await this.requireConnection().runAndReadAll(functionQuery, functionParameters);
    for (const row of await functionResult.getRowsJS()) {
      const tableSchema = String(row[0] ?? "");
      const identifier = String(row[1] ?? "");
      if (tableSchema && identifier) relations.push({ database: database ?? null, schema: tableSchema, identifier, type: "table_function" });
    }
    return relations;
  }

  async getColumnsInRelation(relation: RelationParts): Promise<DbtAdapterColumn[]> {
    const database = relation.database;
    const query = database
      ? "SELECT column_name, data_type FROM information_schema.columns WHERE table_catalog = ? AND table_schema = ? AND table_name = ? ORDER BY ordinal_position"
      : "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position";
    const parameters = database ? [database, relation.schema ?? "main", relation.identifier] : [relation.schema ?? "main", relation.identifier];
    const result = await this.requireConnection().runAndReadAll(query, parameters);
    const rows = await result.getRowsJS();
    if (rows.length > 0) return rows.map((row) => ({ name: String(row[0] ?? ""), type: String(row[1] ?? "") }));
    const functionQuery = database
      ? "SELECT parameters FROM duckdb_functions() WHERE database_name = ? AND schema_name = ? AND function_name = ? AND function_type = 'table_macro' AND internal = false LIMIT 1"
      : "SELECT parameters FROM duckdb_functions() WHERE database_name = current_database() AND schema_name = ? AND function_name = ? AND function_type = 'table_macro' AND internal = false LIMIT 1";
    const functionParameters = database ? [database, relation.schema ?? "main", relation.identifier] : [relation.schema ?? "main", relation.identifier];
    const functionResult = await this.requireConnection().runAndReadAll(functionQuery, functionParameters);
    const functionRow = (await functionResult.getRowsJS())[0];
    const macroParameters = functionRow?.[0];
    if (!functionRow || (Array.isArray(macroParameters) && macroParameters.length > 0)) return [];
    const described = await this.requireConnection().runAndReadAll(`DESCRIBE SELECT * FROM ${this.renderRelation(relation)}()`);
    return (await described.getRowsJS()).map((row) => ({ name: String(row[0] ?? ""), type: String(row[1] ?? "") }));
  }

  async getColumnsInQuery(sql: string, sqlHeader?: string): Promise<DbtAdapterColumn[]> {
    const query = cleanSql(sql);
    if (!query) throw new DbtError("Cannot inspect an empty model query", { code: "EMPTY_MODEL" });
    const result = await this.requireConnection().runAndReadAll(withSqlHeader(sqlHeader, `DESCRIBE ${query}`));
    return (await result.getRowsJS()).map((row) => ({ name: String(row[0] ?? ""), type: String(row[1] ?? "") }));
  }

  private requireConnection(): DuckDBConnection {
    if (!this.connection) throw new DbtError("The DuckDB adapter is not connected", { code: "ADAPTER_NOT_CONNECTED" });
    return this.connection;
  }
}
