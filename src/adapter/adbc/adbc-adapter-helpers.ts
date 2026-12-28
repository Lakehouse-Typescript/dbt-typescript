import { RecordBatch, Table, type DataType, type Schema } from "arrow-typescript";
import type { AdbcConnection as DriverConnection } from "@apache-arrow/adbc-driver-manager";
import { parseDocument } from "yaml";
import { DbtError } from "../../core/errors.js";
import { resolveDbtCdnAdbcDriverForAdapter } from "./driver-installer.js";
import { baseAdbcConnectOptions, enabled, isTrinoCompatible, mapping, optionMap, stringValue, type AdbcWarehouse } from "./adbc-profile-options.js";
import { parseSeedCsvRows, trimTrailingEmptySeedColumns } from "../seed-csv.js";
import type { DatabricksHttpMethod } from "./databricks-python-jobs.js";
import type { DbtProfile, ModelConfig, QueryResult } from "../../core/types.js";

export const ADBC_DEFAULT_MAX_CONCURRENT_NODES = 48;
export const separatelyExecutedSqlHeader = "|SEPARATEMEPLEASE|";

export interface CsvTable {
  columns: string[];
  rows: string[][];
}

export interface SnowflakeDynamicTableConfig {
  iceberg: boolean;
  warehouse: string;
  warehouseParameter: string;
  scheduler: "ENABLE" | "DISABLE";
  targetLag?: string;
  initializationWarehouse?: string;
  refreshMode: "AUTO" | "FULL" | "INCREMENTAL";
  initialize: "ON_CREATE" | "ON_SCHEDULE";
  clusterBy?: string[];
  immutableWhere?: string;
  transient: boolean;
  transientExplicit: boolean;
  copyGrants: boolean;
  onConfigurationChange: "apply" | "continue" | "fail";
  externalVolume?: string;
  baseLocation?: string;
  icebergVersion?: number;
}

export interface SnowflakeDynamicTableState {
  targetLag?: string;
  warehouse?: string;
  initializationWarehouse?: string;
  initializationWarehouseKnown?: boolean;
  scheduler?: string;
  refreshMode?: string;
  clusterBy?: string;
  immutableWhere?: string;
  transient?: boolean;
  transientKnown?: boolean;
  externalVolume?: string;
  externalVolumeKnown?: boolean;
  baseLocation?: string;
  baseLocationKnown?: boolean;
  icebergVersion?: number;
  icebergVersionKnown?: boolean;
}

export interface SnowflakeInteractiveTableConfig {
  clusterBy: string[];
  targetLag?: string;
  warehouse?: string;
  initializationWarehouse?: string;
  onConfigurationChange: "apply" | "continue" | "fail";
}

export interface SnowflakeInteractiveTableState {
  targetLag?: string;
  refreshWarehouse?: string;
  initializationWarehouse?: string;
  clusterBy?: string;
  refreshWarehouseKnown: boolean;
  initializationWarehouseKnown: boolean;
  clusterByKnown: boolean;
}

export interface DatabricksRefreshSchedule {
  mode: "manual" | "cron" | "every" | "on_update";
  cron?: string;
  timeZoneValue?: string;
  every?: string;
  atMostEvery?: string;
}

export interface DatabricksLakeflowRelationConfig {
  partitionBy: string[];
  liquidClusteredBy: string[];
  autoLiquidCluster: boolean;
  tblproperties: Record<string, string>;
  tags: Record<string, string>;
  schedule: DatabricksRefreshSchedule;
  onConfigurationChange: "apply" | "continue" | "fail";
}

export interface DatabricksLakeflowRelationState {
  query: string;
  partitionBy: string[];
  liquidClusteredBy: string[];
  autoLiquidCluster: boolean;
  tblproperties: Map<string, string>;
  tags: Map<string, string>;
  schedule: DatabricksRefreshSchedule;
}

export interface BigQueryMaterializedViewConfig {
  onConfigurationChange: "apply" | "continue" | "fail";
  enableRefresh: boolean;
  refreshIntervalMinutes?: number;
  maxStaleness?: { sql: string; signature: string };
  partitionBy?: { sql: string; signature: string };
  clusterBy: string[];
  description?: string;
  labels: Record<string, string>;
  resourceTags: Record<string, string>;
  hoursToExpiration?: number;
  kmsKeyName?: string;
}

export function stringMap(value: unknown, description: string): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new DbtError(`BigQuery ${description} must be a mapping of strings`, { code: "INVALID_MODEL_CONFIG" });
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.some(([, entry]) => typeof entry !== "string")) {
    throw new DbtError(`BigQuery ${description} values must be strings`, { code: "INVALID_MODEL_CONFIG" });
  }
  return Object.fromEntries(entries as Array<[string, string]>);
}

export function isIgnorableBigQuerySchemaCreationPermissionError(error: unknown): boolean {
  const messages: string[] = [];
  const statuses: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current) && messages.length < 5) {
    seen.add(current);
    const entry = mapping(current);
    if (typeof entry.message === "string") messages.push(entry.message);
    statuses.push(entry.status, entry.statusCode, entry.code);
    current = entry.cause;
  }
  const details = messages.join("\n").toLowerCase();
  const isForbidden =
    statuses.some(
      (status) => status === 403 || status === "403" || status === 14 || (typeof status === "string" && /^(?:permission_denied|unauthorized)$/i.test(status)),
    ) || /\b403\b|permission_denied/i.test(details);
  const isSchemaAccessError = /bigquery\.datasets\.create|vpc[\s-]?service\s*controls|policyviolation/i.test(details);
  return isForbidden && isSchemaAccessError;
}

