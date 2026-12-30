import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import { DbtError } from "../core/errors.js";
import { yamlToJS } from "../core/yaml.js";
import type { DbtCatalogDefinition, DbtSourceNode, ModelConfig } from "../core/types.js";

export const CATALOG_TYPES = [
  "horizon",
  "glue",
  "s3_tables",
  "biglake_metastore",
  "unity",
  "hive_metastore",
  "ducklake",
  "local_filesystem",
  "iceberg_rest",
] as const;
const CATALOG_TYPE_SET = new Set<string>(CATALOG_TYPES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapping(value: unknown, label: string, filePath: string): Record<string, unknown> {
  if (!isRecord(value)) throw new DbtError(label + " must be a mapping", { code: "INVALID_CATALOGS", filePath });
  return value;
}

function nonEmptyString(value: unknown, label: string, filePath: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DbtError(label + " must be a non-empty string", { code: "INVALID_CATALOGS", filePath });
  }
  return value.trim();
}

function catalogType(value: unknown, label: string, filePath: string, allowLegacyBuiltIn = false): string {
  const type = nonEmptyString(value, label, filePath);
  if (allowLegacyBuiltIn && type === "built_in") return "horizon";
  if (!CATALOG_TYPE_SET.has(type)) {
    throw new DbtError(label + " must be one of " + CATALOG_TYPES.join(", "), { code: "INVALID_CATALOGS", filePath });
  }
  return type;
}

function adapterConfigs(value: unknown, filePath: string, label: string): Record<string, Record<string, unknown>> {
  if (value === undefined || value === null) return {};
  const config = mapping(value, label, filePath);
  const result: Record<string, Record<string, unknown>> = {};
  for (const [adapter, adapterConfig] of Object.entries(config)) {
    if (adapter.trim().length === 0) throw new DbtError(label + " adapter names must be non-empty strings", { code: "INVALID_CATALOGS", filePath });
    result[adapter] = mapping(adapterConfig, label + "." + adapter, filePath);
  }
  return result;
}

function parseV2Catalogs(value: unknown, filePath: string): DbtCatalogDefinition[] {
  const root = mapping(value, "catalogs.yml", filePath);
  const unexpectedKey = Object.keys(root).find((key) => key !== "catalogs");
  if (unexpectedKey !== undefined)
    throw new DbtError("Unexpected top-level key " + JSON.stringify(unexpectedKey) + " in catalogs.yml", { code: "INVALID_CATALOGS", filePath });
  if (!Array.isArray(root.catalogs)) throw new DbtError("catalogs.yml catalogs must be a list", { code: "INVALID_CATALOGS", filePath });
  return root.catalogs.map((entry, index) => {
    const label = "catalogs[" + index + "]";
    const catalog = mapping(entry, label, filePath);
    const unexpected = Object.keys(catalog).find((key) => !["name", "type", "table_format", "config"].includes(key));
    if (unexpected !== undefined) throw new DbtError("Unexpected key " + JSON.stringify(unexpected) + " in " + label, { code: "INVALID_CATALOGS", filePath });
    const name = nonEmptyString(catalog.name, label + ".name", filePath);
    const type = catalogType(catalog.type, label + ".type", filePath);
    const tableFormat = nonEmptyString(catalog.table_format, label + ".table_format", filePath);
    return {
      name,
      type,
      tableFormat,
      config: adapterConfigs(catalog.config, filePath, label + ".config"),
      originalFilePath: filePath,
    };
  });
}

