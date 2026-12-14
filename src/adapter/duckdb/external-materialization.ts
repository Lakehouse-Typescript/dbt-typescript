import path from "node:path";
import { fileURLToPath } from "node:url";
import { DbtError } from "../../core/errors.js";
import type { DbtAdapterColumn, ModelConfig } from "../../core/types.js";

export type DuckDbExternalFormat = "csv" | "json" | "parquet";

export interface DuckDbExternalMaterialization {
  location: string;
  localPath?: string;
  format: DuckDbExternalFormat;
  copyOptions: Record<string, unknown>;
  copyOptionsSql: string;
  readLocation: string;
  readOptions: Record<string, unknown>;
  partitionColumns: string[];
  needsSentinel: boolean;
  csvHeader: boolean;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function invalidConfig(message: string): DbtError {
  return new DbtError(message, { code: "INVALID_MODEL_CONFIG" });
}

function mapping(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidConfig(`DuckDB external ${name} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function normalizeOptions(value: unknown, name: string): Record<string, unknown> {
  const source = mapping(value, name);
  const options: Record<string, unknown> = {};
  for (const [originalKey, optionValue] of Object.entries(source)) {
    const key = originalKey.trim().toLowerCase();
    if (!/^[a-z_][a-z0-9_]*$/.test(key)) {
      throw invalidConfig(`DuckDB external ${name} option ${JSON.stringify(originalKey)} is not a valid option name`);
    }
    if (Object.hasOwn(options, key)) {
      throw invalidConfig(`DuckDB external ${name} sets option ${JSON.stringify(key)} more than once`);
    }
    options[key] = optionValue;
  }
  return options;
}

function renderOptionValue(value: unknown, name: string): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidConfig(`DuckDB external ${name} must be a finite number`);
    return String(value);
  }
  if (typeof value === "string") return quoteLiteral(value);
  if (Array.isArray(value)) return `[${value.map((item) => renderOptionValue(item, name)).join(", ")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>);
    return `{${entries.map(([key, item]) => `${quoteLiteral(key)}: ${renderOptionValue(item, name)}`).join(", ")}}`;
  }
  throw invalidConfig(`DuckDB external ${name} contains an unsupported option value`);
}

function parsePartitionColumns(value: unknown): string[] {
  if (value === undefined || value === null || value === false || value === "") return [];
  const columns = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value
          .trim()
          .replace(/^\((.*)\)$/, "$1")
          .split(",")
      : undefined;
  if (!columns || columns.some((column) => typeof column !== "string" || !column.trim())) {
    throw invalidConfig("DuckDB external options.partition_by must be a column name or list of column names");
  }
  return columns.map((column) =>
    String(column)
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .replaceAll('""', '"'),
  );
}

function optionBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string")
    return !["false", "0", "f", "no", "n", "off", ""].includes(
      value
        .trim()
        .replace(/^['"]|['"]$/g, "")
        .toLowerCase(),
    );
  return Boolean(value);
}

function hasUriScheme(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

function joinRoot(root: string, fileName: string): string {
  if (hasUriScheme(root)) return `${root.replace(/\/+$/, "")}/${fileName.replace(/^\/+/, "")}`;
  return path.resolve(root, fileName);
}

function localFilePath(location: string): string | undefined {
  if (location.startsWith("file://")) return fileURLToPath(location);
  if (hasUriScheme(location)) return undefined;
  return path.resolve(location);
}

function extensionOf(location: string): string {
  const cleanLocation = location.split(/[?#]/, 1)[0] ?? location;
  const filename = cleanLocation.slice(cleanLocation.lastIndexOf("/") + 1).toLowerCase();
  const suffix = path.posix.extname(filename);
  if (suffix === ".gz" || suffix === ".zst") {
    return path.posix.extname(filename.slice(0, -suffix.length)).slice(1);
  }
  return suffix.slice(1);
}

function resolveFormat(value: unknown, location: string | undefined, options: Record<string, unknown>): DuckDbExternalFormat {
  const configuredFormat = value ?? options.format;
  const inferredFormat = location ? extensionOf(location) : undefined;
  const candidate = configuredFormat === undefined ? inferredFormat || (location && options.delimiter !== undefined ? "csv" : "parquet") : configuredFormat;
  if (typeof candidate !== "string" || !["csv", "json", "parquet"].includes(candidate.toLowerCase())) {
    throw invalidConfig(`DuckDB external format must be csv, json, or parquet; received ${JSON.stringify(candidate)}`);
  }
  return candidate.toLowerCase() as DuckDbExternalFormat;
}

function resolveReadOptions(format: DuckDbExternalFormat, config: Record<string, unknown>, copyOptions: Record<string, unknown>): Record<string, unknown> {
  const configKey = `${format}_read_options`;
  const defaults: Record<DuckDbExternalFormat, Record<string, unknown>> = {
    csv: { auto_detect: true },
    json: { auto_detect: true },
    parquet: { union_by_name: false },
  };
  const readOptions = { ...defaults[format], ...normalizeOptions(config[configKey], `${configKey}`) };
  if (format === "csv") {
    const delimiter = copyOptions.delimiter ?? copyOptions.delim ?? copyOptions.sep;
    if (delimiter !== undefined && readOptions.delim === undefined && readOptions.delimiter === undefined && readOptions.sep === undefined) {
      readOptions.delim = delimiter;
    }
    for (const key of ["quote", "escape", "header", "dateformat", "timestampformat"]) {
      if (copyOptions[key] !== undefined && readOptions[key] === undefined) readOptions[key] = copyOptions[key];
    }
    if (copyOptions.null !== undefined && readOptions.nullstr === undefined) readOptions.nullstr = copyOptions.null;
  }
  if ((format === "csv" || format === "json") && copyOptions.compression !== undefined && readOptions.compression === undefined) {
    readOptions.compression = copyOptions.compression;
  }
  return readOptions;
}

function compressedExtension(format: DuckDbExternalFormat, copyOptions: Record<string, unknown>): string {
  const configuredExtension = copyOptions.file_extension;
  const extension = typeof configuredExtension === "string" ? configuredExtension.replace(/^\./, "") : format;
  if (format !== "csv" && format !== "json") return `.${extension}`;
  const compression = String(copyOptions.compression ?? "")
    .replace(/^['"]|['"]$/g, "")
    .toLowerCase();
  const suffix = compression === "gzip" ? ".gz" : compression === "zstd" ? ".zst" : "";
  return `.${extension}${extension.endsWith(suffix) ? "" : suffix}`;
}

function externalReadLocation(location: string, format: DuckDbExternalFormat, copyOptions: Record<string, unknown>, partitionColumns: string[]): string {
  const multiFile =
    partitionColumns.length > 0 ||
    optionBoolean(copyOptions.per_thread_output) ||
    copyOptions.file_size_bytes !== undefined ||
    copyOptions.row_groups_per_file !== undefined;
  if (!multiFile) return location;
  const globs = [location, "*", ...partitionColumns.map(() => "*")];
  return `${globs.join("/")}${compressedExtension(format, copyOptions)}`;
}

export function resolveDuckDbExternalMaterialization(options: {
  modelConfig?: ModelConfig;
  externalRoot?: string;
  modelName: string;
}): DuckDbExternalMaterialization {
  const config = (options.modelConfig ?? {}) as Record<string, unknown>;
  const configuredWriteOptions = normalizeOptions(config.options, "options");
  if (config.delimiter !== undefined && typeof config.delimiter !== "string") {
    throw invalidConfig("DuckDB external delimiter must be a string");
  }
  const configuredLocation = config.location;
  if (configuredLocation !== undefined && (typeof configuredLocation !== "string" || !configuredLocation.trim())) {
    throw invalidConfig("DuckDB external location must be a non-empty string");
  }
  const locationBeforeDefault = typeof configuredLocation === "string" ? configuredLocation.trim() : undefined;
  const formatOptions = config.delimiter === undefined ? configuredWriteOptions : { ...configuredWriteOptions, delimiter: config.delimiter };
  const format = resolveFormat(config.format, locationBeforeDefault, formatOptions);
  if (
    config.format !== undefined &&
    configuredWriteOptions.format !== undefined &&
    String(config.format).toLowerCase() !== String(configuredWriteOptions.format).toLowerCase()
  ) {
    throw invalidConfig("DuckDB external format conflicts with options.format");
  }

  const writeOptions: Record<string, unknown> = { ...configuredWriteOptions };
  const topLevelDelimiter = config.delimiter;
  if (topLevelDelimiter !== undefined) {
    if (typeof topLevelDelimiter !== "string") throw invalidConfig("DuckDB external delimiter must be a string");
    if (writeOptions.delimiter !== undefined && writeOptions.delimiter !== topLevelDelimiter) {
      throw invalidConfig("DuckDB external delimiter conflicts with options.delimiter");
    }
    writeOptions.delimiter = topLevelDelimiter;
  }
  let location = locationBeforeDefault;
  if (!location) {
    const root = options.externalRoot?.trim() || process.cwd();
    const fileName = writeOptions.partition_by === undefined ? `${options.modelName}.${format}` : options.modelName;
    location = joinRoot(root, fileName);
  } else if (!hasUriScheme(location)) {
    location = path.resolve(location);
  }

  const lowerLocation = location.toLowerCase();
  const inferredCompression =
    format !== "parquet" && /\.(csv|json)\.gz(?:[?#].*)?$/.test(lowerLocation)
      ? "gzip"
      : format !== "parquet" && /\.(csv|json)\.zst(?:[?#].*)?$/.test(lowerLocation)
        ? "zstd"
        : undefined;
  if (inferredCompression && writeOptions.compression === undefined && format !== "parquet") {
    writeOptions.compression = inferredCompression;
  }
  writeOptions.format = format;
  if (format === "csv" && writeOptions.header === undefined) writeOptions.header = true;
  const partitionColumns = parsePartitionColumns(writeOptions.partition_by);
  if (writeOptions.partition_by !== undefined && partitionColumns.length === 0) {
    throw invalidConfig("DuckDB external options.partition_by must include at least one column name");
  }
  if (partitionColumns.length > 0) {
    writeOptions.partition_by = `(${partitionColumns.map(quoteIdentifier).join(", ")})`;
  }
  const copyOptionsSql = Object.entries(writeOptions)
    .map(([key, value]) => {
      const rendered = key === "partition_by" ? String(value) : renderOptionValue(value, `options.${key}`);
      return `${key.toUpperCase()} ${rendered}`;
    })
    .join(", ");
  const readOptions = resolveReadOptions(format, config, writeOptions);
  const readLocation = externalReadLocation(location, format, writeOptions, partitionColumns);
  const localPath = localFilePath(location);
  const multiFile = readLocation !== location;
  return {
    location,
    ...(localPath === undefined ? {} : { localPath }),
    format,
    copyOptions: writeOptions,
    copyOptionsSql,
    readLocation,
    readOptions,
    partitionColumns,
    needsSentinel: format !== "parquet" || multiFile,
    csvHeader: format !== "csv" || optionBoolean(writeOptions.header),
  };
}

export function renderDuckDbExternalViewQuery(materialization: DuckDbExternalMaterialization, columns: DbtAdapterColumn[], empty: boolean): string {
  const reader = materialization.format === "parquet" ? "read_parquet" : materialization.format === "json" ? "read_json" : "read_csv";
  const readOptions = { ...materialization.readOptions };
  if (materialization.format === "csv" && !materialization.csvHeader && readOptions.names === undefined) {
    const partitionNames = new Set(materialization.partitionColumns.map((column) => column.toLowerCase()));
    readOptions.names = columns.filter((column) => !partitionNames.has(column.name.toLowerCase())).map((column) => column.name);
  }
  const optionsSql = Object.entries(readOptions).map(([key, value]) => `${key} = ${renderOptionValue(value, `${reader}.${key}`)}`);
  const from = `${reader}(${quoteLiteral(materialization.readLocation)}${optionsSql.length ? `, ${optionsSql.join(", ")}` : ""})`;
  const emptyFilter = empty && columns.length > 0 ? `\nWHERE ${columns.map((column) => `${quoteIdentifier(column.name)} IS NOT NULL`).join(" AND ")}` : "";
  return `SELECT * FROM ${from}${emptyFilter}`;
}