export function sortedStringMap(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(mapping(value))
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

export function bigQueryIntervalSignature(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const normalized = value.trim();
  const serialized = /^(-?\d+)-(\d+)\s+(-?\d+)\s+(-?\d+):(\d+):([\d.]+)$/.exec(normalized);
  if (serialized) {
    const months = Number(serialized[1]) * 12 + Number(serialized[2]);
    const days = Number(serialized[3]);
    const seconds = Number(serialized[4]) * 3600 + Number(serialized[5]) * 60 + Number(serialized[6]);
    return `${months}/${days}/${seconds}`;
  }

  const literal =
    /^INTERVAL\s+(?:"([^"]+)"|'([^']+)'|([+-]?(?:\d+(?:\.\d*)?|\.\d+)))\s+(YEAR|MONTH|DAY|HOUR|MINUTE|SECOND)(?:\s+TO\s+(YEAR|MONTH|DAY|HOUR|MINUTE|SECOND))?$/i.exec(
      normalized,
    );
  if (!literal) {
    throw new DbtError("BigQuery max_staleness must be a GoogleSQL INTERVAL literal", { code: "INVALID_MODEL_CONFIG" });
  }

  const amount = literal[1] ?? literal[2] ?? literal[3] ?? "";
  const start = (literal[4] ?? "").toUpperCase();
  const end = literal[5]?.toUpperCase();
  let months = 0;
  let days = 0;
  let seconds = 0;
  if (!end) {
    const numeric = Number(amount);
    if (!Number.isFinite(numeric)) throw new DbtError("BigQuery max_staleness contains an invalid interval value", { code: "INVALID_MODEL_CONFIG" });
    if (start === "YEAR") months = numeric * 12;
    else if (start === "MONTH") months = numeric;
    else if (start === "DAY") days = numeric;
    else if (start === "HOUR") seconds = numeric * 3600;
    else if (start === "MINUTE") seconds = numeric * 60;
    else seconds = numeric;
  } else if (start === "YEAR" && end === "MONTH") {
    const parts = /^(-?\d+)-(\d+)$/.exec(amount);
    if (!parts) throw new DbtError("BigQuery max_staleness contains an invalid year-to-month interval", { code: "INVALID_MODEL_CONFIG" });
    months = Number(parts[1]) * 12 + Number(parts[2]);
  } else {
    let parts: RegExpExecArray | null = null;
    if (start === "DAY" && end === "SECOND") {
      parts = /^(-?\d+)\s+(\d+):(\d+):([\d.]+)$/.exec(amount);
      if (parts) {
        days = Number(parts[1]);
        seconds = Number(parts[2]) * 3600 + Number(parts[3]) * 60 + Number(parts[4]);
      }
    } else if (start === "HOUR" && end === "SECOND") {
      parts = /^(-?\d+):(\d+):([\d.]+)$/.exec(amount);
      if (parts) seconds = Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
    } else if (start === "MINUTE" && end === "SECOND") {
      parts = /^(-?\d+):([\d.]+)$/.exec(amount);
      if (parts) seconds = Number(parts[1]) * 60 + Number(parts[2]);
    }
    if (!parts) throw new DbtError("BigQuery max_staleness uses an unsupported interval range", { code: "INVALID_MODEL_CONFIG" });
  }
  if (![months, days, seconds].every(Number.isFinite)) {
    throw new DbtError("BigQuery max_staleness contains an invalid interval value", { code: "INVALID_MODEL_CONFIG" });
  }
  return `${months}/${days}/${seconds}`;
}

export async function adbcConnectOptions(
  profile: DbtProfile,
  warehouse: AdbcWarehouse,
): Promise<{ driver: string; databaseOptions: Record<string, string>; entrypoint?: string }> {
  const options = baseAdbcConnectOptions(profile, warehouse);
  if (stringValue(profile.target.adbc_driver)) return options;
  const managedDriver = await resolveDbtCdnAdbcDriverForAdapter(warehouse);
  return managedDriver ? { ...options, ...managedDriver } : options;
}

export function parseSeedCsv(source: string, config: ModelConfig): CsvTable {
  const delimiter = typeof config.delimiter === "string" ? config.delimiter : ",";
  const quote = typeof config.quote === "string" ? config.quote : '"';
  const escape = typeof config.escape === "string" ? config.escape : quote;
  if (delimiter.length !== 1 || quote.length !== 1 || escape.length !== 1)
    throw new DbtError("Seed delimiter, quote, and escape values must each be one character", { code: "INVALID_SEED_CSV" });
  const rows = parseSeedCsvRows(source, delimiter, quote, escape);
  if (rows.length === 0) throw new DbtError("Seed CSV must contain a header or data row", { code: "INVALID_SEED_CSV" });
  const hasHeader = config.header !== false;
  trimTrailingEmptySeedColumns(rows, hasHeader);
  const columns = hasHeader ? rows.shift()! : (rows[0] ?? []).map((_value, index) => `column${index + 1}`);
  if (columns.length === 0 || columns.some((column) => column.length === 0))
    throw new DbtError("Seed CSV column names must be non-empty", { code: "INVALID_SEED_CSV" });
  if (new Set(columns).size !== columns.length) throw new DbtError("Seed CSV column names must be unique", { code: "INVALID_SEED_CSV" });
  for (const [index, values] of rows.entries()) {
    if (values.length !== columns.length)
      throw new DbtError(`Seed CSV row ${index + (hasHeader ? 2 : 1)} has ${values.length} fields; expected ${columns.length}`, { code: "INVALID_SEED_CSV" });
  }
  return { columns, rows };
}

export function inferSeedType(values: string[], warehouse: AdbcWarehouse): string {
  const nonEmpty = values.filter((value) => value.length > 0);
  if (warehouse === "exasol") {
    if (nonEmpty.length === 0) return "VARCHAR(2000000)";
    if (nonEmpty.every((value) => /^(true|false)$/i.test(value))) return "BOOLEAN";
    if (nonEmpty.every((value) => /^[-+]?\d+$/.test(value))) {
      let precision = 0;
      for (const value of nonEmpty) {
        const sign = value[0] === "-" || value[0] === "+" ? 1 : 0;
        precision = Math.max(precision, value.length - sign);
      }
      return precision <= 36 ? `DECIMAL(${Math.max(1, precision)}, 0)` : "VARCHAR(2000000)";
    }
    if (nonEmpty.every((value) => /^[-+]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][-+]?\d+)?$/.test(value))) return "DOUBLE";
    if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) return "DATE";
    if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value))) return "TIMESTAMP";
    return "VARCHAR(2000000)";
  }
  if (warehouse === "athena") {
    if (nonEmpty.length === 0) return "STRING";
    if (nonEmpty.every((value) => /^(true|false)$/i.test(value))) return "BOOLEAN";
    if (nonEmpty.every((value) => /^[-+]?\d+$/.test(value))) return "BIGINT";
    if (nonEmpty.every((value) => /^[-+]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][-+]?\d+)?$/.test(value))) return "DOUBLE";
    if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) return "DATE";
    if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value))) return "TIMESTAMP";
    return "STRING";
  }
  if (warehouse === "clickhouse") {
    if (nonEmpty.length === 0) return "Nullable(String)";
    if (nonEmpty.every((value) => /^(true|false)$/i.test(value))) return "Nullable(Bool)";
    if (nonEmpty.every((value) => /^[-+]?\d+$/.test(value))) return "Nullable(Int64)";
    if (nonEmpty.every((value) => /^[-+]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][-+]?\d+)?$/.test(value))) return "Nullable(Decimal(38, 9))";
    if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) return "Nullable(Date)";
    if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value))) return "Nullable(DateTime64(6))";
    return "Nullable(String)";
  }
  if (isTrinoCompatible(warehouse)) {
    if (nonEmpty.length === 0) return "VARCHAR";
    if (nonEmpty.every((value) => /^(true|false)$/i.test(value))) return "BOOLEAN";
    if (nonEmpty.every((value) => /^[-+]?\d+$/.test(value))) return "BIGINT";
    if (nonEmpty.every((value) => /^[-+]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][-+]?\d+)?$/.test(value))) return "DECIMAL(38, 9)";
    if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) return "DATE";
    if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value))) return "TIMESTAMP";
    return "VARCHAR";
  }
  if (nonEmpty.length === 0) return warehouse === "bigquery" ? "STRING" : warehouse === "snowflake" ? "VARCHAR" : "STRING";
  if (nonEmpty.every((value) => /^(true|false)$/i.test(value))) return warehouse === "bigquery" ? "BOOL" : "BOOLEAN";
  if (nonEmpty.every((value) => /^[-+]?\d+$/.test(value))) return warehouse === "bigquery" ? "INT64" : warehouse === "snowflake" ? "NUMBER(38, 0)" : "BIGINT";
  if (nonEmpty.every((value) => /^[-+]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][-+]?\d+)?$/.test(value)))
    return warehouse === "bigquery" ? "NUMERIC" : warehouse === "snowflake" ? "NUMBER(38, 9)" : "DECIMAL(38, 9)";
  if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) return "DATE";
  if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value))) return "TIMESTAMP";
  return warehouse === "redshift" ? "VARCHAR(65535)" : warehouse === "snowflake" ? "VARCHAR" : "STRING";
}