function parseLegacyCatalogs(value: unknown, filePath: string, adapterType?: string): DbtCatalogDefinition[] {
  const root = mapping(value, "catalogs.yml", filePath);
  const unexpectedKey = Object.keys(root).find((key) => key !== "catalogs");
  if (unexpectedKey !== undefined)
    throw new DbtError("Unexpected top-level key " + JSON.stringify(unexpectedKey) + " in catalogs.yml", { code: "INVALID_CATALOGS", filePath });
  if (!Array.isArray(root.catalogs)) throw new DbtError("catalogs.yml catalogs must be a list", { code: "INVALID_CATALOGS", filePath });
  return root.catalogs.map((entry, index) => {
    const label = "catalogs[" + index + "]";
    const catalog = mapping(entry, label, filePath);
    const unexpected = Object.keys(catalog).find((key) => !["name", "active_write_integration", "write_integrations"].includes(key));
    if (unexpected !== undefined) throw new DbtError("Unexpected key " + JSON.stringify(unexpected) + " in " + label, { code: "INVALID_CATALOGS", filePath });
    const name = nonEmptyString(catalog.name, label + ".name", filePath);
    const activeName = nonEmptyString(catalog.active_write_integration, label + ".active_write_integration", filePath);
    if (!Array.isArray(catalog.write_integrations)) throw new DbtError(label + ".write_integrations must be a list", { code: "INVALID_CATALOGS", filePath });
    const integrationsByName = new Map<string, Record<string, unknown>>();
    catalog.write_integrations.forEach((value, integrationIndex) => {
      const integrationLabel = label + ".write_integrations[" + integrationIndex + "]";
      const integration = mapping(value, integrationLabel, filePath);
      const integrationName = nonEmptyString(integration.name, integrationLabel + ".name", filePath);
      if (integrationsByName.has(integrationName))
        throw new DbtError("Duplicate write integration " + JSON.stringify(integrationName) + " in " + label, { code: "INVALID_CATALOGS", filePath });
      integrationsByName.set(integrationName, integration);
    });
    const activeIntegration = integrationsByName.get(activeName);
    if (!activeIntegration)
      throw new DbtError(label + ".active_write_integration references unknown integration " + JSON.stringify(activeName), {
        code: "INVALID_CATALOGS",
        filePath,
      });
    const type = catalogType(activeIntegration.catalog_type, label + ".write_integrations[" + activeName + "].catalog_type", filePath, true);
    const tableFormat = nonEmptyString(activeIntegration.table_format, label + ".write_integrations[" + activeName + "].table_format", filePath);
    const properties = Object.fromEntries(
      Object.entries(activeIntegration).filter(([key]) => !["name", "catalog_type", "table_format", "adapter_properties"].includes(key)),
    );
    const explicitProperties =
      activeIntegration.adapter_properties === undefined
        ? {}
        : mapping(activeIntegration.adapter_properties, label + ".write_integrations[" + activeName + "].adapter_properties", filePath);
    const propertyConfig = { ...properties, ...explicitProperties };
    if (propertyConfig.catalog_database === undefined && typeof propertyConfig.catalog_linked_database === "string") {
      propertyConfig.catalog_database = propertyConfig.catalog_linked_database;
    }
    return {
      name,
      type,
      tableFormat,
      config: { [adapterType ?? "default"]: propertyConfig },
      originalFilePath: filePath,
    };
  });
}

export async function readCatalogs(options: {
  projectRoot: string;
  useV2: boolean;
  adapterType?: string;
  render: (source: string, filePath: string) => string;
}): Promise<DbtCatalogDefinition[]> {
  const filePath = path.join(options.projectRoot, "catalogs.yml");
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const rendered = options.render(source, filePath);
  const document = parseDocument(rendered, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_CATALOGS", filePath });
  }
  const value = yamlToJS(() => document.toJS(), { code: "INVALID_CATALOGS", filePath });
  const catalogs = options.useV2 ? parseV2Catalogs(value, filePath) : parseLegacyCatalogs(value, filePath, options.adapterType);
  const names = new Set<string>();
  for (const catalog of catalogs) {
    if (names.has(catalog.name))
      throw new DbtError("Catalog " + JSON.stringify(catalog.name) + " is defined more than once", { code: "INVALID_CATALOGS", filePath });
    names.add(catalog.name);
  }
  return catalogs;
}