export function normalizeBigQuerySeedType(type: string): string {
  const aliases: Record<string, string> = {
    float: "FLOAT64",
    integer: "INT64",
    text: "STRING",
  };
  return aliases[type.trim().toLowerCase()] ?? type;
}

export function arrowSqlType(arrowType: string, warehouse: AdbcWarehouse): string {
  const value = arrowType.toLowerCase();
  if (warehouse === "bigquery" && value.includes("bignumeric")) return "BIGNUMERIC";
  if (warehouse === "bigquery" && value.includes("numeric")) return "NUMERIC";
  const decimal = /decimal(?:\s*\(|\()\s*(\d+)\s*,\s*(\d+)/i.exec(arrowType);
  if (decimal) {
    const precision = decimal[1] ?? "38";
    const scale = decimal[2] ?? "9";
    return warehouse === "snowflake"
      ? `NUMBER(${precision}, ${scale})`
      : warehouse === "bigquery"
        ? "NUMERIC"
        : warehouse === "clickhouse"
          ? `Decimal(${precision}, ${scale})`
          : `DECIMAL(${precision}, ${scale})`;
  }
  if (warehouse === "exasol") {
    const fixedSizeBinary = /fixed[-_ ]?size[-_ ]?binary\s*[[(]\s*(\d+)\s*[)\]]/i.exec(arrowType);
    if (fixedSizeBinary?.[1]) return `HASHTYPE(${fixedSizeBinary[1]} BYTE)`;
    if (value.includes("bool")) return "BOOLEAN";
    if (value.includes("int64")) return "DECIMAL(36, 0)";
    if (value.includes("int8") || value.includes("int16") || value.includes("int32")) return "DECIMAL(18, 0)";
    if (value.includes("float") || value.includes("double")) return "DOUBLE";
    if (value.includes("date32") || value === "date") return "DATE";
    if (value.includes("timestamp")) return "TIMESTAMP";
    return "VARCHAR(2000000)";
  }
  if (warehouse === "athena") {
    if (value.includes("bool")) return "BOOLEAN";
    if (value.includes("int8")) return "TINYINT";
    if (value.includes("int16")) return "SMALLINT";
    if (value.includes("int32")) return "INT";
    if (value.includes("int64")) return "BIGINT";
    if (value.includes("float")) return "REAL";
    if (value.includes("double")) return "DOUBLE";
    if (value.includes("date32") || value === "date") return "DATE";
    if (value.includes("timestamp")) return "TIMESTAMP";
    if (value.includes("binary")) return "BINARY";
    return "STRING";
  }
  if (isTrinoCompatible(warehouse)) {
    if (value.includes("bool")) return "BOOLEAN";
    if (value.includes("int8") || value.includes("int64")) return "BIGINT";
    if (value.includes("int16") || value.includes("int32")) return "INTEGER";
    if (value.includes("float") || value.includes("double")) return "DOUBLE";
    if (value.includes("date32") || value === "date") return "DATE";
    if (value.includes("timestamp")) return "TIMESTAMP";
    if (value.includes("time")) return "TIME";
    if (value.includes("binary")) return "VARBINARY";
    return "VARCHAR";
  }
  if (value.includes("bool")) return warehouse === "bigquery" ? "BOOL" : warehouse === "clickhouse" ? "Bool" : "BOOLEAN";
  if (value.includes("int8") || value.includes("int64"))
    return warehouse === "bigquery" ? "INT64" : warehouse === "snowflake" ? "NUMBER(38, 0)" : warehouse === "clickhouse" ? "Int64" : "BIGINT";
  if (value.includes("int16") || value.includes("int32"))
    return warehouse === "bigquery" ? "INT64" : warehouse === "snowflake" ? "NUMBER(38, 0)" : warehouse === "clickhouse" ? "Int32" : "INTEGER";
  if (value.includes("float") || value.includes("double"))
    return warehouse === "bigquery" ? "FLOAT64" : warehouse === "snowflake" ? "FLOAT" : warehouse === "clickhouse" ? "Float64" : "DOUBLE";
  if (value.includes("date32") || value === "date") return "DATE";
  if (value.includes("timestamp")) return warehouse === "clickhouse" ? "DateTime64(6)" : warehouse === "snowflake" ? "TIMESTAMP_NTZ" : "TIMESTAMP";
  if (value.includes("utf8") || value.includes("string") || value.includes("binary"))
    return warehouse === "redshift" ? "VARCHAR(65535)" : warehouse === "snowflake" ? "VARCHAR" : warehouse === "clickhouse" ? "String" : "STRING";
  return warehouse === "clickhouse" ? "String" : warehouse === "snowflake" ? "VARCHAR" : warehouse === "redshift" ? "VARCHAR(65535)" : "STRING";
}

export function bigQueryTypeIdentifier(identifier: string): string {
  return `\`${identifier.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;
}

export function bigQueryScalarSqlType(type: string): string {
  const normalized = type.trim().toUpperCase();
  const aliases: Record<string, string> = {
    INTEGER: "INT64",
    FLOAT: "FLOAT64",
    BOOLEAN: "BOOL",
  };
  return aliases[normalized] ?? (normalized || "STRING");
}

export function bigQueryApiFieldSqlType(field: Record<string, unknown>): string {
  const type = stringValue(field.type)?.toUpperCase() ?? "";
  let sqlType: string;
  if (type === "RECORD" || type === "STRUCT") {
    const fields = Array.isArray(field.fields) ? field.fields.map(mapping) : [];
    sqlType = `STRUCT<${fields
      .map((nested) => {
        const nestedType = bigQueryApiFieldSqlType(nested);
        const name = stringValue(nested.name);
        return name ? `${bigQueryTypeIdentifier(name)} ${nestedType}` : nestedType;
      })
      .join(", ")}>`;
  } else if (type === "RANGE") {
    const rangeElement = mapping(field.rangeElementType);
    const elementType = stringValue(rangeElement.type) ?? stringValue(field.rangeElementType);
    sqlType = elementType ? `RANGE<${bigQueryScalarSqlType(elementType)}>` : "RANGE";
  } else {
    sqlType = bigQueryScalarSqlType(type);
  }
  return stringValue(field.mode)?.toUpperCase() === "REPEATED" ? `ARRAY<${sqlType}>` : sqlType;
}

// The optional driver owns its tables and parameter serialization. Read its
// batches through the public column API and keep native batches intact.
type DriverTable = Awaited<ReturnType<DriverConnection["query"]>>;
type DriverSchema = DriverTable["schema"];
type DriverType = DriverSchema["fields"][number]["type"];
type ArrowType = DataType | DriverType;
type Batch = RecordBatch | DriverTable["batches"][number];
export type QueryTable =
  | Pick<Table, "schema" | "batches" | "numRows">
  | {
      schema: DriverSchema;
      batches: readonly Batch[];
      numRows: number;
    };

export function queryBatches(schema: Schema | DriverSchema, batches: readonly Batch[]): QueryTable {
  if (schema.metadata instanceof Map) {
    return { schema: schema as DriverSchema, batches, numRows: batches.reduce((n, b) => n + b.numRows, 0) };
  }
  if (!batches.every((batch): batch is RecordBatch => batch instanceof RecordBatch)) {
    throw new TypeError("Expected native Arrow record batches");
  }
  return new Table(schema as Schema, batches);
}

function arrowName(type: ArrowType): string {
  if (typeof type === "string") return type === "float64" ? "double" : type;
  if ("kind" in type) {
    if (type.kind === "decimal") return `decimal(${type.precision},${type.scale})`;
    if (type.kind === "fixedSizeBinary") return `fixed_size_binary[${type.byteWidth}]`;
    return type.kind;
  }
  // Dictionary index widths describe physical storage, not the SQL value.
  if ("dictionary" in type) return arrowName(type.dictionary as DriverType);
  return type.toString();
}

export function bigQueryArrowSqlType(type: ArrowType): string {
  if (typeof type !== "string") {
    const native = "kind" in type;
    const kind = (native ? type.kind : type.toString().split("<", 1)[0])?.toLowerCase();
    if (kind === "interval") return "INTERVAL";
    if (kind === "runendencoded") {
      // The first child stores run boundaries. The second carries the logical SQL type.
      const valueType = native && "fields" in type ? type.fields[1]?.type : !native ? type.children[1]?.type : undefined;
      if (!valueType) throw new DbtError("BigQuery run-end metadata is missing its value type", { code: "BIGQUERY_SCHEMA_TYPE" });
      return bigQueryArrowSqlType(valueType);
    }
    if (kind === "struct") {
      const fields: readonly { name: string; type: ArrowType }[] = native && type.kind === "struct" ? type.fields : !native ? type.children : [];
      return `STRUCT<${fields.map((field) => `${bigQueryTypeIdentifier(field.name)} ${bigQueryArrowSqlType(field.type)}`).join(", ")}>`;
    }
    if (kind === "list" || kind === "largelist" || kind === "fixedsizelist" || kind === "listview" || kind === "largelistview") {
      const elementType = native && "child" in type ? type.child.type : !native ? type.children[0]?.type : undefined;
      if (!elementType) throw new DbtError("BigQuery array metadata is missing its element type", { code: "BIGQUERY_SCHEMA_TYPE" });
      return `ARRAY<${bigQueryArrowSqlType(elementType)}>`;
    }
  }
  return arrowSqlType(arrowName(type), "bigquery");
}

export function arrowFieldSqlType(type: ArrowType, warehouse: AdbcWarehouse): string {
  return warehouse === "bigquery" ? bigQueryArrowSqlType(type) : arrowSqlType(arrowName(type), warehouse);
}

export function stringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function snowflakeIdentifierReference(value: string, quote: (identifier: string) => string, field: string, maxParts: number): string {
  if (value.length === 0 || value.trim() !== value) {
    throw new DbtError(`${field} must be a Snowflake identifier`, { code: "INVALID_PYTHON_CONFIG" });
  }
  const parts: string[] = [];
  let index = 0;
  while (index < value.length) {
    if (value[index] === '"') {
      index += 1;
      let identifier = "";
      let closed = false;
      while (index < value.length) {
        if (value[index] === '"') {
          if (value[index + 1] === '"') {
            identifier += '"';
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        identifier += value[index];
        index += 1;
      }
      if (!closed || identifier.length === 0) {
        throw new DbtError(`${field} contains an invalid quoted Snowflake identifier`, { code: "INVALID_PYTHON_CONFIG" });
      }
      parts.push(quote(identifier));
    } else {
      let end = value.indexOf(".", index);
      if (end < 0) end = value.length;
      const identifier = value.slice(index, end);
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(identifier)) {
        throw new DbtError(`${field} contains an invalid Snowflake identifier`, { code: "INVALID_PYTHON_CONFIG" });
      }
      parts.push(identifier);
      index = end;
    }
    if (index < value.length) {
      if (value[index] !== ".") {
        throw new DbtError(`${field} must use dot-separated Snowflake identifiers`, { code: "INVALID_PYTHON_CONFIG" });
      }
      index += 1;
      if (index >= value.length) {
        throw new DbtError(`${field} must not end with a dot`, { code: "INVALID_PYTHON_CONFIG" });
      }
    }
  }
  if (parts.length > maxParts) {
    throw new DbtError(`${field} accepts at most ${maxParts} Snowflake identifier${maxParts === 1 ? "" : "s"}`, { code: "INVALID_PYTHON_CONFIG" });
  }
  return parts.join(".");
}

export function clickhouseDoubleQuotedString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n").replaceAll("\t", "\\t")}"`;
}

export function snowflakeTargetLag(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (normalized.toLowerCase() === "downstream") return "DOWNSTREAM";
  const duration = /^(\d+)\s+(seconds?|minutes?|hours?|days?)$/i.exec(normalized);
  const amount = duration?.[1] === undefined ? Number.NaN : Number(duration[1]);
  const unit = duration?.[2]?.toLowerCase();
  const multipliers: Record<string, number> = { second: 1, seconds: 1, minute: 60, minutes: 60, hour: 3600, hours: 3600, day: 86400, days: 86400 };
  if (!duration || !Number.isSafeInteger(amount) || amount <= 0 || amount * (multipliers[unit ?? ""] ?? 0) < 60) {
    throw new DbtError("Snowflake dynamic table target_lag must be DOWNSTREAM or a duration of at least 60 seconds", { code: "INVALID_MODEL_CONFIG" });
  }
  return `${amount} ${unit}`;
}

export function snowflakeInteractiveTargetLag(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.toLowerCase() === "none") return undefined;
  const duration = /^(\d+)\s+(seconds?|minutes?|hours?|days?)$/i.exec(normalized);
  const amount = duration?.[1] === undefined ? Number.NaN : Number(duration[1]);
  const unit = duration?.[2]?.toLowerCase();
  const multipliers: Record<string, number> = { second: 1, seconds: 1, minute: 60, minutes: 60, hour: 3600, hours: 3600, day: 86400, days: 86400 };
  if (!duration || !Number.isSafeInteger(amount) || amount <= 0 || amount * (multipliers[unit ?? ""] ?? 0) < 60) {
    throw new DbtError("Snowflake interactive_table target_lag must be a duration of at least 60 seconds", { code: "INVALID_MODEL_CONFIG" });
  }
  return `${amount} ${unit}`;
}

export function normalizeSnowflakeTargetLag(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "downstream") return normalized;
  const duration = /^(\d+)\s+(seconds?|minutes?|hours?|days?)$/.exec(normalized);
  if (!duration?.[1] || !duration[2]) return normalized;
  const multipliers: Record<string, number> = { second: 1, seconds: 1, minute: 60, minutes: 60, hour: 3600, hours: 3600, day: 86400, days: 86400 };
  return String(Number(duration[1]) * (multipliers[duration[2]] ?? 1));
}

export function normalizeSnowflakeWarehouse(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  const trimmed = value.trim();
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1).replaceAll('""', '"') : trimmed;
  return unquoted.toLowerCase();
}

export function snowflakeWarehouseIdentifier(value: string, field: string): string {
  const trimmed = value.trim();
  const validUnquoted = /^[A-Za-z_][A-Za-z0-9_$]*$/.test(trimmed);
  const validQuoted = /^"(?:[^"]|"")+"$/.test(trimmed);
  if (!validUnquoted && !validQuoted) {
    throw new DbtError(`Snowflake ${field} must be a warehouse identifier`, { code: "INVALID_MODEL_CONFIG" });
  }
  return trimmed;
}

export function optionalSnowflakeConfigValue(value: unknown): string | undefined {
  const text = stringValue(value)?.trim();
  return text === undefined || text.length === 0 || text.toLowerCase() === "none" ? undefined : text;
}

export function splitSnowflakeExpressions(value: string): string[] {
  const expressions: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote !== undefined) {
      if (character === quote) {
        if (value[index + 1] === quote) index += 1;
        else quote = undefined;
      }
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth = Math.max(0, depth - 1);
    } else if (character === "," && depth === 0) {
      expressions.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  expressions.push(value.slice(start).trim());
  return expressions.filter((expression) => expression.length > 0);
}