export function sourceCatalogReferenceName(source: DbtSourceNode): string | undefined {
  const config = source.config;
  const warehouseConfig = config.__warehouse_specific_config__ ?? config.warehouseSpecificConfig;
  const value = config.catalog_name ?? config.catalogName ?? (isRecord(warehouseConfig) ? warehouseConfig.catalog_name : undefined);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function resolveSourceCatalog(
  source: DbtSourceNode,
  catalogs: readonly DbtCatalogDefinition[],
  adapterType: string | undefined,
): { database?: string; schema?: string } {
  const name = sourceCatalogReferenceName(source);
  if (!name) {
    return {};
  }
  if (adapterType !== "duckdb") {
    return { database: name };
  }
  const catalog = catalogs.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
  const config = catalog?.config.duckdb ?? catalog?.config.default;
  const attachAs = typeof config?.attach_as === "string" ? config.attach_as.trim() : undefined;
  const schema = typeof config?.default_schema === "string" ? config.default_schema.trim() : undefined;
  return { database: attachAs || name, ...(schema && !source.schemaExplicit ? { schema } : {}) };
}

export function resolveCatalogModelConfig(
  config: ModelConfig,
  catalogs: readonly DbtCatalogDefinition[],
  adapterType: string | undefined,
  filePath: string,
): ModelConfig {
  const catalogName = config.catalog_name ?? config.catalogName;
  if (catalogName === undefined || catalogName === null) return config;
  if (typeof catalogName !== "string" || catalogName.trim().length === 0) {
    throw new DbtError("catalog_name must be a non-empty catalog name", { code: "INVALID_CATALOG_REFERENCE", filePath });
  }
  const selectedName = catalogName.trim();
  const catalog = catalogs.find((entry) => entry.name === selectedName);
  if (!catalog) throw new DbtError("Model references unknown catalog " + JSON.stringify(selectedName), { code: "CATALOG_NOT_FOUND", filePath });
  const adapterConfig = catalog.config[adapterType ?? ""] ?? catalog.config.default ?? {};
  const resolved: ModelConfig = {
    ...adapterConfig,
    table_format: catalog.tableFormat,
    catalog_type: catalog.type,
    ...config,
  };
  resolved.catalog_name = selectedName;
  resolved.catalog_type = catalog.type;
  const catalogDatabase = Object.hasOwn(adapterConfig, "catalog_database") ? adapterConfig.catalog_database : adapterConfig.catalog_linked_database;
  if (catalogDatabase !== undefined) {
    if (typeof catalogDatabase !== "string" || catalogDatabase.trim().length === 0) {
      throw new DbtError("Catalog " + JSON.stringify(selectedName) + " catalog_database must be a non-empty string", {
        code: "INVALID_CATALOG_CONFIG",
        filePath: catalog.originalFilePath,
      });
    }
    resolved.catalog_database = catalogDatabase.trim();
    resolved.database = catalogDatabase.trim();
  }
  if (adapterType === "duckdb") {
    if (catalog.type === "local_filesystem") {
      throw new DbtError(`DuckDB model catalog ${JSON.stringify(selectedName)} must use an Iceberg catalog or DuckLake`, {
        code: "INVALID_CATALOG_CONFIG",
        filePath,
      });
    }
    const duckdbConfig = catalog.config.duckdb ?? catalog.config.default;
    if (!duckdbConfig) {
      throw new DbtError(`Catalog ${JSON.stringify(selectedName)} requires a duckdb config block for DuckDB models`, {
        code: "INVALID_CATALOG_CONFIG",
        filePath: catalog.originalFilePath,
      });
    }
    const attachAs = duckdbConfig.attach_as;
    if (attachAs !== undefined && (typeof attachAs !== "string" || attachAs.trim().length === 0)) {
      throw new DbtError(`Catalog ${JSON.stringify(selectedName)} attach_as must be a non-empty string`, {
        code: "INVALID_CATALOG_CONFIG",
        filePath: catalog.originalFilePath,
      });
    }
    resolved.database = typeof attachAs === "string" ? attachAs.trim() : selectedName;
    const defaultSchema = duckdbConfig.default_schema;
    if (config.schema === undefined && defaultSchema !== undefined) {
      if (typeof defaultSchema !== "string" || defaultSchema.trim().length === 0) {
        throw new DbtError(`Catalog ${JSON.stringify(selectedName)} default_schema must be a non-empty string`, {
          code: "INVALID_CATALOG_CONFIG",
          filePath: catalog.originalFilePath,
        });
      }
      resolved.schema = defaultSchema.trim();
    }
  }
  return resolved;
}