export function hasBalancedSnowflakeOuterParens(value: string): boolean {
  if (!value.startsWith("(") || !value.endsWith(")")) return false;
  let depth = 0;
  let quote: string | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote !== undefined) {
      if (character === quote) {
        if (value[index + 1] === quote) index += 1;
        else quote = undefined;
      }
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index === value.length - 1;
    }
  }
  return false;
}

export function normalizeSnowflakeExpression(value: string): string {
  let result = "";
  let quote: string | undefined;
  let pendingSpace = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote !== undefined) {
      result += character;
      if (character === quote) {
        if (value[index + 1] === quote) result += value[++index]!;
        else quote = undefined;
      }
    } else if (character === '"' || character === "'") {
      if (pendingSpace && result.length > 0) result += " ";
      pendingSpace = false;
      quote = character;
      result += character;
    } else if (/\s/.test(character)) {
      pendingSpace = true;
    } else {
      if (pendingSpace && result.length > 0 && /[A-Za-z0-9_$]/.test(result.at(-1) ?? "") && /[A-Za-z0-9_$]/.test(character)) result += " ";
      pendingSpace = false;
      result += character.toLowerCase();
    }
  }
  return result.trim();
}

export function normalizeSnowflakeClusterBy(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  let normalized = value.trim();
  if (normalized.toLowerCase().startsWith("linear")) {
    const remainder = normalized.slice("linear".length).trimStart();
    if (hasBalancedSnowflakeOuterParens(remainder)) normalized = remainder;
  }
  if (hasBalancedSnowflakeOuterParens(normalized)) normalized = normalized.slice(1, -1).trim();
  return splitSnowflakeExpressions(normalized).map(normalizeSnowflakeExpression).join(", ");
}

export function normalizeSnowflakeImmutableWhere(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  let normalized = value.trim();
  const wrapped = /^immutable\s+where\s+(\([\s\S]*\))$/i.exec(normalized);
  if (wrapped?.[1]) normalized = wrapped[1].slice(1, -1).trim();
  return normalizeSnowflakeExpression(normalized);
}

export function normalizeSnowflakeBaseLocation(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  return value.trim();
}

export function isNumericType(type: string): boolean {
  return /^(?:BOOL|BOOLEAN|INT|INT64|INTEGER|BIGINT|SMALLINT|TINYINT|FLOAT|FLOAT64|DOUBLE|DOUBLE PRECISION|REAL|NUMERIC|DECIMAL|NUMBER|UINT\d+|INT\d+)/i.test(
    type.trim(),
  );
}

export function cleanSql(sql: string): string {
  return sql.trim().replace(/;\s*$/, "");
}

export function withSqlHeader(sqlHeader: string | undefined, sql: string): string {
  const header = sqlHeader?.trim();
  if (!header) return sql;
  const separator = /;\s*$/.test(header) ? `${separatelyExecutedSqlHeader}\n` : "\n";
  return `${header}${separator}${sql}`;
}

export function metadataType(value: unknown, isDynamic?: unknown, isInteractive?: unknown): string | undefined {
  if (enabled(isInteractive)) return "interactive_table";
  if (enabled(isDynamic)) return "dynamic_table";
  if (typeof value !== "string") return undefined;
  const normalized = value.toLowerCase().replaceAll("_", " ");
  if (normalized === "dictionary") return "dictionary";
  if (normalized.includes("metric view")) return "metric_view";
  if (normalized.includes("streaming table")) return "streaming_table";
  if (/materialized\s*view/.test(normalized)) return "materialized_view";
  if (normalized.includes("view")) return "view";
  if (normalized.includes("table") || normalized.includes("base")) return "table";
  return undefined;
}

export function yamlQuoteBacktickSources(yamlBody: string): string {
  return yamlBody.replace(/^([\t ]*source[\t ]*:[\t ]+)(`(?:``|[^`\r\n])+`(?:\.`(?:``|[^`\r\n])+`)*)/gim, '$1"$2"');
}

export function canonicalYamlValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalYamlValue);
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([key, entry]) => [String(key), canonicalYamlValue(entry)] as const).sort(([left], [right]) => left.localeCompare(right)),
    );
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalYamlValue(record[key])]),
    );
  }
  return value;
}

export function metricViewYamlFingerprint(source: string): string {
  const document = parseDocument(source, { schema: "failsafe", uniqueKeys: true });
  if (document.errors.length > 0) return `text:${source.trim().replace(/\s+/g, " ")}`;
  return JSON.stringify(canonicalYamlValue(document.toJS())) ?? "null";
}

export function databricksConfigMap(value: unknown, name: string, nullAsEmpty = false): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new DbtError(`Databricks ${name} must be a mapping`, { code: "INVALID_MODEL_CONFIG" });
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key.trim().length === 0) throw new DbtError(`Databricks ${name} keys must be non-empty`, { code: "INVALID_MODEL_CONFIG" });
    if (entry === null && nullAsEmpty) {
      result[key] = "";
      continue;
    }
    if (typeof entry !== "string" && typeof entry !== "number" && typeof entry !== "boolean") {
      throw new DbtError(`Databricks ${name} values must be strings, numbers, or booleans`, { code: "INVALID_MODEL_CONFIG" });
    }
    result[key] = String(entry);
  }
  return result;
}

export function databricksStringList(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  const entries = typeof value === "string" ? [value] : value;
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
    throw new DbtError("Databricks " + name + " must be a string or a list of non-empty strings", { code: "INVALID_MODEL_CONFIG" });
  }
  return entries.map((entry) => (entry as string).trim());
}

export function scheduleIntervalSeconds(value: string, name: string): number {
  const match = /^\s*(\d+)\s+(SECONDS?|MINUTES?|HOURS?|DAYS?|WEEKS?)\s*$/i.exec(value);
  if (!match) throw new DbtError("Databricks " + name + " must use '<number> seconds, minutes, hours, days, or weeks'", { code: "INVALID_MODEL_CONFIG" });
  const amount = Number(match[1]);
  const unit = match[2]!.toUpperCase().replace(/S$/, "");
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new DbtError("Databricks " + name + " must be a positive interval", { code: "INVALID_MODEL_CONFIG" });
  const secondsPerUnit: Record<string, number> = { SECOND: 1, MINUTE: 60, HOUR: 3600, DAY: 86400, WEEK: 604800 };
  const seconds = amount * secondsPerUnit[unit]!;
  if (!Number.isSafeInteger(seconds)) throw new DbtError("Databricks " + name + " interval is too large", { code: "INVALID_MODEL_CONFIG" });
  return seconds;
}

export function databricksRefreshSchedule(value: unknown): DatabricksRefreshSchedule {
  if (value === undefined || value === null) return { mode: "manual" };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new DbtError("Databricks schedule must be a mapping", { code: "INVALID_MODEL_CONFIG" });
  }
  const config = value as Record<string, unknown>;
  const cron = config.cron;
  const timeZoneValue = config.time_zone_value ?? config.timeZoneValue;
  const every = config.every;
  const onUpdateValue = config.on_update ?? config.onUpdate;
  const atMostEveryValue = config.at_most_every ?? config.atMostEvery;
  if (onUpdateValue !== undefined && typeof onUpdateValue !== "boolean") {
    throw new DbtError("Databricks schedule.on_update must be a boolean", { code: "INVALID_MODEL_CONFIG" });
  }
  const activeModes = [cron !== undefined && cron !== null, every !== undefined && every !== null, onUpdateValue === true].filter(Boolean).length;
  if (activeModes === 0 && onUpdateValue === false && atMostEveryValue == null && timeZoneValue == null) {
    return { mode: "manual" };
  }
  if (activeModes !== 1) throw new DbtError("Databricks schedule must specify exactly one of cron, every, or on_update", { code: "INVALID_MODEL_CONFIG" });
  if (cron !== undefined && cron !== null) {
    if (typeof cron !== "string" || cron.trim().length === 0)
      throw new DbtError("Databricks schedule.cron must be a non-empty string", { code: "INVALID_MODEL_CONFIG" });
    if (timeZoneValue != null && typeof timeZoneValue !== "string")
      throw new DbtError("Databricks schedule.time_zone_value must be a string", { code: "INVALID_MODEL_CONFIG" });
    if (atMostEveryValue !== undefined) throw new DbtError("Databricks schedule.at_most_every requires on_update: true", { code: "INVALID_MODEL_CONFIG" });
    return {
      mode: "cron",
      cron: cron.trim(),
      ...(typeof timeZoneValue === "string" && timeZoneValue.length > 0 ? { timeZoneValue: timeZoneValue.trim() } : {}),
    };
  }
  if (timeZoneValue !== undefined && timeZoneValue !== null)
    throw new DbtError("Databricks schedule.time_zone_value is only valid with cron", { code: "INVALID_MODEL_CONFIG" });
  if (every !== undefined && every !== null) {
    if (typeof every !== "string") throw new DbtError("Databricks schedule.every must be a string", { code: "INVALID_MODEL_CONFIG" });
    const match = /^\s*(\d+)\s+(HOURS?|DAYS?|WEEKS?)\s*$/i.exec(every);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) <= 0)
      throw new DbtError("Databricks schedule.every must use a positive number of hours, days, or weeks", { code: "INVALID_MODEL_CONFIG" });
    const unit = match[2]!.toUpperCase();
    return { mode: "every", every: match[1] + " " + (unit.endsWith("S") ? unit : unit + "S") };
  }
  if (atMostEveryValue != null && typeof atMostEveryValue !== "string")
    throw new DbtError("Databricks schedule.at_most_every must be a string", { code: "INVALID_MODEL_CONFIG" });
  if (typeof atMostEveryValue === "string") {
    if (scheduleIntervalSeconds(atMostEveryValue, "schedule.at_most_every") < 60) {
      throw new DbtError("Databricks schedule.at_most_every must be at least one minute", { code: "INVALID_MODEL_CONFIG" });
    }
    return { mode: "on_update", atMostEvery: atMostEveryValue.trim().replace(/\s+/g, " ").toUpperCase() };
  }
  return { mode: "on_update" };
}

export function databricksRefreshScheduleSql(schedule: DatabricksRefreshSchedule): string {
  if (schedule.mode === "cron") {
    return "SCHEDULE CRON " + stringLiteral(schedule.cron ?? "") + (schedule.timeZoneValue ? " AT TIME ZONE " + stringLiteral(schedule.timeZoneValue) : "");
  }
  if (schedule.mode === "every") return "SCHEDULE EVERY " + schedule.every;
  if (schedule.mode === "on_update") {
    return "TRIGGER ON UPDATE" + (schedule.atMostEvery ? " AT MOST EVERY INTERVAL " + schedule.atMostEvery : "");
  }
  return "";
}

export function canonicalDatabricksRefreshSchedule(schedule: DatabricksRefreshSchedule): string {
  if (schedule.mode === "cron") {
    const zone = (schedule.timeZoneValue ?? "UTC").toUpperCase();
    return JSON.stringify([schedule.mode, schedule.cron, zone === "ETC/UTC" ? "UTC" : zone]);
  }
  if (schedule.mode === "every") {
    return JSON.stringify([schedule.mode, schedule.every?.replace(/\b(HOUR|DAY|WEEK)\b/i, "$1S").toUpperCase()]);
  }
  if (schedule.mode === "on_update") {
    return JSON.stringify([schedule.mode, schedule.atMostEvery ? scheduleIntervalSeconds(schedule.atMostEvery, "schedule.at_most_every") : null]);
  }
  return schedule.mode;
}

export function parseDatabricksRefreshSchedule(value: unknown): DatabricksRefreshSchedule | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (normalized.toUpperCase() === "MANUAL") return { mode: "manual" };
  let match = /^CRON\s+'(.*)'(?:\s+AT TIME ZONE\s+'(.*)')?$/i.exec(normalized);
  if (match) return { mode: "cron", cron: match[1]!, ...(match[2] ? { timeZoneValue: match[2] } : {}) };
  match = /^EVERY\s+(\d+)\s+(HOURS?|DAYS?|WEEKS?)$/i.exec(normalized);
  if (match) {
    const unit = match[2]!.toUpperCase();
    return { mode: "every", every: match[1] + " " + (unit.endsWith("S") ? unit : unit + "S") };
  }
  match = /^TRIGGER ON UPDATE(?: AT MOST EVERY INTERVAL (\d+)\s+(SECONDS?|MINUTES?|HOURS?|DAYS?|WEEKS?))?$/i.exec(normalized);
  if (match) {
    const atMostEvery = match[1] ? match[1] + " " + match[2]!.toUpperCase() : undefined;
    return { mode: "on_update", ...(atMostEvery ? { atMostEvery } : {}) };
  }
  return undefined;
}

export function databricksLakeflowRelationConfig(config: ModelConfig): DatabricksLakeflowRelationConfig {
  const partitionBy = databricksStringList(config.partition_by ?? config.partitionBy, "partition_by");
  const liquidClusteredBy = databricksStringList(config.liquid_clustered_by ?? config.liquidClusteredBy, "liquid_clustered_by");
  const autoLiquidClusterValue = config.auto_liquid_cluster ?? config.autoLiquidCluster;
  if (autoLiquidClusterValue !== undefined && typeof autoLiquidClusterValue !== "boolean") {
    throw new DbtError("Databricks auto_liquid_cluster must be a boolean", { code: "INVALID_MODEL_CONFIG" });
  }
  const autoLiquidCluster = autoLiquidClusterValue === true;
  if (partitionBy.length > 0 && (liquidClusteredBy.length > 0 || autoLiquidCluster)) {
    throw new DbtError("Databricks table models cannot combine partition_by and liquid clustering", { code: "INVALID_MODEL_CONFIG" });
  }
  const onConfigurationChangeValue = config.on_configuration_change ?? config.onConfigurationChange ?? "apply";
  if (onConfigurationChangeValue !== "apply" && onConfigurationChangeValue !== "continue" && onConfigurationChangeValue !== "fail") {
    throw new DbtError("Databricks on_configuration_change must be apply, continue, or fail", { code: "INVALID_MODEL_CONFIG" });
  }
  return {
    partitionBy,
    liquidClusteredBy,
    autoLiquidCluster,
    tblproperties: databricksConfigMap(config.tblproperties ?? config.tblProperties, "tblproperties"),
    tags: databricksConfigMap(config.databricks_tags ?? config.databricksTags, "databricks_tags", true),
    schedule: databricksRefreshSchedule(config.schedule),
    onConfigurationChange: onConfigurationChangeValue,
  };
}

export function normalizeDatabricksSql(value: string): string {
  let result = "";
  let quote: string | undefined;
  let pendingSpace = false;
  const backtick = String.fromCharCode(96);
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote !== undefined) {
      result += character;
      if (character === quote) {
        if (value[index + 1] === quote) result += value[++index]!;
        else quote = undefined;
      }
    } else if (character === "'" || character === '"' || character === backtick) {
      if (pendingSpace && result.length > 0) result += " ";
      pendingSpace = false;
      quote = character;
      result += character;
    } else if (/\s/.test(character)) {
      pendingSpace = true;
    } else {
      if (pendingSpace && result.length > 0 && /[A-Za-z0-9_$]/.test(result.at(-1) ?? "") && /[A-Za-z0-9_$]/.test(character)) result += " ";
      pendingSpace = false;
      result += character.toLowerCase();
    }
  }
  return result.trim();
}

export function databricksStreamingQueryFromCreateSql(source: string): string | undefined {
  const pattern = /\bAS\s+(?=(?:\(\s*)?(?:SELECT|WITH|VALUES|TABLE|STREAM)\b)/gi;
  const match = pattern.exec(source);
  if (!match) return undefined;
  let query = cleanSql(source.slice(match.index + match[0].length));
  if (query.startsWith("(") && query.endsWith(")")) query = query.slice(1, -1).trim();
  return query || undefined;
}

export function databricksStringArrayValue(value: string | undefined): string[] {
  if (!value) return [];
  const backtick = String.fromCharCode(96);
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed))
      return parsed.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.split(backtick).join("").trim());
  } catch {}
  const contents = value.trim().replace(/^\[/, "").replace(/\]$/, "");
  return contents
    .split(",")
    .map((entry) =>
      entry
        .trim()
        .replace(/^['"]|['"]$/g, "")
        .split(backtick)
        .join(""),
    )
    .filter((entry) => entry.length > 0);
}

export function arrowTableResult(table: QueryTable, warehouse: AdbcWarehouse): QueryResult {
  const columns = table.schema.fields.map((field) => field.name);
  const columnTypes = table.schema.fields.map((field) => arrowFieldSqlType(field.type, warehouse));
  const rows: unknown[][] = [];
  for (const batch of table.batches) {
    const vectors = columns.map((_, i) => batch.getChildAt(i));
    for (let i = 0; i < batch.numRows; i++) rows.push(vectors.map((vector) => vector?.get(i) ?? null));
  }
  return { columns, columnTypes, rows, rowCount: table.numRows };
}

export function bigQueryFieldValue(field: Record<string, unknown>, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const mode = stringValue(field.mode)?.toUpperCase() ?? "NULLABLE";
  if (mode === "REPEATED") {
    const entries = Array.isArray(value) ? value : [];
    return entries.map((entry) => bigQueryFieldValue({ ...field, mode: "NULLABLE" }, mapping(entry).v));
  }
  const type = stringValue(field.type)?.toUpperCase() ?? "";
  if (type === "RECORD" || type === "STRUCT") {
    const fields = Array.isArray(field.fields) ? field.fields.map(mapping) : [];
    const cells = Array.isArray(mapping(value).f) ? (mapping(value).f as unknown[]) : [];
    return Object.fromEntries(fields.map((child, index) => [stringValue(child.name) ?? String(index), bigQueryFieldValue(child, mapping(cells[index]).v)]));
  }
  const scalar = value;
  if (typeof scalar !== "string") return scalar;
  if (type === "INT64" || type === "INTEGER") {
    const number = Number(scalar);
    return Number.isSafeInteger(number) ? number : scalar;
  }
  if (type === "FLOAT64" || type === "FLOAT") return Number(scalar);
  if (type === "BOOL" || type === "BOOLEAN") return scalar.toLowerCase() === "true";
  if (type === "JSON") {
    try {
      return JSON.parse(scalar) as unknown;
    } catch {
      return scalar;
    }
  }
  return scalar;
}

export function bigQueryRows(fieldsValue: unknown, rowsValue: unknown): { columns: string[]; rows: unknown[][] } {
  const fields = Array.isArray(fieldsValue) ? fieldsValue.map(mapping) : [];
  const rows = Array.isArray(rowsValue) ? rowsValue : [];
  return {
    columns: fields.map((field, index) => stringValue(field.name) ?? String(index)),
    rows: rows.map((row) => {
      const cells = Array.isArray(mapping(row).f) ? (mapping(row).f as unknown[]) : [];
      return fields.map((field, index) => bigQueryFieldValue(field, mapping(cells[index]).v));
    }),
  };
}

export function databricksWorkspaceUrl(profile: DbtProfile): string {
  const target = profile.target;
  const options = optionMap(target.adbc_options ?? target.adbcOptions);
  const configuredHost = stringValue(target.host ?? target.server_hostname ?? target["databricks.host"]) ?? options["databricks.host"];
  const configuredUri = stringValue(target.adbc_uri ?? target.uri) ?? options.uri;
  const candidate = configuredHost ?? configuredUri;
  if (!candidate) throw new DbtError("Databricks Python models require a workspace host", { code: "INVALID_PROFILE" });
  try {
    const url = new URL(candidate.includes("://") ? candidate : `https://${candidate}`);
    if (!url.hostname) throw new Error("Missing hostname");
    const protocol = url.protocol === "databricks:" ? "https:" : url.protocol;
    return `${protocol}//${url.host}`;
  } catch (error) {
    throw new DbtError("Databricks workspace host must be a valid hostname or URL", { code: "INVALID_PROFILE", cause: error });
  }
}

export async function databricksAccessToken(profile: DbtProfile, workspaceUrl: string): Promise<string> {
  const target = profile.target;
  const options = optionMap(target.adbc_options ?? target.adbcOptions);
  const configuredUri = stringValue(target.adbc_uri ?? target.uri) ?? options.uri;
  let uriToken: string | undefined;
  let uriClientId: string | undefined;
  let uriClientSecret: string | undefined;
  if (configuredUri) {
    try {
      const uri = new URL(configuredUri);
      if (uri.protocol === "databricks:") {
        if (uri.username === "token") uriToken = uri.password;
        uriClientId = uri.searchParams.get("clientID") ?? undefined;
        uriClientSecret = uri.searchParams.get("clientSecret") ?? undefined;
      }
    } catch {
      // An invalid connection URI is reported by the connection setup path.
    }
  }
  const token = stringValue(target.token ?? target.access_token) ?? options["databricks.access_token"] ?? uriToken ?? process.env.DATABRICKS_TOKEN;
  if (token) return token;

  const clientId = stringValue(target.client_id) ?? options["databricks.client_id"] ?? uriClientId ?? process.env.DATABRICKS_CLIENT_ID;
  const clientSecret = stringValue(target.client_secret) ?? options["databricks.client_secret"] ?? uriClientSecret ?? process.env.DATABRICKS_CLIENT_SECRET;
  if (clientId && clientSecret) {
    const response = await fetch(`${workspaceUrl}/oidc/v1/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: "all-apis" }),
    });
    const responseBody = await response.text();
    let result: Record<string, unknown> = {};
    try {
      result = mapping(JSON.parse(responseBody));
    } catch {
      // The error below includes the service response when it is not JSON.
    }
    if (!response.ok || typeof result.access_token !== "string") {
      throw new DbtError(`Databricks OAuth token request failed with HTTP ${response.status}: ${responseBody.slice(0, 1000)}`, {
        code: "DATABRICKS_AUTH_FAILED",
      });
    }
    return result.access_token;
  }
  throw new DbtError("Databricks Python models require a token or OAuth client credentials", { code: "INVALID_PROFILE" });
}

export async function databricksApiRequest(
  workspaceUrl: string,
  token: string,
  method: DatabricksHttpMethod,
  endpoint: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(new URL(endpoint, workspaceUrl), {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const responseBody = await response.text();
  let result: Record<string, unknown> = {};
  try {
    result = mapping(JSON.parse(responseBody));
  } catch {
    // The error below includes the service response when it is not JSON.
  }
  if (!response.ok) {
    throw new DbtError(`Databricks ${method} ${endpoint.split("?")[0]} failed with HTTP ${response.status}: ${responseBody.slice(0, 1000)}`, {
      code: "DATABRICKS_PYTHON_SUBMISSION_FAILED",
    });
  }
  return result;
}
