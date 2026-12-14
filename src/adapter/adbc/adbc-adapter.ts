import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { AdbcDatabase, type AdbcConnection } from "@apache-arrow/adbc-driver-manager";
import { DataType, Table } from "apache-arrow";
import { parseDocument } from "yaml";
import { DbtError } from "../../core/errors.js";
import { resolveDbtCdnAdbcDriverForAdapter } from "./driver-installer.js";
import { isAdbcBackpressureError, isBigQueryTransientJobReason, retryAdbcConnection, retryAdbcQuery } from "./retry.js";
import { expandedColumnType } from "../../core/relation.js";
import { renderContractTableSchema } from "../../core/model-contract.js";
import { emitDbtWarning } from "../../core/warnings.js";
import { incrementalMergeUpdateColumns, resolveIncrementalPredicates } from "../incremental-config.js";
import { parseSeedCsvRows, serializeSeedCsvTable, trimTrailingEmptySeedColumns } from "../seed-csv.js";
import { renderCreateFunctionSql } from "../function-sql.js";
import { executeBigQueryBigFramesPythonModel, executeBigQueryDataprocPythonModel } from "./bigquery-python.js";
import { executeDatabricksPythonJob, prepareDatabricksPythonCode, shouldUseDatabricksJobsApi, type DatabricksHttpMethod } from "./databricks-python-jobs.js";
import { buildDatabricksPythonModelCode } from "./databricks-python-code.js";
import { parseDatabricksMlflowConfig } from "./databricks-mlflow.js";
import { AthenaAwsResources, type AthenaGlueRelation } from "./athena-aws.js";
import { googleCloudAccessToken } from "./google-auth.js";
import type {
  DbtAdapter,
  DbtAdapterColumn,
  DbtCachedRelation,
  DbtFunctionMetadata,
  DbtIncrementalStrategySqlRenderer,
  DbtMicrobatchExecution,
  DbtModelConstraintSupport,
  DbtModelContract,
  DbtNode,
  DbtProfile,
  DbtProjectConfig,
  DbtQueryCommentRuntime,
  DbtRelationMetadata,
  Materialization,
  ModelConfig,
  PythonModelOptions,
  QueryResult,
  RelationParts,
  SnapshotOptions,
} from "../../core/types.js";

export type AdbcWarehouse =
  "athena" | "bigquery" | "clickhouse" | "databricks" | "exasol" | "lakecompute" | "redshift" | "snowflake" | "spark" | "trino" | "starburst";

const ADBC_DEFAULT_MAX_CONCURRENT_NODES = 48;
const separatelyExecutedSqlHeader = "|SEPARATEMEPLEASE|";

interface CsvTable {
  columns: string[];
  rows: string[][];
}

interface SnowflakeDynamicTableConfig {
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

interface SnowflakeDynamicTableState {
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

interface SnowflakeInteractiveTableConfig {
  clusterBy: string[];
  targetLag?: string;
  warehouse?: string;
  initializationWarehouse?: string;
  onConfigurationChange: "apply" | "continue" | "fail";
}

interface SnowflakeInteractiveTableState {
  targetLag?: string;
  refreshWarehouse?: string;
  initializationWarehouse?: string;
  clusterBy?: string;
  refreshWarehouseKnown: boolean;
  initializationWarehouseKnown: boolean;
  clusterByKnown: boolean;
}

interface DatabricksRefreshSchedule {
  mode: "manual" | "cron" | "every" | "on_update";
  cron?: string;
  timeZoneValue?: string;
  every?: string;
  atMostEvery?: string;
}

interface DatabricksLakeflowRelationConfig {
  partitionBy: string[];
  liquidClusteredBy: string[];
  autoLiquidCluster: boolean;
  tblproperties: Record<string, string>;
  tags: Record<string, string>;
  schedule: DatabricksRefreshSchedule;
  onConfigurationChange: "apply" | "continue" | "fail";
}

interface DatabricksLakeflowRelationState {
  query: string;
  partitionBy: string[];
  liquidClusteredBy: string[];
  autoLiquidCluster: boolean;
  tblproperties: Map<string, string>;
  tags: Map<string, string>;
  schedule: DatabricksRefreshSchedule;
}

interface BigQueryMaterializedViewConfig {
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

function mapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function stringMap(value: unknown, description: string): Record<string, string> {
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

function isIgnorableBigQuerySchemaCreationPermissionError(error: unknown): boolean {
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

function sortedStringMap(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(mapping(value))
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

function bigQueryIntervalSignature(value: string | undefined): string | undefined {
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

function enabled(value: unknown): boolean {
  return value === true || value === 1 || (typeof value === "string" && /^(?:true|1|yes)$/i.test(value.trim()));
}

function optionMap(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(mapping(value)).flatMap(([key, entry]) => {
      const converted = stringValue(entry);
      return converted === undefined ? [] : [[key, converted]];
    }),
  );
}

function quoteUri(value: string): string {
  return encodeURIComponent(value);
}

function isTrinoCompatible(warehouse: string): boolean {
  return warehouse === "trino" || warehouse === "starburst";
}

function requiredTargetValue(profile: DbtProfile, keys: string[], options: Record<string, string> = {}): string {
  const target = profile.target;
  for (const key of keys) {
    const value = stringValue(target[key]) ?? options[key];
    if (value !== undefined) return value;
  }
  throw new DbtError(`The ${profile.adapterType} profile requires ${keys.join(" or ")}`, { code: "INVALID_PROFILE" });
}

function copyTargetOptions(
  target: Record<string, unknown>,
  options: Record<string, string>,
  mappings: ReadonlyArray<readonly [source: string, destination: string]>,
): void {
  for (const [source, destination] of mappings) {
    const value = stringValue(target[source]);
    if (value !== undefined) options[destination] ??= value;
  }
}

function profileBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (/^(?:true|1|yes|on)$/i.test(value)) return true;
    if (/^(?:false|0|no|off)$/i.test(value)) return false;
  }
  throw new DbtError(`Exasol profile ${field} must be a boolean`, { code: "INVALID_PROFILE" });
}

function snowflakeAuthType(value: string): string {
  const normalized = value.toLowerCase().replaceAll("-", "_");
  const mapped: Record<string, string> = {
    externalbrowser: "auth_ext_browser",
    external_browser: "auth_ext_browser",
    oauth: "auth_oauth",
    oauth_authorization_code: "auth_oauth_authorization_code",
    snowflake: "auth_snowflake",
    jwt: "auth_jwt",
    okta: "auth_okta",
    mfa: "auth_mfa",
    pat: "auth_pat",
  };
  return mapped[normalized] ?? (normalized.startsWith("auth_") ? normalized : value);
}

function baseAdbcConnectOptions(
  profile: DbtProfile,
  warehouse: AdbcWarehouse,
): { driver: string; databaseOptions: Record<string, string>; entrypoint?: string } {
  const target = profile.target;
  const driver = stringValue(target.adbc_driver) ?? (warehouse === "starburst" ? "trino" : warehouse === "lakecompute" ? "dbt" : warehouse);
  const options = optionMap(target.adbc_options ?? target.adbcOptions);
  const connectionOptions = (databaseOptions: Record<string, string>) => ({
    driver,
    databaseOptions,
    ...(warehouse === "lakecompute" ? { entrypoint: "AdbcDriverDbtInit" } : {}),
  });
  const configuredUri = stringValue(target.adbc_uri) ?? stringValue(target.uri) ?? options.uri;
  if (configuredUri) return connectionOptions({ ...options, uri: configuredUri });

  if (warehouse === "exasol") {
    const dsn = requiredTargetValue(profile, ["dsn", "host"], options).trim();
    let uri: URL;
    try {
      uri = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(dsn) ? dsn : `exasol://${dsn}`);
    } catch (error) {
      throw new DbtError("Exasol profile host or dsn must be a valid hostname or exasol:// URI", { code: "INVALID_PROFILE", cause: error });
    }
    if (uri.protocol !== "exasol:") {
      throw new DbtError("Exasol profile host or dsn URI must use the exasol:// scheme", { code: "INVALID_PROFILE" });
    }
    if (uri.hostname.length === 0) throw new DbtError("Exasol profile host or dsn must include a hostname", { code: "INVALID_PROFILE" });
    const profilePort = stringValue(target.port);
    if (profilePort !== undefined) uri.port = profilePort;
    const user = stringValue(target.user ?? target.username);
    const password = stringValue(target.password);
    if (user !== undefined) uri.username = user;
    if (password !== undefined) uri.password = password;
    const schema = stringValue(target.schema) ?? profile.schema;
    if (schema) uri.pathname = `/${schema}`;

    for (const [key, value] of Object.entries(options)) {
      if (key !== "uri") uri.searchParams.set(key, value);
    }
    const encryption = target.encryption ?? target.tls;
    if (encryption !== undefined) uri.searchParams.set("tls", String(profileBoolean(encryption, "encryption", true)));
    const certificateValidation = target.certificate_validation ?? target.validate_certificate ?? target.validate_server_certificate;
    if (certificateValidation !== undefined) {
      uri.searchParams.set("validate_certificate", String(profileBoolean(certificateValidation, "certificate_validation", true)));
    }
    const fingerprint = stringValue(target.certificate_fingerprint ?? target.fingerprint);
    if (fingerprint) uri.searchParams.set("certificate_fingerprint", fingerprint);
    const transport = stringValue(target.transport);
    if (transport) uri.searchParams.set("transport", transport);
    for (const field of ["connection_timeout", "query_timeout"] as const) {
      const value = target[field];
      if (value === undefined) continue;
      const timeout = Number(value);
      if (!Number.isInteger(timeout) || timeout < 0 || (field === "connection_timeout" && timeout > 300)) {
        throw new DbtError(`Exasol profile ${field} must be a non-negative integer${field === "connection_timeout" ? " no greater than 300" : ""}`, {
          code: "INVALID_PROFILE",
        });
      }
      uri.searchParams.set(field, String(timeout));
    }
    return connectionOptions({ uri: uri.toString() });
  }

  if (warehouse === "lakecompute") {
    options["adbc.dbt.base_url"] ??= stringValue(target.base_url) ?? process.env.DBT_COMPUTE_BASE_URL ?? "https://api.lake-compute.fivetran.com/";
    copyTargetOptions(target, options, [
      ["organization", "adbc.dbt.organization"],
      ["warehouse", "adbc.dbt.warehouse"],
      ["affinity", "adbc.dbt.affinity"],
      ["timeout_seconds", "adbc.dbt.timeout_seconds"],
      ["dialect", "adbc.dbt.dialect"],
      ["catalog_bundle", "adbc.dbt.catalog_bundle"],
      ["api_key", "adbc.dbt.auth.api_key"],
      ["token", "adbc.dbt.auth.token"],
      ["okta_auth_url", "adbc.dbt.auth.okta.auth_url"],
      ["okta_token_url", "adbc.dbt.auth.okta.token_url"],
      ["okta_client_id", "adbc.dbt.auth.okta.client_id"],
      ["fivetran_credential", "adbc.dbt.auth.fivetran.credential"],
      ["fivetran_auth_url", "adbc.dbt.auth.fivetran.api_url"],
    ]);
    const method = (options["adbc.dbt.auth.method"] ?? stringValue(target.method) ?? "token").trim().toLowerCase();
    options["adbc.dbt.auth.method"] = method;
    if (method === "token" && !options["adbc.dbt.auth.token"]) {
      throw new DbtError("Lake Compute token authentication requires token", { code: "INVALID_PROFILE" });
    }
    if (method === "api_key" && !options["adbc.dbt.auth.api_key"]) {
      throw new DbtError("Lake Compute api_key authentication requires api_key", { code: "INVALID_PROFILE" });
    }
    if (method === "fivetran" && !options["adbc.dbt.auth.fivetran.credential"]) {
      throw new DbtError("Lake Compute fivetran authentication requires fivetran_credential", { code: "INVALID_PROFILE" });
    }
    if (!["token", "api_key", "okta_browser", "fivetran"].includes(method)) {
      throw new DbtError("Lake Compute method must be token, api_key, okta_browser, or fivetran", { code: "INVALID_PROFILE" });
    }
    return connectionOptions(options);
  }

  if (warehouse === "athena") {
    const region = stringValue(target.region_name ?? target.region ?? target.aws_region);
    const catalog = stringValue(target.catalog ?? target.database) ?? profile.database;
    const schema = stringValue(target.schema) ?? profile.schema;
    const workGroup = stringValue(target.work_group ?? target.workgroup);
    const outputLocation = stringValue(target.s3_staging_dir ?? target.s3StagingDir ?? target.output_location);
    if (region) options["athena.aws.region"] ??= region;
    if (catalog) options["athena.catalog"] ??= catalog;
    if (schema) options["athena.schema"] ??= schema;
    if (workGroup) options["athena.work_group"] ??= workGroup;
    if (outputLocation) options["athena.statement.output_location"] ??= outputLocation;

    const profileName = stringValue(target.aws_profile_name) ?? options["athena.auth.profile.profile_name"];
    const accessKeyId = stringValue(target.aws_access_key_id) ?? options["athena.auth.access_key.access_key_id"];
    const secretAccessKey = stringValue(target.aws_secret_access_key) ?? options["athena.auth.access_key.secret_access_key"];
    const sessionToken = stringValue(target.aws_session_token) ?? options["athena.auth.access_key.session_token"];
    if (!options["athena.auth.type"]) {
      if (profileName) options["athena.auth.type"] = "profile";
      else if (accessKeyId !== undefined || secretAccessKey !== undefined || sessionToken !== undefined) options["athena.auth.type"] = "access_key";
    }
    const authType = options["athena.auth.type"]?.toLowerCase();
    if (authType === "profile" && profileName) options["athena.auth.profile.profile_name"] ??= profileName;
    if (authType === "access_key") {
      if (!accessKeyId || !secretAccessKey) {
        throw new DbtError("Athena access_key authentication requires aws_access_key_id and aws_secret_access_key", { code: "INVALID_PROFILE" });
      }
      options["athena.auth.access_key.access_key_id"] ??= accessKeyId;
      options["athena.auth.access_key.secret_access_key"] ??= secretAccessKey;
      if (sessionToken) options["athena.auth.access_key.session_token"] ??= sessionToken;
    }
    return connectionOptions(options);
  }

  if (warehouse === "bigquery") {
    const project = requiredTargetValue(profile, ["project", "project_id", "database"], options);
    const dataset = requiredTargetValue(profile, ["dataset", "schema"], options);
    options["adbc.bigquery.sql.project_id"] ??= project;
    options["adbc.bigquery.sql.dataset_id"] ??= dataset;
    const keyfile = stringValue(target.keyfile ?? target.keyfile_path);
    const keyfileJsonValue = target.keyfile_json ?? target.credentials_json;
    const keyfileJson = stringValue(keyfileJsonValue) ?? (Object.keys(mapping(keyfileJsonValue)).length > 0 ? JSON.stringify(keyfileJsonValue) : undefined);
    if (keyfile) {
      options["adbc.bigquery.sql.auth_type"] ??= "adbc.bigquery.sql.auth_type.json_credential_file";
      options["adbc.bigquery.sql.auth_credentials"] ??= keyfile;
    } else if (keyfileJson) {
      options["adbc.bigquery.sql.auth_type"] ??= "adbc.bigquery.sql.auth_type.json_credential_string";
      options["adbc.bigquery.sql.auth_credentials"] ??= keyfileJson;
    }
    const location = stringValue(target.location);
    if (location) options["adbc.bigquery.sql.location"] ??= location;
    return connectionOptions(options);
  }

  if (warehouse === "snowflake") {
    const account = requiredTargetValue(profile, ["account"], options);
    options["adbc.snowflake.sql.account"] ??= account;
    copyTargetOptions(target, options, [
      ["user", "username"],
      ["username", "username"],
      ["password", "password"],
      ["database", "adbc.snowflake.sql.db"],
      ["schema", "adbc.snowflake.sql.schema"],
      ["warehouse", "adbc.snowflake.sql.warehouse"],
      ["role", "adbc.snowflake.sql.role"],
      ["token", "adbc.snowflake.sql.client_option.auth_token"],
      ["private_key_path", "adbc.snowflake.sql.client_option.jwt_private_key"],
    ]);
    const authenticator = stringValue(target.authenticator);
    if (authenticator) options["adbc.snowflake.sql.auth_type"] ??= snowflakeAuthType(authenticator);
    return connectionOptions(options);
  }

  if (warehouse === "databricks") {
    const host = requiredTargetValue(profile, ["host", "server_hostname", "databricks.host"], options)
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, "");
    const httpPath = requiredTargetValue(profile, ["http_path", "databricks.http_path"], options);
    const port = stringValue(target.port) ?? "443";
    const path = httpPath.split("/").map(encodeURIComponent).join("/");
    const token = stringValue(target.token ?? target.access_token ?? options["databricks.access_token"]);
    const clientId = stringValue(target.client_id ?? options["databricks.client_id"]);
    const clientSecret = stringValue(target.client_secret ?? options["databricks.client_secret"]);
    let uri: string;
    if (token) {
      uri = `databricks://token:${quoteUri(token)}@${host}:${port}/${path.replace(/^\//, "")}`;
    } else if (clientId && clientSecret) {
      const query = new URLSearchParams({ authType: "OAuthM2M", clientID: clientId, clientSecret });
      uri = `databricks://${host}:${port}/${path.replace(/^\//, "")}?${query.toString()}`;
    } else if ((stringValue(target.auth_type) ?? "").toLowerCase().includes("oauth")) {
      uri = `databricks://${host}:${port}/${path.replace(/^\//, "")}?authType=OauthU2M`;
    } else {
      throw new DbtError("Databricks profiles require a token, OAuth client credentials, or OAuth user authentication", { code: "INVALID_PROFILE" });
    }
    return connectionOptions({ ...options, uri });
  }

  if (warehouse === "redshift") {
    const database = requiredTargetValue(profile, ["dbname", "database"], options);
    const host = stringValue(target.host) ?? options.host;
    const user = stringValue(target.user ?? target.username ?? options.username);
    const password = stringValue(target.password ?? options.password);
    const port = stringValue(target.port) ?? "5439";
    const credentials = user ? `${quoteUri(user)}${password === undefined ? "" : `:${quoteUri(password)}`}@` : "";
    const uri = host ? `redshift://${credentials}${host}:${port}/${quoteUri(database)}` : `redshift:///${quoteUri(database)}`;
    for (const [source, destination] of [
      ["cluster_type", "redshift.cluster_type"],
      ["cluster_identifier", "redshift.cluster_identifier"],
      ["workgroup_name", "redshift.workgroup_name"],
      ["aws_region", "redshift.aws_region"],
    ] as const) {
      const value = stringValue(target[source]);
      if (value !== undefined) options[destination] ??= value;
    }
    return connectionOptions({ ...options, uri });
  }

  if (warehouse === "spark") {
    const host = requiredTargetValue(profile, ["host", "server_hostname"], options);
    const port = stringValue(target.port) ?? "15002";
    const uri = host.startsWith("sc://") ? host : `sc://${host.replace(/^https?:\/\//, "")}:${port}`;
    const token = stringValue(target.token ?? target.access_token);
    const tls = stringValue(target.use_ssl ?? target.tls_enabled);
    const userId = stringValue(target.user_id ?? target.user);
    if (token) options["adbc.spark.token"] ??= token;
    if (tls !== undefined) options["adbc.spark.tls.enabled"] ??= /^(true|1|yes)$/i.test(tls) ? "true" : "false";
    if (userId) options["adbc.spark.user_id"] ??= userId;
    return connectionOptions({ ...options, uri });
  }

  if (isTrinoCompatible(warehouse)) {
    const platformName = warehouse === "starburst" ? "Starburst" : "Trino";
    const hostValue = requiredTargetValue(profile, ["host", "server_hostname"], options).trim();
    let parsedHost: URL;
    try {
      parsedHost = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(hostValue) ? hostValue : `https://${hostValue}`);
    } catch (error) {
      throw new DbtError(`${platformName} host must be a hostname or HTTP(S) URL`, { code: "INVALID_PROFILE", cause: error });
    }
    if (parsedHost.protocol !== "https:" && parsedHost.protocol !== "http:") {
      throw new DbtError(`${platformName} host URL must use HTTP or HTTPS`, { code: "INVALID_PROFILE" });
    }
    const configuredProtocol = stringValue(target.http_scheme ?? target.protocol ?? target.scheme)?.toLowerCase();
    const configuredSecure = stringValue(target.secure ?? target.use_ssl ?? target.ssl ?? target.tls_enabled);
    const secure = configuredProtocol
      ? configuredProtocol !== "http"
      : configuredSecure !== undefined
        ? !/^(?:false|0|no|off)$/i.test(configuredSecure)
        : parsedHost.protocol !== "http:";
    const port = stringValue(target.port) ?? parsedHost.port ?? (secure ? "8443" : "8080");
    const catalog = stringValue(target.catalog ?? target.database) ?? profile.database ?? undefined;
    const schema = stringValue(target.schema) ?? profile.schema;
    const user = stringValue(target.user ?? target.username);
    const password = stringValue(target.password);
    const method = (stringValue(target.method) ?? (password ? "password" : "none")).toLowerCase();
    const supportedMethods = new Set(["none", "password", "ldap", "oauth", "oauth_console", "certificate"]);
    if (method === "jwt" || method === "kerberos") {
      throw new DbtError(
        `${platformName} ${method} authentication is not available through the ADBC driver; provide a driver-supported adbc_uri or configure adbc_options`,
        { code: "UNSUPPORTED_AUTH_METHOD" },
      );
    }
    if (!supportedMethods.has(method)) {
      throw new DbtError(`${platformName} authentication method ${JSON.stringify(method)} is not supported through the ADBC driver`, {
        code: "UNSUPPORTED_AUTH_METHOD",
      });
    }
    if ((method === "password" || method === "ldap") && (!user || !password)) {
      throw new DbtError(`${platformName} ${method} authentication requires user and password`, { code: "INVALID_PROFILE" });
    }
    if (["password", "ldap", "oauth", "oauth_console", "certificate"].includes(method) && !secure) {
      throw new DbtError(`${platformName} ${method} authentication requires HTTPS`, { code: "INVALID_PROFILE" });
    }
    const query = new URLSearchParams();
    if (!secure) query.set("SSL", "false");
    const verify = stringValue(target.verify ?? target.ssl_verify ?? target.certificate_validation);
    if (verify !== undefined && /^(?:false|0|no|off)$/i.test(verify)) query.set("SSLVerification", "NONE");
    if (method === "certificate") {
      const clientCertificate = stringValue(target.client_certificate ?? target.client_certificate_path);
      const clientPrivateKey = stringValue(target.client_private_key ?? target.client_private_key_path);
      if (!clientCertificate || !clientPrivateKey) {
        throw new DbtError(`${platformName} certificate authentication requires client_certificate and client_private_key`, { code: "INVALID_PROFILE" });
      }
      query.set("SSLClientCertPath", clientCertificate);
      query.set("SSLClientKeyPath", clientPrivateKey);
      const certificateAuthority = stringValue(target.cert ?? target.ca_cert_path);
      if (certificateAuthority) query.set("SSLCertPath", certificateAuthority);
    }
    if (method === "oauth" || method === "oauth_console") options["trino.external_authentication"] ??= "true";
    copyTargetOptions(target, options, [
      ["impersonation_user", "trino.impersonation_user"],
      ["session_user", "trino.session_user"],
    ]);
    for (const [header, value] of Object.entries(optionMap(target.http_headers))) {
      if (/[\r\n]/.test(header) || /[\r\n]/.test(value))
        throw new DbtError(`${platformName} HTTP header names and values cannot contain newlines`, { code: "INVALID_PROFILE" });
      options[`trino.http_header.${header}`] ??= value;
    }
    const clientTags = stringList(target.client_tags ?? target.clientTags);
    if (clientTags.length > 0) query.set("clientTags", clientTags.join(","));
    const credentials = user
      ? `${encodeURIComponent(user)}${password && (method === "password" || method === "ldap") ? `:${encodeURIComponent(password)}` : ""}@`
      : "";
    const path = [catalog, schema]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map(encodeURIComponent)
      .join("/");
    const uri = `trino://${credentials}${parsedHost.hostname}:${port}${path ? `/${path}` : ""}${query.size > 0 ? `?${query.toString()}` : ""}`;
    return connectionOptions({ ...options, uri });
  }

  const host = requiredTargetValue(profile, ["host"], options);
  const secure = target.secure === true || target.protocol === "https" || target.scheme === "https";
  const protocol = secure ? "https" : "http";
  const port = stringValue(target.port) ?? (secure ? "8443" : "8123");
  const user = stringValue(target.user ?? target.username);
  const password = stringValue(target.password);
  const database = stringValue(target.database) ?? profile.database ?? profile.schema;
  const auth = user ? `${quoteUri(user)}${password === undefined ? "" : `:${quoteUri(password)}`}@` : "";
  return connectionOptions({ ...options, uri: `${protocol}://${auth}${host}:${port}/${quoteUri(database)}` });
}

async function adbcConnectOptions(
  profile: DbtProfile,
  warehouse: AdbcWarehouse,
): Promise<{ driver: string; databaseOptions: Record<string, string>; entrypoint?: string }> {
  const options = baseAdbcConnectOptions(profile, warehouse);
  if (stringValue(profile.target.adbc_driver)) return options;
  const managedDriver = await resolveDbtCdnAdbcDriverForAdapter(warehouse);
  return managedDriver ? { ...options, ...managedDriver } : options;
}

function parseSeedCsv(source: string, config: ModelConfig): CsvTable {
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

function inferSeedType(values: string[], warehouse: AdbcWarehouse): string {
  const nonEmpty = values.filter((value) => value.length > 0);
  if (warehouse === "exasol") {
    if (nonEmpty.length === 0) return "VARCHAR(2000000)";
    if (nonEmpty.every((value) => /^(true|false)$/i.test(value))) return "BOOLEAN";
    if (nonEmpty.every((value) => /^[-+]?\d+$/.test(value))) {
      const precision = Math.max(...nonEmpty.map((value) => value.replace(/^[-+]/, "").length));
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

function normalizeBigQuerySeedType(type: string): string {
  const aliases: Record<string, string> = {
    float: "FLOAT64",
    integer: "INT64",
    text: "STRING",
  };
  return aliases[type.trim().toLowerCase()] ?? type;
}

function arrowSqlType(arrowType: string, warehouse: AdbcWarehouse): string {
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

function bigQueryTypeIdentifier(identifier: string): string {
  return `\`${identifier.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;
}

function bigQueryScalarSqlType(type: string): string {
  const normalized = type.trim().toUpperCase();
  const aliases: Record<string, string> = {
    INTEGER: "INT64",
    FLOAT: "FLOAT64",
    BOOLEAN: "BOOL",
  };
  return aliases[normalized] ?? (normalized || "STRING");
}

function bigQueryApiFieldSqlType(field: Record<string, unknown>): string {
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

function bigQueryArrowSqlType(type: DataType): string {
  if (DataType.isStruct(type)) {
    return `STRUCT<${type.children.map((field) => `${bigQueryTypeIdentifier(field.name)} ${bigQueryArrowSqlType(field.type)}`).join(", ")}>`;
  }
  if (DataType.isList(type) || DataType.isLargeList(type) || DataType.isFixedSizeList(type)) {
    const elementType = type.children[0]?.type;
    if (!elementType) throw new DbtError("BigQuery array metadata is missing its element type", { code: "BIGQUERY_SCHEMA_TYPE" });
    return `ARRAY<${bigQueryArrowSqlType(elementType)}>`;
  }
  return arrowSqlType(type.toString(), "bigquery");
}

function arrowFieldSqlType(type: DataType, warehouse: AdbcWarehouse): string {
  return warehouse === "bigquery" ? bigQueryArrowSqlType(type) : arrowSqlType(type.toString(), warehouse);
}

function stringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function snowflakeIdentifierReference(value: string, quote: (identifier: string) => string, field: string, maxParts: number): string {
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

function clickhouseDoubleQuotedString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n").replaceAll("\t", "\\t")}"`;
}

function snowflakeTargetLag(value: string | undefined): string | undefined {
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

function snowflakeInteractiveTargetLag(value: string | undefined): string | undefined {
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

function normalizeSnowflakeTargetLag(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "downstream") return normalized;
  const duration = /^(\d+)\s+(seconds?|minutes?|hours?|days?)$/.exec(normalized);
  if (!duration?.[1] || !duration[2]) return normalized;
  const multipliers: Record<string, number> = { second: 1, seconds: 1, minute: 60, minutes: 60, hour: 3600, hours: 3600, day: 86400, days: 86400 };
  return String(Number(duration[1]) * (multipliers[duration[2]] ?? 1));
}

function normalizeSnowflakeWarehouse(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  const trimmed = value.trim();
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1).replaceAll('""', '"') : trimmed;
  return unquoted.toLowerCase();
}

function snowflakeWarehouseIdentifier(value: string, field: string): string {
  const trimmed = value.trim();
  const validUnquoted = /^[A-Za-z_][A-Za-z0-9_$]*$/.test(trimmed);
  const validQuoted = /^"(?:[^"]|"")+"$/.test(trimmed);
  if (!validUnquoted && !validQuoted) {
    throw new DbtError(`Snowflake ${field} must be a warehouse identifier`, { code: "INVALID_MODEL_CONFIG" });
  }
  return trimmed;
}

function optionalSnowflakeConfigValue(value: unknown): string | undefined {
  const text = stringValue(value)?.trim();
  return text === undefined || text.length === 0 || text.toLowerCase() === "none" ? undefined : text;
}

function splitSnowflakeExpressions(value: string): string[] {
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

function hasBalancedSnowflakeOuterParens(value: string): boolean {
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

function normalizeSnowflakeExpression(value: string): string {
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

function normalizeSnowflakeClusterBy(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  let normalized = value.trim();
  if (normalized.toLowerCase().startsWith("linear")) {
    const remainder = normalized.slice("linear".length).trimStart();
    if (hasBalancedSnowflakeOuterParens(remainder)) normalized = remainder;
  }
  if (hasBalancedSnowflakeOuterParens(normalized)) normalized = normalized.slice(1, -1).trim();
  return splitSnowflakeExpressions(normalized).map(normalizeSnowflakeExpression).join(", ");
}

function normalizeSnowflakeImmutableWhere(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  let normalized = value.trim();
  const wrapped = /^immutable\s+where\s+(\([\s\S]*\))$/i.exec(normalized);
  if (wrapped?.[1]) normalized = wrapped[1].slice(1, -1).trim();
  return normalizeSnowflakeExpression(normalized);
}

function normalizeSnowflakeBaseLocation(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0 || value.trim().toLowerCase() === "none") return undefined;
  return value.trim();
}

function isNumericType(type: string): boolean {
  return /^(?:BOOL|BOOLEAN|INT|INT64|INTEGER|BIGINT|SMALLINT|TINYINT|FLOAT|FLOAT64|DOUBLE|DOUBLE PRECISION|REAL|NUMERIC|DECIMAL|NUMBER|UINT\d+|INT\d+)/i.test(
    type.trim(),
  );
}

function cleanSql(sql: string): string {
  return sql.trim().replace(/;\s*$/, "");
}

function withSqlHeader(sqlHeader: string | undefined, sql: string): string {
  const header = sqlHeader?.trim();
  if (!header) return sql;
  const separator = /;\s*$/.test(header) ? `${separatelyExecutedSqlHeader}\n` : "\n";
  return `${header}${separator}${sql}`;
}

function metadataType(value: unknown, isDynamic?: unknown, isInteractive?: unknown): string | undefined {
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

function yamlQuoteBacktickSources(yamlBody: string): string {
  return yamlBody.replace(/^([\t ]*source[\t ]*:[\t ]+)(`(?:``|[^`\r\n])+`(?:\.`(?:``|[^`\r\n])+`)*)/gim, '$1"$2"');
}

function canonicalYamlValue(value: unknown): unknown {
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

function metricViewYamlFingerprint(source: string): string {
  const document = parseDocument(source, { schema: "failsafe", uniqueKeys: true });
  if (document.errors.length > 0) return `text:${source.trim().replace(/\s+/g, " ")}`;
  return JSON.stringify(canonicalYamlValue(document.toJS())) ?? "null";
}

function databricksConfigMap(value: unknown, name: string, nullAsEmpty = false): Record<string, string> {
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

function databricksStringList(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  const entries = typeof value === "string" ? [value] : value;
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
    throw new DbtError("Databricks " + name + " must be a string or a list of non-empty strings", { code: "INVALID_MODEL_CONFIG" });
  }
  return entries.map((entry) => (entry as string).trim());
}

function scheduleIntervalSeconds(value: string, name: string): number {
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

function databricksRefreshSchedule(value: unknown): DatabricksRefreshSchedule {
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
  if (onUpdateValue !== true) throw new DbtError("Databricks schedule.on_update must be true", { code: "INVALID_MODEL_CONFIG" });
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

function databricksRefreshScheduleSql(schedule: DatabricksRefreshSchedule): string {
  if (schedule.mode === "cron") {
    return "SCHEDULE CRON " + stringLiteral(schedule.cron ?? "") + (schedule.timeZoneValue ? " AT TIME ZONE " + stringLiteral(schedule.timeZoneValue) : "");
  }
  if (schedule.mode === "every") return "SCHEDULE EVERY " + schedule.every;
  if (schedule.mode === "on_update") {
    return "TRIGGER ON UPDATE" + (schedule.atMostEvery ? " AT MOST EVERY INTERVAL " + schedule.atMostEvery : "");
  }
  return "";
}

function canonicalDatabricksRefreshSchedule(schedule: DatabricksRefreshSchedule): string {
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

function parseDatabricksRefreshSchedule(value: unknown): DatabricksRefreshSchedule | undefined {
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

function databricksLakeflowRelationConfig(config: ModelConfig): DatabricksLakeflowRelationConfig {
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

function normalizeDatabricksSql(value: string): string {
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

function databricksStreamingQueryFromCreateSql(source: string): string | undefined {
  const pattern = /\bAS\s+(?=(?:\(\s*)?(?:SELECT|WITH|VALUES|TABLE|STREAM)\b)/gi;
  const match = pattern.exec(source);
  if (!match) return undefined;
  let query = cleanSql(source.slice(match.index + match[0].length));
  if (query.startsWith("(") && query.endsWith(")")) query = query.slice(1, -1).trim();
  return query || undefined;
}

function databricksStringArrayValue(value: string | undefined): string[] {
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

function arrowTableResult(table: Table, warehouse: AdbcWarehouse): QueryResult {
  const columns = table.schema.fields.map((field) => field.name);
  const columnTypes = table.schema.fields.map((field) => arrowFieldSqlType(field.type, warehouse));
  const rows = Array.from({ length: table.numRows }, (_value, rowIndex) => columns.map((column) => table.getChild(column)?.get(rowIndex) ?? null));
  return { columns, columnTypes, rows, rowCount: table.numRows };
}

function bigQueryFieldValue(field: Record<string, unknown>, value: unknown): unknown {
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

function bigQueryRows(fieldsValue: unknown, rowsValue: unknown): { columns: string[]; rows: unknown[][] } {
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

function databricksWorkspaceUrl(profile: DbtProfile): string {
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

async function databricksAccessToken(profile: DbtProfile, workspaceUrl: string): Promise<string> {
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

async function databricksApiRequest(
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

export class AdbcAdapter implements DbtAdapter {
  readonly tracksAdapterQueriesAtConnection = true;
  readonly type: AdbcWarehouse;
  readonly supportsIncrementalContracts = true;
  get supportsModelConstraints(): boolean {
    return this.type === "bigquery" || this.type === "exasol" || isTrinoCompatible(this.type);
  }

  getModelConstraintSupport(constraintType: string): DbtModelConstraintSupport {
    if (this.type === "exasol") return ["not_null", "primary_key", "foreign_key"].includes(constraintType) ? "enforced" : "unsupported";
    if (isTrinoCompatible(this.type)) return constraintType === "not_null" ? "enforced" : "unsupported";
    if (this.type !== "bigquery") return "unsupported";
    if (constraintType === "not_null") return "enforced";
    if (constraintType === "primary_key" || constraintType === "foreign_key") return "unenforced";
    return "unsupported";
  }
  private database: AdbcDatabase | undefined;
  private defaultConnection: AdbcConnection | undefined;
  private readonly connectionContext = new AsyncLocalStorage<AdbcConnection>();
  private readonly executionFeedbackContext = new AsyncLocalStorage<{ pressureObserved: boolean }>();
  private queryCommentRuntime: DbtQueryCommentRuntime | undefined;
  private readonly queryCommentConnections = new WeakSet<object>();
  private readonly openTransactions = new WeakSet<object>();
  private executionInterrupted = false;
  private profile: DbtProfile | undefined;
  private adaptiveConcurrencyEnabled = false;
  private adaptiveConcurrencyLimit = 1;
  private adaptiveConcurrencyWindow = 1;
  private adaptiveConcurrencySuccesses = 0;
  private projectQuotingPolicy: Readonly<Record<string, boolean | null>> = {};
  private projectFlags: Readonly<Record<string, unknown>> = {};
  private userSettingsFlags: Readonly<Record<string, unknown>> = {};
  private athenaAwsResources: AthenaAwsResources | undefined;
  private readonly bigQueryDatasetLocationCache = new Map<string, Promise<string | null>>();
  private readonly clickhouseDatabaseEngineCache = new Map<string, string | null>();
  private clickhouseServerVersionPromise: Promise<string> | undefined;
  private databricksIcebergCapabilityPromise: Promise<void> | undefined;
  private clickhouseHasLightweightDeletes = false;
  private clickhouseUsesLightweightDeletes = false;
  private readonly exasolReservedWords = new Set<string>();

  private supportsNodeConcurrency(): boolean {
    return ["bigquery", "databricks", "redshift", "snowflake"].includes(this.type);
  }

  private configureNodeConcurrency(profile: DbtProfile): void {
    const threads = profile.threads;
    this.adaptiveConcurrencyEnabled =
      this.supportsNodeConcurrency() && (["databricks", "snowflake"].includes(this.type) || (threads === 0 && ["bigquery", "redshift"].includes(this.type)));
    this.adaptiveConcurrencyLimit = !this.supportsNodeConcurrency() ? 1 : threads > 0 ? threads : ADBC_DEFAULT_MAX_CONCURRENT_NODES;
    this.adaptiveConcurrencyWindow = this.adaptiveConcurrencyEnabled ? 1 : this.adaptiveConcurrencyLimit;
    this.adaptiveConcurrencySuccesses = 0;
  }

  private observeBackpressure(error: unknown, feedback = this.executionFeedbackContext.getStore()): void {
    if (!this.adaptiveConcurrencyEnabled || !isAdbcBackpressureError(this.type, error)) return;
    if (feedback?.pressureObserved) return;
    if (feedback) feedback.pressureObserved = true;
    this.adaptiveConcurrencyWindow = Math.max(1, Math.floor(this.adaptiveConcurrencyWindow / 2));
    this.adaptiveConcurrencySuccesses = 0;
  }

  private recordExecutionSuccess(feedback: { pressureObserved: boolean }): void {
    if (!this.adaptiveConcurrencyEnabled || feedback.pressureObserved) return;
    this.adaptiveConcurrencySuccesses += 1;
    if (this.adaptiveConcurrencySuccesses < this.adaptiveConcurrencyWindow) return;
    this.adaptiveConcurrencySuccesses = 0;
    this.adaptiveConcurrencyWindow = Math.min(this.adaptiveConcurrencyLimit, this.adaptiveConcurrencyWindow + 1);
  }

  private get connection(): AdbcConnection | undefined {
    return this.connectionContext.getStore() ?? this.defaultConnection;
  }

  private set connection(connection: AdbcConnection | undefined) {
    this.defaultConnection = connection;
  }

  constructor(warehouse: AdbcWarehouse) {
    this.type = warehouse;
  }

  setProjectQuotingPolicy(policy: Readonly<Record<string, boolean | null>>): void {
    this.projectQuotingPolicy = { ...policy };
  }

  setProjectFlags(projectFlags: Readonly<Record<string, unknown>>, userSettingsFlags: Readonly<Record<string, unknown>> = {}): void {
    this.projectFlags = { ...projectFlags };
    this.userSettingsFlags = { ...userSettingsFlags };
  }

  private projectBooleanFlag(name: string): boolean {
    const projectValue = this.projectFlags[name];
    if (typeof projectValue === "boolean") return projectValue;
    return this.userSettingsFlags[name] === true;
  }

  private quoteRelationPart(identifier: string, part: "database" | "schema" | "identifier"): string {
    return this.relationPartIsQuoted(part, identifier) ? this.quote(identifier) : identifier;
  }

  private relationPartIsQuoted(part: "database" | "schema" | "identifier", identifier?: string): boolean {
    const configured = this.projectQuotingPolicy[part];
    if (configured === true) return true;
    if (this.type === "exasol" && identifier !== undefined && this.exasolReservedWords.has(identifier.toUpperCase())) return true;
    return configured ?? (this.type !== "snowflake" && this.type !== "exasol");
  }

  private relationMetadataNamePredicate(column: string, value: string, part: "schema" | "identifier"): string {
    const literal = stringLiteral(value);
    return this.relationPartIsQuoted(part, value) ? `${column} = ${literal}` : `UPPER(${column}) = UPPER(${literal})`;
  }

  setQueryCommentRuntime(runtime: DbtQueryCommentRuntime): void {
    this.queryCommentRuntime = runtime;
    if (this.connection) this.installQueryCommentRuntime(this.connection);
  }

  private shouldStopQueryRetry(connection: AdbcConnection): boolean {
    return this.executionInterrupted || (this.type === "redshift" && this.openTransactions.has(connection));
  }

  private recordTransactionBoundary(connection: AdbcConnection, sql: string): void {
    const normalized = sql
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/--[^\r\n]*/g, " ")
      .trim()
      .replace(/;+$/, "")
      .trim()
      .toLowerCase();
    if (/^(?:begin|start\s+transaction)\b/.test(normalized)) {
      this.openTransactions.add(connection);
    } else if (/^(?:commit|end|rollback|abort)\b/.test(normalized) && !/^rollback\s+(?:work\s+)?to\b/.test(normalized)) {
      this.openTransactions.delete(connection);
    }
  }

  private async retryConnectionQuery<T>(connection: AdbcConnection, run: () => Promise<T>): Promise<T> {
    const feedback = this.executionFeedbackContext.getStore() ?? { pressureObserved: false };
    try {
      return await retryAdbcQuery(
        this.type,
        this.profile?.target ?? {},
        run,
        () => this.shouldStopQueryRetry(connection),
        (error) => this.observeBackpressure(error, feedback),
      );
    } catch (error) {
      this.observeBackpressure(error, feedback);
      throw error;
    }
  }

  private async executeLakeComputeQuery(connection: AdbcConnection, sql: string, params?: Table): Promise<Table> {
    const statement = await connection.createStatement();
    try {
      await statement.setSqlQuery(sql);
      if (params) await statement.bind(params);
      return await this.retryConnectionQuery(connection, async () => {
        const reader = await statement.executeQuery();
        try {
          const batches = [];
          for await (const batch of reader) batches.push(batch);
          return new Table(reader.schema, batches);
        } catch (error) {
          await Promise.resolve(reader.cancel()).catch(() => undefined);
          throw error;
        }
      });
    } finally {
      await statement.close().catch(() => undefined);
    }
  }

  private async executeLakeComputeUpdate(connection: AdbcConnection, sql: string, params?: Table): Promise<number> {
    const statement = await connection.createStatement();
    try {
      await statement.setSqlQuery(sql);
      if (params) await statement.bind(params);
      return await this.retryConnectionQuery(connection, () => statement.executeUpdate());
    } finally {
      await statement.close().catch(() => undefined);
    }
  }

  private installQueryCommentRuntime(connection: AdbcConnection): void {
    if (this.queryCommentConnections.has(connection)) return;
    const query = connection.query.bind(connection);
    connection.query = async (sql, params) => {
      const runtime = this.queryCommentRuntime;
      const execute = async () => {
        const decoratedSql = runtime?.decorate(sql) ?? sql;
        const result =
          this.type === "lakecompute"
            ? await this.executeLakeComputeQuery(connection, decoratedSql, params)
            : await this.retryConnectionQuery(connection, () => query(decoratedSql, params));
        this.recordTransactionBoundary(connection, sql);
        return result;
      };
      return runtime?.trackAdapterQuery ? runtime.trackAdapterQuery(sql, execute) : execute();
    };
    const execute = connection.execute.bind(connection);
    connection.execute = async (sql, params) => {
      const runtime = this.queryCommentRuntime;
      const run = async () => {
        const decoratedSql = runtime?.decorate(sql) ?? sql;
        const result =
          this.type === "lakecompute"
            ? await this.executeLakeComputeUpdate(connection, decoratedSql, params)
            : await this.retryConnectionQuery(connection, () => execute(decoratedSql, params));
        this.recordTransactionBoundary(connection, sql);
        return result;
      };
      return runtime?.trackAdapterQuery ? runtime.trackAdapterQuery(sql, run) : run();
    };
    this.queryCommentConnections.add(connection);
  }

  get autoBeginTransactions(): boolean {
    return !["athena", "bigquery", "clickhouse", "databricks", "spark", "snowflake"].includes(this.type);
  }

  get maxConcurrentNodes(): number {
    if (!this.supportsNodeConcurrency()) return 1;
    return this.adaptiveConcurrencyEnabled ? this.adaptiveConcurrencyWindow : this.maxConcurrentNodeLimit;
  }

  get maxConcurrentNodeLimit(): number {
    if (!this.supportsNodeConcurrency()) return 1;
    const threads = this.profile?.threads ?? 0;
    if (threads > 0) return threads;
    return this.adaptiveConcurrencyEnabled ? ADBC_DEFAULT_MAX_CONCURRENT_NODES : Math.max(1, os.availableParallelism());
  }

  get supportsMicrobatchConcurrency(): boolean {
    return this.type === "bigquery" || this.type === "snowflake";
  }

  get maxConcurrentMicrobatches(): number {
    if (!this.supportsMicrobatchConcurrency) return 1;
    const threads = this.profile?.threads ?? 1;
    return threads > 0 ? threads : Math.max(1, os.availableParallelism());
  }

  async connect(profile: DbtProfile): Promise<void> {
    if (this.connection) return;
    const options = await adbcConnectOptions(profile, this.type);
    const database = new AdbcDatabase(options);
    this.profile = profile;
    this.configureNodeConcurrency(profile);
    try {
      const connection = await retryAdbcConnection(
        this.type,
        profile.target,
        () => database.connect(),
        (error) => this.observeBackpressure(error),
      );
      this.installQueryCommentRuntime(connection);
      await connection.query("SELECT 1");
      if (this.type === "exasol") {
        await connection.execute("ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD'");
        const timestampFormat = stringValue(profile.target.timestamp_format ?? profile.target.timestampFormat) ?? "YYYY-MM-DDTHH:MI:SS.FF6";
        await connection.execute(`ALTER SESSION SET NLS_TIMESTAMP_FORMAT = ${stringLiteral(timestampFormat)}`);
        this.exasolReservedWords.clear();
        try {
          const keywords = arrowTableResult(await connection.query("SELECT keyword FROM sys.exa_sql_keywords WHERE reserved = TRUE"), this.type);
          for (const row of keywords.rows) {
            const keyword = row[0];
            if (typeof keyword === "string") this.exasolReservedWords.add(keyword.toUpperCase());
          }
        } catch {
          // Relation creation and lookups remain available if keyword metadata is restricted.
        }
      }
      if (this.type === "clickhouse") {
        this.clickhouseUsesLightweightDeletes = enabled(profile.target.use_lw_deletes ?? profile.target.useLwDeletes);
        if (this.clickhouseUsesLightweightDeletes) {
          await connection.execute("SET allow_experimental_lightweight_delete = 1");
          this.clickhouseHasLightweightDeletes = true;
        } else {
          try {
            const settings = arrowTableResult(
              await connection.query("SELECT value FROM system.settings WHERE name = 'allow_experimental_lightweight_delete' LIMIT 1"),
              this.type,
            );
            this.clickhouseHasLightweightDeletes = enabled(settings.rows[0]?.[0]) || settings.rows[0]?.[0] === "1";
          } catch {
            this.clickhouseHasLightweightDeletes = false;
          }
        }
      }
      this.database = database;
      this.connection = connection;
      this.installQueryCommentRuntime(connection);
    } catch (error) {
      this.profile = undefined;
      await database.close().catch(() => undefined);
      throw new DbtError(`Could not connect to ${this.type} through ADBC. Check the driver installation and profile connection options.`, {
        code: "ADBC_CONNECTION_FAILED",
        cause: error,
      });
    }
  }

  async withExecutionContext<T>(action: () => Promise<T>): Promise<T> {
    if (!this.supportsNodeConcurrency() || this.connectionContext.getStore()) return action();
    const database = this.database;
    if (!database) throw new DbtError(`The ${this.type} adapter is not connected`, { code: "ADAPTER_NOT_CONNECTED" });
    const profile = this.profile;
    if (!profile) throw new DbtError(`The ${this.type} adapter is not connected`, { code: "ADAPTER_NOT_CONNECTED" });
    const feedback = { pressureObserved: false };
    let connection: AdbcConnection | undefined;
    try {
      connection = await retryAdbcConnection(
        this.type,
        profile.target,
        () => database.connect(),
        (error) => this.observeBackpressure(error, feedback),
      );
      this.installQueryCommentRuntime(connection);
      const result = await this.executionFeedbackContext.run(feedback, () => this.connectionContext.run(connection as AdbcConnection, action));
      this.recordExecutionSuccess(feedback);
      return result;
    } catch (error) {
      this.observeBackpressure(error, feedback);
      throw error;
    } finally {
      if (connection) await connection.close();
    }
  }

  async withMicrobatchExecutionContext<T>(action: () => Promise<T>): Promise<T> {
    if (!this.supportsMicrobatchConcurrency) return action();
    return this.withExecutionContext(action);
  }

  async close(): Promise<void> {
    const connection = this.connection;
    const database = this.database;
    const athenaAwsResources = this.athenaAwsResources;
    this.connection = undefined;
    this.database = undefined;
    this.profile = undefined;
    this.athenaAwsResources = undefined;
    this.bigQueryDatasetLocationCache.clear();
    this.clickhouseDatabaseEngineCache.clear();
    this.databricksIcebergCapabilityPromise = undefined;
    this.clickhouseHasLightweightDeletes = false;
    this.clickhouseUsesLightweightDeletes = false;
    this.executionInterrupted = false;
    try {
      if (connection) await connection.close();
    } finally {
      try {
        if (database) await database.close();
      } finally {
        athenaAwsResources?.close();
      }
    }
  }

  async cancelActiveQuery(): Promise<boolean> {
    this.executionInterrupted = true;
    return false;
  }

  async beginTransaction(): Promise<void> {
    if (this.type === "bigquery" || this.type === "clickhouse" || this.type === "databricks" || this.type === "spark") return;
    await this.requireConnection().execute("BEGIN TRANSACTION");
  }

  async commitTransaction(): Promise<void> {
    if (this.type === "bigquery" || this.type === "clickhouse" || this.type === "databricks" || this.type === "spark") return;
    await this.requireConnection().execute("COMMIT");
  }

  async rollbackTransaction(): Promise<void> {
    if (this.type === "bigquery" || this.type === "clickhouse" || this.type === "databricks" || this.type === "spark") return;
    await this.requireConnection().execute("ROLLBACK");
  }

  private async bigQueryApiRequest(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const profile = this.profile;
    if (!profile) throw new DbtError("The BigQuery adapter is not connected", { code: "ADAPTER_NOT_CONNECTED" });
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${await googleCloudAccessToken(profile)}`);
    const quotaProject = stringValue(profile.target.quota_project);
    if (quotaProject) headers.set("x-goog-user-project", quotaProject);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(30_000) });
    const responseText = await response.text();
    let payload: Record<string, unknown> = {};
    try {
      payload = mapping(JSON.parse(responseText));
    } catch {
      payload = {};
    }
    if (!response.ok) {
      const apiError = mapping(payload.error);
      const message = stringValue(apiError.message) ?? (responseText.slice(0, 1000) || `HTTP ${response.status}`);
      const apiErrors = Array.isArray(apiError.errors) ? apiError.errors.map(mapping) : [];
      const reasons = [stringValue(apiError.reason), ...apiErrors.map((entry) => stringValue(entry.reason))].filter(
        (reason): reason is string => reason !== undefined,
      );
      const retryable = reasons.some(isBigQueryTransientJobReason);
      const rateLimited = reasons.some((reason) => reason === "rateLimitExceeded" || reason === "jobRateLimitExceeded");
      throw new DbtError(`BigQuery API request failed (HTTP ${response.status}): ${message}`, {
        code: rateLimited ? "BIGQUERY_RATE_LIMIT_RETRYABLE_QUERY_ERROR" : retryable ? "BIGQUERY_RETRYABLE_QUERY_ERROR" : "BIGQUERY_QUERY_FAILED",
      });
    }
    return payload;
  }

  private executeBigQueryJobRetry(sql: string, fetchResults: boolean, locationOverride?: string): Promise<QueryResult> {
    const feedback = this.executionFeedbackContext.getStore() ?? { pressureObserved: false };
    return retryAdbcQuery(
      this.type,
      this.profile?.target ?? {},
      () => this.executeBigQueryJob(sql, fetchResults, locationOverride),
      () => this.executionInterrupted,
      (error) => this.observeBackpressure(error, feedback),
    ).catch((error: unknown) => {
      this.observeBackpressure(error, feedback);
      throw error;
    });
  }

  private bigQueryReservation(): string | undefined {
    return this.queryCommentRuntime?.jobReservationForCurrentQuery?.() ?? stringValue(this.profile?.target.reservation);
  }

  private shouldSubmitBigQueryJobs(): boolean {
    return this.queryCommentRuntime?.jobLabelEnabled === true || this.bigQueryReservation() !== undefined;
  }

  private async executeBigQueryJob(sql: string, fetchResults: boolean, locationOverride?: string): Promise<QueryResult> {
    const profile = this.profile;
    if (!profile) throw new DbtError("The BigQuery adapter is not connected", { code: "ADAPTER_NOT_CONNECTED" });
    const target = profile.target;
    const options = optionMap(target.adbc_options ?? target.adbcOptions);
    const project = stringValue(target.project ?? target.project_id ?? target.database) ?? options["adbc.bigquery.sql.project_id"] ?? profile.database;
    if (!project) throw new DbtError("BigQuery job submission requires a project ID in the profile", { code: "INVALID_PROFILE" });
    const dataset = stringValue(target.dataset ?? target.schema) ?? options["adbc.bigquery.sql.dataset_id"] ?? profile.schema;
    const location = locationOverride ?? stringValue(target.location) ?? options["adbc.bigquery.sql.location"];
    const labels = new Map<string, string>();
    for (const [key, value] of Object.entries(this.queryCommentRuntime?.jobLabelsForCurrentQuery?.() ?? {})) {
      const normalizedKey = key.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
      if (!normalizedKey) continue;
      const labelKey = (/^[a-z]/.test(normalizedKey) ? normalizedKey : `dbt_${normalizedKey}`).slice(0, 63);
      const labelValue = value
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "_")
        .slice(0, 63);
      labels.set(labelKey, labelValue);
      if (labels.size >= 64) break;
    }
    const reservation = this.bigQueryReservation();
    const jobTimeout = Number(target.job_execution_timeout_seconds ?? target.jobExecutionTimeoutSeconds);
    const jobTimeoutMs = Number.isFinite(jobTimeout) && jobTimeout > 0 ? Math.floor(jobTimeout * 1000) : undefined;

    const queryConfig: Record<string, unknown> = { query: sql, useLegacySql: false };
    if (dataset) queryConfig.defaultDataset = { projectId: project, datasetId: dataset };
    const maximumBytesBilled = stringValue(target.maximum_bytes_billed ?? target.maximumBytesBilled ?? options["adbc.bigquery.sql.query.max_bytes_billed"]);
    if (maximumBytesBilled && /^\d+$/.test(maximumBytesBilled)) queryConfig.maximumBytesBilled = maximumBytesBilled;
    queryConfig.priority = stringValue(target.priority)?.toLowerCase() === "batch" ? "BATCH" : "INTERACTIVE";
    const jobId = `dbt_ts_${randomUUID().replaceAll("-", "")}`;
    const jobReference: Record<string, string> = { projectId: project, jobId };
    if (location) jobReference.location = location;
    const jobUrl = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(project)}/jobs/${encodeURIComponent(jobId)}`;
    const queryUrl = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(project)}/queries/${encodeURIComponent(jobId)}`;
    const queryParameters = new URLSearchParams({ timeoutMs: "10000", maxResults: fetchResults ? "10000" : "1" });
    if (location) queryParameters.set("location", location);
    const createdJob = await this.bigQueryApiRequest(`https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(project)}/jobs`, {
      method: "POST",
      body: JSON.stringify({
        jobReference,
        configuration: {
          ...(labels.size > 0 ? { labels: Object.fromEntries(labels) } : {}),
          ...(reservation ? { reservation } : {}),
          ...(jobTimeoutMs === undefined ? {} : { jobTimeoutMs }),
          query: queryConfig,
        },
      }),
    });
    const createdReference = mapping(createdJob.jobReference);
    const resolvedLocation = location ?? stringValue(createdReference.location);
    if (resolvedLocation) queryParameters.set("location", resolvedLocation);

    const getJobUrl = new URL(jobUrl);
    if (resolvedLocation) getJobUrl.searchParams.set("location", resolvedLocation);
    let queryResponse = await this.bigQueryApiRequest(`${queryUrl}?${queryParameters.toString()}`);
    while (queryResponse.jobComplete !== true) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      queryResponse = await this.bigQueryApiRequest(`${queryUrl}?${queryParameters.toString()}`);
    }
    const job = await this.bigQueryApiRequest(getJobUrl.toString());
    const status = mapping(job.status);
    const errorResult = mapping(status.errorResult);
    const jobError = stringValue(errorResult.message);
    if (jobError) {
      const reason = stringValue(errorResult.reason);
      const code =
        reason === "rateLimitExceeded" || reason === "jobRateLimitExceeded"
          ? "BIGQUERY_RATE_LIMIT_RETRYABLE_QUERY_ERROR"
          : isBigQueryTransientJobReason(reason)
            ? "BIGQUERY_RETRYABLE_QUERY_ERROR"
            : "BIGQUERY_QUERY_FAILED";
      throw new DbtError(`BigQuery job ${jobId} failed: ${jobError}`, { code });
    }

    const statistics = mapping(job.statistics);
    const queryStatistics = mapping(statistics.query);
    const affectedRowsValue = stringValue(queryStatistics.numDmlAffectedRows);
    if (!fetchResults) return { columns: [], rows: [], rowCount: affectedRowsValue ? Number(affectedRowsValue) : 0 };

    const schema = mapping(queryResponse.schema);
    const fields = Array.isArray(schema.fields) ? schema.fields : [];
    const result = bigQueryRows(fields, queryResponse.rows);
    const columnTypes = fields.map((field) => bigQueryApiFieldSqlType(mapping(field)));
    const pageRows = [...result.rows];
    let pageToken = stringValue(queryResponse.pageToken);
    while (pageToken) {
      const pageParameters = new URLSearchParams({ maxResults: "10000", pageToken });
      if (resolvedLocation) pageParameters.set("location", resolvedLocation);
      const page = await this.bigQueryApiRequest(`${queryUrl}?${pageParameters.toString()}`);
      pageRows.push(...bigQueryRows(fields, page.rows).rows);
      pageToken = stringValue(page.pageToken);
    }
    const totalRows = Number(queryResponse.totalRows);
    return { columns: result.columns, columnTypes, rows: pageRows, rowCount: Number.isFinite(totalRows) ? totalRows : pageRows.length };
  }

  async execute(sql: string, options: { fetch?: boolean } = {}): Promise<QueryResult> {
    if (this.executionInterrupted) throw new DbtError("The dbt command was interrupted", { code: "COMMAND_INTERRUPTED" });
    const connection = this.requireConnection();
    const executableSql = await this.prepareSqlHeader(sql);
    if (this.type === "bigquery" && this.shouldSubmitBigQueryJobs()) {
      const runtime = this.queryCommentRuntime;
      const execute = () => this.executeBigQueryJobRetry(runtime?.decorate(executableSql) ?? executableSql, options.fetch === true);
      return runtime?.trackAdapterQuery ? runtime.trackAdapterQuery(sql, execute) : execute();
    }
    if (options.fetch) return arrowTableResult(await connection.query(executableSql), this.type);
    const rowCount = await connection.execute(executableSql);
    return { columns: [], rows: [], rowCount: Number(rowCount) };
  }

  private async prepareSqlHeader(sql: string): Promise<string> {
    const separatorIndex = sql.indexOf(separatelyExecutedSqlHeader);
    if (separatorIndex < 0) return sql;
    if (this.type !== "exasol") return sql.replaceAll(separatelyExecutedSqlHeader, "\n");
    const header = sql.slice(0, separatorIndex).trim().replace(/;\s*$/, "").trim();
    if (header) await this.execute(header);
    return sql.slice(separatorIndex + separatelyExecutedSqlHeader.length);
  }

  quote(identifier: string): string {
    const delimiter = this.type === "bigquery" || this.type === "clickhouse" || this.type === "databricks" || this.type === "spark" ? "`" : '"';
    return delimiter + identifier.replaceAll(delimiter, delimiter + delimiter) + delimiter;
  }

  private athenaTableType(config?: ModelConfig | Record<string, unknown>): "hive" | "iceberg" {
    const configured = (stringValue(config?.table_type ?? config?.tableType) ?? "hive").toLowerCase();
    if (configured !== "hive" && configured !== "iceberg") {
      throw new DbtError(`Athena table_type must be hive or iceberg, received ${JSON.stringify(configured)}`, { code: "INVALID_MODEL_CONFIG" });
    }
    return configured;
  }

  private athenaTableLocation(relation: RelationParts, config?: ModelConfig | Record<string, unknown>, temporary = false): string {
    const target = this.profile?.target;
    const options = optionMap(target?.adbc_options ?? target?.adbcOptions);
    const explicitLocation = temporary ? undefined : stringValue(config?.external_location ?? config?.externalLocation);
    if (explicitLocation && this.athenaTableType(config) === "iceberg") {
      throw new DbtError("Athena external_location cannot be used with table_type iceberg", { code: "INVALID_MODEL_CONFIG" });
    }
    const dataDirectory = stringValue(config?.s3_data_dir ?? config?.s3DataDir ?? target?.s3_data_dir ?? target?.s3DataDir);
    const temporaryDirectory = temporary
      ? stringValue(config?.s3_tmp_table_dir ?? config?.s3TmpTableDir ?? target?.s3_tmp_table_dir ?? target?.s3TmpTableDir)
      : undefined;
    const stagingDirectory = stringValue(
      target?.s3_staging_dir ?? target?.s3StagingDir ?? target?.output_location ?? options["athena.statement.output_location"],
    );
    const root = explicitLocation ?? temporaryDirectory ?? dataDirectory ?? stagingDirectory;
    if (!root || !/^s3:\/\/[^/]+(?:\/.*)?$/i.test(root)) {
      throw new DbtError("Athena tables require s3_staging_dir or s3_data_dir with an S3 URI", { code: "INVALID_PROFILE" });
    }
    const rootWithTablePrefix = explicitLocation || temporaryDirectory || dataDirectory ? root : `${root.replace(/\/+$/, "")}/tables`;
    if (explicitLocation) return `${rootWithTablePrefix.replace(/\/+$/, "")}/`;
    const schema = relation.schema ?? this.profile?.schema ?? "default";
    const naming = (
      stringValue(config?.s3_data_naming ?? config?.s3DataNaming ?? target?.s3_data_naming ?? target?.s3DataNaming) ?? "schema_table_unique"
    ).toLowerCase();
    const table = relation.identifier;
    const pathParts =
      naming === "unique"
        ? [randomUUID()]
        : naming === "table"
          ? [table]
          : naming === "table_unique"
            ? [table, randomUUID()]
            : naming === "schema_table"
              ? [schema, table]
              : naming === "schema_table_unique"
                ? [schema, table, randomUUID()]
                : undefined;
    if (!pathParts) {
      throw new DbtError(`Athena s3_data_naming ${JSON.stringify(naming)} is not supported`, { code: "INVALID_MODEL_CONFIG" });
    }
    return `${rootWithTablePrefix.replace(/\/+$/, "")}/${pathParts.map(encodeURIComponent).join("/")}/`;
  }

  private async athenaCtasOptions(relation: RelationParts, config?: ModelConfig): Promise<string> {
    const tableType = this.athenaTableType(config);
    const format = (stringValue(config?.format) ?? "PARQUET").toUpperCase();
    if (!["PARQUET", "ORC", "AVRO", "JSON", "TEXTFILE"].includes(format)) {
      throw new DbtError(`Athena format ${JSON.stringify(format)} is not supported`, { code: "INVALID_MODEL_CONFIG" });
    }
    if (tableType === "iceberg" && !["PARQUET", "ORC", "AVRO"].includes(format)) {
      throw new DbtError(`Athena Iceberg format ${JSON.stringify(format)} is not supported`, { code: "INVALID_MODEL_CONFIG" });
    }
    if (tableType === "iceberg" && stringValue(config?.external_location ?? config?.externalLocation)) {
      throw new DbtError("Athena external_location cannot be used with table_type iceberg", { code: "INVALID_MODEL_CONFIG" });
    }
    const target = this.profile?.target;
    const options = optionMap(target?.adbc_options ?? target?.adbcOptions);
    const workGroup = stringValue(target?.work_group ?? target?.workgroup) ?? options["athena.work_group"];
    const skipWorkGroupCheck = enabled(target?.skip_workgroup_check ?? target?.skipWorkgroupCheck);
    const workGroupOutputLocationEnforced =
      workGroup !== undefined && !skipWorkGroupCheck ? await this.athenaAws().isWorkGroupOutputLocationEnforced(workGroup) : false;
    const properties: string[] = [`table_type = '${tableType.toUpperCase()}'`, `is_external = ${tableType === "iceberg" ? "false" : "true"}`];
    const partitionSpecs = this.athenaPartitionSpecs(config);
    if (partitionSpecs.length > 0) {
      const partitionProperty = tableType === "iceberg" ? "partitioning" : "partitioned_by";
      properties.push(`${partitionProperty} = ARRAY[${partitionSpecs.map(stringLiteral).join(", ")}]`);
    }
    if (tableType === "iceberg") {
      properties.push(`location = ${stringLiteral(this.athenaTableLocation(relation, config))}`);
    } else {
      if (!workGroupOutputLocationEnforced) {
        const externalLocation = stringValue(config?.external_location ?? config?.externalLocation) ?? this.athenaTableLocation(relation, config);
        if (!/^s3:\/\/[^/]+(?:\/.*)?$/i.test(externalLocation)) {
          throw new DbtError("Athena external_location must be an S3 URI", { code: "INVALID_MODEL_CONFIG" });
        }
        properties.push(`external_location = ${stringLiteral(externalLocation)}`);
      }
    }

    const bucketedByValue = config?.bucketed_by ?? config?.bucketedBy;
    const bucketCountValue = config?.bucket_count ?? config?.bucketCount;
    let bucketedBy: string[] = [];
    let bucketCount: number | undefined;
    if (
      tableType === "iceberg" &&
      ((bucketedByValue !== undefined && bucketedByValue !== null) || (bucketCountValue !== undefined && bucketCountValue !== null))
    ) {
      emitDbtWarning("AthenaIcebergBucketsIgnored", "bucketed_by and bucket_count are ignored for Iceberg tables; use a bucket transform in partitioned_by");
    } else {
      if (bucketedByValue !== undefined && bucketedByValue !== null) {
        if (typeof bucketedByValue === "string") bucketedBy = [bucketedByValue];
        else if (Array.isArray(bucketedByValue) && bucketedByValue.every((value): value is string => typeof value === "string")) bucketedBy = bucketedByValue;
        else throw new DbtError("Athena bucketed_by must be a column name or a list of column names", { code: "INVALID_MODEL_CONFIG" });
        if (bucketedBy.length === 0 || bucketedBy.some((column) => column.trim().length === 0)) {
          throw new DbtError("Athena bucketed_by must contain at least one non-empty column name", { code: "INVALID_MODEL_CONFIG" });
        }
        bucketedBy = bucketedBy.map((column) => column.trim());
        if (new Set(bucketedBy.map((column) => column.toLowerCase())).size !== bucketedBy.length) {
          throw new DbtError("Athena bucketed_by cannot repeat a column", { code: "INVALID_MODEL_CONFIG" });
        }
      }
      if (bucketCountValue !== undefined && bucketCountValue !== null) {
        bucketCount = Number(bucketCountValue);
        if (!Number.isSafeInteger(bucketCount) || bucketCount < 1) {
          throw new DbtError("Athena bucket_count must be a positive integer", { code: "INVALID_MODEL_CONFIG" });
        }
      }
      if (bucketedBy.length > 0 !== (bucketCount !== undefined)) {
        throw new DbtError("Athena bucketed_by and bucket_count must be configured together", { code: "INVALID_MODEL_CONFIG" });
      }
      if (bucketedBy.length > 0 && bucketCount !== undefined) {
        properties.push(`bucketed_by = ARRAY[${bucketedBy.map(stringLiteral).join(", ")}]`, `bucket_count = ${bucketCount}`);
      }
    }

    const fieldDelimiterValue = config?.field_delimiter ?? config?.fieldDelimiter;
    if (fieldDelimiterValue !== undefined && fieldDelimiterValue !== null) {
      if (typeof fieldDelimiterValue !== "string" || fieldDelimiterValue.length !== 1) {
        throw new DbtError("Athena field_delimiter must be a single character string", { code: "INVALID_MODEL_CONFIG" });
      }
      if (format !== "TEXTFILE") throw new DbtError("Athena field_delimiter requires format TEXTFILE", { code: "INVALID_MODEL_CONFIG" });
      properties.push(`field_delimiter = ${stringLiteral(fieldDelimiterValue)}`);
    }
    const writeCompressionValue = config?.write_compression ?? config?.writeCompression;
    if (writeCompressionValue !== undefined && writeCompressionValue !== null) {
      if (typeof writeCompressionValue !== "string" || writeCompressionValue.trim().length === 0) {
        throw new DbtError("Athena write_compression must be a non-empty string", { code: "INVALID_MODEL_CONFIG" });
      }
      if (!["PARQUET", "ORC", "JSON", "TEXTFILE"].includes(format)) {
        throw new DbtError(`Athena write_compression is not supported for format ${JSON.stringify(format)}`, { code: "INVALID_MODEL_CONFIG" });
      }
      properties.push(`write_compression = ${stringLiteral(writeCompressionValue)}`);
    }

    const tablePropertiesValue = config?.table_properties ?? config?.tableProperties;
    if (
      tablePropertiesValue !== undefined &&
      (typeof tablePropertiesValue !== "object" || tablePropertiesValue === null || Array.isArray(tablePropertiesValue))
    ) {
      throw new DbtError("Athena table_properties must be a mapping", { code: "INVALID_MODEL_CONFIG" });
    }
    const tableProperties = mapping(tablePropertiesValue);
    const tablePropertyEntries = Object.entries(tableProperties);
    if (
      tablePropertyEntries.some(
        ([key, value]) =>
          !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) ||
          !(typeof value === "string" || typeof value === "number" || typeof value === "boolean") ||
          (typeof value === "number" && !Number.isFinite(value)),
      )
    ) {
      throw new DbtError("Athena table_properties must map valid property names to scalar values", { code: "INVALID_MODEL_CONFIG" });
    }
    if (tablePropertyEntries.length > 0 && tableType !== "iceberg") {
      throw new DbtError("Athena table_properties are supported only for Iceberg tables", { code: "INVALID_MODEL_CONFIG" });
    }
    const reservedProperties = new Set([
      "table_type",
      "is_external",
      "location",
      "external_location",
      "partitioned_by",
      "partitioning",
      "bucketed_by",
      "bucket_count",
      "field_delimiter",
      "write_compression",
      "format",
    ]);
    const duplicateProperty = tablePropertyEntries.find(([key]) => reservedProperties.has(key.toLowerCase()));
    if (duplicateProperty) {
      throw new DbtError(`Athena table_properties cannot override CTAS property ${JSON.stringify(duplicateProperty[0])}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const renderTablePropertyValue = (value: unknown): string => {
      if (typeof value === "boolean" || typeof value === "number") return String(value);
      if (typeof value !== "string")
        throw new DbtError("Athena table_properties values must be strings, numbers, or booleans", { code: "INVALID_MODEL_CONFIG" });
      if (/^(?:true|false)$/i.test(value.trim())) return value.trim().toLowerCase();
      if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value.trim())) return value.trim();
      return stringLiteral(value);
    };
    for (const [key, value] of tablePropertyEntries) {
      properties.push(`${key} = ${renderTablePropertyValue(value)}`);
    }
    properties.push(`format = ${stringLiteral(format)}`);
    return ` WITH (${properties.join(", ")})`;
  }

  private athenaAws(): AthenaAwsResources {
    if (this.type !== "athena") throw new DbtError("AWS resource access is only available for the Athena adapter", { code: "INVALID_ADAPTER_OPERATION" });
    if (this.athenaAwsResources) return this.athenaAwsResources;
    const target = this.profile?.target;
    if (!target) throw new DbtError("The Athena adapter is not connected", { code: "ADAPTER_NOT_CONNECTED" });
    const options = optionMap(target.adbc_options ?? target.adbcOptions);
    const profileName = stringValue(target.aws_profile_name) ?? options["athena.auth.profile.profile_name"];
    const accessKeyId = stringValue(target.aws_access_key_id) ?? options["athena.auth.access_key.access_key_id"];
    const secretAccessKey = stringValue(target.aws_secret_access_key) ?? options["athena.auth.access_key.secret_access_key"];
    const sessionToken = stringValue(target.aws_session_token) ?? options["athena.auth.access_key.session_token"];
    const configuredAuthType = (stringValue(target.athena_auth_type) ?? options["athena.auth.type"] ?? "").toLowerCase();
    const authType = configuredAuthType || (profileName ? "profile" : accessKeyId || secretAccessKey || sessionToken ? "access_key" : "default");
    const region = stringValue(target.region_name ?? target.region ?? target.aws_region) ?? options["athena.aws.region"];
    this.athenaAwsResources = new AthenaAwsResources({
      ...(region ? { region } : {}),
      ...(authType === "profile" && profileName ? { profileName } : {}),
      ...(authType === "access_key"
        ? {
            ...(accessKeyId ? { accessKeyId } : {}),
            ...(secretAccessKey ? { secretAccessKey } : {}),
            ...(sessionToken ? { sessionToken } : {}),
          }
        : {}),
    });
    return this.athenaAwsResources;
  }

  private athenaGlueCatalogId(): string | undefined {
    const target = this.profile?.target;
    const catalogName = stringValue(target?.catalog ?? target?.database) ?? this.profile?.database ?? "AwsDataCatalog";
    const catalogId = stringValue(target?.glue_catalog_id ?? target?.catalog_id);
    if (catalogName.toLowerCase() !== "awsdatacatalog" && !catalogId) {
      throw new DbtError(`Athena Glue operations require AwsDataCatalog or a configured glue_catalog_id; received ${JSON.stringify(catalogName)}`, {
        code: "UNSUPPORTED_ATHENA_CATALOG_OPERATION",
      });
    }
    return catalogId;
  }

  private athenaGlueRelation(relation: RelationParts): AthenaGlueRelation {
    const catalogId = this.athenaGlueCatalogId();
    return {
      databaseName: relation.schema ?? this.defaultSchema() ?? "default",
      tableName: relation.identifier,
      ...(catalogId ? { catalogId } : {}),
    };
  }

  async persistResourceDocs(options: { node: DbtNode; relation: RelationParts; project: Pick<DbtProjectConfig, "name" | "version"> }): Promise<string[]> {
    const { node, relation, project } = options;
    const columns =
      node.config.persistDocs?.columns === true
        ? node.columns.map((column) => ({
            name: column.name,
            ...(column.quote !== undefined ? { quote: column.quote } : {}),
            ...(column.description !== undefined ? { description: column.description } : {}),
            ...(column.meta ? { meta: column.meta } : {}),
          }))
        : [];
    return this.athenaAws().persistTableDocs(this.athenaGlueRelation(relation), {
      ...(node.config.persistDocs?.relation === true ? { description: node.description } : {}),
      columns,
      tableMetadata: {
        ...node.config.meta,
        unique_id: node.uniqueId,
        materialized: node.config.materialized,
        dbt_project_name: project.name,
        dbt_project_version: project.version,
      },
    });
  }

  async applyResourceLakeFormationTags(options: { relation: RelationParts; config: unknown; filePath: string }): Promise<void> {
    await this.athenaAws().applyLakeFormationTags(this.athenaGlueRelation(options.relation), options.config, options.filePath);
  }

  private athenaUsesGlueCatalog(): boolean {
    const target = this.profile?.target;
    const catalogName = stringValue(target?.catalog ?? target?.database) ?? this.profile?.database ?? "AwsDataCatalog";
    return catalogName.toLowerCase() === "awsdatacatalog" || stringValue(target?.glue_catalog_id ?? target?.catalog_id) !== undefined;
  }

  private athenaNativeDrop(config?: ModelConfig | Record<string, unknown>): boolean {
    const configured = config?.native_drop ?? config?.nativeDrop;
    if (configured !== undefined) return enabled(configured);
    return enabled(this.profile?.target.native_drop ?? this.profile?.target.nativeDrop);
  }

  private athenaPartitionSpecs(config?: ModelConfig | Record<string, unknown>): string[] {
    const value = config?.partitioned_by ?? config?.partitionedBy;
    if (value === undefined || value === null) return [];
    const columns = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
    if (columns.length === 0 || columns.some((column) => typeof column !== "string" || column.trim().length === 0)) {
      throw new DbtError("Athena partitioned_by must be a non-empty string or list of partition specifications", { code: "INVALID_MODEL_CONFIG" });
    }
    const specs = columns.map((column) => (column as string).trim());
    if (new Set(specs.map((spec) => spec.toLowerCase())).size !== specs.length) {
      throw new DbtError("Athena partitioned_by cannot repeat a partition specification", { code: "INVALID_MODEL_CONFIG" });
    }
    return specs;
  }

  private athenaPartitionColumns(config?: ModelConfig | Record<string, unknown>): string[] {
    if (this.athenaTableType(config) === "iceberg") return [];
    return this.athenaPartitionSpecs(config);
  }

  private athenaIcebergPartitionExpression(spec: string): string {
    const trimmed = spec.trim();
    return /^(?:year|month|day|hour|bucket|truncate)\s*\(/i.test(trimmed) ? trimmed : this.quote(trimmed);
  }

  private async athenaCtasQuery(sql: string, config?: ModelConfig, sqlHeader?: string): Promise<string> {
    if (this.athenaTableType(config) === "iceberg") return cleanSql(sql);
    const partitionColumns = this.athenaPartitionColumns(config);
    if (partitionColumns.length === 0) return cleanSql(sql);
    const sourceColumns = await this.getColumnsInQuery(sql, sqlHeader);
    const byName = new Map(sourceColumns.map((column) => [column.name.toLowerCase(), column]));
    const missing = partitionColumns.filter((column) => !byName.has(column.toLowerCase()));
    if (missing.length > 0) {
      throw new DbtError(`Athena partitioned_by columns are missing from the model query: ${missing.join(", ")}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const partitionSet = new Set(partitionColumns.map((column) => column.toLowerCase()));
    const orderedColumns = [
      ...sourceColumns.filter((column) => !partitionSet.has(column.name.toLowerCase())),
      ...partitionColumns.map((column) => byName.get(column.toLowerCase())!),
    ];
    return `SELECT ${orderedColumns.map((column) => `dbt_athena_source.${this.quote(column.name)}`).join(", ")} FROM (${cleanSql(sql)}) AS dbt_athena_source`;
  }

  private async athenaPartitionTuples(sql: string, partitionColumns: string[], sqlHeader?: string): Promise<Array<Array<string | null>>> {
    const projection = partitionColumns.map((column) => `CAST(dbt_athena_partitions.${this.quote(column)} AS VARCHAR)`).join(", ");
    const result = await this.execute(withSqlHeader(sqlHeader, `SELECT DISTINCT ${projection} FROM (${cleanSql(sql)}) AS dbt_athena_partitions`), {
      fetch: true,
    });
    const unique = new Map<string, Array<string | null>>();
    for (const row of result.rows) {
      const values = partitionColumns.map((_, index) => (row[index] === null || row[index] === undefined ? null : String(row[index])));
      unique.set(JSON.stringify(values), values);
    }
    return [...unique.values()];
  }

  private athenaPartitionPredicate(
    alias: string | undefined,
    partitionColumns: string[],
    tuples: Array<Array<string | null>>,
    columns: DbtAdapterColumn[],
  ): string {
    const columnTypes = new Map(columns.map((column) => [column.name.toLowerCase(), column.type]));
    return tuples
      .map(
        (values) =>
          `(${partitionColumns
            .map((name, index) => {
              const field = `${alias ? `${alias}.` : ""}${this.quote(name)}`;
              const value = values[index];
              if (value === null) return `${field} IS NULL`;
              if (value === undefined)
                throw new DbtError(`Athena partition tuple is missing a value for ${JSON.stringify(name)}`, { code: "INVALID_MODEL_CONFIG" });
              const type = columnTypes.get(name.toLowerCase());
              if (!type)
                throw new DbtError(`Athena partition column ${JSON.stringify(name)} is missing from the model query`, { code: "INVALID_MODEL_CONFIG" });
              const literal = stringLiteral(value);
              return /^(?:varchar|string|char)(?:\b|\s|\()/i.test(type) ? `${field} = ${literal}` : `${field} = CAST(${literal} AS ${type})`;
            })
            .join(" AND ")})`,
      )
      .join(" OR ");
  }

  private athenaPartitionBatchLimit(config?: ModelConfig): number {
    const configured = config?.partitions_limit ?? config?.partitionsLimit;
    const limit = configured === undefined ? 100 : Number(configured);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new DbtError("Athena partitions_limit must be an integer from 1 through 100", { code: "INVALID_MODEL_CONFIG" });
    }
    return limit;
  }

  private async athenaWriteIncremental(options: {
    relation: RelationParts;
    sql: string;
    columns: DbtAdapterColumn[];
    config?: ModelConfig;
    sqlHeader?: string;
    overwrite: boolean;
  }): Promise<void> {
    const { relation, sql, columns, config, sqlHeader, overwrite } = options;
    const tableType = this.athenaTableType(config);
    if (overwrite && tableType === "iceberg") {
      throw new DbtError("Athena insert_overwrite is only supported for Hive tables", { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    }
    const partitionColumns = this.athenaPartitionColumns(config);
    const shouldOverwrite = overwrite && partitionColumns.length > 0;
    const relationName = this.renderRelation(relation);
    if (partitionColumns.length === 0) {
      const insertColumns = columns.map((column) => this.quote(column.name)).join(", ");
      const selectColumns = columns.map((column) => `dbt_athena_source.${this.quote(column.name)}`).join(", ");
      await this.execute(
        withSqlHeader(sqlHeader, `INSERT INTO ${relationName} (${insertColumns})\nSELECT ${selectColumns} FROM (${cleanSql(sql)}) AS dbt_athena_source`),
      );
      return;
    }
    const columnNames = new Set(columns.map((column) => column.name.toLowerCase()));
    const missing = partitionColumns.filter((column) => !columnNames.has(column.toLowerCase()));
    if (missing.length > 0)
      throw new DbtError(`Athena partitioned_by columns are missing from the incremental query: ${missing.join(", ")}`, { code: "INVALID_MODEL_CONFIG" });
    const tuples = await this.athenaPartitionTuples(sql, partitionColumns, sqlHeader);
    if (tuples.length === 0) return;
    if (shouldOverwrite && !this.athenaUsesGlueCatalog()) {
      throw new DbtError("Athena Hive insert_overwrite requires a Glue Data Catalog relation", { code: "UNSUPPORTED_ATHENA_CATALOG_OPERATION" });
    }
    const batchLimit = this.athenaPartitionBatchLimit(config);
    const partitionSet = new Set(partitionColumns.map((column) => column.toLowerCase()));
    const orderedColumns = [
      ...columns.filter((column) => !partitionSet.has(column.name.toLowerCase())),
      ...partitionColumns.map((name) => columns.find((column) => column.name.toLowerCase() === name.toLowerCase())!),
    ];
    const insertColumns = orderedColumns.map((column) => this.quote(column.name)).join(", ");
    const selectColumns = orderedColumns.map((column) => `dbt_athena_source.${this.quote(column.name)}`).join(", ");
    for (let start = 0; start < tuples.length; start += batchLimit) {
      const batch = tuples.slice(start, start + batchLimit);
      if (shouldOverwrite) {
        const glueRelation = this.athenaGlueRelation(relation);
        for (const values of batch) {
          await this.athenaAws().deletePartition(
            glueRelation,
            values.map((value) => value ?? "__HIVE_DEFAULT_PARTITION__"),
          );
        }
      }
      const sourcePredicate = this.athenaPartitionPredicate("dbt_athena_source", partitionColumns, batch, columns);
      await this.execute(
        withSqlHeader(
          sqlHeader,
          `INSERT INTO ${relationName} (${insertColumns})\nSELECT ${selectColumns} FROM (${cleanSql(sql)}) AS dbt_athena_source WHERE ${sourcePredicate}`,
        ),
      );
    }
  }

  private async athenaRelationTableType(relation: RelationParts): Promise<"hive" | "iceberg" | undefined> {
    const result = await this.execute(`SHOW CREATE TABLE ${this.renderRelation(relation)}`, { fetch: true });
    const ddl = result.rows
      .flat()
      .map((value) => String(value ?? ""))
      .join("\n");
    if (/\btable_type\s*=\s*['"]iceberg['"]/i.test(ddl)) return "iceberg";
    if (/\bCREATE\s+EXTERNAL\s+TABLE\b/i.test(ddl)) return "hive";
    return undefined;
  }

  private async replaceAthenaHiveSnapshot(options: {
    relation: RelationParts;
    stageQuery: string;
    insertColumns: string[];
    scdId: string;
    changeType: string;
    isDeleted?: string;
    modelConfig: ModelConfig & Record<string, unknown>;
  }): Promise<void> {
    const { relation, stageQuery, insertColumns, scdId, changeType, isDeleted, modelConfig } = options;
    const targetName = this.renderRelation(relation);
    const targetColumns = await this.getColumnsInRelation(relation);
    const stagedColumnNames = new Set(insertColumns.map((column) => column.toLowerCase()));
    const retainedProjection = targetColumns.map((column) =>
      column.name.toLowerCase() === isDeleted?.toLowerCase()
        ? `COALESCE(dbt_snapshot_target.${this.quote(column.name)}, FALSE) AS ${this.quote(column.name)}`
        : `dbt_snapshot_target.${this.quote(column.name)}`,
    );
    const stagedProjection = targetColumns.map((column) =>
      stagedColumnNames.has(column.name.toLowerCase())
        ? `dbt_snapshot_changes.${this.quote(column.name)}`
        : `CAST(NULL AS ${column.type}) AS ${this.quote(column.name)}`,
    );
    const replacementQuery =
      `WITH dbt_snapshot_changes AS (${stageQuery})\n` +
      `SELECT ${retainedProjection.join(", ")} FROM ${targetName} AS dbt_snapshot_target\n` +
      `WHERE NOT EXISTS (SELECT 1 FROM dbt_snapshot_changes AS dbt_snapshot_updated WHERE dbt_snapshot_updated.${this.quote(scdId)} = dbt_snapshot_target.${this.quote(scdId)} AND dbt_snapshot_updated.${this.quote(changeType)} = 'update')\n` +
      `UNION ALL\nSELECT ${stagedProjection.join(", ")} FROM dbt_snapshot_changes WHERE ${this.quote(changeType)} IN ('update', 'insert')`;
    const suffix = randomUUID().replaceAll("-", "");
    const staged: RelationParts = { ...relation, identifier: `__dbt_snapshot_${suffix}` };
    const backup: RelationParts = { ...relation, identifier: `__dbt_snapshot_backup_${suffix}` };
    const oldLocation =
      this.type === "athena" && !this.athenaNativeDrop(modelConfig) && this.athenaUsesGlueCatalog()
        ? await this.athenaAws().getTableLocation(this.athenaGlueRelation(relation))
        : undefined;
    let targetMovedToBackup = false;
    try {
      await this.execute(`CREATE TABLE ${this.renderRelation(staged)}${await this.athenaCtasOptions(staged, { table_type: "hive" })} AS\n${replacementQuery}`);
      await this.renameRelation(relation, backup);
      targetMovedToBackup = true;
      await this.renameRelation(staged, relation);
      await this.dropRelation(backup, { native_drop: true });
      targetMovedToBackup = false;
      if (oldLocation) await this.athenaAws().deleteS3Prefix(oldLocation);
    } catch (error) {
      if (targetMovedToBackup) {
        await this.renameRelation(backup, relation).catch(() => undefined);
        targetMovedToBackup = false;
      }
      throw error;
    } finally {
      if (!targetMovedToBackup) await this.dropRelation(staged, modelConfig).catch(() => undefined);
    }
  }

  renderRelation(relation: RelationParts): string {
    const database = relation.database ?? this.defaultDatabase();
    const schema = relation.schema ?? this.defaultSchema();
    const parts: string[] = [];
    if (this.type === "exasol" || this.type === "redshift") {
      if (schema) parts.push(this.quoteRelationPart(schema, "schema"));
    } else if (this.type === "clickhouse") {
      parts.push(this.quoteRelationPart(schema ?? database ?? "default", schema ? "schema" : "database"));
    } else {
      if (database) parts.push(this.quoteRelationPart(database, "database"));
      if (schema) parts.push(this.quoteRelationPart(schema, "schema"));
    }
    parts.push(this.quoteRelationPart(relation.identifier, "identifier"));
    return parts.join(".");
  }

  async relationExists(relation: RelationParts): Promise<boolean> {
    return (await this.getRelationMetadata(relation)) !== null;
  }

  private async bigQueryDatasetLocation(project: string, dataset: string): Promise<string | null> {
    const profile = this.profile;
    if (!profile) return null;
    const cacheKey = `${project}\u0000${dataset}`;
    const cached = this.bigQueryDatasetLocationCache.get(cacheKey);
    if (cached) return cached;

    const lookup = (async (): Promise<string | null> => {
      const token = await googleCloudAccessToken(profile);
      const quotaProject = stringValue(profile.target.quota_project);
      const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(dataset)}?fields=location`;
      const response = await fetch(url, {
        headers: {
          authorization: `Bearer ${token}`,
          ...(quotaProject ? { "x-goog-user-project": quotaProject } : {}),
        },
        signal: AbortSignal.timeout(10000),
      });
      const responseText = await response.text();
      let result: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(responseText);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) result = parsed as Record<string, unknown>;
      } catch {
        result = {};
      }
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new DbtError(`Could not resolve BigQuery dataset location for ${project}.${dataset}: HTTP ${response.status}: ${responseText.slice(0, 1000)}`, {
          code: "BIGQUERY_DATASET_LOCATION_FAILED",
        });
      }
      const location = stringValue(result.location);
      return location && /^[A-Za-z0-9-]+$/.test(location) ? location : null;
    })();
    this.bigQueryDatasetLocationCache.set(cacheKey, lookup);
    try {
      return await lookup;
    } catch (error) {
      this.bigQueryDatasetLocationCache.delete(cacheKey);
      throw error;
    }
  }

  private async queryBigQueryMetadataAtLocation(sql: string, location: string): Promise<QueryResult> {
    const profile = this.profile;
    if (!profile) throw new DbtError("The BigQuery adapter is not connected", { code: "ADAPTER_NOT_CONNECTED" });
    const configuredLocation = stringValue(profile.target.location);
    if (configuredLocation?.toLowerCase() === location.toLowerCase()) return this.execute(sql, { fetch: true });
    if (this.shouldSubmitBigQueryJobs()) {
      const runtime = this.queryCommentRuntime;
      const execute = () => this.executeBigQueryJobRetry(runtime?.decorate(sql) ?? sql, true, location);
      return runtime?.trackAdapterQuery ? runtime.trackAdapterQuery(sql, execute) : execute();
    }

    const locationProfile: DbtProfile = { ...profile, target: { ...profile.target, location } };
    const options = await adbcConnectOptions(locationProfile, "bigquery");
    options.databaseOptions["adbc.bigquery.sql.location"] = location;
    const database = new AdbcDatabase(options);
    let connection: AdbcConnection | undefined;
    try {
      connection = await database.connect();
      this.installQueryCommentRuntime(connection);
      return arrowTableResult(await connection.query(sql), this.type);
    } finally {
      try {
        if (connection) await connection.close();
      } finally {
        await database.close();
      }
    }
  }

  async getRelationLastModifiedAt(relation: RelationParts): Promise<Date | string | number | null> {
    const database = relation.database ?? this.defaultDatabase();
    const schema = relation.schema ?? this.defaultSchema();
    if (!schema) return null;

    let query: string;
    if (this.type === "exasol") {
      query = `SELECT last_commit FROM sys.exa_all_objects WHERE ${this.relationMetadataNamePredicate("root_name", schema, "schema")} AND ${this.relationMetadataNamePredicate("object_name", relation.identifier, "identifier")} LIMIT 1`;
    } else if (!database) {
      return null;
    } else if (this.type === "bigquery") {
      let location: string | null = null;
      try {
        location = await this.bigQueryDatasetLocation(database, schema);
      } catch (error) {
        location = stringValue(this.profile?.target.location) ?? null;
        if (!location) throw error;
      }
      location ??= stringValue(this.profile?.target.location) ?? null;
      if (!location || !/^[A-Za-z0-9-]+$/.test(location)) return null;
      query = `SELECT storage_last_modified_time FROM \`${database}.region-${location.toLowerCase()}.INFORMATION_SCHEMA.TABLE_STORAGE\` WHERE UPPER(table_schema) = UPPER(${stringLiteral(schema)}) AND UPPER(table_name) = UPPER(${stringLiteral(relation.identifier)}) LIMIT 1`;
      const result = await this.queryBigQueryMetadataAtLocation(query, location);
      const value = result.rows[0]?.[0];
      return value instanceof Date || typeof value === "string" || typeof value === "number" ? value : null;
    } else if (this.type === "snowflake") {
      query = `SELECT last_altered FROM ${this.quoteRelationPart(database, "database")}.INFORMATION_SCHEMA.TABLES WHERE ${this.relationMetadataNamePredicate("table_schema", schema, "schema")} AND ${this.relationMetadataNamePredicate("table_name", relation.identifier, "identifier")} LIMIT 1`;
    } else if (this.type === "redshift") {
      query = `SELECT MAX(qd.start_time) AS last_modified FROM pg_class AS c JOIN pg_namespace AS ns ON ns.oid = c.relnamespace JOIN sys_query_detail AS qd ON qd.table_id = c.oid WHERE qd.step_name = 'insert' AND UPPER(ns.nspname) = UPPER(${stringLiteral(schema)}) AND UPPER(c.relname) = UPPER(${stringLiteral(relation.identifier)})`;
    } else {
      return null;
    }

    const result = await this.execute(query, { fetch: true });
    const value = result.rows[0]?.[0];
    return value instanceof Date || typeof value === "string" || typeof value === "number" ? value : null;
  }

  async getRelationMetadata(relation: RelationParts): Promise<DbtRelationMetadata | null> {
    try {
      const result = await this.execute(this.relationMetadataQuery(relation), { fetch: true });
      const row = result.rows[0];
      let type = metadataType(row?.[0], this.type === "snowflake" ? row?.[1] : undefined);
      if (type && this.type === "snowflake" && (type === "table" || type === "dynamic_table")) {
        try {
          if (await this.snowflakeInteractiveTableState(relation)) type = "interactive_table";
        } catch {
          // Keep ordinary relation discovery available when Snowflake's SHOW command is unavailable.
        }
      }
      if (type) {
        const metadata: DbtRelationMetadata = { type };
        if (this.type === "snowflake" && row?.[2] !== undefined) metadata.isIceberg = enabled(row[2]);
        if (this.type === "snowflake" && row?.[3] !== undefined) metadata.isTransient = enabled(row[3]);
        return metadata;
      }
    } catch {
      try {
        const columns = await this.getColumnsInRelation(relation);
        return columns.length > 0 ? { type: "table" } : null;
      } catch {
        return null;
      }
    }
    try {
      const columns = await this.getColumnsInRelation(relation);
      return columns.length > 0 ? { type: "table" } : null;
    } catch {
      return null;
    }
  }

  async listRelationsInSchema(schema: Pick<RelationParts, "database" | "schema">): Promise<DbtCachedRelation[]> {
    const schemaName = schema.schema ?? this.defaultSchema() ?? "";
    const database = schema.database ?? this.defaultDatabase();
    if (this.type === "bigquery" && schemaName.includes(".")) return [];
    let query: string;
    if (this.type === "exasol") {
      query = `SELECT table_schema, table_name, 'table' AS table_type FROM sys.exa_all_tables WHERE ${this.relationMetadataNamePredicate("table_schema", schemaName, "schema")} UNION ALL SELECT view_schema, view_name, 'view' AS table_type FROM sys.exa_all_views WHERE ${this.relationMetadataNamePredicate("view_schema", schemaName, "schema")}`;
    } else if (this.type === "clickhouse") {
      query = `SELECT database, name, engine FROM system.tables WHERE database = ${stringLiteral(schemaName || database || "default")}`;
    } else if (isTrinoCompatible(this.type) && database) {
      query = `SELECT t.table_schema, t.table_name, CASE WHEN mv.name IS NOT NULL THEN 'MATERIALIZED VIEW' ELSE t.table_type END AS table_type FROM ${this.quote(database)}.information_schema.tables AS t LEFT JOIN system.metadata.materialized_views AS mv ON mv.catalog_name = t.table_catalog AND mv.schema_name = t.table_schema AND mv.name = t.table_name WHERE LOWER(t.table_catalog) = LOWER(${stringLiteral(database)}) AND LOWER(t.table_schema) = LOWER(${stringLiteral(schemaName)})`;
    } else if (this.type === "bigquery" && database && schemaName) {
      query = `SELECT table_schema, table_name, table_type FROM \`${database}.${schemaName}.INFORMATION_SCHEMA.TABLES\``;
    } else if (this.type === "snowflake" && database) {
      query = `SELECT table_schema, table_name, table_type, is_dynamic, is_iceberg, is_transient FROM ${this.quoteRelationPart(database, "database")}.INFORMATION_SCHEMA.TABLES WHERE ${this.relationMetadataNamePredicate("table_schema", schemaName, "schema")}`;
    } else if (this.type === "databricks" && database) {
      query = `SELECT table_schema, table_name, table_type FROM ${this.quote(database)}.INFORMATION_SCHEMA.TABLES WHERE table_schema = ${stringLiteral(schemaName)}`;
    } else {
      query = `SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema = ${stringLiteral(schemaName)}`;
    }
    const result = await this.execute(query, { fetch: true });
    const interactiveTableNames = new Set<string>();
    if (this.type === "snowflake") {
      try {
        const interactiveTables = await this.snowflakeInteractiveTableRows({ database, schema: schemaName });
        const nameIndex = interactiveTables.columns.findIndex((column) => column.toLowerCase() === "name");
        if (nameIndex >= 0) {
          for (const row of interactiveTables.rows) {
            const name = String(row[nameIndex] ?? "");
            if (name) interactiveTableNames.add(name);
          }
        }
      } catch {
        // The information schema remains a useful fallback for roles without SHOW visibility.
      }
    }
    return result.rows.flatMap((row) => {
      const tableSchema = String(row[0] ?? schemaName);
      const identifier = String(row[1] ?? "");
      if (!tableSchema || !identifier) return [];
      return [
        {
          database: schema.database ?? null,
          schema: tableSchema,
          identifier,
          type: metadataType(row[2], this.type === "snowflake" ? row[3] : undefined, interactiveTableNames.has(identifier) ? "Y" : undefined) ?? "table",
          ...(this.type === "snowflake" && row[4] !== undefined ? { isIceberg: enabled(row[4]) } : {}),
          ...(this.type === "snowflake" && row[5] !== undefined ? { isTransient: enabled(row[5]) } : {}),
        },
      ];
    });
  }

  async getColumnsInRelation(relation: RelationParts): Promise<DbtAdapterColumn[]> {
    const connection = this.requireConnection();
    if (this.type === "exasol") {
      const schemaName = relation.schema ?? this.defaultSchema() ?? "";
      const result = await this.execute(
        `SELECT column_name, column_type FROM sys.exa_all_columns WHERE ${this.relationMetadataNamePredicate("column_schema", schemaName, "schema")} AND ${this.relationMetadataNamePredicate("column_table", relation.identifier, "identifier")} ORDER BY column_ordinal_position`,
        { fetch: true },
      );
      return result.rows.flatMap((row) => (typeof row[0] === "string" && typeof row[1] === "string" ? [{ name: row[0], type: row[1] }] : []));
    }
    try {
      const catalog = relation.database ?? this.defaultDatabase();
      const dbSchema = relation.schema ?? this.defaultSchema();
      const schema = await connection.getTableSchema({
        ...(catalog ? { catalog } : {}),
        ...(dbSchema ? { dbSchema } : {}),
        tableName: relation.identifier,
      });
      if (schema.fields.length > 0) return schema.fields.map((field) => ({ name: field.name, type: arrowFieldSqlType(field.type, this.type) }));
    } catch {
      return this.queryRelationColumns(relation);
    }
    return this.queryRelationColumns(relation);
  }

  async getColumnsInQuery(sql: string, sqlHeader?: string): Promise<DbtAdapterColumn[]> {
    const query = cleanSql(sql);
    if (!query) throw new DbtError("Cannot inspect an empty model query", { code: "EMPTY_MODEL" });
    const alias = this.type === "exasol" ? "dbt_columns" : "__dbt_columns";
    const aliasClause = this.type === "exasol" ? alias : `AS ${alias}`;
    const querySql = this.type === "exasol" ? `SELECT * FROM (${query}) ${aliasClause} WHERE FALSE LIMIT 0` : `SELECT * FROM (${query}) ${aliasClause} LIMIT 0`;
    const connection = this.requireConnection();
    const executableSql = await this.prepareSqlHeader(withSqlHeader(sqlHeader, querySql));
    if (this.type === "bigquery" && this.shouldSubmitBigQueryJobs()) {
      const result = await this.execute(executableSql, { fetch: true });
      return result.columns.map((name, index) => ({ name, type: result.columnTypes?.[index] ?? "STRING" }));
    }
    const table = await connection.query(executableSql);
    return table.schema.fields.map((field) => ({ name: field.name, type: arrowFieldSqlType(field.type, this.type) }));
  }

  getModelContractQuery(materialized: string, sql: string): string {
    if (this.type === "databricks" && materialized.toLowerCase() === "streaming_table") {
      return sql.replace(/\b(FROM|JOIN)\s+STREAM\s+/gi, "$1 ");
    }
    if (this.type !== "clickhouse" || materialized.toLowerCase() !== "materialized_view") return sql;
    const externalTarget = this.clickhouseMaterializedViewTarget(sql);
    return this.clickhouseMaterializedViewQueries(sql, externalTarget !== undefined)[0]!.sql;
  }

  async createSchema(schema: string): Promise<void> {
    const relation = this.renderSchema(schema);
    if (this.type === "clickhouse") {
      const engine = stringValue(this.profile?.target.database_engine)?.trim();
      const clusterClause = await this.clickhouseOnClusterClause({ schema, identifier: "" });
      await this.execute(`CREATE DATABASE IF NOT EXISTS ${relation}${clusterClause}${engine ? ` ENGINE = ${engine}` : ""}`);
      if (engine && (!this.clickhouseDatabaseEngineCache.has(schema) || this.clickhouseDatabaseEngineCache.get(schema) === null)) {
        this.clickhouseDatabaseEngineCache.set(schema, engine);
      } else if (this.clickhouseDatabaseEngineCache.has(schema) && this.clickhouseDatabaseEngineCache.get(schema) === null) {
        this.clickhouseDatabaseEngineCache.set(schema, "Atomic");
      }
    } else {
      try {
        await this.execute(`CREATE SCHEMA IF NOT EXISTS ${relation}`);
      } catch (error) {
        if (this.type !== "bigquery" || !isIgnorableBigQuerySchemaCreationPermissionError(error)) throw error;
      }
    }
    if (this.type === "athena") {
      const tags = this.profile?.target.lf_tags_database ?? this.profile?.target.lfTagsDatabase;
      if (tags !== undefined && tags !== null) {
        await this.athenaAws().addLakeFormationDatabaseTags(schema, tags, this.athenaGlueCatalogId());
      }
    }
  }

  async dropSchema(schema: string): Promise<void> {
    const relation = this.renderSchema(schema);
    if (this.type === "clickhouse") {
      const clusterClause = await this.clickhouseOnClusterClause({ schema, identifier: "" });
      await this.execute(`DROP DATABASE IF EXISTS ${relation}${clusterClause}`);
      this.clickhouseDatabaseEngineCache.delete(schema);
      return;
    }
    if (isTrinoCompatible(this.type) || this.type === "athena") {
      const relations = await this.listRelationsInSchema({ database: this.defaultDatabase(), schema });
      relations.sort((left, right) => Number(right.type === "materialized_view") - Number(left.type === "materialized_view"));
      for (const existing of relations) await this.dropRelation(existing);
      await this.execute(`DROP SCHEMA IF EXISTS ${relation}`);
      return;
    }
    await this.execute(`DROP SCHEMA IF EXISTS ${relation} CASCADE`);
  }

  async dropRelation(relation: RelationParts, config?: ModelConfig | Record<string, unknown>): Promise<void> {
    const metadata = await this.getRelationMetadata(relation);
    if (!metadata) return;
    const athenaLocation =
      this.type === "athena" && metadata.type === "table" && !this.athenaNativeDrop(config) && this.athenaUsesGlueCatalog()
        ? await this.athenaAws().getTableLocation(this.athenaGlueRelation(relation))
        : undefined;
    const kinds =
      metadata.type === "dictionary"
        ? ["DICTIONARY"]
        : metadata.type === "metric_view" || metadata.type === "view"
          ? ["VIEW", "TABLE"]
          : metadata.type === "materialized_view"
            ? ["MATERIALIZED VIEW", "VIEW", "TABLE"]
            : metadata.type === "dynamic_table"
              ? ["DYNAMIC TABLE"]
              : ["TABLE", "VIEW", "MATERIALIZED VIEW"];
    let lastError: unknown;
    for (const kind of kinds) {
      try {
        const clusterClause = this.type === "clickhouse" ? await this.clickhouseOnClusterClause(relation, config) : "";
        await this.execute(`DROP ${kind} IF EXISTS ${this.renderRelation(relation)}${clusterClause}`);
      } catch (error) {
        lastError = error;
        continue;
      }
      if (athenaLocation) await this.athenaAws().deleteS3Prefix(athenaLocation);
      return;
    }
    throw new DbtError(`Could not drop ${metadata.type} relation ${relation.identifier}`, { code: "RELATION_DROP_FAILED", cause: lastError });
  }

  private async databricksMetricViewDefinition(relation: RelationParts): Promise<string> {
    const relationName = this.renderRelation(relation);
    let viewText: unknown;
    let describeError: unknown;
    try {
      const result = await this.execute(`DESCRIBE TABLE EXTENDED ${relationName}`, { fetch: true });
      viewText = result.rows.find(
        (row) =>
          String(row[0] ?? "")
            .trim()
            .toLowerCase() === "view text",
      )?.[1];
    } catch (error) {
      describeError = error;
    }
    if (typeof viewText !== "string" || viewText.trim().length === 0) {
      try {
        const result = await this.execute(`SHOW CREATE TABLE ${relationName}`, { fetch: true });
        viewText = result.rows[0]?.[0];
      } catch (showError) {
        throw new DbtError(`Could not read the existing Databricks metric view definition for ${relation.identifier}`, {
          code: "METRIC_VIEW_METADATA_UNAVAILABLE",
          cause: describeError === undefined ? showError : new AggregateError([describeError, showError]),
        });
      }
    }
    if (typeof viewText !== "string" || viewText.trim().length === 0) {
      throw new DbtError(`Databricks did not return a metric view definition for ${relation.identifier}`, { code: "METRIC_VIEW_METADATA_UNAVAILABLE" });
    }
    const definition = viewText.trim();
    const opening = definition.indexOf("$$");
    const closing = definition.lastIndexOf("$$");
    return opening >= 0 && closing > opening ? definition.slice(opening + 2, closing).trim() : definition;
  }

  private async databricksRelationTags(relation: RelationParts): Promise<Map<string, string>> {
    const catalog = relation.database ?? this.defaultDatabase();
    const schema = relation.schema ?? this.defaultSchema();
    if (!catalog || !schema) throw new DbtError("Databricks tags require a catalog and schema", { code: "INVALID_MODEL_CONFIG" });
    const result = await this.execute(
      `SELECT tag_name, tag_value FROM system.information_schema.table_tags WHERE LOWER(catalog_name) = LOWER(${stringLiteral(catalog)}) AND LOWER(schema_name) = LOWER(${stringLiteral(schema)}) AND LOWER(table_name) = LOWER(${stringLiteral(relation.identifier)})`,
      { fetch: true },
    );
    return new Map(
      result.rows.flatMap((row) => (typeof row[0] === "string" ? [[row[0], row[1] === null || row[1] === undefined ? "" : String(row[1])] as const] : [])),
    );
  }

  private async databricksRelationProperties(relation: RelationParts): Promise<Map<string, string>> {
    const result = await this.execute(`SHOW TBLPROPERTIES ${this.renderRelation(relation)}`, { fetch: true });
    return new Map(
      result.rows.flatMap((row) => (typeof row[0] === "string" ? [[row[0], row[1] === null || row[1] === undefined ? "" : String(row[1])] as const] : [])),
    );
  }

  private async databricksLakeflowRelationState(relation: RelationParts, config: DatabricksLakeflowRelationConfig): Promise<DatabricksLakeflowRelationState> {
    const relationName = this.renderRelation(relation);
    const describe = await this.execute("DESCRIBE TABLE EXTENDED " + relationName, { fetch: true });
    let queryValue = describe.rows.find(
      (row) =>
        String(row[0] ?? "")
          .trim()
          .toLowerCase() === "view text",
    )?.[1];
    if (typeof queryValue !== "string" || queryValue.trim().length === 0) {
      const create = await this.execute("SHOW CREATE TABLE " + relationName, { fetch: true });
      const createSql = create.rows[0]?.[0];
      queryValue = typeof createSql === "string" ? databricksStreamingQueryFromCreateSql(createSql) : undefined;
    }
    if (typeof queryValue !== "string" || queryValue.trim().length === 0) {
      throw new DbtError("Could not read the existing Databricks streaming table definition for " + relation.identifier, {
        code: "STREAMING_TABLE_METADATA_UNAVAILABLE",
      });
    }

    const properties = await this.databricksRelationProperties(relation);
    const tags = Object.keys(config.tags).length > 0 ? await this.databricksRelationTags(relation) : new Map<string, string>();
    const partitionBy: string[] = [];
    let readingPartitions = false;
    for (const row of describe.rows) {
      const label = String(row[0] ?? "").trim();
      if (label.toLowerCase() === "# partition information") {
        readingPartitions = true;
        continue;
      }
      if (readingPartitions && label.toLowerCase() === "# col_name") continue;
      if (readingPartitions && label.startsWith("# ")) {
        readingPartitions = false;
        continue;
      }
      if (readingPartitions && label.length > 0) partitionBy.push(label);
    }
    const property = (name: string): string | undefined => [...properties.entries()].find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    const scheduleValue = describe.rows.find(
      (row) =>
        String(row[0] ?? "")
          .trim()
          .toLowerCase() === "refresh schedule",
    )?.[1];
    return {
      query: queryValue.trim(),
      partitionBy,
      liquidClusteredBy: databricksStringArrayValue(property("clusteringColumns")),
      autoLiquidCluster: enabled(property("clusterByAuto")),
      tblproperties: properties,
      tags,
      schedule: parseDatabricksRefreshSchedule(scheduleValue) ?? { mode: "manual" },
    };
  }

  private databricksStreamingTableDdl(
    relation: RelationParts,
    sql: string,
    config: DatabricksLakeflowRelationConfig,
    contract: DbtModelContract | undefined,
    refresh: boolean,
  ): string {
    const clauses: string[] = [];
    if (config.partitionBy.length > 0) clauses.push("PARTITIONED BY (" + config.partitionBy.join(", ") + ")");
    if (config.liquidClusteredBy.length > 0) clauses.push("CLUSTER BY (" + config.liquidClusteredBy.join(", ") + ")");
    else if (config.autoLiquidCluster) clauses.push("CLUSTER BY AUTO");
    if (Object.keys(config.tblproperties).length > 0) {
      clauses.push(
        "TBLPROPERTIES (" +
          Object.entries(config.tblproperties)
            .map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(value))
            .join(", ") +
          ")",
      );
    }
    const schedule = databricksRefreshScheduleSql(config.schedule);
    if (schedule) clauses.push(schedule);
    const contractSql = contract
      ? renderContractTableSchema(this, {
          aliasTypes: contract.aliasTypes,
          columns: contract.columns.map(({ name, dataType }) => ({ name, dataType })),
        })
      : "";
    const columnClause = contractSql ? " (\n" + contractSql + "\n)" : "";
    const createPrefix = refresh ? "CREATE OR REFRESH STREAMING TABLE " : "CREATE STREAMING TABLE ";
    return createPrefix + this.renderRelation(relation) + columnClause + (clauses.length > 0 ? "\n  " + clauses.join("\n  ") : "") + "\nAS\n" + sql;
  }

  private async applyDatabricksStreamingTableTags(
    relation: RelationParts,
    config: DatabricksLakeflowRelationConfig,
    existingTags?: Map<string, string>,
  ): Promise<void> {
    const tags = existingTags ? Object.fromEntries(Object.entries(config.tags).filter(([key, value]) => existingTags.get(key) !== value)) : config.tags;
    if (Object.keys(tags).length === 0) return;
    const values = Object.entries(tags)
      .map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(value))
      .join(", ");
    await this.execute("ALTER TABLE " + this.renderRelation(relation) + " SET TAGS (" + values + ")");
  }

  private async replaceDatabricksStreamingTable(
    relation: RelationParts,
    sql: string,
    config: DatabricksLakeflowRelationConfig,
    contract: DbtModelContract | undefined,
    existingType: string,
  ): Promise<void> {
    const backup: RelationParts = { ...relation, identifier: "__dbt_streaming_table_backup_" + randomUUID().replaceAll("-", "") };
    const relationKind =
      existingType === "view" || existingType === "metric_view"
        ? "VIEW"
        : existingType === "materialized_view"
          ? "MATERIALIZED VIEW"
          : existingType === "dynamic_table"
            ? "DYNAMIC TABLE"
            : "TABLE";
    await this.execute("ALTER " + relationKind + " " + this.renderRelation(relation) + " RENAME TO " + this.quoteRelationPart(backup.identifier, "identifier"));
    try {
      await this.execute(this.databricksStreamingTableDdl(relation, sql, config, contract, false));
      await this.applyDatabricksStreamingTableTags(relation, config);
    } catch (error) {
      await this.dropRelation(relation).catch(() => undefined);
      try {
        await this.execute(
          "ALTER " + relationKind + " " + this.renderRelation(backup) + " RENAME TO " + this.quoteRelationPart(relation.identifier, "identifier"),
        );
      } catch (restoreError) {
        throw new DbtError("Could not restore " + existingType + " relation " + relation.identifier + " after streaming table creation failed", {
          code: "STREAMING_TABLE_REPLACEMENT_FAILED",
          cause: new AggregateError([error, restoreError]),
        });
      }
      throw error;
    }
    await this.dropRelation(backup);
  }

  private databricksMaterializedViewDdl(
    relation: RelationParts,
    sql: string,
    config: DatabricksLakeflowRelationConfig,
    contract: DbtModelContract | undefined,
  ): string {
    const clauses: string[] = [];
    if (config.partitionBy.length > 0) clauses.push("PARTITIONED BY (" + config.partitionBy.join(", ") + ")");
    if (config.liquidClusteredBy.length > 0) clauses.push("CLUSTER BY (" + config.liquidClusteredBy.join(", ") + ")");
    else if (config.autoLiquidCluster) clauses.push("CLUSTER BY AUTO");
    if (Object.keys(config.tblproperties).length > 0) {
      clauses.push(
        "TBLPROPERTIES (" +
          Object.entries(config.tblproperties)
            .map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(value))
            .join(", ") +
          ")",
      );
    }
    const schedule = databricksRefreshScheduleSql(config.schedule);
    if (schedule) clauses.push(schedule);
    const contractSql = contract
      ? renderContractTableSchema(this, {
          aliasTypes: contract.aliasTypes,
          columns: contract.columns.map(({ name, dataType }) => ({ name, dataType })),
        })
      : "";
    const columnClause = contractSql ? " (\n" + contractSql + "\n)" : "";
    return (
      "CREATE OR REPLACE MATERIALIZED VIEW " +
      this.renderRelation(relation) +
      columnClause +
      (clauses.length > 0 ? "\n  " + clauses.join("\n  ") : "") +
      "\nAS\n" +
      sql
    );
  }

  private async applyDatabricksMaterializedViewTags(
    relation: RelationParts,
    config: DatabricksLakeflowRelationConfig,
    existingTags?: Map<string, string>,
  ): Promise<void> {
    const tags = existingTags ? Object.fromEntries(Object.entries(config.tags).filter(([key, value]) => existingTags.get(key) !== value)) : config.tags;
    if (Object.keys(tags).length === 0) return;
    const values = Object.entries(tags)
      .map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(value))
      .join(", ");
    await this.execute("ALTER MATERIALIZED VIEW " + this.renderRelation(relation) + " SET TAGS (" + values + ")");
  }

  private async replaceDatabricksMaterializedView(
    relation: RelationParts,
    sql: string,
    config: DatabricksLakeflowRelationConfig,
    contract: DbtModelContract | undefined,
    existingType: string,
    dropBeforeCreate = false,
  ): Promise<void> {
    if (existingType === "materialized_view" && !dropBeforeCreate) {
      await this.execute(this.databricksMaterializedViewDdl(relation, sql, config, contract));
      await this.applyDatabricksMaterializedViewTags(relation, config);
      return;
    }
    if (existingType === "metric_view" || dropBeforeCreate) {
      await this.dropRelation(relation);
      await this.execute(this.databricksMaterializedViewDdl(relation, sql, config, contract));
      await this.applyDatabricksMaterializedViewTags(relation, config);
      return;
    }
    const backup: RelationParts = { ...relation, identifier: "__dbt_materialized_view_backup_" + randomUUID().replaceAll("-", "") };
    const relationKind = existingType === "view" ? "VIEW" : "TABLE";
    await this.execute("ALTER " + relationKind + " " + this.renderRelation(relation) + " RENAME TO " + this.quoteRelationPart(backup.identifier, "identifier"));
    try {
      await this.execute(this.databricksMaterializedViewDdl(relation, sql, config, contract));
      await this.applyDatabricksMaterializedViewTags(relation, config);
    } catch (error) {
      await this.dropRelation(relation).catch(() => undefined);
      try {
        await this.execute(
          "ALTER " + relationKind + " " + this.renderRelation(backup) + " RENAME TO " + this.quoteRelationPart(relation.identifier, "identifier"),
        );
      } catch (restoreError) {
        throw new DbtError("Could not restore " + existingType + " relation " + relation.identifier + " after materialized view creation failed", {
          code: "MATERIALIZED_VIEW_REPLACEMENT_FAILED",
          cause: new AggregateError([error, restoreError]),
        });
      }
      throw error;
    }
    await this.dropRelation(backup);
  }

  private validateDatabricksMaterializedViewRebuild(
    config: DatabricksLakeflowRelationConfig,
    state: DatabricksLakeflowRelationState,
    partitionsChanged: boolean,
  ): void {
    const compatibilityKey = "delta.universalformat.compatibility.location";
    const desiredEntry = Object.entries(config.tblproperties).find(([key]) => key.toLowerCase() === compatibilityKey);
    if (!desiredEntry) return;
    const desiredLocation = desiredEntry[1];
    if (desiredLocation.trim().length === 0) {
      throw new DbtError("Databricks materialized view compatibility location must be a non-empty value", { code: "INVALID_MODEL_CONFIG" });
    }
    const existingLocation = [...state.tblproperties.entries()].find(([key]) => key.toLowerCase() === compatibilityKey)?.[1];
    if (existingLocation !== undefined && existingLocation !== desiredLocation) {
      throw new DbtError("Databricks materialized view compatibility location cannot change in place", { code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED" });
    }
    if (partitionsChanged) {
      throw new DbtError("Databricks materialized views with a compatibility location must keep the configured partition_by during a rebuild", {
        code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED",
      });
    }
  }

  private async createDatabricksMaterializedView(
    relation: RelationParts,
    sql: string,
    modelConfig: ModelConfig,
    fullRefresh: boolean,
    contract: DbtModelContract | undefined,
  ): Promise<void> {
    const config = databricksLakeflowRelationConfig(modelConfig);
    const existing = await this.getRelationMetadata(relation);
    if (!existing) {
      await this.execute(this.databricksMaterializedViewDdl(relation, sql, config, contract));
      await this.applyDatabricksMaterializedViewTags(relation, config);
      return;
    }
    if (existing.type !== "materialized_view") {
      await this.replaceDatabricksMaterializedView(relation, sql, config, contract, existing.type);
      return;
    }

    const state = await this.databricksLakeflowRelationState(relation, config);
    const backtick = String.fromCharCode(96);
    const normalizedNames = (values: string[]): string[] => values.map((value) => value.toLowerCase().split(backtick).join("").trim());
    const partitionsChanged = JSON.stringify(normalizedNames(config.partitionBy)) !== JSON.stringify(normalizedNames(state.partitionBy));
    if (fullRefresh) {
      this.validateDatabricksMaterializedViewRebuild(config, state, partitionsChanged);
      await this.replaceDatabricksMaterializedView(relation, sql, config, contract, existing.type, partitionsChanged);
      return;
    }

    const existingColumns = await this.getColumnsInRelation(relation);
    const queryColumns = await this.getColumnsInQuery(sql);
    const normalizedColumns = (columns: Array<{ name: string; type: string }>): string =>
      JSON.stringify(columns.map((column) => [column.name.toLowerCase(), normalizeDatabricksSql(column.type)]));
    const schemaDrifted = normalizedColumns(existingColumns) !== normalizedColumns(queryColumns);
    const changes: string[] = [];
    const clusteringChanged =
      JSON.stringify(normalizedNames(config.liquidClusteredBy)) !== JSON.stringify(normalizedNames(state.liquidClusteredBy)) ||
      config.autoLiquidCluster !== state.autoLiquidCluster;
    const queryChanged = normalizeDatabricksSql(sql) !== normalizeDatabricksSql(state.query);
    const propertiesChanged = Object.entries(config.tblproperties).some(([key, value]) => state.tblproperties.get(key) !== value);
    const tagsChanged = Object.entries(config.tags).some(([key, value]) => state.tags.get(key) !== value);
    const scheduleChanged = canonicalDatabricksRefreshSchedule(config.schedule) !== canonicalDatabricksRefreshSchedule(state.schedule);
    if (queryChanged) changes.push("query");
    if (schemaDrifted) changes.push("query_schema");
    if (partitionsChanged) changes.push("partition_by");
    if (clusteringChanged) changes.push("liquid_clustered_by");
    if (propertiesChanged) changes.push("tblproperties");
    if (tagsChanged) changes.push("databricks_tags");
    if (scheduleChanged) changes.push("schedule");

    if (changes.length === 0) {
      if (config.schedule.mode === "every" || config.schedule.mode === "on_update") return;
      await this.execute("REFRESH MATERIALIZED VIEW " + this.renderRelation(relation));
      return;
    }
    if (config.onConfigurationChange === "fail") {
      throw new DbtError("Configuration changes detected for " + this.renderRelation(relation) + ": " + changes.join(", "), {
        code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED",
      });
    }
    if (config.onConfigurationChange === "continue") {
      emitDbtWarning(
        "MaterializedViewConfigurationChange",
        "Configuration changes were identified and on_configuration_change was set to continue for " + this.renderRelation(relation) + ".",
      );
      return;
    }

    if (queryChanged || schemaDrifted || partitionsChanged || clusteringChanged || propertiesChanged) {
      this.validateDatabricksMaterializedViewRebuild(config, state, partitionsChanged);
      await this.replaceDatabricksMaterializedView(relation, sql, config, contract, existing.type, partitionsChanged);
      return;
    }
    if (scheduleChanged) {
      const scheduleSql = databricksRefreshScheduleSql(config.schedule);
      const scheduleAction =
        config.schedule.mode === "manual" ? "DROP SCHEDULE" : state.schedule.mode === "manual" ? "ADD " + scheduleSql : "ALTER " + scheduleSql;
      await this.execute("ALTER MATERIALIZED VIEW " + this.renderRelation(relation) + " " + scheduleAction);
      if (config.schedule.mode !== "every" && config.schedule.mode !== "on_update") {
        await this.execute("REFRESH MATERIALIZED VIEW " + this.renderRelation(relation));
      }
    }
    if (tagsChanged) await this.applyDatabricksMaterializedViewTags(relation, config, state.tags);
  }

  private async applyDatabricksMetricViewMetadata(relation: RelationParts, config: ModelConfig, compareExisting: boolean): Promise<void> {
    const configuredTags = databricksConfigMap(config.databricks_tags ?? config.databricksTags, "databricks_tags", true);
    const configuredProperties = databricksConfigMap(config.tblproperties ?? config.tblProperties, "tblproperties");
    const existingTags = compareExisting && Object.keys(configuredTags).length > 0 ? await this.databricksRelationTags(relation) : undefined;
    const tags = existingTags ? Object.fromEntries(Object.entries(configuredTags).filter(([key, value]) => existingTags.get(key) !== value)) : configuredTags;
    if (Object.keys(tags).length > 0) {
      const values = Object.entries(tags)
        .map(([key, value]) => `${stringLiteral(key)} = ${stringLiteral(value)}`)
        .join(", ");
      await this.execute(`ALTER VIEW ${this.renderRelation(relation)} SET TAGS (${values})`);
    }
    const existingProperties = compareExisting && Object.keys(configuredProperties).length > 0 ? await this.databricksRelationProperties(relation) : undefined;
    const properties = existingProperties
      ? Object.fromEntries(Object.entries(configuredProperties).filter(([key, value]) => existingProperties.get(key) !== value))
      : configuredProperties;
    if (Object.keys(properties).length > 0) {
      const values = Object.entries(properties)
        .map(([key, value]) => `${stringLiteral(key)} = ${stringLiteral(value)}`)
        .join(", ");
      await this.execute(`ALTER VIEW ${this.renderRelation(relation)} SET TBLPROPERTIES (${values})`);
    }
  }

  private async createDatabricksStreamingTable(
    relation: RelationParts,
    sql: string,
    modelConfig: ModelConfig,
    fullRefresh: boolean,
    contract: DbtModelContract | undefined,
  ): Promise<void> {
    const config = databricksLakeflowRelationConfig(modelConfig);
    const existing = await this.getRelationMetadata(relation);
    if (!existing) {
      await this.execute(this.databricksStreamingTableDdl(relation, sql, config, contract, false));
      await this.applyDatabricksStreamingTableTags(relation, config);
      return;
    }
    if (existing.type !== "streaming_table" || fullRefresh) {
      await this.replaceDatabricksStreamingTable(relation, sql, config, contract, existing.type);
      return;
    }

    const state = await this.databricksLakeflowRelationState(relation, config);
    const changes: string[] = [];
    const backtick = String.fromCharCode(96);
    const normalizedNames = (values: string[]): string[] => values.map((value) => value.toLowerCase().split(backtick).join("").trim());
    const partitionsChanged = JSON.stringify(normalizedNames(config.partitionBy)) !== JSON.stringify(normalizedNames(state.partitionBy));
    const clusteringChanged =
      JSON.stringify(normalizedNames(config.liquidClusteredBy)) !== JSON.stringify(normalizedNames(state.liquidClusteredBy)) ||
      config.autoLiquidCluster !== state.autoLiquidCluster;
    if (partitionsChanged) changes.push("partition_by");
    if (clusteringChanged) changes.push("liquid_clustered_by");
    const queryChanged = normalizeDatabricksSql(sql) !== normalizeDatabricksSql(state.query);
    if (queryChanged) changes.push("query");
    const propertiesChanged = Object.entries(config.tblproperties).some(([key, value]) => state.tblproperties.get(key) !== value);
    if (propertiesChanged) changes.push("tblproperties");
    const tagsChanged = Object.entries(config.tags).some(([key, value]) => state.tags.get(key) !== value);
    if (tagsChanged) changes.push("databricks_tags");
    const scheduleChanged = canonicalDatabricksRefreshSchedule(config.schedule) !== canonicalDatabricksRefreshSchedule(state.schedule);
    if (scheduleChanged) changes.push("schedule");

    let contractChanged = false;
    if (contract) {
      const existingColumns = await this.getColumnsInRelation(relation);
      const expected = contract.columns.map((column) => [column.name.toLowerCase(), normalizeDatabricksSql(column.dataType)]);
      const actual = existingColumns.map((column) => [column.name.toLowerCase(), normalizeDatabricksSql(column.type)]);
      contractChanged = JSON.stringify(expected) !== JSON.stringify(actual);
      if (contractChanged) changes.push("contract_columns");
    }

    if (changes.length === 0) {
      if (config.schedule.mode === "every" || config.schedule.mode === "on_update") return;
      await this.execute("REFRESH STREAMING TABLE " + this.renderRelation(relation));
      return;
    }
    if (config.onConfigurationChange === "fail") {
      throw new DbtError("Configuration changes detected for " + this.renderRelation(relation) + ": " + changes.join(", "), {
        code: "STREAMING_TABLE_CONFIGURATION_CHANGED",
      });
    }
    if (config.onConfigurationChange === "continue") {
      emitDbtWarning(
        "StreamingTableConfigurationChange",
        "Configuration changes were identified and on_configuration_change was set to continue for " + this.renderRelation(relation) + ".",
      );
      return;
    }
    if (partitionsChanged || contractChanged) {
      await this.replaceDatabricksStreamingTable(relation, sql, config, contract, existing.type);
      return;
    }

    const tableDdlChanged = queryChanged || propertiesChanged || clusteringChanged;
    if (tableDdlChanged) {
      await this.execute(this.databricksStreamingTableDdl(relation, sql, config, contract, true));
    } else if (scheduleChanged) {
      const scheduleSql = databricksRefreshScheduleSql(config.schedule);
      const scheduleAction =
        config.schedule.mode === "manual" ? "DROP SCHEDULE" : state.schedule.mode === "manual" ? "ADD " + scheduleSql : "ALTER " + scheduleSql;
      await this.execute("ALTER STREAMING TABLE " + this.renderRelation(relation) + " " + scheduleAction);
    }
    if (tagsChanged) await this.applyDatabricksStreamingTableTags(relation, config, state.tags);
  }

  private async createDatabricksMetricView(relation: RelationParts, yamlBody: string, config: ModelConfig, fullRefresh: boolean): Promise<void> {
    const configuredAlter = config.view_update_via_alter ?? config.viewUpdateViaAlter;
    if (configuredAlter !== undefined && typeof configuredAlter !== "boolean") {
      throw new DbtError("Databricks view_update_via_alter must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const body = yamlQuoteBacktickSources(cleanSql(yamlBody));
    const relationName = this.renderRelation(relation);
    const createSql = `CREATE OR REPLACE VIEW ${relationName} WITH METRICS LANGUAGE YAML AS $$\n${body}\n$$`;
    const existing = await this.getRelationMetadata(relation);
    if (configuredAlter === true && !fullRefresh && existing?.type === "metric_view") {
      const currentBody = await this.databricksMetricViewDefinition(relation);
      if (metricViewYamlFingerprint(body) !== metricViewYamlFingerprint(currentBody)) {
        await this.execute(`ALTER VIEW ${relationName} AS $$\n${body}\n$$`);
      }
      await this.applyDatabricksMetricViewMetadata(relation, config, true);
      return;
    }

    if (existing && existing.type !== "metric_view") {
      const backup: RelationParts = { ...relation, identifier: `__dbt_metric_view_backup_${randomUUID().replaceAll("-", "")}` };
      const relationKind = existing.type === "view" ? "VIEW" : existing.type === "materialized_view" ? "MATERIALIZED VIEW" : "TABLE";
      await this.execute(`ALTER ${relationKind} ${relationName} RENAME TO ${this.quoteRelationPart(backup.identifier, "identifier")}`);
      try {
        await this.execute(createSql);
        await this.applyDatabricksMetricViewMetadata(relation, config, false);
      } catch (error) {
        await this.dropRelation(relation).catch(() => undefined);
        try {
          await this.execute(`ALTER ${relationKind} ${this.renderRelation(backup)} RENAME TO ${this.quoteRelationPart(relation.identifier, "identifier")}`);
        } catch (restoreError) {
          throw new DbtError(`Could not restore ${existing.type} relation ${relation.identifier} after metric view creation failed`, {
            code: "METRIC_VIEW_REPLACEMENT_FAILED",
            cause: new AggregateError([error, restoreError]),
          });
        }
        throw error;
      }
      await this.dropRelation(backup);
      return;
    }

    await this.execute(createSql);
    await this.applyDatabricksMetricViewMetadata(relation, config, false);
  }

  async renameRelation(from: RelationParts, to: RelationParts): Promise<void> {
    const fromSchema = from.schema ?? this.profile?.schema;
    const toSchema = to.schema ?? this.profile?.schema;
    const fromDatabase = from.database ?? this.profile?.database;
    const toDatabase = to.database ?? this.profile?.database;
    if (fromSchema !== toSchema || fromDatabase !== toDatabase)
      throw new DbtError(`${this.type} relation renames must stay in the same database and schema`, { code: "UNSUPPORTED_RELATION_RENAME" });
    if (this.type === "exasol") {
      const metadata = await this.getRelationMetadata(from);
      const objectType = metadata?.type === "view" ? "VIEW" : "TABLE";
      await this.execute(`RENAME ${objectType} ${this.renderRelation(from)} TO ${this.quoteRelationPart(to.identifier, "identifier")}`);
    } else if (this.type === "clickhouse") await this.execute(`RENAME TABLE ${this.renderRelation(from)} TO ${this.renderRelation(to)}`);
    else await this.execute(`ALTER TABLE ${this.renderRelation(from)} RENAME TO ${this.quoteRelationPart(to.identifier, "identifier")}`);
  }

  async expandTargetColumnTypes(from: RelationParts, to: RelationParts): Promise<void> {
    const [source, target] = await Promise.all([this.getColumnsInRelation(from), this.getColumnsInRelation(to)]);
    const sourceByName = new Map(source.map((column) => [column.name, column]));
    for (const targetColumn of target) {
      const sourceColumn = sourceByName.get(targetColumn.name);
      if (!sourceColumn) continue;
      const expanded = expandedColumnType(sourceColumn.type, targetColumn.type);
      if (expanded) await this.alterColumnType(to, targetColumn.name, expanded);
    }
  }

  async createFunction(options: {
    relation: RelationParts;
    body: string;
    metadata: DbtFunctionMetadata;
    config?: ModelConfig;
    description?: string;
  }): Promise<void> {
    const database = options.relation.database ?? this.defaultDatabase();
    const schema = options.relation.schema ?? this.defaultSchema() ?? "default";
    if (isTrinoCompatible(this.type) && options.config?.grants !== undefined && options.config.grants !== null) {
      emitDbtWarning("TrinoFunctionGrantsIgnored", `Trino functions do not support grants; grants for ${this.renderRelation(options.relation)} are ignored.`);
    }
    const galaxyFunctionsSchema = this.type === "starburst" && database?.toLowerCase() === "galaxy" && schema.toLowerCase() === "functions";
    if (!galaxyFunctionsSchema) {
      const defaultDatabase = this.defaultDatabase();
      if (isTrinoCompatible(this.type) && database && database.toLowerCase() !== (defaultDatabase ?? "").toLowerCase()) {
        await this.execute(`CREATE SCHEMA IF NOT EXISTS ${this.quoteRelationPart(database, "database")}.${this.quoteRelationPart(schema, "schema")}`);
      } else {
        await this.createSchema(schema);
      }
    }
    const sql = renderCreateFunctionSql({
      adapterType: this.type,
      relation: this.renderRelation(options.relation),
      body: options.body,
      metadata: options.metadata,
      config: options.config ?? {},
      ...(options.description === undefined ? {} : { description: options.description }),
      quote: (identifier) => this.quote(identifier),
    });
    await this.execute(sql);
  }

  async createPythonModel(options: PythonModelOptions): Promise<void> {
    if (this.type === "bigquery") {
      if (!this.profile) throw new DbtError("BigQuery profile is unavailable before connecting", { code: "INVALID_PROFILE" });
      await this.createSchema(options.relation.schema ?? this.defaultSchema() ?? "default");
      const submissionMethod = stringValue(
        options.config.submission_method ?? this.profile.target.python_submission_method ?? this.profile.target.submission_method,
      );
      if (submissionMethod === "bigframes") await executeBigQueryBigFramesPythonModel({ model: options, profile: this.profile });
      else await executeBigQueryDataprocPythonModel({ model: options, profile: this.profile });
      return;
    }
    if (this.type === "databricks") {
      await this.createSchema(options.relation.schema ?? this.defaultSchema() ?? "default");
      await this.createDatabricksPythonModel(options);
      return;
    }
    if (this.type !== "snowflake") {
      throw new DbtError(`${this.type} does not provide a Python model runtime through the ADBC adapter`, { code: "PYTHON_MODEL_EXECUTOR_UNAVAILABLE" });
    }
    if (options.code.includes("$$")) throw new DbtError("Snowflake Python models cannot contain the $$ procedure delimiter", { code: "INVALID_PYTHON_MODEL" });
    const packagesValue = options.config.packages;
    if (packagesValue !== undefined && (!Array.isArray(packagesValue) || packagesValue.some((value) => typeof value !== "string"))) {
      throw new DbtError("Snowflake Python model packages must be a list of package names", { code: "INVALID_PYTHON_CONFIG" });
    }
    const packages = [...new Set((packagesValue ?? []) as string[])];
    if (!packages.some((value) => value.split("==", 1)[0]?.trim().toLowerCase() === "snowflake-snowpark-python")) {
      packages.unshift("snowflake-snowpark-python");
    }
    const pythonVersion = stringValue(options.config.python_version ?? options.config.pythonVersion) ?? "3.10";
    if (!/^\d+\.\d+$/.test(pythonVersion)) throw new DbtError("Snowflake python_version must use the major.minor format", { code: "INVALID_PYTHON_CONFIG" });
    const importsValue = options.config.imports;
    if (importsValue !== undefined && (!Array.isArray(importsValue) || importsValue.some((value) => typeof value !== "string"))) {
      throw new DbtError("Snowflake Python model imports must be a list of staged paths", { code: "INVALID_PYTHON_CONFIG" });
    }
    const integrationValue = options.config.external_access_integrations;
    if (integrationValue !== undefined && (!Array.isArray(integrationValue) || integrationValue.some((value) => typeof value !== "string"))) {
      throw new DbtError("Snowflake external_access_integrations must be a list of integration names", { code: "INVALID_PYTHON_CONFIG" });
    }
    const integrationNames = (integrationValue ?? []) as string[];
    const secretsValue = options.config.secrets;
    if (secretsValue !== undefined && (typeof secretsValue !== "object" || secretsValue === null || Array.isArray(secretsValue))) {
      throw new DbtError("Snowflake Python model secrets must be a mapping of variable names to secret names", { code: "INVALID_PYTHON_CONFIG" });
    }
    const secrets = Object.entries((secretsValue ?? {}) as Record<string, unknown>);
    if (secrets.some(([name, value]) => name.trim().length === 0 || typeof value !== "string")) {
      throw new DbtError("Snowflake Python model secrets must map non-empty variable names to secret names", { code: "INVALID_PYTHON_CONFIG" });
    }
    const relationName = this.renderRelation(options.relation);
    const outputRelationName = this.renderRelation(options.outputRelation ?? options.relation);
    const configJson = JSON.stringify(options.config) ?? "{}";
    const refsJson = JSON.stringify(options.refs) ?? "{}";
    const sourcesJson = JSON.stringify(options.sources) ?? "{}";
    const pythonString = (value: string): string => JSON.stringify(value);
    const pythonCode = [
      "import json",
      `config_dict = json.loads(${pythonString(configJson)})`,
      `refs = json.loads(${pythonString(refsJson)})`,
      `sources = json.loads(${pythonString(sourcesJson)})`,
      "def ref(*args, dbt_load_df_function, **kwargs):",
      "    key = '.'.join(str(arg) for arg in args)",
      "    version = kwargs.get('v') or kwargs.get('version')",
      "    if version is not None:",
      "        key += '.v' + str(version)",
      "    return dbt_load_df_function(refs[key])",
      "def source(*args, dbt_load_df_function):",
      "    return dbt_load_df_function(sources['.'.join(str(arg) for arg in args)])",
      "class config:",
      "    def __init__(self, *args, **kwargs):",
      "        pass",
      "    @staticmethod",
      "    def get(key, default=None):",
      "        return config_dict.get(key, default)",
      "    @staticmethod",
      "    def meta_get(key, default=None):",
      "        return config_dict.get('meta', {}).get(key, default)",
      "class this:",
      `    database = ${options.relation.database === null || options.relation.database === undefined ? "None" : pythonString(options.relation.database)}`,
      `    schema = ${pythonString(options.relation.schema ?? this.defaultSchema() ?? "default")}`,
      `    identifier = ${pythonString(options.relation.identifier)}`,
      `    def __repr__(self): return ${pythonString(relationName)}`,
      "class dbtObj:",
      "    def __init__(self, load_df_function):",
      "        self.ref = lambda *args, **kwargs: ref(*args, dbt_load_df_function=load_df_function, **kwargs)",
      "        self.source = lambda *args: source(*args, dbt_load_df_function=load_df_function)",
      "        self.config = config",
      "        self.this = this()",
      `        self.is_incremental = ${options.isIncremental ? "True" : "False"}`,
      options.code,
      "def materialize(session, df, target_relation):",
      "    import importlib.util",
      "    if importlib.util.find_spec('pandas'):",
      "        import pandas",
      "        if isinstance(df, pandas.core.frame.DataFrame):",
      "            df = session.createDataFrame(df)",
      "    df.write.mode('overwrite').save_as_table(target_relation)",
      "def main(session):",
      "    dbt = dbtObj(session.table)",
      "    df = model(dbt, session)",
      `    materialize(session, df, ${pythonString(outputRelationName)})`,
      "    return 'OK'",
    ].join("\n");
    const integrationClause =
      integrationNames.length > 0
        ? `EXTERNAL_ACCESS_INTEGRATIONS = (${integrationNames.map((name) => snowflakeIdentifierReference(name, (identifier) => this.quote(identifier), "Snowflake external_access_integrations", 1)).join(", ")})`
        : "";
    const secretsClause =
      secrets.length > 0
        ? `SECRETS = (${secrets.map(([name, value]) => `${stringLiteral(name)} = ${snowflakeIdentifierReference(value as string, (identifier) => this.quote(identifier), `Snowflake secret ${JSON.stringify(name)}`, 3)}`).join(", ")})`
        : "";
    const importsClause =
      Array.isArray(importsValue) && importsValue.length > 0 ? `IMPORTS = (${(importsValue as string[]).map(stringLiteral).join(", ")})` : "";
    const procedureOptions = [
      "RETURNS STRING",
      "LANGUAGE PYTHON",
      `RUNTIME_VERSION = ${stringLiteral(pythonVersion)}`,
      `PACKAGES = (${packages.map(stringLiteral).join(", ")})`,
      integrationClause,
      secretsClause,
      importsClause,
      "HANDLER = 'main'",
      "EXECUTE AS CALLER",
    ]
      .filter(Boolean)
      .join("\n");
    const useAnonymousProcedure = options.config.use_anonymous_sproc !== false;
    const procedureIdentifier = this.quote(`${options.relation.identifier}__dbt_sp`);
    const procedureName = useAnonymousProcedure
      ? procedureIdentifier
      : this.renderRelation({ ...options.relation, identifier: `${options.relation.identifier}__dbt_sp` });
    const procedureSql = useAnonymousProcedure
      ? `WITH ${procedureName} AS PROCEDURE ()\n${procedureOptions}\nAS $$\n${pythonCode}\n$$\nCALL ${procedureName}();`
      : `CREATE OR REPLACE PROCEDURE ${procedureName} ()\n${procedureOptions}\nAS $$\n${pythonCode}\n$$;\nCALL ${procedureName}();`;
    await this.createSchema(options.relation.schema ?? this.defaultSchema() ?? "default");
    try {
      await this.execute(procedureSql);
    } finally {
      if (!useAnonymousProcedure) await this.execute(`DROP PROCEDURE IF EXISTS ${procedureName}()`).catch(() => undefined);
    }
  }

  private async createDatabricksPythonModel(options: PythonModelOptions): Promise<void> {
    const profile = this.profile;
    if (!profile) throw new DbtError("Databricks profile is unavailable before connecting", { code: "INVALID_PROFILE" });
    const mlflowConfig = parseDatabricksMlflowConfig(options.config.mlflow, options.modelPath ?? options.relation.identifier);
    const submissionMethod =
      stringValue(options.config.submission_method ?? profile.target.python_submission_method ?? profile.target.submission_method) ?? "all_purpose_cluster";
    if (!["all_purpose_cluster", "job_cluster", "serverless_cluster", "workflow_job"].includes(submissionMethod)) {
      throw new DbtError(`Databricks Python submission method ${JSON.stringify(submissionMethod)} is not supported`, {
        code: "UNSUPPORTED_PYTHON_SUBMISSION_METHOD",
      });
    }
    const packagesValue = options.config.packages;
    if (packagesValue !== undefined && (!Array.isArray(packagesValue) || packagesValue.some((value) => typeof value !== "string"))) {
      throw new DbtError("Databricks Python model packages must be a list of package names", { code: "INVALID_PYTHON_CONFIG" });
    }
    const packages = stringList(packagesValue);
    const notebookScopedLibraries = options.config.notebook_scoped_libraries === true || options.config.notebookScopedLibraries === true;
    if (shouldUseDatabricksJobsApi(submissionMethod, options.config.create_notebook === true, notebookScopedLibraries && packages.length > 0)) {
      const workspaceUrl = databricksWorkspaceUrl(profile);
      const token = await databricksAccessToken(profile, workspaceUrl);
      const relationName = this.renderRelation(options.relation);
      const outputRelationName = this.renderRelation(options.outputRelation ?? options.relation);
      const code = buildDatabricksPythonModelCode(options, relationName, outputRelationName, mlflowConfig);
      await executeDatabricksPythonJob({
        model: options,
        profile,
        submissionMethod: submissionMethod as "all_purpose_cluster" | "job_cluster" | "serverless_cluster" | "workflow_job",
        code,
        request: (method, endpoint, body) => databricksApiRequest(workspaceUrl, token, method, endpoint, body),
      });
      return;
    }
    if (packages.length > 0 && !notebookScopedLibraries) {
      throw new DbtError("Databricks Command API models require Python packages to be installed on the selected cluster", {
        code: "UNSUPPORTED_PYTHON_CONFIG",
      });
    }
    const pythonJobConfig = options.config.python_job_config;
    const additionalLibs = options.config.additional_libs;
    if (pythonJobConfig !== undefined && (typeof pythonJobConfig !== "object" || pythonJobConfig === null || Array.isArray(pythonJobConfig))) {
      throw new DbtError("Databricks python_job_config must be a mapping", { code: "INVALID_PYTHON_CONFIG" });
    }
    if (
      additionalLibs !== undefined &&
      (!Array.isArray(additionalLibs) || additionalLibs.some((value) => typeof value !== "object" || value === null || Array.isArray(value)))
    ) {
      throw new DbtError("Databricks additional_libs must be a list of library specifications", { code: "INVALID_PYTHON_CONFIG" });
    }
    if (Object.keys(mapping(pythonJobConfig)).length > 0 || (Array.isArray(additionalLibs) && additionalLibs.length > 0)) {
      throw new DbtError("Databricks job and library settings require a Jobs API submission method", { code: "UNSUPPORTED_PYTHON_CONFIG" });
    }
    const httpPath = stringValue(options.config.http_path) ?? stringValue(profile.target.http_path);
    const clusterFromHttpPath = httpPath?.match(/\/sql\/protocolv1\/o\/[^/]+\/([^/?]+)/)?.[1];
    const clusterId =
      stringValue(options.config.cluster_id) ?? stringValue(profile.target.cluster_id) ?? stringValue(profile.target.cluster) ?? clusterFromHttpPath;
    if (!clusterId) throw new DbtError("Databricks Python models require cluster_id in the model config or profile target", { code: "INVALID_PROFILE" });

    const timeoutValue = options.config.timeout ?? 0;
    if (typeof timeoutValue !== "number" || !Number.isInteger(timeoutValue) || timeoutValue < 0) {
      throw new DbtError("Databricks Python model timeout must be a non-negative integer number of seconds", { code: "INVALID_PYTHON_CONFIG" });
    }
    const workspaceUrl = databricksWorkspaceUrl(profile);
    const token = await databricksAccessToken(profile, workspaceUrl);
    const relationName = this.renderRelation(options.relation);
    const outputRelationName = this.renderRelation(options.outputRelation ?? options.relation);
    const command = prepareDatabricksPythonCode(
      buildDatabricksPythonModelCode(options, relationName, outputRelationName, mlflowConfig),
      options.config,
      options.relation.identifier,
    );
    const context = await databricksApiRequest(workspaceUrl, token, "POST", "/api/1.2/contexts/create", { clusterId, language: "python" });
    const contextId = stringValue(context.id) ?? stringValue(context.contextId);
    if (!contextId) throw new DbtError("Databricks did not return an execution context ID", { code: "DATABRICKS_PYTHON_SUBMISSION_FAILED" });

    const deadline = timeoutValue === 0 ? Number.POSITIVE_INFINITY : Date.now() + timeoutValue * 1000;
    const pause = async (): Promise<void> => {
      if (Date.now() >= deadline)
        throw new DbtError(`Databricks Python model exceeded its ${timeoutValue} second timeout`, { code: "DATABRICKS_PYTHON_TIMEOUT" });
      await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      if (Date.now() >= deadline)
        throw new DbtError(`Databricks Python model exceeded its ${timeoutValue} second timeout`, { code: "DATABRICKS_PYTHON_TIMEOUT" });
    };
    let commandId: string | undefined;
    let completed = false;
    try {
      while (true) {
        const status = await databricksApiRequest(workspaceUrl, token, "GET", `/api/1.2/contexts/status?${new URLSearchParams({ clusterId, contextId })}`);
        const contextStatus = stringValue(status.status);
        if (contextStatus === "Running") break;
        if (contextStatus === "Error")
          throw new DbtError(`Databricks Python context failed: ${stringValue(status.error) ?? "unknown context error"}`, {
            code: "DATABRICKS_PYTHON_SUBMISSION_FAILED",
          });
        await pause();
      }

      const execution = await databricksApiRequest(workspaceUrl, token, "POST", "/api/1.2/commands/execute", {
        clusterId,
        contextId,
        language: "python",
        command,
      });
      commandId = stringValue(execution.id) ?? stringValue(execution.commandId);
      if (!commandId) throw new DbtError("Databricks did not return a Python command ID", { code: "DATABRICKS_PYTHON_SUBMISSION_FAILED" });
      while (true) {
        const status = await databricksApiRequest(
          workspaceUrl,
          token,
          "GET",
          `/api/1.2/commands/status?${new URLSearchParams({ clusterId, contextId, commandId })}`,
        );
        const commandStatus = stringValue(status.status);
        if (commandStatus === "Error" || commandStatus === "Cancelled") {
          const results = mapping(status.results);
          const detail = stringValue(results.summary) ?? stringValue(results.cause) ?? stringValue(status.summary) ?? commandStatus;
          throw new DbtError(`Databricks Python model failed: ${detail}`, { code: "DATABRICKS_PYTHON_MODEL_FAILED" });
        }
        if (commandStatus === "Finished") {
          completed = true;
          const results = mapping(status.results);
          if (stringValue(results.resultType)?.toLowerCase() === "error") {
            const detail = stringValue(results.summary) ?? stringValue(results.cause) ?? "unknown Python error";
            throw new DbtError(`Databricks Python model failed: ${detail}`, { code: "DATABRICKS_PYTHON_MODEL_FAILED" });
          }
          return;
        }
        await pause();
      }
    } finally {
      if (commandId && !completed) {
        await databricksApiRequest(workspaceUrl, token, "POST", "/api/1.2/commands/cancel", { clusterId, contextId, commandId }).catch(() => undefined);
      }
      await databricksApiRequest(workspaceUrl, token, "POST", "/api/1.2/contexts/destroy", { clusterId, contextId }).catch(() => undefined);
    }
  }

  async createModel(options: {
    relation: RelationParts;
    sql: string;
    materialized: Materialization;
    sqlHeader?: string;
    modelConfig?: ModelConfig;
    documentation?: { description?: string; columns?: Array<{ name: string; quote?: boolean; description?: string }> };
    incrementalStrategy?: string;
    renderIncrementalStrategySql?: DbtIncrementalStrategySqlRenderer;
    nullSafeKeyEquality?: boolean;
    onSchemaChange?: string;
    uniqueKey?: string | string[];
    fullRefresh?: boolean;
    microbatch?: DbtMicrobatchExecution;
    clickhouseManagedMaterializedViews?: Array<{ schema: string; name: string }>;
    contractEnforced?: boolean;
    contract?: DbtModelContract;
    snowflakeDefaultTransientDynamicTables?: boolean;
  }): Promise<void> {
    const sql = cleanSql(options.sql);
    if (!sql) throw new DbtError(`Model ${options.relation.identifier} compiled to an empty query`, { code: "EMPTY_MODEL" });
    if (options.materialized === "ephemeral") return;
    const modelConfig = options.modelConfig ?? {};
    if (this.type === "exasol" && (stringValue(modelConfig.catalog) || stringValue(modelConfig.catalog_name ?? modelConfig.catalogName))) {
      throw new DbtError("Exasol models cannot configure a catalog integration", { code: "UNSUPPORTED_MODEL_CONFIG" });
    }
    if (
      this.type === "clickhouse" &&
      ["table", "incremental", "distributed_table", "distributed_incremental", "materialized_view"].includes(options.materialized)
    ) {
      await this.clickhouseIndexProjectionClauses(modelConfig);
    }
    if (this.type === "clickhouse" && options.materialized === "view") this.clickhouseViewSecurityClause(modelConfig);
    if (options.materialized === "metric_view") {
      if (this.type !== "databricks") {
        throw new DbtError(`${this.type} does not support the metric_view materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (options.contractEnforced) {
        throw new DbtError("Databricks metric_view models do not support enforced model contracts", { code: "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION" });
      }
      await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "default");
      await this.createDatabricksMetricView(options.relation, sql, modelConfig, options.fullRefresh === true);
      return;
    }
    if (options.materialized === "streaming_table") {
      if (this.type !== "databricks") {
        throw new DbtError(this.type + " does not support the streaming_table materialization", { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "default");
      await this.createDatabricksStreamingTable(
        options.relation,
        sql,
        modelConfig,
        options.fullRefresh === true,
        options.contractEnforced ? options.contract : undefined,
      );
      return;
    }
    if (options.materialized === "dynamic_table") {
      if (this.type !== "snowflake") {
        throw new DbtError(`${this.type} does not support the dynamic_table materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (options.contractEnforced) {
        throw new DbtError("Snowflake dynamic_table models do not support enforced model contracts", { code: "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION" });
      }
      const dynamicTableConfig = this.snowflakeDynamicTableConfig(modelConfig, options.relation, options.snowflakeDefaultTransientDynamicTables === true);
      await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "default");
      await this.createSnowflakeDynamicTable(options.relation, sql, dynamicTableConfig, options.fullRefresh === true);
      return;
    }
    if (options.materialized === "interactive_table") {
      if (this.type !== "snowflake") {
        throw new DbtError(`${this.type} does not support the interactive_table materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (options.contractEnforced) {
        throw new DbtError("Snowflake interactive_table models do not support enforced model contracts", {
          code: "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION",
        });
      }
      const interactiveTableConfig = this.snowflakeInteractiveTableConfig(modelConfig, options.relation);
      await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "default");
      await this.withSnowflakeWarehouse(optionalSnowflakeConfigValue(modelConfig.snowflake_warehouse ?? modelConfig.snowflakeWarehouse), () =>
        this.createSnowflakeInteractiveTable(options.relation, sql, interactiveTableConfig, options.fullRefresh === true),
      );
      return;
    }
    if (options.materialized === "dictionary") {
      if (this.type !== "clickhouse") {
        throw new DbtError(`${this.type} does not support the dictionary materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (options.contractEnforced) {
        throw new DbtError("ClickHouse dictionary models do not support enforced model contracts", { code: "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION" });
      }
      await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "default");
      const clusterClause = await this.clickhouseOnClusterClause(options.relation, modelConfig);
      await this.execute(this.clickhouseDictionaryDdl(options.relation, sql, modelConfig, clusterClause));
      return;
    }
    if (options.materialized === "distributed_table" || options.materialized === "distributed_incremental") {
      if (this.type !== "clickhouse") {
        throw new DbtError(`${this.type} does not support the ${options.materialized} materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      const config = modelConfig;
      const cluster = await this.clickhouseRequireDistributedSettings(config);
      const schema = options.relation.schema ?? this.profile?.schema ?? "default";
      await this.createSchema(schema);
      const localRelation = this.clickhouseDistributedLocalRelation(options.relation);
      await this.createSchema(localRelation.schema ?? schema);
      if (options.materialized === "distributed_table") {
        await this.createClickhouseDistributedTable({
          relation: options.relation,
          localRelation,
          sql,
          modelConfig: config,
          cluster,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(options.contractEnforced ? { contract: options.contract } : {}),
        });
      } else {
        await this.createClickhouseDistributedIncremental({
          relation: options.relation,
          localRelation,
          sql,
          modelConfig: config,
          cluster,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(options.contractEnforced ? { contract: options.contract } : {}),
          ...(options.incrementalStrategy ? { incrementalStrategy: options.incrementalStrategy } : {}),
          ...(options.onSchemaChange ? { onSchemaChange: options.onSchemaChange } : {}),
          ...(options.uniqueKey === undefined ? {} : { uniqueKey: options.uniqueKey }),
          fullRefresh: options.fullRefresh === true,
          ...(options.renderIncrementalStrategySql ? { renderIncrementalStrategySql: options.renderIncrementalStrategySql } : {}),
        });
      }
      return;
    }
    const tableFormat = (stringValue(modelConfig.table_format ?? modelConfig.tableFormat) ?? "").toLowerCase();
    const lakehouseCatalog = stringValue(modelConfig.lakehouse_catalog ?? modelConfig.lakehouseCatalog);
    const snowflakeCatalogLinkedDatabase =
      this.type === "snowflake" &&
      tableFormat === "iceberg" &&
      (stringValue(modelConfig.catalog_type ?? modelConfig.catalogType) ?? "horizon").toLowerCase() !== "horizon";
    if (["bigquery", "databricks", "snowflake"].includes(this.type) && tableFormat === "iceberg") {
      if (options.materialized !== "table" && options.materialized !== "incremental") {
        throw new DbtError(`${this.type} Iceberg models support table and incremental materializations`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (this.type === "bigquery") this.bigQueryTableConfig(modelConfig, options.relation);
      else if (this.type === "databricks") await this.databricksTableConfig(modelConfig, options.relation);
      else this.snowflakeIcebergConfig(modelConfig, options.relation);
    }
    if (!(this.type === "bigquery" && lakehouseCatalog) && !snowflakeCatalogLinkedDatabase) {
      await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "default");
    }
    if (options.materialized === "view") {
      await this.dropRelation(options.relation, modelConfig);
      if (this.type === "clickhouse") {
        const clusterClause = await this.clickhouseOnClusterClause(options.relation, modelConfig);
        const securityClause = this.clickhouseViewSecurityClause(modelConfig);
        const querySettings = this.clickhouseQuerySettings(modelConfig);
        await this.execute(
          withSqlHeader(
            options.sqlHeader,
            `CREATE VIEW ${this.renderRelation(options.relation)}${clusterClause}${securityClause ? ` ${securityClause}` : ""} AS (\n${sql}${querySettings}\n)`,
          ),
        );
      } else if (this.type === "exasol") {
        const documentation = options.documentation;
        const documentedColumns = documentation?.columns ?? [];
        const hasColumnDescriptions = documentedColumns.some((column) => typeof column.description === "string" && column.description.trim().length > 0);
        const queryColumns = hasColumnDescriptions ? await this.getColumnsInQuery(sql, options.sqlHeader) : [];
        const columnDefinitions = queryColumns.map((queryColumn) => {
          const documented = documentedColumns.find((column) =>
            column.quote ? column.name === queryColumn.name : column.name.toLowerCase() === queryColumn.name.toLowerCase(),
          );
          return `${this.quote(queryColumn.name)} COMMENT IS ${stringLiteral(documented?.description ?? "")}`;
        });
        const viewColumns = columnDefinitions.length > 0 ? ` (${columnDefinitions.join(", ")})` : "";
        const viewComment = documentation?.description?.trim() ? `\nCOMMENT IS ${stringLiteral(documentation.description)}` : "";
        await this.execute(
          withSqlHeader(options.sqlHeader, `CREATE OR REPLACE VIEW ${this.renderRelation(options.relation)}${viewColumns} AS\n(\n${sql}\n)${viewComment}`),
        );
      } else {
        await this.execute(withSqlHeader(options.sqlHeader, `CREATE VIEW ${this.renderRelation(options.relation)} AS\n${sql}`));
      }
      return;
    }
    if (options.materialized === "materialized_view") {
      if (this.type === "clickhouse") {
        await this.createClickhouseMaterializedView(options.relation, sql, options.modelConfig, options.fullRefresh, options.contract, options.onSchemaChange);
        return;
      }
      if (this.type === "databricks") {
        await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "default");
        await this.createDatabricksMaterializedView(
          options.relation,
          sql,
          modelConfig,
          options.fullRefresh === true,
          options.contractEnforced ? options.contract : undefined,
        );
        return;
      }
      if (this.type === "bigquery") {
        await this.createBigQueryMaterializedView(options.relation, sql, modelConfig, options.fullRefresh === true);
        return;
      }
      if (this.type === "exasol") throw new DbtError("Exasol does not provide a materialized-view object type", { code: "UNSUPPORTED_MATERIALIZATION" });
      if (this.type === "spark")
        throw new DbtError(`${this.type} does not support dbt materialized_view models through the ADBC adapter`, { code: "UNSUPPORTED_MATERIALIZATION" });
      await this.dropRelation(options.relation, modelConfig);
      await this.execute(`CREATE MATERIALIZED VIEW ${this.renderRelation(options.relation)} AS\n${sql}`);
      return;
    }
    if (options.materialized === "table") {
      if (
        this.type === "clickhouse" &&
        (await this.createClickhouseManagedMaterializedViewTargetTable({
          relation: options.relation,
          sql,
          modelConfig,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(options.contract ? { contract: options.contract } : {}),
          fullRefresh: options.fullRefresh === true,
          managedViews: options.clickhouseManagedMaterializedViews ?? [],
        }))
      )
        return;
      await this.createTable(options.relation, sql, options.contract, options.modelConfig, options.sqlHeader);
      return;
    }
    if (options.materialized !== "incremental")
      throw new DbtError(`${this.type} materialization ${JSON.stringify(options.materialized)} is not supported`, { code: "UNSUPPORTED_MATERIALIZATION" });
    const keys = typeof options.uniqueKey === "string" ? [options.uniqueKey] : (options.uniqueKey ?? []);
    const normalizedKeys = keys.map((key) => key.trim()).filter((key) => key.length > 0);
    const hasUniqueKey = normalizedKeys.length > 0;
    const clickhouseInsertsOnly = this.type === "clickhouse" && enabled(options.modelConfig?.insertsOnly ?? options.modelConfig?.inserts_only);
    const clickhouseDefaultStrategy = hasUniqueKey ? (this.clickhouseUsesLightweightDeletes ? "delete+insert" : "legacy") : "append";
    const athenaTableType = this.type === "athena" ? this.athenaTableType(options.modelConfig) : undefined;
    const athenaHivePartitioned = this.type === "athena" && athenaTableType === "hive" && this.athenaPartitionColumns(options.modelConfig).length > 0;
    const defaultStrategy =
      this.type === "athena"
        ? "insert_overwrite"
        : this.type === "clickhouse"
          ? clickhouseDefaultStrategy
          : this.type === "bigquery" || this.type === "snowflake" || this.type === "databricks" || this.type === "exasol"
            ? "merge"
            : this.type === "redshift" && hasUniqueKey
              ? "delete+insert"
              : "append";
    const requestedStrategy = options.incrementalStrategy ?? defaultStrategy;
    const normalizedRequestedStrategy = this.type === "athena" && requestedStrategy === "default" ? defaultStrategy : requestedStrategy;
    const configuredStrategy = clickhouseInsertsOnly
      ? "append"
      : this.type === "clickhouse" && requestedStrategy === "default"
        ? defaultStrategy
        : this.type === "athena" && athenaTableType === "hive" && normalizedRequestedStrategy === "insert_overwrite" && !athenaHivePartitioned
          ? "append"
          : normalizedRequestedStrategy;
    if (this.type === "athena") {
      const supportedStrategies = athenaTableType === "iceberg" ? ["append", "merge"] : ["append", "insert_overwrite"];
      if (!supportedStrategies.includes(configuredStrategy) && !options.renderIncrementalStrategySql) {
        throw new DbtError(`Athena ${athenaTableType} incremental strategy ${JSON.stringify(configuredStrategy)} is not supported`, {
          code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
        });
      }
    }
    if (this.type === "athena" && ["merge", "delete+insert"].includes(configuredStrategy) && athenaTableType !== "iceberg") {
      throw new DbtError(`Athena ${configuredStrategy} incremental strategy requires table_type iceberg`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    }
    const customMicrobatchWithoutBatch =
      configuredStrategy === "microbatch" && options.microbatch === undefined && options.renderIncrementalStrategySql !== undefined;
    const incrementalPredicates = resolveIncrementalPredicates(options.modelConfig);
    if (this.type === "clickhouse" && !clickhouseInsertsOnly) {
      const clickhouseStrategies = ["append", "legacy", "delete+insert", "insert_overwrite", "microbatch"];
      if (!clickhouseStrategies.includes(configuredStrategy) && !options.renderIncrementalStrategySql) {
        throw new DbtError(`ClickHouse incremental strategy ${JSON.stringify(configuredStrategy)} is not supported`, {
          code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
        });
      }
      if (!customMicrobatchWithoutBatch && ["legacy", "delete+insert", "microbatch"].includes(configuredStrategy) && !hasUniqueKey) {
        throw new DbtError(`ClickHouse ${configuredStrategy} strategy requires a non-empty unique_key`, { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      if (!customMicrobatchWithoutBatch && ["delete+insert", "microbatch"].includes(configuredStrategy) && !this.clickhouseHasLightweightDeletes) {
        throw new DbtError(
          `ClickHouse ${configuredStrategy} requires lightweight deletes; enable use_lw_deletes in the profile or allow_experimental_lightweight_delete on the server`,
          { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" },
        );
      }
      if (configuredStrategy === "insert_overwrite") {
        const partitionValue = options.modelConfig?.partitionBy ?? options.modelConfig?.partition_by;
        if (this.clickhouseSqlExpressions(partitionValue, "partition_by").length === 0) {
          throw new DbtError("ClickHouse insert_overwrite requires a non-empty partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
        }
        if (hasUniqueKey) throw new DbtError("ClickHouse insert_overwrite does not support unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
      }
    }
    if (
      this.type === "clickhouse" &&
      !clickhouseInsertsOnly &&
      !options.renderIncrementalStrategySql &&
      incrementalPredicates.length > 0 &&
      !["delete+insert", "microbatch"].includes(configuredStrategy)
    ) {
      throw new DbtError(`ClickHouse incremental_predicates are only supported with delete+insert or microbatch, not ${JSON.stringify(configuredStrategy)}`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    if (configuredStrategy === "microbatch" && !customMicrobatchWithoutBatch) {
      if (!options.microbatch) throw new DbtError(`${this.type} microbatch execution requires a batch context`, { code: "INVALID_MICROBATCH_CONFIG" });
      if (this.type === "bigquery") {
        const partitionValue = options.modelConfig?.partitionBy ?? options.modelConfig?.partition_by;
        if (partitionValue === undefined) throw new DbtError("BigQuery microbatch requires partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
        const partition = mapping(partitionValue);
        const granularity = (stringValue(partition.granularity) ?? "day").toLowerCase();
        if (granularity !== options.modelConfig?.batchSize) {
          throw new DbtError(`BigQuery microbatch requires partition_by granularity ${JSON.stringify(options.modelConfig?.batchSize)} to match batch_size`, {
            code: "INVALID_INCREMENTAL_CONFIG",
          });
        }
        this.bigQueryPartitionExpression(partitionValue);
      } else if (this.type === "spark") {
        const partitionValue = options.modelConfig?.partitionBy ?? options.modelConfig?.partition_by;
        if (!(typeof partitionValue === "string" && partitionValue.trim().length > 0) && !(Array.isArray(partitionValue) && partitionValue.length > 0)) {
          throw new DbtError("Spark microbatch requires partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
        }
      } else if (this.type === "clickhouse") {
        if (!hasUniqueKey) throw new DbtError("ClickHouse microbatch requires a non-empty unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
        if (!this.clickhouseHasLightweightDeletes)
          throw new DbtError(
            "ClickHouse microbatch requires lightweight deletes; enable use_lw_deletes in the profile or allow_experimental_lightweight_delete on the server",
            { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" },
          );
      } else if (!["databricks", "exasol", "redshift", "snowflake", "spark", "trino", "starburst"].includes(this.type)) {
        throw new DbtError(`${this.type} does not support the microbatch incremental strategy through the ADBC adapter`, {
          code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
        });
      }
    } else if (options.microbatch && !(this.type === "clickhouse" && clickhouseInsertsOnly)) {
      throw new DbtError(`${this.type} batch context requires incremental_strategy='microbatch'`, { code: "INVALID_MICROBATCH_CONFIG" });
    }
    const microbatchQueryColumns = options.microbatch ? await this.getColumnsInQuery(sql, options.sqlHeader) : undefined;
    if (options.microbatch && !microbatchQueryColumns?.some((column) => column.name.toLowerCase() === options.microbatch!.eventTime.toLowerCase())) {
      throw new DbtError(`Microbatch event_time ${JSON.stringify(options.microbatch.eventTime)} must be returned by the model query`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const existing = await this.getRelationMetadata(options.relation);
    if (options.fullRefresh || !existing || existing.type !== "table") {
      await this.createTable(options.relation, sql, options.contract, options.modelConfig, options.sqlHeader);
      return;
    }
    const strategy =
      options.microbatch && !(this.type === "clickhouse" && clickhouseInsertsOnly)
        ? this.type === "bigquery"
          ? "insert_overwrite"
          : "delete+insert"
        : configuredStrategy;
    if (this.type === "bigquery" && !["merge", "insert_overwrite", "microbatch"].includes(strategy)) {
      throw new DbtError(`BigQuery incremental strategy ${JSON.stringify(strategy)} is not supported`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    }
    const allSourceColumns = await this.getColumnsInQuery(sql, options.sqlHeader);
    const ingestionPartitionField = this.bigQueryIngestionPartitionField(options.modelConfig);
    const ingestionPartitionColumn =
      ingestionPartitionField === undefined
        ? undefined
        : allSourceColumns.find((column) => column.name.toLowerCase() === ingestionPartitionField.toLowerCase());
    if (ingestionPartitionField !== undefined && !ingestionPartitionColumn) {
      throw new DbtError(`BigQuery ingestion partition field ${JSON.stringify(ingestionPartitionField)} is not returned by the model query`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const sourceColumns =
      ingestionPartitionField === undefined
        ? allSourceColumns
        : allSourceColumns.filter((column) => column.name.toLowerCase() !== ingestionPartitionField.toLowerCase());
    const targetColumns = await this.getColumnsInRelation(options.relation);
    if (
      options.microbatch &&
      this.bigQueryIngestionPartitionField(options.modelConfig)?.toLowerCase() !== options.microbatch.eventTime.toLowerCase() &&
      !targetColumns.some((column) => column.name.toLowerCase() === options.microbatch!.eventTime.toLowerCase())
    ) {
      throw new DbtError(`Microbatch event_time ${JSON.stringify(options.microbatch.eventTime)} does not exist in the target table`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const columns = await this.reconcileIncrementalColumns(
      options.relation,
      sourceColumns,
      targetColumns,
      options.onSchemaChange ?? "ignore",
      "",
      options.contract,
    );
    if (options.renderIncrementalStrategySql) {
      if (this.type === "bigquery" || this.type === "spark") {
        throw new DbtError(`${this.type} does not support custom incremental strategy macros`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
      }
      const stageName = `__dbt_incremental_${randomUUID().replaceAll("-", "")}`;
      const quotedStageName = this.quote(stageName);
      const stageType = this.type === "databricks" ? "view" : "table";
      const createStageSql = stageType === "view" ? `CREATE TEMP VIEW ${quotedStageName} AS\n${sql}` : `CREATE TEMPORARY TABLE ${quotedStageName} AS\n${sql}`;
      await this.execute(withSqlHeader(options.sqlHeader, createStageSql));
      try {
        const customSql = await options.renderIncrementalStrategySql({
          targetRelation: options.relation,
          tempRelation: { identifier: stageName },
          ...(options.uniqueKey === undefined ? {} : { uniqueKey: options.uniqueKey }),
          destColumns: columns,
          incrementalPredicates,
          ...(options.microbatch === undefined ? {} : { microbatch: options.microbatch }),
        });
        await this.execute(customSql);
      } finally {
        await this.execute(`DROP ${stageType.toUpperCase()} IF EXISTS ${quotedStageName}`).catch(() => undefined);
      }
      return;
    }
    const mergeWithoutKey = strategy === "merge" && !hasUniqueKey && ["databricks", "redshift", "snowflake", "spark"].includes(this.type);
    const deleteInsertWithoutKeyFallback = this.type !== "clickhouse" && strategy === "delete+insert" && !hasUniqueKey && !options.microbatch;
    if (strategy === "append" || deleteInsertWithoutKeyFallback || mergeWithoutKey) {
      if (this.type === "athena") {
        await this.athenaWriteIncremental({
          relation: options.relation,
          sql,
          columns,
          ...(options.modelConfig ? { config: options.modelConfig } : {}),
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          overwrite: false,
        });
        return;
      }
      const querySettings = this.type === "clickhouse" ? this.clickhouseQuerySettings(options.modelConfig) : "";
      await this.execute(
        withSqlHeader(
          options.sqlHeader,
          `INSERT INTO ${this.renderRelation(options.relation)} (${columns.map((column) => this.quote(column.name)).join(", ")})\nSELECT ${columns.map((column) => `dbt_source.${this.quote(column.name)}`).join(", ")} FROM (${sql}) AS dbt_source${querySettings}`,
        ),
      );
      return;
    }
    if (strategy === "insert_overwrite") {
      if (this.type === "clickhouse") await this.clickhouseInsertOverwrite(options.relation, sql, options.modelConfig, options.sqlHeader);
      else if (this.type === "athena") {
        await this.athenaWriteIncremental({
          relation: options.relation,
          sql,
          columns,
          ...(options.modelConfig ? { config: options.modelConfig } : {}),
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          overwrite: true,
        });
      } else if (this.type === "bigquery") {
        await this.insertOverwriteBigQuery({
          relation: options.relation,
          sql,
          columns,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(ingestionPartitionColumn ? { ingestionPartitionField: ingestionPartitionColumn.name } : {}),
          ...(options.modelConfig ? { modelConfig: options.modelConfig } : {}),
        });
      } else throw new DbtError(`${this.type} does not support insert_overwrite through the ADBC adapter`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
      return;
    }
    if (options.microbatch) {
      const eventTime = options.microbatch.eventTime.trim();
      if (!eventTime || !columns.some((column) => column.name.toLowerCase() === eventTime.toLowerCase())) {
        throw new DbtError(`Microbatch event_time ${JSON.stringify(eventTime)} must be returned by the model query`, { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      if (!targetColumns.some((column) => column.name.toLowerCase() === eventTime.toLowerCase())) {
        throw new DbtError(`Microbatch event_time ${JSON.stringify(eventTime)} does not exist in the target table`, { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      const start = options.microbatch.eventTimeStart.replaceAll("'", "''");
      const end = options.microbatch.eventTimeEnd.replaceAll("'", "''");
      const relation = this.renderRelation(options.relation);
      const predicate = `${this.quote(eventTime)} >= '${start}' AND ${this.quote(eventTime)} < '${end}'`;
      const insertSql = `SELECT ${columns.map((column) => `dbt_source.${this.quote(column.name)}`).join(", ")} FROM (${sql}) AS dbt_source`;
      if (this.type === "databricks") {
        await this.execute(withSqlHeader(options.sqlHeader, `INSERT INTO ${relation} BY NAME REPLACE WHERE ${predicate}\n${insertSql}`));
        return;
      }
      if (this.type === "clickhouse") {
        const predicates = [...incrementalPredicates, `${this.quote(eventTime)} >= '${start}' AND ${this.quote(eventTime)} < '${end}'`];
        await this.clickhouseDeleteInsert(options.relation, sql, columns, normalizedKeys, predicates, options.modelConfig, options.sqlHeader);
        return;
      }
      const deleteSql = `DELETE FROM ${relation} WHERE ${predicate}`;
      const appendSql = `INSERT INTO ${relation} (${columns.map((column) => this.quote(column.name)).join(", ")})\n${insertSql}`;
      if (this.type === "redshift" || this.type === "snowflake") {
        await this.execute("BEGIN TRANSACTION");
        try {
          await this.execute(deleteSql);
          await this.execute(withSqlHeader(options.sqlHeader, appendSql));
          await this.execute("COMMIT");
        } catch (error) {
          await this.execute("ROLLBACK").catch(() => undefined);
          throw error;
        }
      } else {
        await this.execute(deleteSql);
        await this.execute(withSqlHeader(options.sqlHeader, appendSql));
      }
      return;
    }
    if (this.type === "clickhouse" && strategy === "legacy") {
      if (!hasUniqueKey || normalizedKeys.some((key) => !columns.some((column) => column.name.toLowerCase() === key.toLowerCase()))) {
        throw new DbtError("ClickHouse legacy incremental strategy requires unique_key columns returned by the model query", {
          code: "INVALID_INCREMENTAL_CONFIG",
        });
      }
      if (incrementalPredicates.length > 0)
        throw new DbtError("ClickHouse incremental_predicates are not supported with the legacy strategy", { code: "INVALID_INCREMENTAL_CONFIG" });
      await this.clickhouseLegacyIncremental(options.relation, sql, columns, normalizedKeys, options.modelConfig, options.sqlHeader);
      return;
    }
    if (this.type === "clickhouse" && strategy === "delete+insert") {
      if (!hasUniqueKey || normalizedKeys.some((key) => !columns.some((column) => column.name.toLowerCase() === key.toLowerCase()))) {
        throw new DbtError("ClickHouse delete+insert strategy requires unique_key columns returned by the model query", { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      if (!this.clickhouseHasLightweightDeletes)
        throw new DbtError(
          "ClickHouse delete+insert requires lightweight deletes; enable use_lw_deletes in the profile or allow_experimental_lightweight_delete on the server",
          { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" },
        );
      await this.clickhouseDeleteInsert(options.relation, sql, columns, normalizedKeys, incrementalPredicates, options.modelConfig, options.sqlHeader);
      return;
    }
    if (strategy !== "merge" && strategy !== "delete+insert")
      throw new DbtError(`${this.type} incremental strategy ${JSON.stringify(strategy)} is not supported`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    if (keys.length === 0 || keys.some((key) => !columns.some((column) => column.name === key))) {
      throw new DbtError(`Incremental strategy ${JSON.stringify(strategy)} requires unique_key columns returned by the model query`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const relation = this.renderRelation(options.relation);
    const condition = this.keyMatch(keys, "DBT_INTERNAL_DEST", "DBT_INTERNAL_SOURCE", options.nullSafeKeyEquality === true);
    const mergeCondition = [condition, ...incrementalPredicates.map((predicate) => `(${predicate})`)].join(" AND ");
    if (strategy === "merge") {
      if (this.type === "clickhouse")
        throw new DbtError("ClickHouse does not support the merge incremental strategy through the ADBC adapter", { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
      const updateColumns = incrementalMergeUpdateColumns(
        columns.map((column) => column.name),
        options.modelConfig,
      );
      const matched =
        updateColumns.length > 0
          ? ` WHEN MATCHED THEN UPDATE SET ${updateColumns.map((column) => `${this.quote(column)} = DBT_INTERNAL_SOURCE.${this.quote(column)}`).join(", ")}`
          : "";
      const ingestionTimeMerge = this.type === "bigquery" && ingestionPartitionColumn !== undefined;
      const insertColumns = [...(ingestionTimeMerge ? ["_PARTITIONTIME"] : []), ...columns.map((column) => column.name)]
        .map((column) => this.quote(column))
        .join(", ");
      const values = [
        ...(ingestionTimeMerge ? ["DBT_INTERNAL_SOURCE._PARTITIONTIME"] : []),
        ...columns.map((column) => `DBT_INTERNAL_SOURCE.${this.quote(column.name)}`),
      ].join(", ");
      const sourceSql = ingestionTimeMerge
        ? `SELECT dbt_source.${this.quote(ingestionPartitionColumn.name)} AS _PARTITIONTIME, ${columns.map((column) => `dbt_source.${this.quote(column.name)}`).join(", ")} FROM (${sql}) AS dbt_source`
        : sql;
      const aliasKeyword = this.type === "exasol" ? "" : " AS";
      await this.execute(
        withSqlHeader(
          options.sqlHeader,
          `MERGE INTO ${relation}${aliasKeyword} DBT_INTERNAL_DEST USING (${sourceSql})${aliasKeyword} DBT_INTERNAL_SOURCE ON ${mergeCondition}${matched} WHEN NOT MATCHED THEN INSERT (${insertColumns}) VALUES (${values})`,
        ),
      );
      return;
    }
    if (this.type === "clickhouse")
      throw new DbtError("ClickHouse delete+insert strategy was not resolved before SQL generation", { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    const deletePredicates = incrementalPredicates.map((predicate) => `AND (${predicate})`).join(" ");
    const deleteAlias = this.type === "exasol" ? " DBT_INTERNAL_DEST" : " AS DBT_INTERNAL_DEST";
    await this.execute(
      withSqlHeader(
        options.sqlHeader,
        `DELETE FROM ${relation}${deleteAlias} WHERE EXISTS (SELECT 1 FROM (${sql}) AS DBT_INTERNAL_SOURCE WHERE ${condition}) ${deletePredicates}`.trim(),
      ),
    );
    await this.execute(
      withSqlHeader(
        options.sqlHeader,
        `INSERT INTO ${relation} (${columns.map((column) => this.quote(column.name)).join(", ")})\nSELECT ${columns.map((column) => `DBT_INTERNAL_SOURCE.${this.quote(column.name)}`).join(", ")} FROM (${sql}) AS DBT_INTERNAL_SOURCE`,
      ),
    );
  }

  async createSnapshot(options: SnapshotOptions): Promise<void> {
    const sql = cleanSql(options.sql);
    if (!sql) throw new DbtError(`Snapshot ${options.relation.identifier} compiled to an empty query`, { code: "EMPTY_SNAPSHOT" });
    const config = options.config as ModelConfig & Record<string, unknown>;
    if (this.type === "athena") this.athenaTableType(config);
    const strategy = stringValue(config.strategy) ?? "";
    const uniqueKey = stringList(config.uniqueKey ?? config.unique_key);
    const updatedAt = stringValue(config.updated_at ?? config.updatedAt) ?? "";
    if (uniqueKey.length === 0) throw new DbtError(`Snapshot ${options.relation.identifier} requires a unique_key`, { code: "INVALID_SNAPSHOT_CONFIG" });
    if (strategy !== "timestamp" && strategy !== "check")
      throw new DbtError(`Snapshot ${options.relation.identifier} requires the timestamp or check strategy`, { code: "INVALID_SNAPSHOT_CONFIG" });
    if (strategy === "timestamp" && !updatedAt)
      throw new DbtError(`Timestamp snapshot ${options.relation.identifier} requires updated_at`, { code: "INVALID_SNAPSHOT_CONFIG" });
    const names = mapping(config.snapshot_meta_column_names ?? config.snapshotMetaColumnNames);
    const validFrom = stringValue(names.dbt_valid_from) ?? "dbt_valid_from";
    const validTo = stringValue(names.dbt_valid_to) ?? "dbt_valid_to";
    const scdId = stringValue(names.dbt_scd_id) ?? "dbt_scd_id";
    const updatedAtColumn = stringValue(names.dbt_updated_at) ?? "dbt_updated_at";
    const isDeleted = stringValue(names.dbt_is_deleted) ?? "dbt_is_deleted";
    const validToCurrent = stringValue(config.dbt_valid_to_current);
    const validToOpen = validToCurrent ?? (this.type === "clickhouse" ? "CAST(NULL AS Nullable(DateTime64(6)))" : "CAST(NULL AS TIMESTAMP)");
    const sourceColumns = await this.getColumnsInQuery(sql);
    const sourceNames = sourceColumns.map((column) => column.name);
    const checkValue = config.check_cols ?? config.checkCols;
    const requestedCheckColumns =
      checkValue === "all" || checkValue === undefined
        ? sourceNames
        : typeof checkValue === "string"
          ? [checkValue]
          : Array.isArray(checkValue)
            ? checkValue.filter((value): value is string => typeof value === "string")
            : [];
    const sourceNameByFoldedName = this.type === "bigquery" ? new Map(sourceNames.map((name) => [name.toLowerCase(), name])) : undefined;
    const checkColumns = sourceNameByFoldedName
      ? requestedCheckColumns.map((name) => sourceNameByFoldedName.get(name.toLowerCase()) ?? name)
      : requestedCheckColumns;
    const hardDeletes = (stringValue(config.hard_deletes ?? config.hardDeletes) ?? "ignore").toLowerCase();
    if (!["ignore", "invalidate", "new_record"].includes(hardDeletes)) {
      throw new DbtError(`Snapshot ${options.relation.identifier} hard_deletes must be ignore, invalidate, or new_record`, { code: "INVALID_SNAPSHOT_CONFIG" });
    }
    if (strategy === "check" && checkColumns.length === 0)
      throw new DbtError(`Check snapshot ${options.relation.identifier} requires non-empty check_cols`, { code: "INVALID_SNAPSHOT_CONFIG" });
    if (strategy === "timestamp" && !sourceNames.includes(updatedAt))
      throw new DbtError(`Snapshot query does not return updated_at column ${JSON.stringify(updatedAt)}`, { code: "INVALID_SNAPSHOT_CONFIG" });
    if (strategy === "check" && updatedAt && !sourceNames.includes(updatedAt))
      throw new DbtError(`Snapshot query does not return updated_at column ${JSON.stringify(updatedAt)}`, { code: "INVALID_SNAPSHOT_CONFIG" });
    if (uniqueKey.some((key) => !sourceNames.includes(key)))
      throw new DbtError("Snapshot query does not return all unique_key columns", { code: "INVALID_SNAPSHOT_CONFIG" });
    if (checkColumns.some((column) => !sourceNames.includes(column)))
      throw new DbtError("Snapshot query does not return all check_cols", { code: "INVALID_SNAPSHOT_CONFIG" });
    const metadataNames = [validFrom, validTo, scdId, updatedAtColumn, isDeleted];
    if (new Set(metadataNames).size !== metadataNames.length)
      throw new DbtError("Snapshot metadata column names must be unique", { code: "INVALID_SNAPSHOT_CONFIG" });
    if (new Set(sourceNames).size !== sourceNames.length || [...metadataNames, "__dbt_change_type"].some((name) => sourceNames.includes(name))) {
      throw new DbtError("Snapshot query returns duplicate or reserved column names", { code: "INVALID_SNAPSHOT_CONFIG" });
    }

    await this.createMergeBasedSnapshot({
      options,
      sql,
      config,
      strategy,
      uniqueKey,
      updatedAt,
      sourceColumns,
      sourceNames,
      checkColumns,
      validFrom,
      validTo,
      scdId,
      updatedAtColumn,
      isDeleted,
      validToCurrent,
      validToOpen,
      hardDeletes,
      fileFormat: this.type === "spark" || this.type === "databricks" ? this.snapshotFileFormat(config) : undefined,
    });
    return;
  }

  private snapshotFileFormat(config: ModelConfig & Record<string, unknown>): string {
    const configured = stringValue(config.file_format ?? config.fileFormat)?.toLowerCase();
    const format = configured ?? (this.type === "databricks" ? "delta" : "");
    const supported = this.type === "databricks" ? ["delta", "hudi"] : ["delta", "iceberg", "hudi"];
    if (!supported.includes(format)) {
      throw new DbtError(
        this.type === "databricks"
          ? `Databricks snapshots require file_format delta or hudi, received ${JSON.stringify(format || undefined)}`
          : `Spark snapshots require file_format delta, iceberg, or hudi, received ${JSON.stringify(format || undefined)}`,
        { code: "UNSUPPORTED_SNAPSHOT_FORMAT" },
      );
    }
    return format;
  }

  private snapshotScdExpression(uniqueKey: string[], alias: string, timestampExpression: string): string {
    const inputs = uniqueKey.map((key) => `${alias}.${this.quote(key)}`);
    inputs.push(timestampExpression);
    if (this.type === "clickhouse") {
      const argumentsSql = inputs.map((input) => `COALESCE(CAST(${input} AS String), '')`);
      return `halfMD5(${argumentsSql.join(" || '|' || ")})`;
    }
    return this.hashExpression(inputs);
  }

  private snapshotTableOptions(config: ModelConfig & Record<string, unknown>, uniqueKey: string[], fileFormat: string | undefined): string {
    const options = optionMap(config.options);
    if (fileFormat === "hudi") {
      const configuredPrimaryKeyValue = mapping(config.options).primaryKey;
      const configuredPrimaryKey =
        typeof configuredPrimaryKeyValue === "string"
          ? configuredPrimaryKeyValue
          : Array.isArray(configuredPrimaryKeyValue)
            ? stringList(configuredPrimaryKeyValue).join(",")
            : options.primaryKey;
      const primaryKey =
        configuredPrimaryKey === undefined
          ? uniqueKey.join(",")
          : configuredPrimaryKey
              .split(",")
              .map((key) => key.trim())
              .join(",");
      if (primaryKey !== uniqueKey.join(",")) {
        throw new DbtError("Hudi snapshot options.primaryKey must match unique_key", { code: "INVALID_SNAPSHOT_CONFIG" });
      }
      options.primaryKey = primaryKey;
    }
    const entries = Object.entries(options);
    if (entries.some(([key]) => !/^[A-Za-z][A-Za-z0-9_.-]*$/.test(key))) {
      throw new DbtError("Snapshot table option names must use letters, numbers, underscores, dots, or hyphens", { code: "INVALID_SNAPSHOT_CONFIG" });
    }
    const resourceTagsOption = this.type === "bigquery" ? this.bigQueryResourceTagsOption(config) : undefined;
    const renderedEntries = entries
      .filter(([key]) => !(resourceTagsOption && key.toLowerCase() === "tags"))
      .map(([key, value]) => `${key} ${JSON.stringify(value)}`);
    if (resourceTagsOption) renderedEntries.push(resourceTagsOption);
    return renderedEntries.length > 0 ? ` OPTIONS (${renderedEntries.join(", ")})` : "";
  }

  private async createMergeBasedSnapshot(options: {
    options: SnapshotOptions;
    sql: string;
    config: ModelConfig & Record<string, unknown>;
    strategy: string;
    uniqueKey: string[];
    updatedAt: string;
    sourceColumns: DbtAdapterColumn[];
    sourceNames: string[];
    checkColumns: string[];
    validFrom: string;
    validTo: string;
    scdId: string;
    updatedAtColumn: string;
    isDeleted: string;
    validToCurrent: string | undefined;
    validToOpen: string;
    hardDeletes: string;
    fileFormat: string | undefined;
  }): Promise<void> {
    const {
      options: snapshot,
      sql,
      config,
      strategy,
      uniqueKey,
      updatedAt,
      sourceColumns,
      sourceNames,
      checkColumns,
      validFrom,
      validTo,
      scdId,
      updatedAtColumn,
      isDeleted,
      validToCurrent,
      validToOpen,
      hardDeletes,
      fileFormat,
    } = options;
    const relation = this.renderRelation(snapshot.relation);
    await this.createSchema(snapshot.relation.schema ?? this.profile?.schema ?? "default");
    const source = "dbt_source";
    const target = "dbt_target";
    const timestampExpression = updatedAt
      ? `CAST(${source}.${this.quote(updatedAt)} AS ${this.type === "clickhouse" ? "DateTime64(6)" : "TIMESTAMP"})`
      : this.type === "clickhouse"
        ? "now64(6)"
        : "CURRENT_TIMESTAMP";
    const active =
      validToCurrent === undefined
        ? `${target}.${this.quote(validTo)} IS NULL`
        : `(${target}.${this.quote(validTo)} = ${validToCurrent} OR ${target}.${this.quote(validTo)} IS NULL)`;
    const keyMatch = this.keyMatch(uniqueKey, target, source, snapshot.nullSafeKeyEquality === true);
    const changed =
      strategy === "timestamp"
        ? `${timestampExpression} > ${target}.${this.quote(updatedAtColumn)}`
        : checkColumns.map((column) => this.distinctPredicate(`${target}.${this.quote(column)}`, `${source}.${this.quote(column)}`)).join(" OR ");
    const sourceScd = this.snapshotScdExpression(uniqueKey, source, timestampExpression);
    const snapshotHasDeletes = hardDeletes === "new_record";
    const metadataNames = [scdId, updatedAtColumn, validFrom, validTo, ...(snapshotHasDeletes ? [isDeleted] : [])];
    const insertColumns = [...sourceNames, ...metadataNames];
    const changeType = "__dbt_change_type";
    const sourceRefs = sourceNames.map((name) => `${source}.${this.quote(name)}`);
    const targetRefs = sourceNames.map((name) => `${target}.${this.quote(name)}`);
    const snapshotTimestamp = this.type === "clickhouse" ? "now64(6)" : "CURRENT_TIMESTAMP";
    const activeTargetMatch = `${active} AND ${keyMatch}`;
    const sourceInsertCondition = [
      `${target}.${this.quote(scdId)} IS NULL`,
      ...(snapshotHasDeletes ? [`COALESCE(${target}.${this.quote(isDeleted)}, FALSE) = TRUE`] : []),
      `(${changed})`,
    ].join(" OR ");
    const sourceInsert = `SELECT ${[
      ...sourceRefs,
      `${sourceScd} AS ${this.quote(scdId)}`,
      `${timestampExpression} AS ${this.quote(updatedAtColumn)}`,
      `${timestampExpression} AS ${this.quote(validFrom)}`,
      `${validToOpen} AS ${this.quote(validTo)}`,
      ...(snapshotHasDeletes ? [`FALSE AS ${this.quote(isDeleted)}`] : []),
      `${stringLiteral("insert")} AS ${this.quote(changeType)}`,
    ].join(", ")} FROM dbt_snapshot_source AS ${source} LEFT JOIN ${relation} AS ${target} ON ${activeTargetMatch} WHERE ${sourceInsertCondition}`;

    const sourceUpdateCondition = snapshotHasDeletes ? `((${changed}) OR COALESCE(${target}.${this.quote(isDeleted)}, FALSE) = TRUE)` : `(${changed})`;
    const sourceUpdate = `SELECT ${[
      ...targetRefs,
      `${target}.${this.quote(scdId)} AS ${this.quote(scdId)}`,
      `${target}.${this.quote(updatedAtColumn)} AS ${this.quote(updatedAtColumn)}`,
      `${target}.${this.quote(validFrom)} AS ${this.quote(validFrom)}`,
      `${timestampExpression} AS ${this.quote(validTo)}`,
      ...(snapshotHasDeletes ? [`COALESCE(${target}.${this.quote(isDeleted)}, FALSE) AS ${this.quote(isDeleted)}`] : []),
      `${stringLiteral("update")} AS ${this.quote(changeType)}`,
    ].join(", ")} FROM ${relation} AS ${target} INNER JOIN dbt_snapshot_source AS ${source} ON ${activeTargetMatch} WHERE ${sourceUpdateCondition}`;

    const branches = [sourceInsert, sourceUpdate];
    if (hardDeletes !== "ignore") {
      const sourceNamesAndMetadata = [
        ...targetRefs,
        `${target}.${this.quote(scdId)} AS ${this.quote(scdId)}`,
        `${target}.${this.quote(updatedAtColumn)} AS ${this.quote(updatedAtColumn)}`,
        `${target}.${this.quote(validFrom)} AS ${this.quote(validFrom)}`,
        `${snapshotTimestamp} AS ${this.quote(validTo)}`,
        ...(snapshotHasDeletes ? [`COALESCE(${target}.${this.quote(isDeleted)}, FALSE) AS ${this.quote(isDeleted)}`] : []),
        `${stringLiteral("update")} AS ${this.quote(changeType)}`,
      ];
      const missingFromSource = `NOT EXISTS (SELECT 1 FROM dbt_snapshot_source AS ${source} WHERE ${this.keyMatch(uniqueKey, target, source, snapshot.nullSafeKeyEquality === true)})`;
      const deletedFilter = snapshotHasDeletes ? ` AND COALESCE(${target}.${this.quote(isDeleted)}, FALSE) = FALSE` : "";
      branches.push(`SELECT ${sourceNamesAndMetadata.join(", ")} FROM ${relation} AS ${target} WHERE ${active} AND ${missingFromSource}${deletedFilter}`);

      if (snapshotHasDeletes) {
        const deletedScd = this.snapshotScdExpression(uniqueKey, target, snapshotTimestamp);
        branches.push(
          `SELECT ${[
            ...targetRefs,
            `${deletedScd} AS ${this.quote(scdId)}`,
            `${snapshotTimestamp} AS ${this.quote(updatedAtColumn)}`,
            `${snapshotTimestamp} AS ${this.quote(validFrom)}`,
            `${validToOpen} AS ${this.quote(validTo)}`,
            `TRUE AS ${this.quote(isDeleted)}`,
            `${stringLiteral("insert")} AS ${this.quote(changeType)}`,
          ].join(", ")} FROM ${relation} AS ${target} WHERE ${active} AND ${missingFromSource} AND COALESCE(${target}.${this.quote(isDeleted)}, FALSE) = FALSE`,
        );
      }
    }

    const targetExists = await this.relationExists(snapshot.relation);
    if (!targetExists) {
      const metadata = [
        `${sourceScd} AS ${this.quote(scdId)}`,
        `${timestampExpression} AS ${this.quote(updatedAtColumn)}`,
        `${timestampExpression} AS ${this.quote(validFrom)}`,
        `${validToOpen} AS ${this.quote(validTo)}`,
        ...(snapshotHasDeletes ? [`FALSE AS ${this.quote(isDeleted)}`] : []),
      ].join(", ");
      const formatClause = fileFormat === undefined ? "" : ` USING ${fileFormat}`;
      const tableOptions = this.snapshotTableOptions(config, uniqueKey, fileFormat);
      const initialSnapshotSql = `SELECT ${source}.*, ${metadata} FROM (${sql}) AS ${source}`;
      if (this.type === "clickhouse") {
        await this.createClickhouseTableFromQuery(snapshot.relation, initialSnapshotSql, config);
      } else if (this.type === "athena") {
        const athenaInitialSnapshotSql = await this.athenaCtasQuery(initialSnapshotSql, config);
        await this.execute(`CREATE TABLE ${relation}${await this.athenaCtasOptions(snapshot.relation, config)} AS ${athenaInitialSnapshotSql}`);
      } else {
        await this.execute(`CREATE TABLE ${relation}${formatClause}${tableOptions} AS ${initialSnapshotSql}`);
      }
      return;
    }

    if (this.type === "athena") {
      const actualType = await this.athenaRelationTableType(snapshot.relation);
      const configuredType = this.athenaTableType(config);
      if (actualType !== undefined && actualType !== configuredType) {
        throw new DbtError(`Athena snapshot target ${snapshot.relation.identifier} is ${actualType} but table_type is configured as ${configuredType}`, {
          code: "INVALID_SNAPSHOT_TARGET",
        });
      }
    }

    if (this.type === "spark" || this.type === "databricks") {
      const actualFormat = await this.snapshotRelationFileFormat(snapshot.relation);
      const allowedFormats = this.type === "databricks" ? ["delta", "hudi"] : ["delta", "iceberg", "hudi"];
      if (!actualFormat || !allowedFormats.includes(actualFormat)) {
        throw new DbtError(
          `${this.type} snapshot target ${snapshot.relation.identifier} must use ${allowedFormats.join(", ")}; found ${JSON.stringify(actualFormat ?? "unknown")}`,
          { code: "UNSUPPORTED_SNAPSHOT_FORMAT" },
        );
      }
    }

    const targetColumns = await this.getColumnsInRelation(snapshot.relation);
    const targetNames = new Set(targetColumns.map((column) => column.name));
    const missingMetadata = [validFrom, validTo, scdId, updatedAtColumn].filter((name) => !targetNames.has(name));
    if (missingMetadata.length > 0) {
      throw new DbtError(`Snapshot target ${snapshot.relation.identifier} is missing metadata columns: ${missingMetadata.join(", ")}`, {
        code: "INVALID_SNAPSHOT_TARGET",
      });
    }
    for (const column of sourceColumns) {
      if (!targetNames.has(column.name)) {
        const addColumnSql =
          this.type === "spark" || this.type === "databricks"
            ? `ALTER TABLE ${relation} ADD COLUMNS (${this.quote(column.name)} ${column.type})`
            : `ALTER TABLE ${relation} ADD COLUMN ${this.quote(column.name)} ${column.type}`;
        await this.execute(addColumnSql);
        targetNames.add(column.name);
      }
    }
    if (snapshotHasDeletes && !targetNames.has(isDeleted)) {
      const addDeletedColumnSql =
        this.type === "spark" || this.type === "databricks"
          ? `ALTER TABLE ${relation} ADD COLUMNS (${this.quote(isDeleted)} BOOLEAN)`
          : `ALTER TABLE ${relation} ADD COLUMN ${this.quote(isDeleted)} BOOLEAN`;
      await this.execute(addDeletedColumnSql);
      if (!(this.type === "athena" && this.athenaTableType(config) === "hive")) {
        await this.execute(`UPDATE ${relation} SET ${this.quote(isDeleted)} = FALSE WHERE ${this.quote(isDeleted)} IS NULL`);
      }
      targetNames.add(isDeleted);
    }
    const stageQuery = `WITH dbt_snapshot_source AS (${sql})\n${branches.join("\nUNION ALL\n")}`;
    const mergeActive =
      validToCurrent === undefined
        ? `dbt_target.${this.quote(validTo)} IS NULL`
        : `(dbt_target.${this.quote(validTo)} = ${validToCurrent} OR dbt_target.${this.quote(validTo)} IS NULL)`;
    const updateClause =
      this.type === "exasol"
        ? `WHEN MATCHED THEN UPDATE SET ${this.quote(validTo)} = dbt_stage.${this.quote(validTo)} WHERE ${mergeActive} AND dbt_stage.${this.quote(changeType)} = 'update'`
        : `WHEN MATCHED AND ${mergeActive} AND dbt_stage.${this.quote(changeType)} = 'update' THEN UPDATE SET ${this.quote(validTo)} = dbt_stage.${this.quote(validTo)}`;
    const insertClause =
      this.type === "exasol"
        ? `WHEN NOT MATCHED THEN INSERT (${insertColumns.map((name) => this.quote(name)).join(", ")}) VALUES (${insertColumns.map((name) => `dbt_stage.${this.quote(name)}`).join(", ")}) WHERE dbt_stage.${this.quote(changeType)} = 'insert'`
        : `WHEN NOT MATCHED AND dbt_stage.${this.quote(changeType)} = 'insert' THEN INSERT (${insertColumns.map((name) => this.quote(name)).join(", ")}) VALUES (${insertColumns.map((name) => `dbt_stage.${this.quote(name)}`).join(", ")})`;
    if (this.type === "clickhouse") {
      await this.clickhouseSnapshotMerge({
        relation: snapshot.relation,
        stageQuery,
        insertColumns,
        scdId,
        validTo,
        changeType,
        modelConfig: config,
      });
      return;
    }
    if (this.type === "athena" && this.athenaTableType(config) === "hive") {
      await this.replaceAthenaHiveSnapshot({
        relation: snapshot.relation,
        stageQuery,
        insertColumns,
        scdId,
        changeType,
        ...(snapshotHasDeletes ? { isDeleted } : {}),
        modelConfig: config,
      });
      return;
    }
    const stageName = this.quote(`__dbt_snapshot_${randomUUID().replaceAll("-", "")}`);
    if (this.type === "redshift") {
      await this.execute(`CREATE TEMP TABLE ${stageName} AS ${stageQuery}`);
      try {
        await this.execute("BEGIN TRANSACTION");
        await this.execute(
          `UPDATE ${relation} AS dbt_target SET ${this.quote(validTo)} = dbt_stage.${this.quote(validTo)} FROM ${stageName} AS dbt_stage WHERE dbt_target.${this.quote(scdId)} = dbt_stage.${this.quote(scdId)} AND ${mergeActive} AND dbt_stage.${this.quote(changeType)} = 'update'`,
        );
        await this.execute(
          `INSERT INTO ${relation} (${insertColumns.map((name) => this.quote(name)).join(", ")}) SELECT ${insertColumns.map((name) => `dbt_stage.${this.quote(name)}`).join(", ")} FROM ${stageName} AS dbt_stage WHERE dbt_stage.${this.quote(changeType)} = 'insert' AND NOT EXISTS (SELECT 1 FROM ${relation} AS dbt_target WHERE dbt_target.${this.quote(scdId)} = dbt_stage.${this.quote(scdId)})`,
        );
        await this.execute("COMMIT");
      } catch (error) {
        await this.execute("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        await this.execute(`DROP TABLE IF EXISTS ${stageName}`).catch(() => undefined);
      }
      return;
    }
    if (this.type === "spark" || this.type === "databricks") {
      await this.execute(`CREATE OR REPLACE TEMP VIEW ${stageName} AS ${stageQuery}`);
      try {
        await this.execute(
          `MERGE INTO ${relation} AS dbt_target USING ${stageName} AS dbt_stage ON dbt_target.${this.quote(scdId)} = dbt_stage.${this.quote(scdId)} ${updateClause} ${insertClause}`,
        );
      } finally {
        await this.execute(`DROP VIEW IF EXISTS ${stageName}`).catch(() => undefined);
      }
      return;
    }
    const mergeSource = `(${stageQuery})`;
    const aliasKeyword = this.type === "exasol" ? "" : " AS";
    await this.execute(
      `MERGE INTO ${relation}${aliasKeyword} dbt_target USING ${mergeSource}${aliasKeyword} dbt_stage ON dbt_target.${this.quote(scdId)} = dbt_stage.${this.quote(scdId)} ${updateClause} ${insertClause}`,
    );
  }

  private async clickhouseSnapshotMerge(options: {
    relation: RelationParts;
    stageQuery: string;
    insertColumns: string[];
    scdId: string;
    validTo: string;
    changeType: string;
    modelConfig: ModelConfig;
  }): Promise<void> {
    const stage = this.clickhouseTemporaryRelation(options.relation, "snapshot_stage");
    const upsert = this.clickhouseTemporaryRelation(options.relation, "snapshot_upsert");
    const backup = this.clickhouseTemporaryRelation(options.relation, "snapshot_backup");
    const targetName = this.renderRelation(options.relation);
    const stageName = this.renderRelation(stage);
    const upsertName = this.renderRelation(upsert);
    const insertColumns = options.insertColumns.map((column) => this.quote(column)).join(", ");
    const querySettings = this.clickhouseQuerySettings(options.modelConfig);
    let targetMovedToBackup = false;
    let preserveBackup = false;
    try {
      await this.createClickhouseTableFromQuery(stage, options.stageQuery, options.modelConfig);
      await this.execute(`CREATE TABLE ${upsertName} AS ${targetName}`);
      await this.execute(
        `INSERT INTO ${upsertName} (${insertColumns})\nSELECT ${insertColumns} FROM ${targetName} WHERE ${this.quote(options.scdId)} NOT IN (SELECT ${this.quote(options.scdId)} FROM ${stageName})${querySettings}`,
      );

      const changedRows = `SELECT ${this.quote(options.scdId)}, ${this.quote(options.validTo)} FROM ${stageName} WHERE ${this.quote(options.changeType)} IN ('update', 'delete')`;
      const updatedColumns = options.insertColumns.map((column) =>
        column.toLowerCase() === options.validTo.toLowerCase()
          ? `dbt_snapshot_changes.${this.quote(options.validTo)}`
          : `dbt_snapshot_target.${this.quote(column)}`,
      );
      await this.execute(
        `INSERT INTO ${upsertName} (${insertColumns})\nSELECT ${updatedColumns.join(", ")} FROM ${targetName} AS dbt_snapshot_target INNER JOIN (${changedRows}) AS dbt_snapshot_changes ON dbt_snapshot_target.${this.quote(options.scdId)} = dbt_snapshot_changes.${this.quote(options.scdId)}${querySettings}`,
      );
      await this.execute(
        `INSERT INTO ${upsertName} (${insertColumns})\nSELECT ${insertColumns} FROM ${stageName} WHERE ${this.quote(options.changeType)} = 'insert'${querySettings}`,
      );

      const database = options.relation.schema ?? this.defaultSchema() ?? options.relation.database ?? this.defaultDatabase() ?? "default";
      let atomicDatabase = false;
      try {
        const metadata = await this.execute(`SELECT engine FROM system.databases WHERE name = ${stringLiteral(database)} LIMIT 1`, { fetch: true });
        atomicDatabase = String(metadata.rows[0]?.[0] ?? "").toLowerCase() === "atomic";
      } catch {
        atomicDatabase = false;
      }
      if (atomicDatabase) {
        await this.execute(`EXCHANGE TABLES ${targetName} AND ${upsertName}`);
      } else {
        await this.renameRelation(options.relation, backup);
        targetMovedToBackup = true;
        try {
          await this.renameRelation(upsert, options.relation);
          targetMovedToBackup = false;
        } catch (error) {
          try {
            await this.renameRelation(backup, options.relation);
            targetMovedToBackup = false;
          } catch {
            preserveBackup = true;
          }
          throw error;
        }
      }
    } finally {
      await this.dropClickhouseTable(stage).catch(() => undefined);
      await this.dropClickhouseTable(upsert).catch(() => undefined);
      if (!preserveBackup && !targetMovedToBackup) await this.dropClickhouseTable(backup).catch(() => undefined);
    }
  }

  private async snapshotRelationFileFormat(relation: RelationParts): Promise<string | undefined> {
    const result = await this.execute(`DESCRIBE TABLE EXTENDED ${this.renderRelation(relation)}`, { fetch: true });
    for (const row of result.rows) {
      const label = String(row[0] ?? "")
        .trim()
        .replace(/:$/, "")
        .toLowerCase();
      if (label === "provider" || label === "format") {
        const format = String(row[1] ?? "")
          .trim()
          .toLowerCase();
        if (format) return format;
      }
    }
    return undefined;
  }

  private async loadAthenaSeedFromS3(options: {
    relation: RelationParts;
    seed: CsvTable;
    columns: Array<{ name: string; type: string }>;
    config: ModelConfig;
    nullValues: Set<string>;
    empty: boolean;
    ctasOptions: string;
  }): Promise<void> {
    const { relation, seed, columns, config, nullValues, empty, ctasOptions } = options;
    const stagingRelation: RelationParts = { ...relation, identifier: `__dbt_seed_${randomUUID().replaceAll("-", "")}` };
    const stagingLocation = this.athenaTableLocation(stagingRelation, config, true);
    const delimiter = typeof config.delimiter === "string" ? config.delimiter : ",";
    const quote = typeof config.quote === "string" ? config.quote : '"';
    const escape = typeof config.escape === "string" ? config.escape : quote;
    const csvRows = [seed.columns, ...(empty ? [] : seed.rows.map((row) => row.map((value) => (nullValues.has(value) ? "" : value))))];
    const body = new TextEncoder().encode(serializeSeedCsvTable(csvRows, delimiter, quote, escape));
    const uploadArgs = mapping(
      config.seed_s3_upload_args ?? config.seedS3UploadArgs ?? this.profile?.target.seed_s3_upload_args ?? this.profile?.target.seedS3UploadArgs,
    );
    const aws = this.athenaAws();
    let uploadAttempted = false;
    let loadFailed = false;
    let loadError: unknown;
    try {
      uploadAttempted = true;
      await aws.uploadSeedCsv(stagingLocation, "seed.csv", body, uploadArgs);
      const serdeLiteral = (value: string): string => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
      const stagingDefinitions = columns.map((column) => `${this.quote(column.name)} STRING`).join(", ");
      await this.execute(
        `CREATE EXTERNAL TABLE ${this.renderRelation(stagingRelation)} (${stagingDefinitions}) ` +
          `ROW FORMAT SERDE 'org.apache.hadoop.hive.serde2.OpenCSVSerde' ` +
          `WITH SERDEPROPERTIES ('separatorChar' = ${serdeLiteral(delimiter)}, 'quoteChar' = ${serdeLiteral(quote)}, 'escapeChar' = ${serdeLiteral(escape)}) ` +
          `STORED AS TEXTFILE LOCATION ${stringLiteral(stagingLocation)} TBLPROPERTIES ('skip.header.line.count' = '1')`,
      );
      const timestampFormats = [
        "%Y-%m-%d %H:%i:%s",
        "%Y/%m/%d %H:%i:%s",
        "%d %M %Y %H:%i:%s",
        "%d/%m/%Y %H:%i:%s",
        "%d-%m-%Y %H:%i:%s",
        "%Y-%m-%d %H:%i:%s.%f",
        "%Y/%m/%d %H:%i:%s.%f",
        "%d %M %Y %H:%i:%s.%f",
        "%d/%m/%Y %H:%i:%s.%f",
        "%Y-%m-%dT%H:%i:%s.%fZ",
        "%Y-%m-%dT%H:%i:%sZ",
        "%Y-%m-%dT%H:%i:%s",
        "%Y-%m-%d %H:%i",
        "%Y-%m-%dT%H:%i",
        "%Y-%m-%d",
      ];
      const projection = columns
        .map((column) => {
          const source = `dbt_athena_seed_source.${this.quote(column.name)}`;
          const value = `NULLIF(${source}, '')`;
          const targetType = /^string$/i.test(column.type) ? "VARCHAR" : column.type;
          const cast = /^timestamp(?:\s*\(\s*\d+\s*\))?$/i.test(column.type)
            ? `COALESCE(${timestampFormats.map((format) => `TRY(date_parse(${value}, ${stringLiteral(format)}))`).join(", ")})`
            : `CAST(${value} AS ${targetType})`;
          return `${cast} AS ${this.quote(column.name)}`;
        })
        .join(", ");
      const select = `SELECT ${projection} FROM ${this.renderRelation(stagingRelation)} AS dbt_athena_seed_source`;
      const ctasQuery = await this.athenaCtasQuery(select, config);
      await this.execute(`CREATE TABLE ${this.renderRelation(relation)}${ctasOptions} AS\n${ctasQuery}`);
    } catch (error) {
      loadFailed = true;
      loadError = error;
    }
    const cleanup = await Promise.allSettled([
      this.dropRelation(stagingRelation, { native_drop: true }),
      ...(uploadAttempted ? [aws.deleteS3Prefix(stagingLocation)] : []),
    ]);
    const cleanupErrors = cleanup.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (loadFailed) throw loadError;
    if (cleanupErrors.length > 0) {
      const message = cleanupErrors.map((error) => (error instanceof Error ? error.message : String(error))).join("; ");
      throw new DbtError(`Athena seed loaded, but its temporary S3 data could not be fully removed: ${message}`, {
        code: "ATHENA_SEED_CLEANUP_FAILED",
        cause: cleanupErrors[0],
      });
    }
  }

  async loadSeed(options: { relation: RelationParts; filePath: string; config?: ModelConfig; empty?: boolean }): Promise<void> {
    const config = options.config ?? {};
    const exasolTimestampFormat = stringValue(this.profile?.target.timestamp_format ?? this.profile?.target.timestampFormat);
    const seed = parseSeedCsv(await readFile(options.filePath, "utf8"), config);
    const columnTypes = mapping(config.columnTypes ?? config.column_types);
    const nullValuesValue = config.null_values ?? config.nullValues ?? [""];
    const nullValues = new Set(
      typeof nullValuesValue === "string"
        ? [nullValuesValue]
        : Array.isArray(nullValuesValue)
          ? nullValuesValue.filter((value): value is string => typeof value === "string")
          : [],
    );
    const columns = seed.columns.map((name, index) => ({
      name,
      type:
        typeof columnTypes[name] === "string" && String(columnTypes[name]).trim().length > 0
          ? this.type === "bigquery"
            ? normalizeBigQuerySeedType(String(columnTypes[name]))
            : String(columnTypes[name])
          : inferSeedType(
              seed.rows.map((row) => row[index] ?? ""),
              this.type,
            ),
    }));
    const athenaSeedByS3 =
      this.type === "athena" &&
      !enabled(config.seed_by_insert ?? config.seedByInsert ?? this.profile?.target.seed_by_insert ?? this.profile?.target.seedByInsert);
    const multilineSeedRow = athenaSeedByS3 && options.empty !== true ? seed.rows.findIndex((row) => row.some((value) => /[\r\n]/.test(value))) : -1;
    if (multilineSeedRow >= 0) {
      const sourceRow = multilineSeedRow + (config.header === false ? 1 : 2);
      throw new DbtError(
        `Athena S3 seed uploads cannot read embedded line breaks in row ${sourceRow}; set seed_by_insert: true to load this seed with SQL statements`,
        { code: "INVALID_SEED_CSV" },
      );
    }
    const athenaSeedCtasOptions = athenaSeedByS3 ? await this.athenaCtasOptions(options.relation, config) : undefined;
    await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "default");
    await this.dropRelation(options.relation, config);
    const relation = this.renderRelation(options.relation);
    const definitions = columns.map((column) => `${this.quote(column.name)} ${column.type}`).join(", ");
    if (athenaSeedByS3) {
      await this.loadAthenaSeedFromS3({
        relation: options.relation,
        seed,
        columns,
        config,
        nullValues,
        empty: options.empty === true,
        ctasOptions: athenaSeedCtasOptions!,
      });
      return;
    }
    if (this.type === "athena") {
      const tableType = this.athenaTableType(config);
      const location = this.athenaTableLocation(options.relation, config);
      if (tableType === "iceberg") {
        await this.execute(`CREATE TABLE ${relation} (${definitions}) LOCATION ${stringLiteral(location)} TBLPROPERTIES ('table_type' = 'ICEBERG')`);
      } else {
        await this.execute(`CREATE EXTERNAL TABLE ${relation} (${definitions}) STORED AS PARQUET LOCATION ${stringLiteral(location)}`);
      }
    } else {
      const tableOptions = this.type === "bigquery" ? this.bigQueryResourceTagsConfig(config) : "";
      await this.execute(`CREATE TABLE ${relation} (${definitions})${tableOptions}`);
    }
    const names = columns.map((column) => this.quote(column.name)).join(", ");
    const insertPrefix = `INSERT INTO ${relation} (${names}) VALUES `;
    const maxAthenaStatementBytes = 240_000;
    const textEncoder = new TextEncoder();
    const insertPrefixBytes = textEncoder.encode(insertPrefix).byteLength;
    let batchValues: string[] = [];
    let statementLength = insertPrefixBytes;
    const flushSeedBatch = async (): Promise<void> => {
      if (batchValues.length === 0) return;
      await this.execute(`${insertPrefix}${batchValues.join(", ")}`);
      batchValues = [];
      statementLength = insertPrefixBytes;
    };
    for (let rowIndex = 0; !options.empty && rowIndex < seed.rows.length; rowIndex += 1) {
      if (batchValues.length >= 200) await flushSeedBatch();
      const row = seed.rows[rowIndex]!;
      const rowValue = `(${row
        .map((value, index) => {
          if (nullValues.has(value)) return "NULL";
          const type = columns[index]?.type ?? "";
          if (/^(?:true|false)$/i.test(value) && /bool/i.test(type)) return value.toLowerCase();
          if (isNumericType(type) && /^[-+]?(?:\d+\.?\d*|\d*\.\d+)(?:[eE][-+]?\d+)?$/.test(value)) return value;
          if (this.type === "exasol" && /^(?:date|timestamp(?:\s*\(\s*\d+\s*\))?|hashtype(?:\s*\([^)]*\))?)$/i.test(type)) {
            const timestamp =
              /^timestamp/i.test(type) && exasolTimestampFormat === undefined
                ? /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.(\d+))?$/.exec(value)
                : undefined;
            const fraction = timestamp?.[4] ?? "";
            const typedValue = timestamp ? `${timestamp[1]}T${timestamp[2]}:${timestamp[3] ?? "00"}.${fraction.padEnd(6, "0")}` : value;
            return `CAST(${stringLiteral(typedValue)} AS ${type})`;
          }
          if (this.type === "athena" && /^(?:tinyint|smallint|int|integer|bigint|float|real|double|decimal(?:\s*\([^)]*\))?|date|timestamp)$/i.test(type)) {
            return `CAST(${stringLiteral(value)} AS ${type})`;
          }
          return stringLiteral(value);
        })
        .join(", ")})`;
      const separatorLength = batchValues.length > 0 ? 2 : 0;
      const rowBytes = textEncoder.encode(rowValue).byteLength;
      if (this.type === "athena" && statementLength + separatorLength + rowBytes > maxAthenaStatementBytes) {
        if (batchValues.length === 0) {
          throw new DbtError(`Athena seed row ${rowIndex + 1} exceeds the ${maxAthenaStatementBytes}-byte insert statement limit`, {
            code: "SEED_ROW_TOO_LARGE",
          });
        }
        await flushSeedBatch();
      }
      if (this.type === "athena" && insertPrefixBytes + rowBytes > maxAthenaStatementBytes) {
        throw new DbtError(`Athena seed row ${rowIndex + 1} exceeds the ${maxAthenaStatementBytes}-byte insert statement limit`, {
          code: "SEED_ROW_TOO_LARGE",
        });
      }
      if (batchValues.length > 0) statementLength += 2;
      batchValues.push(rowValue);
      statementLength += rowBytes;
    }
    await flushSeedBatch();
  }

  private async createTable(relation: RelationParts, sql: string, contract?: DbtModelContract, modelConfig?: ModelConfig, sqlHeader?: string): Promise<void> {
    if (!contract) {
      await this.replaceTable(relation, sql, modelConfig, sqlHeader);
      return;
    }
    const queryColumns = await this.getColumnsInQuery(sql, sqlHeader);
    const expectedColumns = contract.columns.map((column) => column.name);
    if (
      queryColumns.length !== expectedColumns.length ||
      expectedColumns.some((name, index) => queryColumns[index]?.name.toLowerCase() !== name.toLowerCase())
    ) {
      throw new DbtError(`Model query columns do not match the enforced contract for ${relation.identifier}`, { code: "MODEL_CONTRACT_MISMATCH" });
    }
    const ingestionPartitionField = this.type === "bigquery" ? this.bigQueryIngestionPartitionField(modelConfig) : undefined;
    const ingestionPartitionColumn =
      ingestionPartitionField === undefined ? undefined : queryColumns.find((column) => column.name.toLowerCase() === ingestionPartitionField.toLowerCase());
    if (ingestionPartitionField !== undefined && !ingestionPartitionColumn) {
      throw new DbtError(`BigQuery ingestion partition field ${JSON.stringify(ingestionPartitionField)} is not returned by the model query`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const physicalContractColumns =
      ingestionPartitionField === undefined
        ? contract.columns
        : contract.columns.filter((column) => column.name.toLowerCase() !== ingestionPartitionField.toLowerCase());
    if (ingestionPartitionField !== undefined && physicalContractColumns.length === 0) {
      throw new DbtError("BigQuery ingestion-time partitioned tables require at least one stored model column", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    await this.dropRelation(relation, modelConfig);
    const tableContract =
      ingestionPartitionField === undefined
        ? contract
        : {
            ...contract,
            columns: physicalContractColumns,
          };
    const schema = renderContractTableSchema(this, tableContract);
    const snowflakeTableConfig = this.type === "snowflake" ? this.snowflakeIcebergConfig(modelConfig, relation) : undefined;
    const tableKind = snowflakeTableConfig === undefined ? "TABLE" : "ICEBERG TABLE";
    const tableConfig =
      snowflakeTableConfig ??
      (this.type === "bigquery"
        ? this.bigQueryTableConfig(modelConfig, relation)
        : this.type === "clickhouse"
          ? this.clickhouseTableConfig(modelConfig)
          : this.type === "databricks"
            ? await this.databricksTableConfig(modelConfig, relation)
            : this.type === "athena"
              ? ""
              : "");
    if (this.type === "athena") {
      const tableType = this.athenaTableType(modelConfig);
      const location = this.athenaTableLocation(relation, modelConfig);
      const partitionSpecs = this.athenaPartitionSpecs(modelConfig);
      const partitionColumns = this.athenaPartitionColumns(modelConfig);
      const partitionSet = new Set(partitionColumns.map((column) => column.toLowerCase()));
      if (tableType === "iceberg") {
        const partitioning =
          partitionSpecs.length > 0 ? ` PARTITIONED BY (${partitionSpecs.map((spec) => this.athenaIcebergPartitionExpression(spec)).join(", ")})` : "";
        await this.execute(
          `CREATE TABLE ${this.renderRelation(relation)} (${schema})${partitioning} LOCATION ${stringLiteral(location)} TBLPROPERTIES ('table_type' = 'ICEBERG')`,
        );
      } else {
        const dataColumns = contract.columns.filter((column) => !partitionSet.has(column.name.toLowerCase()));
        if (dataColumns.length === 0)
          throw new DbtError("Athena Hive contract tables require at least one non-partition column", { code: "INVALID_MODEL_CONFIG" });
        const partitionDefinitions = contract.columns
          .filter((column) => partitionSet.has(column.name.toLowerCase()))
          .map((column) => `${this.quote(column.name)} ${column.dataType.trim()}`);
        const dataDefinitions = dataColumns.map((column) => `${this.quote(column.name)} ${column.dataType.trim()}`);
        const partitioning = partitionDefinitions.length > 0 ? ` PARTITIONED BY (${partitionDefinitions.join(", ")})` : "";
        await this.execute(
          `CREATE EXTERNAL TABLE ${this.renderRelation(relation)} (${dataDefinitions.join(", ")})${partitioning} STORED AS PARQUET LOCATION ${stringLiteral(location)}`,
        );
      }
    } else {
      await this.execute(`CREATE ${tableKind} ${this.renderRelation(relation)} (${schema})${tableConfig}`);
    }
    if (ingestionPartitionField !== undefined) {
      const physicalColumns = physicalContractColumns.map((column) => ({ name: column.name, type: column.dataType }));
      await this.insertBigQueryIngestionRows(relation, sql, physicalColumns, ingestionPartitionColumn?.name ?? ingestionPartitionField, sqlHeader);
      return;
    }
    const querySettings = this.type === "clickhouse" ? this.clickhouseQuerySettings(modelConfig) : "";
    await this.execute(
      withSqlHeader(
        sqlHeader,
        `INSERT INTO ${this.renderRelation(relation)} (${expectedColumns.map((name) => this.quote(name)).join(", ")})\n${sql}${querySettings}`,
      ),
    );
    await this.applyExasolTableConfiguration(relation, modelConfig, contract);
  }

  private bigQueryIngestionPartitionField(modelConfig?: ModelConfig): string | undefined {
    if (this.type !== "bigquery") return undefined;
    const partitionValue = modelConfig?.partitionBy ?? modelConfig?.partition_by;
    const partition = mapping(partitionValue);
    if (partition.time_ingestion_partitioning !== true && partition.timeIngestionPartitioning !== true) return undefined;
    const field = stringValue(partition.field);
    if (!field) throw new DbtError("BigQuery ingestion-time partitioning requires partition_by.field", { code: "INVALID_INCREMENTAL_CONFIG" });
    const dataType = (stringValue(partition.data_type ?? partition.dataType) ?? "timestamp").toLowerCase();
    if (dataType !== "timestamp")
      throw new DbtError("BigQuery ingestion-time partitioning requires data_type timestamp", { code: "INVALID_INCREMENTAL_CONFIG" });
    return field;
  }

  private bigQueryPartitionExpression(partitionValue: unknown, qualifier?: string, useIngestionTimeColumn = false): string {
    const partition = mapping(partitionValue);
    const partitionField = typeof partitionValue === "string" ? partitionValue : stringValue(partition.field);
    if (!partitionField) throw new DbtError("BigQuery partition_by requires a field", { code: "INVALID_INCREMENTAL_CONFIG" });
    const ingestionTime = partition.time_ingestion_partitioning === true || partition.timeIngestionPartitioning === true;
    if (ingestionTime && (stringValue(partition.data_type ?? partition.dataType) ?? "timestamp").toLowerCase() !== "timestamp") {
      throw new DbtError("BigQuery ingestion-time partitioning requires data_type timestamp", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    const fieldName = ingestionTime && useIngestionTimeColumn ? "_PARTITIONTIME" : partitionField;
    const field = qualifier ? `${qualifier}.${this.quote(fieldName)}` : this.quote(fieldName);
    const dataType = (stringValue(partition.data_type ?? partition.dataType) ?? (ingestionTime ? "timestamp" : "date")).toLowerCase();
    if (dataType === "int64") {
      if (ingestionTime) throw new DbtError("BigQuery ingestion-time partitioning does not support int64 ranges", { code: "INVALID_INCREMENTAL_CONFIG" });
      const range = mapping(partition.range);
      const start = Number(range.start);
      const end = Number(range.end);
      const interval = Number(range.interval);
      if (![start, end, interval].every(Number.isSafeInteger) || start >= end || interval <= 0) {
        throw new DbtError("BigQuery int64 partition_by requires integer range start, end, and interval values", { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      return `RANGE_BUCKET(${field}, GENERATE_ARRAY(${start}, ${end}, ${interval}))`;
    }
    const functions: Record<string, string> = { date: "DATE_TRUNC", timestamp: "TIMESTAMP_TRUNC", datetime: "DATETIME_TRUNC" };
    const truncation = functions[dataType];
    if (!truncation) throw new DbtError(`BigQuery does not support partition data type ${JSON.stringify(dataType)}`, { code: "INVALID_INCREMENTAL_CONFIG" });
    const granularity = (stringValue(partition.granularity) ?? "day").toUpperCase();
    const validGranularities = dataType === "date" ? ["DAY", "MONTH", "YEAR"] : ["HOUR", "DAY", "MONTH", "YEAR"];
    if (!validGranularities.includes(granularity))
      throw new DbtError(`BigQuery does not support ${granularity.toLowerCase()} partition granularity for ${dataType}`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    return `${truncation}(${field}, ${granularity})`;
  }

  private bigQueryMaterializedViewConfig(modelConfig: ModelConfig): BigQueryMaterializedViewConfig {
    const config = mapping(modelConfig);
    const onConfigurationChangeValue = stringValue(config.on_configuration_change ?? config.onConfigurationChange) ?? "apply";
    const onConfigurationChange = onConfigurationChangeValue.trim().toLowerCase();
    if (onConfigurationChange !== "apply" && onConfigurationChange !== "continue" && onConfigurationChange !== "fail") {
      throw new DbtError("BigQuery materialized_view on_configuration_change must be apply, continue, or fail", { code: "INVALID_MODEL_CONFIG" });
    }

    const enableRefreshValue = config.enable_refresh ?? config.enableRefresh;
    if (enableRefreshValue !== undefined && typeof enableRefreshValue !== "boolean") {
      throw new DbtError("BigQuery materialized_view enable_refresh must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const enableRefresh = enableRefreshValue !== false;
    let refreshIntervalMinutes: number | undefined;
    if (enableRefresh) {
      const refreshIntervalValue = config.refresh_interval_minutes ?? config.refreshIntervalMinutes;
      const refreshInterval = refreshIntervalValue === undefined ? 30 : Number(refreshIntervalValue);
      if (!Number.isFinite(refreshInterval) || refreshInterval < 1 || refreshInterval > 10080) {
        throw new DbtError("BigQuery materialized_view refresh_interval_minutes must be between 1 and 10080", { code: "INVALID_MODEL_CONFIG" });
      }
      refreshIntervalMinutes = refreshInterval;
    }

    let maxStaleness: BigQueryMaterializedViewConfig["maxStaleness"];
    const maxStalenessValue = config.max_staleness ?? config.maxStaleness;
    if (enableRefresh && maxStalenessValue !== undefined && maxStalenessValue !== null) {
      if (typeof maxStalenessValue !== "string") {
        throw new DbtError("BigQuery materialized_view max_staleness must be an INTERVAL string", { code: "INVALID_MODEL_CONFIG" });
      }
      const signature = bigQueryIntervalSignature(maxStalenessValue);
      if (signature === undefined) {
        throw new DbtError("BigQuery materialized_view max_staleness must be an INTERVAL literal", { code: "INVALID_MODEL_CONFIG" });
      }
      maxStaleness = {
        sql: maxStalenessValue.trim(),
        signature,
      };
    }

    let partitionBy: BigQueryMaterializedViewConfig["partitionBy"];
    const partitionValue = config.partition_by ?? config.partitionBy;
    if (partitionValue !== undefined && partitionValue !== null) {
      const partition = mapping(partitionValue);
      const ingestionPartitioning = partition.time_ingestion_partitioning ?? partition.timeIngestionPartitioning;
      if (ingestionPartitioning === true || partition.copy_partitions === true || partition.copyPartitions === true) {
        throw new DbtError("BigQuery materialized_view partition_by does not support ingestion-time partitioning or copy_partitions", {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      const field = typeof partitionValue === "string" ? partitionValue.trim() : stringValue(partition.field)?.trim();
      if (!field) throw new DbtError("BigQuery materialized_view partition_by requires a field", { code: "INVALID_MODEL_CONFIG" });
      const dataType = (stringValue(partition.data_type ?? partition.dataType) ?? "date").toLowerCase();
      if (dataType === "int64") {
        const range = mapping(partition.range);
        const start = Number(range.start);
        const end = Number(range.end);
        const interval = Number(range.interval);
        if (![start, end, interval].every(Number.isSafeInteger) || start >= end || interval <= 0) {
          throw new DbtError("BigQuery materialized_view int64 partition_by requires integer range start, end, and interval values", {
            code: "INVALID_MODEL_CONFIG",
          });
        }
        partitionBy = {
          sql: this.bigQueryPartitionExpression(partitionValue),
          signature: JSON.stringify(["range", field.toLowerCase(), start, end, interval]),
        };
      } else {
        const granularity = (stringValue(partition.granularity) ?? "day").toUpperCase();
        partitionBy = {
          sql: this.bigQueryPartitionExpression(partitionValue),
          signature: JSON.stringify(["time", field.toLowerCase(), granularity]),
        };
      }
    }

    const clusterValue = config.cluster_by ?? config.clusterBy;
    if (clusterValue !== undefined && clusterValue !== null && typeof clusterValue !== "string" && !Array.isArray(clusterValue)) {
      throw new DbtError("BigQuery materialized_view cluster_by must be a field name or list of field names", { code: "INVALID_MODEL_CONFIG" });
    }
    if (Array.isArray(clusterValue) && clusterValue.some((field) => typeof field !== "string")) {
      throw new DbtError("BigQuery materialized_view cluster_by must contain only strings", { code: "INVALID_MODEL_CONFIG" });
    }
    const clusterBy = stringList(clusterValue).map((field) => field.trim());
    if (clusterBy.some((field) => field.length === 0) || clusterBy.length > 4) {
      throw new DbtError("BigQuery materialized_view cluster_by accepts up to four non-empty field names", { code: "INVALID_MODEL_CONFIG" });
    }

    if (config.description !== undefined && config.description !== null && typeof config.description !== "string") {
      throw new DbtError("BigQuery materialized_view description must be a string", { code: "INVALID_MODEL_CONFIG" });
    }
    const description = typeof config.description === "string" && config.description.length > 0 ? config.description : undefined;
    const hoursValue = config.hours_to_expiration ?? config.hoursToExpiration;
    let hoursToExpiration: number | undefined;
    if (hoursValue !== undefined && hoursValue !== null) {
      const hours = Number(hoursValue);
      if (!Number.isSafeInteger(hours) || hours < 0) {
        throw new DbtError("BigQuery materialized_view hours_to_expiration must be a non-negative integer", { code: "INVALID_MODEL_CONFIG" });
      }
      hoursToExpiration = hours;
    }
    const kmsKeyNameValue = config.kms_key_name ?? config.kmsKeyName;
    if (kmsKeyNameValue !== undefined && kmsKeyNameValue !== null && typeof kmsKeyNameValue !== "string") {
      throw new DbtError("BigQuery materialized_view kms_key_name must be a string", { code: "INVALID_MODEL_CONFIG" });
    }

    return {
      onConfigurationChange,
      enableRefresh,
      ...(refreshIntervalMinutes === undefined ? {} : { refreshIntervalMinutes }),
      ...(maxStaleness === undefined ? {} : { maxStaleness }),
      ...(partitionBy === undefined ? {} : { partitionBy }),
      clusterBy,
      ...(description === undefined ? {} : { description }),
      labels: stringMap(config.labels, "materialized_view labels"),
      resourceTags: stringMap(config.resource_tags ?? config.resourceTags, "materialized_view resource_tags"),
      ...(hoursToExpiration === undefined ? {} : { hoursToExpiration }),
      ...(typeof kmsKeyNameValue === "string" && kmsKeyNameValue.length > 0 ? { kmsKeyName: kmsKeyNameValue } : {}),
    };
  }

  private bigQueryMaterializedViewOptions(config: BigQueryMaterializedViewConfig, includeUnset = false): string[] {
    const options = [`enable_refresh=${String(config.enableRefresh).toUpperCase()}`];
    if (config.refreshIntervalMinutes !== undefined) options.push(`refresh_interval_minutes=${config.refreshIntervalMinutes}`);
    else if (includeUnset) options.push("refresh_interval_minutes=NULL");
    if (config.maxStaleness) options.push(`max_staleness=${config.maxStaleness.sql}`);
    else if (includeUnset) options.push("max_staleness=NULL");
    if (config.description !== undefined) options.push(`description=${stringLiteral(config.description)}`);
    else if (includeUnset) options.push("description=NULL");
    if (Object.keys(config.labels).length > 0) {
      options.push(
        `labels=[${Object.entries(config.labels)
          .map(([key, value]) => `(${stringLiteral(key)}, ${stringLiteral(value)})`)
          .join(", ")}]`,
      );
    } else if (includeUnset) options.push("labels=NULL");
    if (Object.keys(config.resourceTags).length > 0) {
      options.push(
        `tags=[${Object.entries(config.resourceTags)
          .map(([key, value]) => `(${stringLiteral(key)}, ${stringLiteral(value)})`)
          .join(", ")}]`,
      );
    } else if (includeUnset) options.push("tags=NULL");
    if (config.hoursToExpiration !== undefined) {
      options.push(`expiration_timestamp=TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL ${config.hoursToExpiration} HOUR)`);
    } else if (includeUnset) options.push("expiration_timestamp=NULL");
    if (config.kmsKeyName !== undefined) options.push(`kms_key_name=${stringLiteral(config.kmsKeyName)}`);
    else if (includeUnset) options.push("kms_key_name=NULL");
    return options;
  }

  private bigQueryMaterializedViewDdl(relation: RelationParts, sql: string, config: BigQueryMaterializedViewConfig): string {
    const partition = config.partitionBy ? ` PARTITION BY ${config.partitionBy.sql}` : "";
    const clustering = config.clusterBy.length > 0 ? ` CLUSTER BY ${config.clusterBy.map((field) => this.quote(field)).join(", ")}` : "";
    const options = this.bigQueryMaterializedViewOptions(config);
    return `CREATE MATERIALIZED VIEW ${this.renderRelation(relation)}${partition}${clustering} OPTIONS (${options.join(", ")}) AS\n${sql}`;
  }

  private async bigQueryMaterializedViewState(relation: RelationParts): Promise<Record<string, unknown>> {
    const project = relation.database ?? this.defaultDatabase();
    const dataset = relation.schema ?? this.defaultSchema();
    if (!project || !dataset) {
      throw new DbtError("BigQuery materialized_view requires a project and dataset", { code: "INVALID_MODEL_CONFIG" });
    }
    const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(dataset)}/tables/${encodeURIComponent(relation.identifier)}`;
    return this.bigQueryApiRequest(url);
  }

  private bigQueryMaterializedViewChanges(
    table: Record<string, unknown>,
    config: BigQueryMaterializedViewConfig,
  ): { changes: string[]; requiresReplacement: boolean; enableRefresh: boolean } {
    const materializedView = mapping(table.materializedView);
    const currentEnableRefresh = materializedView.enableRefresh !== false;
    const currentInterval = Number(materializedView.refreshIntervalMs ?? 1800000) / 60000;
    const changes: string[] = [];
    let requiresReplacement = false;
    if (config.enableRefresh !== currentEnableRefresh) changes.push("enable_refresh");
    if (config.enableRefresh && config.refreshIntervalMinutes !== currentInterval) changes.push("refresh_interval_minutes");
    if (config.enableRefresh && config.maxStaleness?.signature !== bigQueryIntervalSignature(stringValue(table.maxStaleness))) {
      changes.push("max_staleness");
    }
    if (stringValue(table.description) !== config.description) changes.push("description");
    if (JSON.stringify(sortedStringMap(table.labels)) !== JSON.stringify(sortedStringMap(config.labels))) changes.push("labels");
    if (JSON.stringify(sortedStringMap(table.resourceTags)) !== JSON.stringify(sortedStringMap(config.resourceTags))) changes.push("resource_tags");
    const encryption = mapping(table.encryptionConfiguration);
    if (stringValue(encryption.kmsKeyName) !== config.kmsKeyName) changes.push("kms_key_name");

    const timePartitioning = mapping(table.timePartitioning);
    const rangePartitioning = mapping(table.rangePartitioning);
    let currentPartitionSignature: string | undefined;
    if (Object.keys(rangePartitioning).length > 0) {
      const range = mapping(rangePartitioning.range);
      currentPartitionSignature = JSON.stringify([
        "range",
        (stringValue(rangePartitioning.field) ?? "").toLowerCase(),
        Number(range.start),
        Number(range.end),
        Number(range.interval),
      ]);
    } else if (Object.keys(timePartitioning).length > 0) {
      currentPartitionSignature = JSON.stringify([
        "time",
        (stringValue(timePartitioning.field) ?? "").toLowerCase(),
        (stringValue(timePartitioning.type) ?? "DAY").toUpperCase(),
      ]);
    }
    if (config.partitionBy?.signature !== currentPartitionSignature) {
      changes.push("partition_by");
      requiresReplacement = true;
    }

    const currentClusters = stringList(mapping(table.clustering).fields)
      .map((field) => field.toLowerCase())
      .sort();
    const desiredClusters = config.clusterBy.map((field) => field.toLowerCase()).sort();
    if (JSON.stringify(currentClusters) !== JSON.stringify(desiredClusters)) {
      changes.push("cluster_by");
      requiresReplacement = true;
    }

    const expirationTime = Number(table.expirationTime);
    if (config.hoursToExpiration === undefined) {
      if (Number.isFinite(expirationTime)) changes.push("hours_to_expiration");
    } else {
      const expirationHorizon = Date.now() + config.hoursToExpiration * 60 * 60 * 1000;
      if (!Number.isFinite(expirationTime) || expirationTime <= Date.now() || expirationTime > expirationHorizon + 60 * 60 * 1000) {
        changes.push("hours_to_expiration");
      }
    }

    return { changes, requiresReplacement, enableRefresh: currentEnableRefresh };
  }

  private async refreshBigQueryMaterializedView(relation: RelationParts): Promise<void> {
    const project = relation.database ?? this.defaultDatabase();
    const dataset = relation.schema ?? this.defaultSchema();
    if (!project || !dataset) {
      throw new DbtError("BigQuery materialized_view refresh requires a project and dataset", { code: "INVALID_MODEL_CONFIG" });
    }
    await this.execute(`CALL BQ.REFRESH_MATERIALIZED_VIEW(${stringLiteral(`${project}.${dataset}.${relation.identifier}`)})`);
  }

  private async createBigQueryMaterializedView(relation: RelationParts, sql: string, modelConfig: ModelConfig, fullRefresh: boolean): Promise<void> {
    const config = this.bigQueryMaterializedViewConfig(modelConfig);
    const existing = await this.getRelationMetadata(relation);
    if (existing && existing.type !== "materialized_view") {
      await this.dropRelation(relation, modelConfig);
    } else if (existing && fullRefresh) {
      await this.dropRelation(relation, modelConfig);
    } else if (existing) {
      const table = await this.bigQueryMaterializedViewState(relation);
      const { changes, requiresReplacement, enableRefresh } = this.bigQueryMaterializedViewChanges(table, config);
      if (changes.length > 0 && config.onConfigurationChange === "fail") {
        throw new DbtError(`Configuration changes detected for ${this.renderRelation(relation)}: ${changes.join(", ")}`, {
          code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED",
        });
      }
      if (changes.length > 0 && config.onConfigurationChange === "continue") {
        emitDbtWarning(
          "MaterializedViewConfigurationChange",
          `Configuration changes were identified and on_configuration_change was set to continue for ${this.renderRelation(relation)}.`,
        );
        if (!enableRefresh) await this.refreshBigQueryMaterializedView(relation);
        return;
      }
      if (changes.length > 0 && requiresReplacement) {
        await this.dropRelation(relation, modelConfig);
      } else if (changes.length > 0) {
        await this.execute(
          `ALTER MATERIALIZED VIEW ${this.renderRelation(relation)} SET OPTIONS (${this.bigQueryMaterializedViewOptions(config, true).join(", ")})`,
        );
        if (!config.enableRefresh) await this.refreshBigQueryMaterializedView(relation);
        return;
      } else {
        if (!enableRefresh) await this.refreshBigQueryMaterializedView(relation);
        return;
      }
    }

    await this.execute(this.bigQueryMaterializedViewDdl(relation, sql, config));
    if (!config.enableRefresh) await this.refreshBigQueryMaterializedView(relation);
  }

  private bigQueryResourceTagsOption(config?: ModelConfig): string | undefined {
    const resourceTags = stringMap(config?.resource_tags ?? config?.resourceTags, "resource_tags");
    const entries = Object.entries(resourceTags);
    return entries.length > 0 ? `tags=[${entries.map(([key, value]) => `(${stringLiteral(key)}, ${stringLiteral(value)})`).join(", ")}]` : undefined;
  }

  private bigQueryResourceTagsConfig(config?: ModelConfig): string {
    const option = this.bigQueryResourceTagsOption(config);
    return option === undefined ? "" : ` OPTIONS(${option})`;
  }

  private bigQueryTableConfig(modelConfig?: ModelConfig, relation?: RelationParts): string {
    const config = modelConfig ?? {};
    const tableFormat = (stringValue(config.table_format ?? config.tableFormat) ?? "").toLowerCase();
    if (tableFormat !== "" && tableFormat !== "default" && tableFormat !== "iceberg") {
      throw new DbtError(`BigQuery table_format ${JSON.stringify(tableFormat)} is not supported`, { code: "INVALID_MODEL_CONFIG" });
    }
    const lakehouseCatalog = stringValue(config.lakehouse_catalog ?? config.lakehouseCatalog);
    if (lakehouseCatalog && tableFormat !== "iceberg") {
      throw new DbtError("BigQuery lakehouse_catalog requires table_format iceberg", { code: "INVALID_MODEL_CONFIG" });
    }
    const partitionValue = config.partitionBy ?? config.partition_by;
    const partition = partitionValue === undefined ? "" : ` PARTITION BY ${this.bigQueryPartitionExpression(partitionValue, undefined, true)}`;
    const clusterValue = config.clusterBy ?? config.cluster_by;
    if (clusterValue !== undefined && typeof clusterValue !== "string" && !Array.isArray(clusterValue)) {
      throw new DbtError("BigQuery cluster_by must be a field name or list of field names", { code: "INVALID_MODEL_CONFIG" });
    }
    const clusters = stringList(clusterValue);
    if (clusters.some((field) => field.trim().length === 0) || clusters.length > 4) {
      throw new DbtError("BigQuery cluster_by accepts up to four non-empty field names", { code: "INVALID_MODEL_CONFIG" });
    }
    const clustering = clusters.length > 0 ? ` CLUSTER BY ${clusters.map((field) => this.quote(field)).join(", ")}` : "";
    const options: string[] = [];
    let connectionClause = "";
    if (tableFormat === "iceberg" && !lakehouseCatalog) {
      const fileFormat = (stringValue(config.file_format ?? config.fileFormat) ?? "parquet").toLowerCase();
      if (fileFormat !== "parquet") throw new DbtError("BigQuery Iceberg tables require file_format parquet", { code: "INVALID_MODEL_CONFIG" });
      const explicitStorageUri = stringValue(config.storage_uri ?? config.storageUri);
      const externalVolume = stringValue(config.external_volume ?? config.externalVolume);
      if (!explicitStorageUri && !externalVolume) {
        throw new DbtError("BigQuery Iceberg tables require external_volume or storage_uri", { code: "INVALID_MODEL_CONFIG" });
      }
      let storageUri = explicitStorageUri;
      if (!storageUri) {
        if (!relation) throw new DbtError("BigQuery Iceberg table location requires a model relation", { code: "INVALID_MODEL_CONFIG" });
        const root = stringValue(config.base_location_root ?? config.baseLocationRoot) ?? "_dbt";
        const subpath = stringValue(config.base_location_subpath ?? config.baseLocationSubpath);
        const trimSlashes = (value: string): string => value.replace(/^\/+|\/+$/g, "");
        const locationParts = [root, relation.schema ?? this.defaultSchema() ?? "main", relation.identifier, ...(subpath ? [subpath] : [])]
          .map(trimSlashes)
          .filter((value) => value.length > 0);
        storageUri = externalVolume!.replace(/\/+$/, "") + "/" + locationParts.join("/");
      }
      if (!storageUri.startsWith("gs://"))
        throw new DbtError("BigQuery Iceberg storage_uri must be a fully qualified gs:// URI", { code: "INVALID_MODEL_CONFIG" });
      options.push("file_format='PARQUET'");
      options.push("table_format='ICEBERG'");
      options.push(`storage_uri=${stringLiteral(storageUri)}`);
      const connectionId = stringValue(config.connection_id ?? config.connectionId);
      connectionClause = ` WITH CONNECTION ${connectionId && connectionId.toUpperCase() !== "DEFAULT" ? this.quote(connectionId) : "DEFAULT"}`;
    } else if (tableFormat === "iceberg" && lakehouseCatalog) {
      const invalidExternalSetting = ["storage_uri", "storageUri"].find((key) => config[key] !== undefined);
      if (invalidExternalSetting)
        throw new DbtError(`BigQuery Lakehouse Runtime Catalogs do not use ${invalidExternalSetting}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const requirePartitionFilter = config.require_partition_filter ?? config.requirePartitionFilter;
    if (requirePartitionFilter !== undefined) {
      if (typeof requirePartitionFilter !== "boolean" || partitionValue === undefined) {
        throw new DbtError("BigQuery require_partition_filter requires a partitioned table and a boolean value", { code: "INVALID_MODEL_CONFIG" });
      }
      options.push(`require_partition_filter=${String(requirePartitionFilter).toUpperCase()}`);
    }
    const partitionExpiration = config.partition_expiration_days ?? config.partitionExpirationDays;
    if (partitionExpiration !== undefined) {
      const days = Number(partitionExpiration);
      const dataType = (stringValue(mapping(partitionValue).data_type ?? mapping(partitionValue).dataType) ?? "date").toLowerCase();
      if (partitionValue === undefined || dataType === "int64" || !Number.isFinite(days) || days < 0) {
        throw new DbtError("BigQuery partition_expiration_days requires a time-partitioned table and a non-negative number", { code: "INVALID_MODEL_CONFIG" });
      }
      options.push(`partition_expiration_days=${days}`);
    }
    const hoursToExpiration = config.hours_to_expiration ?? config.hoursToExpiration;
    if (hoursToExpiration !== undefined) {
      const hours = Number(hoursToExpiration);
      if (!Number.isSafeInteger(hours) || hours < 0)
        throw new DbtError("BigQuery hours_to_expiration must be a non-negative integer", { code: "INVALID_MODEL_CONFIG" });
      options.push(`expiration_timestamp=TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL ${hours} HOUR)`);
    }
    const description = stringValue(config.description);
    if (description) options.push(`description=${stringLiteral(description)}`);
    const kmsKeyName = stringValue(config.kms_key_name ?? config.kmsKeyName);
    if (kmsKeyName) options.push(`kms_key_name=${stringLiteral(kmsKeyName)}`);
    const labels = config.labels;
    if (labels !== undefined) {
      const value = labels;
      const entries = Object.entries(mapping(value));
      if (entries.some(([_key, entry]) => typeof entry !== "string")) {
        throw new DbtError("BigQuery labels values must be strings", { code: "INVALID_MODEL_CONFIG" });
      }
      if (entries.length > 0)
        options.push(`labels=[${entries.map(([key, entry]) => `(${stringLiteral(key)}, ${stringLiteral(entry as string)})`).join(", ")}]`);
    }
    const resourceTagsOption = this.bigQueryResourceTagsOption(config);
    if (resourceTagsOption) options.push(resourceTagsOption);
    const optionsClause = options.length > 0 || (tableFormat === "iceberg" && !!lakehouseCatalog) ? ` OPTIONS(${options.join(", ")})` : "";
    return `${partition}${clustering}${connectionClause}${optionsClause}`;
  }

  private snowflakeInteractiveTableConfig(modelConfig: ModelConfig, relation: RelationParts): SnowflakeInteractiveTableConfig {
    const configuredFormat = (stringValue(modelConfig.table_format ?? modelConfig.tableFormat) ?? "").trim().toLowerCase();
    if (configuredFormat === "iceberg") {
      throw new DbtError(`Snowflake interactive_table does not support table_format iceberg: ${relation.identifier}`, { code: "INVALID_MODEL_CONFIG" });
    }
    if (configuredFormat !== "" && configuredFormat !== "default") {
      throw new DbtError(`Snowflake interactive_table does not support table_format ${JSON.stringify(configuredFormat)}`, { code: "INVALID_MODEL_CONFIG" });
    }

    const transient = modelConfig.transient;
    if (transient !== undefined && transient !== null && typeof transient !== "boolean") {
      throw new DbtError("Snowflake interactive_table transient must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    if (transient === true) {
      throw new DbtError(`Snowflake interactive_table does not support transient: true: ${relation.identifier}`, { code: "INVALID_MODEL_CONFIG" });
    }

    const clusterValue = modelConfig.cluster_by ?? modelConfig.clusterBy;
    if (clusterValue !== undefined && clusterValue !== null && typeof clusterValue !== "string" && !Array.isArray(clusterValue)) {
      throw new DbtError("Snowflake interactive_table cluster_by must be a string or list of strings", { code: "INVALID_MODEL_CONFIG" });
    }
    if (Array.isArray(clusterValue) && clusterValue.some((entry) => typeof entry !== "string")) {
      throw new DbtError("Snowflake interactive_table cluster_by must contain only strings", { code: "INVALID_MODEL_CONFIG" });
    }
    const clusterBy = clusterValue === undefined || clusterValue === null ? [] : stringList(clusterValue).map((value) => value.trim());
    if (clusterBy.length === 0 || clusterBy.some((value) => value.length === 0)) {
      throw new DbtError(`Snowflake interactive_table requires non-empty cluster_by entries: ${relation.identifier}`, { code: "INVALID_MODEL_CONFIG" });
    }

    const targetLagValue = modelConfig.target_lag ?? modelConfig.targetLag;
    if (targetLagValue !== undefined && targetLagValue !== null && typeof targetLagValue !== "string") {
      throw new DbtError("Snowflake interactive_table target_lag must be a string", { code: "INVALID_MODEL_CONFIG" });
    }
    const targetLag = snowflakeInteractiveTargetLag(targetLagValue as string | undefined);
    const modelWarehouse = optionalSnowflakeConfigValue(modelConfig.snowflake_warehouse ?? modelConfig.snowflakeWarehouse);
    const refreshWarehouse = optionalSnowflakeConfigValue(modelConfig.refresh_warehouse ?? modelConfig.refreshWarehouse);
    const warehouseValue = refreshWarehouse ?? modelWarehouse;
    if (targetLag !== undefined && !warehouseValue?.trim()) {
      throw new DbtError(`Snowflake interactive_table target_lag requires refresh_warehouse or snowflake_warehouse: ${relation.identifier}`, {
        code: "INVALID_MODEL_CONFIG",
      });
    }
    const warehouse =
      targetLag === undefined || warehouseValue === undefined ? undefined : snowflakeWarehouseIdentifier(warehouseValue, "interactive table refresh warehouse");

    const initializationWarehouseValue = optionalSnowflakeConfigValue(
      modelConfig.snowflake_initialization_warehouse ?? modelConfig.snowflakeInitializationWarehouse,
    );
    const hasInitializationWarehouse = initializationWarehouseValue !== undefined;
    if (targetLag === undefined && hasInitializationWarehouse) {
      emitDbtWarning(
        "InteractiveTableInitializationWarehouse",
        "snowflake_initialization_warehouse is ignored on an interactive table without target_lag; it only applies when the table self-refreshes.",
      );
    }
    const initializationWarehouse =
      targetLag === undefined || !hasInitializationWarehouse
        ? undefined
        : snowflakeWarehouseIdentifier(initializationWarehouseValue!, "snowflake_initialization_warehouse");

    const onConfigurationChangeValue = stringValue(modelConfig.on_configuration_change ?? modelConfig.onConfigurationChange) ?? "apply";
    const onConfigurationChange = onConfigurationChangeValue.trim().toLowerCase();
    if (onConfigurationChange !== "apply" && onConfigurationChange !== "continue" && onConfigurationChange !== "fail") {
      throw new DbtError("Snowflake interactive_table on_configuration_change must be apply, continue, or fail", { code: "INVALID_MODEL_CONFIG" });
    }

    return {
      clusterBy,
      onConfigurationChange,
      ...(targetLag !== undefined ? { targetLag } : {}),
      ...(warehouse !== undefined ? { warehouse } : {}),
      ...(initializationWarehouse !== undefined ? { initializationWarehouse } : {}),
    };
  }

  private snowflakeDynamicTableConfig(modelConfig: ModelConfig, relation: RelationParts, defaultTransient: boolean): SnowflakeDynamicTableConfig {
    const configuredFormat = (stringValue(modelConfig.table_format ?? modelConfig.tableFormat) ?? "").trim().toLowerCase();
    if (configuredFormat !== "" && configuredFormat !== "default" && configuredFormat !== "iceberg") {
      throw new DbtError(`Snowflake dynamic_table does not support table_format ${JSON.stringify(configuredFormat)}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const iceberg = configuredFormat === "iceberg";
    if (iceberg) {
      const catalogType = (stringValue(modelConfig.catalog_type ?? modelConfig.catalogType) ?? "horizon").toLowerCase();
      if (catalogType !== "horizon") {
        throw new DbtError("Snowflake dynamic Iceberg tables require the Horizon catalog", { code: "UNSUPPORTED_CATALOG_TYPE" });
      }
    }

    const targetLagValue = modelConfig.target_lag ?? modelConfig.targetLag;
    if (targetLagValue !== undefined && targetLagValue !== null && typeof targetLagValue !== "string") {
      throw new DbtError("Snowflake dynamic table target_lag must be a string", { code: "INVALID_MODEL_CONFIG" });
    }
    const targetLag = targetLagValue === undefined || targetLagValue === null ? undefined : snowflakeTargetLag(targetLagValue);
    const schedulerValue = stringValue(modelConfig.scheduler);
    const scheduler = schedulerValue === undefined ? (targetLag === undefined ? "DISABLE" : "ENABLE") : schedulerValue.trim().toUpperCase();
    if (scheduler !== "ENABLE" && scheduler !== "DISABLE") {
      throw new DbtError("Snowflake dynamic table scheduler must be ENABLE or DISABLE", { code: "INVALID_MODEL_CONFIG" });
    }
    if (scheduler === "ENABLE" && targetLag === undefined) {
      throw new DbtError("Snowflake dynamic tables with scheduler ENABLE require target_lag", { code: "INVALID_MODEL_CONFIG" });
    }
    if (scheduler === "DISABLE" && targetLag !== undefined) {
      throw new DbtError("Snowflake dynamic tables with scheduler DISABLE cannot set target_lag", { code: "INVALID_MODEL_CONFIG" });
    }

    const refreshWarehouse = stringValue(modelConfig.refresh_warehouse ?? modelConfig.refreshWarehouse);
    const modelWarehouse = stringValue(modelConfig.snowflake_warehouse ?? modelConfig.snowflakeWarehouse);
    const profileWarehouse = this.profile ? stringValue(this.profile.target.warehouse) : undefined;
    const warehouse = modelWarehouse ?? profileWarehouse ?? refreshWarehouse;
    const warehouseParameter = refreshWarehouse ?? warehouse;
    if (!warehouse || !warehouseParameter?.trim()) {
      throw new DbtError("Snowflake dynamic tables require a warehouse from snowflake_warehouse, refresh_warehouse, or the profile", {
        code: "INVALID_MODEL_CONFIG",
      });
    }
    const warehouseIdentifier = snowflakeWarehouseIdentifier(warehouseParameter, "dynamic table warehouse");
    const initializationWarehouseValue = stringValue(modelConfig.snowflake_initialization_warehouse ?? modelConfig.snowflakeInitializationWarehouse);
    const initializationWarehouse =
      initializationWarehouseValue === undefined ? undefined : snowflakeWarehouseIdentifier(initializationWarehouseValue, "snowflake_initialization_warehouse");

    const refreshModeValue = stringValue(modelConfig.refresh_mode ?? modelConfig.refreshMode) ?? "AUTO";
    const refreshMode = refreshModeValue.trim().toUpperCase();
    if (refreshMode !== "AUTO" && refreshMode !== "FULL" && refreshMode !== "INCREMENTAL") {
      throw new DbtError("Snowflake dynamic table refresh_mode must be AUTO, FULL, or INCREMENTAL", { code: "INVALID_MODEL_CONFIG" });
    }
    const initializeValue = stringValue(modelConfig.initialize) ?? "ON_CREATE";
    const initialize = initializeValue.trim().toUpperCase();
    if (initialize !== "ON_CREATE" && initialize !== "ON_SCHEDULE") {
      throw new DbtError("Snowflake dynamic table initialize must be ON_CREATE or ON_SCHEDULE", { code: "INVALID_MODEL_CONFIG" });
    }

    const clusterValue = modelConfig.cluster_by ?? modelConfig.clusterBy;
    if (clusterValue !== undefined && clusterValue !== null && typeof clusterValue !== "string" && !Array.isArray(clusterValue)) {
      throw new DbtError("Snowflake dynamic table cluster_by must be a string or list of strings", { code: "INVALID_MODEL_CONFIG" });
    }
    if (Array.isArray(clusterValue) && clusterValue.some((entry) => typeof entry !== "string")) {
      throw new DbtError("Snowflake dynamic table cluster_by must contain only strings", { code: "INVALID_MODEL_CONFIG" });
    }
    const clusterBy = clusterValue === undefined || clusterValue === null ? [] : stringList(clusterValue).map((value) => value.trim());
    if (clusterBy.some((value) => value.length === 0)) {
      throw new DbtError("Snowflake dynamic table cluster_by values must be non-empty", { code: "INVALID_MODEL_CONFIG" });
    }
    const immutableValue = stringValue(modelConfig.immutable_where ?? modelConfig.immutableWhere);
    const immutableWhere = immutableValue?.trim();
    if (immutableValue !== undefined && !immutableWhere) {
      throw new DbtError("Snowflake dynamic table immutable_where must be a non-empty expression", { code: "INVALID_MODEL_CONFIG" });
    }

    const transientValue = modelConfig.transient;
    if (transientValue !== undefined && transientValue !== null && typeof transientValue !== "boolean") {
      throw new DbtError("Snowflake dynamic table transient must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const transientExplicit = transientValue !== undefined && transientValue !== null;
    if (iceberg && transientExplicit && transientValue === true) {
      throw new DbtError("Snowflake dynamic Iceberg tables cannot be transient", { code: "INVALID_MODEL_CONFIG" });
    }
    const transient = iceberg ? false : transientExplicit ? transientValue === true : defaultTransient;

    const copyGrantsValue = modelConfig.copy_grants ?? modelConfig.copyGrants;
    if (copyGrantsValue !== undefined && typeof copyGrantsValue !== "boolean") {
      throw new DbtError("Snowflake dynamic table copy_grants must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const onConfigurationChangeValue = stringValue(modelConfig.on_configuration_change ?? modelConfig.onConfigurationChange) ?? "apply";
    const onConfigurationChange = onConfigurationChangeValue.trim().toLowerCase();
    if (onConfigurationChange !== "apply" && onConfigurationChange !== "continue" && onConfigurationChange !== "fail") {
      throw new DbtError("Snowflake dynamic table on_configuration_change must be apply, continue, or fail", { code: "INVALID_MODEL_CONFIG" });
    }

    let externalVolume: string | undefined;
    let baseLocation: string | undefined;
    let icebergVersion: number | undefined;
    if (iceberg) {
      externalVolume = stringValue(modelConfig.external_volume ?? modelConfig.externalVolume) ?? "SNOWFLAKE_MANAGED";
      icebergVersion =
        modelConfig.iceberg_version === undefined && modelConfig.icebergVersion === undefined
          ? 2
          : Number(modelConfig.iceberg_version ?? modelConfig.icebergVersion);
      if (!Number.isSafeInteger(icebergVersion) || (icebergVersion !== 2 && icebergVersion !== 3)) {
        throw new DbtError("Snowflake dynamic Iceberg iceberg_version must be 2 or 3", { code: "INVALID_MODEL_CONFIG" });
      }
      if (externalVolume.toUpperCase() !== "SNOWFLAKE_MANAGED") {
        const root = stringValue(modelConfig.base_location_root ?? modelConfig.baseLocationRoot) ?? "_dbt";
        const subpath = stringValue(modelConfig.base_location_subpath ?? modelConfig.baseLocationSubpath);
        const trimSlashes = (value: string): string => value.replace(/^\/+|\/+$/g, "");
        baseLocation = [root, relation.schema ?? this.defaultSchema() ?? "main", relation.identifier, ...(subpath ? [subpath] : [])]
          .map(trimSlashes)
          .filter((value) => value.length > 0)
          .join("/");
      }
    }

    const config: SnowflakeDynamicTableConfig = {
      iceberg,
      warehouse: warehouse.trim(),
      warehouseParameter: warehouseIdentifier,
      scheduler,
      refreshMode,
      initialize,
      transient,
      transientExplicit,
      copyGrants: copyGrantsValue === true,
      onConfigurationChange,
      ...(targetLag !== undefined ? { targetLag } : {}),
      ...(initializationWarehouse !== undefined ? { initializationWarehouse } : {}),
      ...(clusterBy.length > 0 ? { clusterBy } : {}),
      ...(immutableWhere !== undefined ? { immutableWhere } : {}),
      ...(externalVolume !== undefined ? { externalVolume } : {}),
      ...(baseLocation !== undefined ? { baseLocation } : {}),
      ...(icebergVersion !== undefined ? { icebergVersion } : {}),
    };
    return config;
  }

  private async snowflakeDynamicTableState(relation: RelationParts): Promise<SnowflakeDynamicTableState> {
    const database = relation.database ?? this.defaultDatabase();
    const schema = relation.schema ?? this.defaultSchema();
    if (!database || !schema) {
      throw new DbtError("Snowflake dynamic table state requires a database and schema", { code: "INVALID_MODEL_CONFIG" });
    }
    const result = await this.execute(
      `SHOW DYNAMIC TABLES IN SCHEMA ${this.quoteRelationPart(database, "database")}.${this.quoteRelationPart(schema, "schema")}`,
      { fetch: true },
    );
    const indexes = new Map(result.columns.map((column, index) => [column.toLowerCase(), index]));
    const field = (row: unknown[], ...names: string[]): unknown => {
      for (const name of names) {
        const index = indexes.get(name.toLowerCase());
        if (index !== undefined) return row[index];
      }
      return undefined;
    };
    const exactNameRow = result.rows.find((row) => String(field(row, "name") ?? "") === relation.identifier);
    const tableRow =
      exactNameRow ??
      (!this.relationPartIsQuoted("identifier")
        ? result.rows.find((row) => String(field(row, "name") ?? "").toLowerCase() === relation.identifier.toLowerCase())
        : undefined);
    if (!tableRow) {
      throw new DbtError(`Snowflake did not return dynamic table metadata for ${this.renderRelation(relation)}`, { code: "DYNAMIC_TABLE_METADATA_NOT_FOUND" });
    }
    const text = (...names: string[]): string | undefined => {
      const value = field(tableRow, ...names);
      if (value === undefined || value === null) return undefined;
      const converted = String(value).trim();
      return converted.length === 0 || converted.toLowerCase() === "none" ? undefined : converted;
    };
    const transientText = text("transient", "is_transient");
    const transient =
      transientText === undefined ? (text("kind")?.toLowerCase().includes("transient") ?? undefined) : /^(?:true|1|yes|y)$/i.test(transientText);
    const icebergVersionText = text("iceberg_version");
    const icebergVersion = icebergVersionText === undefined ? undefined : Number(icebergVersionText);
    const targetLag = text("target_lag");
    const warehouse = text("warehouse");
    const initializationWarehouse = text("initialization_warehouse");
    const scheduler = text("scheduler");
    const refreshMode = text("refresh_mode");
    const clusterBy = text("cluster_by");
    const immutableWhere = text("immutable_where");
    const externalVolume = text("external_volume");
    const baseLocation = text("base_location");
    return {
      ...(targetLag !== undefined ? { targetLag } : {}),
      ...(warehouse !== undefined ? { warehouse } : {}),
      ...(initializationWarehouse !== undefined ? { initializationWarehouse } : {}),
      initializationWarehouseKnown: indexes.has("initialization_warehouse"),
      ...(scheduler !== undefined ? { scheduler } : {}),
      ...(refreshMode !== undefined ? { refreshMode } : {}),
      ...(clusterBy !== undefined ? { clusterBy } : {}),
      ...(immutableWhere !== undefined ? { immutableWhere } : {}),
      ...(transient !== undefined ? { transient } : {}),
      transientKnown: transient !== undefined,
      ...(externalVolume !== undefined ? { externalVolume } : {}),
      externalVolumeKnown: indexes.has("external_volume"),
      ...(baseLocation !== undefined ? { baseLocation } : {}),
      baseLocationKnown: indexes.has("base_location"),
      icebergVersionKnown: indexes.has("iceberg_version"),
      ...(icebergVersion !== undefined && Number.isSafeInteger(icebergVersion) ? { icebergVersion } : {}),
    };
  }

  private async snowflakeInteractiveTableRows(relation: Pick<RelationParts, "database" | "schema">): Promise<QueryResult> {
    const database = relation.database ?? this.defaultDatabase();
    const schema = relation.schema ?? this.defaultSchema();
    if (!database || !schema) {
      throw new DbtError("Snowflake interactive table state requires a database and schema", { code: "INVALID_MODEL_CONFIG" });
    }
    return this.execute(`SHOW INTERACTIVE TABLES IN SCHEMA ${this.quoteRelationPart(database, "database")}.${this.quoteRelationPart(schema, "schema")}`, {
      fetch: true,
    });
  }

  private async withSnowflakeWarehouse<T>(warehouse: string | undefined, action: () => Promise<T>): Promise<T> {
    if (!warehouse) return action();
    const requestedWarehouse = snowflakeWarehouseIdentifier(warehouse, "snowflake_warehouse");
    const currentResult = await this.execute("SELECT CURRENT_WAREHOUSE()", { fetch: true });
    const currentWarehouse = stringValue(currentResult.rows[0]?.[0]);
    const changed = normalizeSnowflakeWarehouse(requestedWarehouse) !== normalizeSnowflakeWarehouse(currentWarehouse);
    if (changed) await this.execute(`USE WAREHOUSE ${requestedWarehouse}`);
    try {
      return await action();
    } finally {
      if (changed && currentWarehouse) await this.execute(`USE WAREHOUSE ${this.quote(currentWarehouse)}`);
    }
  }

  private async snowflakeInteractiveTableState(relation: RelationParts): Promise<SnowflakeInteractiveTableState | null> {
    const result = await this.snowflakeInteractiveTableRows(relation);
    const indexes = new Map(result.columns.map((column, index) => [column.toLowerCase(), index]));
    const field = (row: unknown[], ...names: string[]): unknown => {
      for (const name of names) {
        const index = indexes.get(name.toLowerCase());
        if (index !== undefined) return row[index];
      }
      return undefined;
    };
    const exactNameRow = result.rows.find((row) => String(field(row, "name") ?? "") === relation.identifier);
    const tableRow =
      exactNameRow ??
      (!this.relationPartIsQuoted("identifier")
        ? result.rows.find((row) => String(field(row, "name") ?? "").toLowerCase() === relation.identifier.toLowerCase())
        : undefined);
    if (!tableRow) return null;
    const text = (...names: string[]): string | undefined => {
      const value = field(tableRow, ...names);
      if (value === undefined || value === null) return undefined;
      const converted = String(value).trim();
      return converted.length === 0 || converted.toLowerCase() === "none" ? undefined : converted;
    };
    const targetLag = text("target_lag");
    const refreshWarehouse = text("refresh_warehouse");
    const initializationWarehouse = text("initialization_warehouse");
    const clusterBy = text("cluster_by");
    return {
      ...(targetLag !== undefined ? { targetLag } : {}),
      ...(refreshWarehouse !== undefined ? { refreshWarehouse } : {}),
      ...(initializationWarehouse !== undefined ? { initializationWarehouse } : {}),
      ...(clusterBy !== undefined ? { clusterBy } : {}),
      refreshWarehouseKnown: indexes.has("refresh_warehouse"),
      initializationWarehouseKnown: indexes.has("initialization_warehouse"),
      clusterByKnown: indexes.has("cluster_by"),
    };
  }

  private async createSnowflakeDynamicTable(relation: RelationParts, sql: string, config: SnowflakeDynamicTableConfig, fullRefresh: boolean): Promise<void> {
    let metadata = await this.getRelationMetadata(relation);
    const mustDrop = metadata !== null && (metadata.type !== "dynamic_table" || (metadata.isIceberg === true) !== config.iceberg);
    if (mustDrop) {
      await this.dropRelation(relation);
      metadata = null;
    }

    let shouldCreate = metadata === null || (metadata.type === "dynamic_table" && fullRefresh);
    let replace = metadata?.type === "dynamic_table" && fullRefresh;
    if (metadata?.type === "dynamic_table" && !fullRefresh) {
      const current = await this.snowflakeDynamicTableState(relation);
      if (current.transient === undefined && metadata.isTransient !== undefined) {
        current.transient = metadata.isTransient;
        current.transientKnown = true;
      }
      const currentScheduler = current.scheduler?.toUpperCase() ?? (current.targetLag ? "ENABLE" : "DISABLE");
      const changes: string[] = [];
      let requiresReplacement = false;

      if (config.targetLag !== undefined && normalizeSnowflakeTargetLag(config.targetLag) !== normalizeSnowflakeTargetLag(current.targetLag)) {
        changes.push("target_lag");
      }
      if (normalizeSnowflakeWarehouse(config.warehouseParameter) !== normalizeSnowflakeWarehouse(current.warehouse)) {
        changes.push("warehouse");
      }
      if (
        current.initializationWarehouseKnown &&
        normalizeSnowflakeWarehouse(config.initializationWarehouse) !== normalizeSnowflakeWarehouse(current.initializationWarehouse)
      ) {
        changes.push("snowflake_initialization_warehouse");
      }
      if (config.refreshMode !== "AUTO" && config.refreshMode !== current.refreshMode?.toUpperCase()) {
        changes.push("refresh_mode");
        requiresReplacement = true;
      }
      if (config.scheduler !== currentScheduler) changes.push("scheduler");
      if (normalizeSnowflakeImmutableWhere(config.immutableWhere) !== normalizeSnowflakeImmutableWhere(current.immutableWhere)) {
        changes.push("immutable_where");
      }
      if (normalizeSnowflakeClusterBy(config.clusterBy?.join(", ")) !== normalizeSnowflakeClusterBy(current.clusterBy)) {
        changes.push("cluster_by");
      }
      if (config.transientExplicit && current.transientKnown && current.transient !== undefined && config.transient !== current.transient) {
        changes.push("transient");
        requiresReplacement = true;
      }
      if (
        config.iceberg &&
        current.externalVolumeKnown &&
        normalizeSnowflakeWarehouse(config.externalVolume) !== normalizeSnowflakeWarehouse(current.externalVolume)
      ) {
        changes.push("external_volume");
        requiresReplacement = true;
      }
      if (
        config.iceberg &&
        current.baseLocationKnown &&
        normalizeSnowflakeBaseLocation(config.baseLocation) !== normalizeSnowflakeBaseLocation(current.baseLocation)
      ) {
        changes.push("base_location");
        requiresReplacement = true;
      }
      if (config.iceberg && current.icebergVersionKnown && config.icebergVersion !== current.icebergVersion) {
        changes.push("iceberg_version");
        requiresReplacement = true;
      }

      if (changes.length > 0 && config.onConfigurationChange === "fail") {
        throw new DbtError(`Configuration changes detected for ${this.renderRelation(relation)}: ${changes.join(", ")}`, {
          code: "DYNAMIC_TABLE_CONFIGURATION_CHANGED",
        });
      }
      if (changes.length > 0 && config.onConfigurationChange === "apply") {
        if (requiresReplacement) {
          shouldCreate = true;
          replace = true;
        } else {
          await this.alterSnowflakeDynamicTable(relation, config, changes);
        }
      }
    }

    if (shouldCreate) {
      const relationName = this.renderRelation(relation);
      const createVerb = replace ? "CREATE OR REPLACE" : "CREATE";
      const tableType = config.iceberg ? "DYNAMIC ICEBERG TABLE" : `${config.transient ? "TRANSIENT " : ""}DYNAMIC TABLE`;
      const copyGrants = replace && config.copyGrants ? " COPY GRANTS" : "";
      const clauses: string[] = [];
      if (config.targetLag !== undefined) {
        clauses.push(`TARGET_LAG = ${config.targetLag === "DOWNSTREAM" ? "DOWNSTREAM" : stringLiteral(config.targetLag)}`);
      }
      clauses.push(`WAREHOUSE = ${config.warehouseParameter}`);
      if (config.initializationWarehouse) clauses.push(`INITIALIZATION_WAREHOUSE = ${config.initializationWarehouse}`);
      if (config.iceberg) {
        clauses.push(`EXTERNAL_VOLUME = ${stringLiteral(config.externalVolume ?? "SNOWFLAKE_MANAGED")}`);
        clauses.push("CATALOG = 'SNOWFLAKE'");
        if (config.baseLocation !== undefined) clauses.push(`BASE_LOCATION = ${stringLiteral(config.baseLocation)}`);
        clauses.push(`ICEBERG_VERSION = ${config.icebergVersion ?? 2}`);
      }
      clauses.push(`REFRESH_MODE = ${config.refreshMode}`);
      clauses.push(`INITIALIZE = ${config.initialize}`);
      clauses.push(`SCHEDULER = '${config.scheduler}'`);
      if (config.clusterBy?.length) clauses.push(`CLUSTER BY (${config.clusterBy.join(", ")})`);
      if (config.immutableWhere) clauses.push(`IMMUTABLE WHERE (${config.immutableWhere})`);
      await this.execute(`${createVerb} ${tableType} ${relationName}${copyGrants}\n  ${clauses.join("\n  ")}\nAS (\n${sql}\n)`);
    }

    if (config.scheduler === "DISABLE") {
      await this.execute(`ALTER DYNAMIC TABLE ${this.renderRelation(relation)} REFRESH`);
    }
  }

  private async alterSnowflakeDynamicTable(relation: RelationParts, config: SnowflakeDynamicTableConfig, changes: string[]): Promise<void> {
    const set: string[] = [];
    if (changes.includes("target_lag") && config.targetLag !== undefined) {
      set.push(`TARGET_LAG = ${config.targetLag === "DOWNSTREAM" ? "DOWNSTREAM" : stringLiteral(config.targetLag)}`);
    }
    if (changes.includes("scheduler")) set.push(`SCHEDULER = ${config.scheduler}`);
    if (changes.includes("warehouse")) set.push(`WAREHOUSE = ${config.warehouseParameter}`);
    if (changes.includes("snowflake_initialization_warehouse") && config.initializationWarehouse) {
      set.push(`INITIALIZATION_WAREHOUSE = ${config.initializationWarehouse}`);
    }
    if (set.length > 0) {
      await this.execute(`ALTER DYNAMIC TABLE ${this.renderRelation(relation)} SET ${set.join(", ")}`);
    }
    if (changes.includes("snowflake_initialization_warehouse") && !config.initializationWarehouse) {
      await this.execute(`ALTER DYNAMIC TABLE ${this.renderRelation(relation)} UNSET INITIALIZATION_WAREHOUSE`);
    }
    if (changes.includes("immutable_where")) {
      await this.execute(
        config.immutableWhere
          ? `ALTER DYNAMIC TABLE ${this.renderRelation(relation)} SET IMMUTABLE WHERE (${config.immutableWhere})`
          : `ALTER DYNAMIC TABLE ${this.renderRelation(relation)} UNSET IMMUTABLE WHERE`,
      );
    }
    if (changes.includes("cluster_by")) {
      await this.execute(
        config.clusterBy?.length
          ? `ALTER DYNAMIC TABLE ${this.renderRelation(relation)} CLUSTER BY (${config.clusterBy.join(", ")})`
          : `ALTER DYNAMIC TABLE ${this.renderRelation(relation)} DROP CLUSTERING KEY`,
      );
    }
  }

  private async createSnowflakeInteractiveTable(
    relation: RelationParts,
    sql: string,
    config: SnowflakeInteractiveTableConfig,
    fullRefresh: boolean,
  ): Promise<void> {
    let metadata = await this.getRelationMetadata(relation);
    if (metadata !== null && metadata.type !== "interactive_table") {
      await this.dropRelation(relation);
      metadata = null;
    }

    let shouldCreate = metadata === null || fullRefresh;
    let replace = metadata?.type === "interactive_table" && fullRefresh;
    if (metadata?.type === "interactive_table" && !fullRefresh) {
      const current = await this.snowflakeInteractiveTableState(relation);
      if (!current) {
        throw new DbtError(`Snowflake did not return interactive table metadata for ${this.renderRelation(relation)}`, {
          code: "INTERACTIVE_TABLE_METADATA_NOT_FOUND",
        });
      }
      const changes: string[] = [];
      let requiresReplacement = false;
      const targetLagChanged = normalizeSnowflakeTargetLag(config.targetLag) !== normalizeSnowflakeTargetLag(current.targetLag);
      if (targetLagChanged) {
        changes.push("target_lag");
        if (config.targetLag === undefined || current.targetLag === undefined) requiresReplacement = true;
      }
      if (current.clusterByKnown && normalizeSnowflakeClusterBy(config.clusterBy.join(", ")) !== normalizeSnowflakeClusterBy(current.clusterBy)) {
        changes.push("cluster_by");
        requiresReplacement = true;
      }
      if (config.targetLag !== undefined && current.targetLag !== undefined) {
        if (current.refreshWarehouseKnown && normalizeSnowflakeWarehouse(config.warehouse) !== normalizeSnowflakeWarehouse(current.refreshWarehouse)) {
          changes.push("refresh_warehouse");
        }
        if (
          current.initializationWarehouseKnown &&
          normalizeSnowflakeWarehouse(config.initializationWarehouse) !== normalizeSnowflakeWarehouse(current.initializationWarehouse)
        ) {
          changes.push("snowflake_initialization_warehouse");
        }
      }

      if (changes.length > 0 && config.onConfigurationChange === "fail") {
        throw new DbtError(`Configuration changes detected for ${this.renderRelation(relation)}: ${changes.join(", ")}`, {
          code: "INTERACTIVE_TABLE_CONFIGURATION_CHANGED",
        });
      }
      if (changes.length > 0 && config.onConfigurationChange === "continue") {
        emitDbtWarning(
          "InteractiveTableConfigurationChange",
          `Configuration changes were identified and on_configuration_change was set to continue for ${this.renderRelation(relation)}.`,
        );
      }
      if (changes.length > 0 && config.onConfigurationChange === "apply") {
        if (requiresReplacement) {
          shouldCreate = true;
          replace = true;
        } else {
          await this.alterSnowflakeInteractiveTable(relation, config, changes);
        }
      }
    }

    if (!shouldCreate) return;
    const clauses = [`CLUSTER BY (${config.clusterBy.join(", ")})`];
    if (config.targetLag !== undefined) {
      clauses.push(`TARGET_LAG = ${stringLiteral(config.targetLag)}`);
      clauses.push(`WAREHOUSE = ${config.warehouse}`);
      if (config.initializationWarehouse !== undefined) {
        clauses.push(`INITIALIZATION_WAREHOUSE = ${config.initializationWarehouse}`);
      }
    }
    const createVerb = replace ? "CREATE OR REPLACE" : "CREATE";
    await this.execute(`${createVerb} INTERACTIVE TABLE ${this.renderRelation(relation)}\n  ${clauses.join("\n  ")}\nAS (\n${sql}\n)`);
  }

  private async alterSnowflakeInteractiveTable(relation: RelationParts, config: SnowflakeInteractiveTableConfig, changes: string[]): Promise<void> {
    const set: string[] = [];
    if (changes.includes("target_lag") && config.targetLag !== undefined) {
      set.push(`TARGET_LAG = ${stringLiteral(config.targetLag)}`);
    }
    if (changes.includes("refresh_warehouse") && config.warehouse !== undefined) {
      set.push(`WAREHOUSE = ${config.warehouse}`);
    }
    if (changes.includes("snowflake_initialization_warehouse") && config.initializationWarehouse !== undefined) {
      set.push(`INITIALIZATION_WAREHOUSE = ${config.initializationWarehouse}`);
    }
    if (set.length > 0) {
      await this.execute(`ALTER INTERACTIVE TABLE ${this.renderRelation(relation)} SET ${set.join("\n  ")}`);
    }
    if (changes.includes("snowflake_initialization_warehouse") && config.initializationWarehouse === undefined) {
      await this.execute(`ALTER INTERACTIVE TABLE ${this.renderRelation(relation)} UNSET INITIALIZATION_WAREHOUSE`);
    }
  }

  private snowflakeIcebergConfig(modelConfig?: ModelConfig, relation?: RelationParts): string | undefined {
    const config = modelConfig ?? {};
    const tableFormat = (stringValue(config.table_format ?? config.tableFormat) ?? "").toLowerCase();
    if (tableFormat === "" || tableFormat === "default") return undefined;
    if (tableFormat !== "iceberg")
      throw new DbtError("Snowflake table_format " + JSON.stringify(tableFormat) + " is not supported", { code: "INVALID_MODEL_CONFIG" });
    const catalogType = (stringValue(config.catalog_type ?? config.catalogType) ?? "horizon").toLowerCase();
    if (catalogType !== "horizon") {
      const linkedDatabase = stringValue(config.catalog_database ?? config.catalogDatabase ?? config.catalog_linked_database ?? config.catalogLinkedDatabase);
      const supportedExternalTypes = new Set(["glue", "iceberg_rest", "biglake_metastore", "unity"]);
      if (!supportedExternalTypes.has(catalogType)) {
        throw new DbtError("Snowflake Iceberg catalog type " + JSON.stringify(catalogType) + " is not supported by this adapter", {
          code: "UNSUPPORTED_CATALOG_TYPE",
        });
      }
      if (!linkedDatabase) {
        throw new DbtError("Snowflake external Iceberg catalogs require catalog_database to name a catalog-linked database", {
          code: "INVALID_CATALOG_CONFIG",
        });
      }
      const linkedDatabaseType = stringValue(config.catalog_linked_database_type ?? config.catalogLinkedDatabaseType);
      if (linkedDatabaseType !== undefined && !["glue", "iceberg_rest"].includes(linkedDatabaseType.toLowerCase())) {
        throw new DbtError("Snowflake catalog_linked_database_type must be glue or iceberg_rest", { code: "INVALID_CATALOG_CONFIG" });
      }
      if (config.external_volume !== undefined || config.externalVolume !== undefined) {
        throw new DbtError("Snowflake external catalog-linked Iceberg tables use the catalog database's storage configuration", {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      if (
        config.change_tracking !== undefined ||
        config.changeTracking !== undefined ||
        config.data_retention_time_in_days !== undefined ||
        config.dataRetentionTimeInDays !== undefined
      ) {
        throw new DbtError("Snowflake change_tracking and data_retention_time_in_days are not supported for catalog-linked Iceberg tables", {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      const clauses: string[] = [];
      const autoRefresh = config.auto_refresh ?? config.autoRefresh;
      if (autoRefresh !== undefined) {
        if (typeof autoRefresh !== "boolean") throw new DbtError("Snowflake auto_refresh must be a boolean", { code: "INVALID_MODEL_CONFIG" });
        clauses.push("AUTO_REFRESH = " + String(autoRefresh).toUpperCase());
      }
      const maxExtensionValue = config.max_data_extension_time_in_days ?? config.maxDataExtensionTimeInDays;
      if (maxExtensionValue !== undefined) {
        const days = Number(maxExtensionValue);
        if (!Number.isSafeInteger(days) || days < 0 || days > 90) {
          throw new DbtError("Snowflake max_data_extension_time_in_days must be an integer between 0 and 90", { code: "INVALID_MODEL_CONFIG" });
        }
        clauses.push("MAX_DATA_EXTENSION_TIME_IN_DAYS = " + days);
      }
      const targetFileSize = stringValue(config.target_file_size ?? config.targetFileSize);
      if (targetFileSize !== undefined) {
        const size = targetFileSize.toUpperCase();
        if (!["AUTO", "16MB", "32MB", "64MB", "128MB"].includes(size)) {
          throw new DbtError("Snowflake target_file_size must be AUTO, 16MB, 32MB, 64MB, or 128MB", { code: "INVALID_MODEL_CONFIG" });
        }
        clauses.push("TARGET_FILE_SIZE = " + stringLiteral(size));
      }
      const baseLocationRoot = stringValue(config.base_location_root ?? config.baseLocationRoot);
      const baseLocationSubpath = stringValue(config.base_location_subpath ?? config.baseLocationSubpath);
      if (baseLocationRoot !== undefined || baseLocationSubpath !== undefined) {
        if (!relation) throw new DbtError("Snowflake Iceberg base_location requires a model relation", { code: "INVALID_MODEL_CONFIG" });
        const trimSlashes = (value: string): string => value.replace(/^\/+|\/+$/g, "");
        const baseLocation = [
          baseLocationRoot ?? "_dbt",
          relation.schema ?? this.defaultSchema() ?? "main",
          relation.identifier,
          ...(baseLocationSubpath ? [baseLocationSubpath] : []),
        ]
          .map(trimSlashes)
          .filter((value) => value.length > 0)
          .join("/");
        clauses.push("BASE_LOCATION = " + stringLiteral(baseLocation));
      }
      const icebergVersionValue = config.iceberg_version ?? config.icebergVersion;
      const icebergVersion = icebergVersionValue === undefined ? 2 : Number(icebergVersionValue);
      if (!Number.isSafeInteger(icebergVersion) || (icebergVersion !== 2 && icebergVersion !== 3)) {
        throw new DbtError("Snowflake iceberg_version must be 2 or 3", { code: "INVALID_MODEL_CONFIG" });
      }
      clauses.push("ICEBERG_VERSION = " + icebergVersion);
      const serializationPolicy = stringValue(config.storage_serialization_policy ?? config.storageSerializationPolicy);
      if (serializationPolicy !== undefined) {
        const policy = serializationPolicy.toUpperCase();
        if (policy !== "COMPATIBLE" && policy !== "OPTIMIZED") {
          throw new DbtError("Snowflake storage_serialization_policy must be COMPATIBLE or OPTIMIZED", { code: "INVALID_MODEL_CONFIG" });
        }
        clauses.push("STORAGE_SERIALIZATION_POLICY = " + policy);
      }
      const properties = mapping(config.table_properties ?? config.tableProperties);
      const propertyEntries = Object.entries(properties);
      if (
        propertyEntries.some(
          ([key, value]) => key.trim().length === 0 || !(typeof value === "string" || typeof value === "number" || typeof value === "boolean"),
        )
      ) {
        throw new DbtError("Snowflake table_properties must map non-empty names to scalar values", { code: "INVALID_MODEL_CONFIG" });
      }
      if (propertyEntries.length > 0) {
        clauses.push(
          "TABLE_PROPERTIES = (" + propertyEntries.map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(String(value))).join(", ") + ")",
        );
      }
      return clauses.length > 0 ? " " + clauses.join(" ") : "";
    }
    const externalVolume = stringValue(config.external_volume ?? config.externalVolume) ?? "SNOWFLAKE_MANAGED";
    const clauses = ["EXTERNAL_VOLUME = " + stringLiteral(externalVolume), "CATALOG = 'SNOWFLAKE'"];
    if (externalVolume.toUpperCase() !== "SNOWFLAKE_MANAGED") {
      if (!relation) throw new DbtError("Snowflake Iceberg base_location requires a model relation", { code: "INVALID_MODEL_CONFIG" });
      const root = stringValue(config.base_location_root ?? config.baseLocationRoot) ?? "_dbt";
      const subpath = stringValue(config.base_location_subpath ?? config.baseLocationSubpath);
      const trimSlashes = (value: string): string => value.replace(/^\/+|\/+$/g, "");
      const location = [root, relation.schema ?? this.defaultSchema() ?? "main", relation.identifier, ...(subpath ? [subpath] : [])]
        .map(trimSlashes)
        .filter((value) => value.length > 0)
        .join("/");
      clauses.push("BASE_LOCATION = " + stringLiteral(location));
    }
    const icebergVersionValue = config.iceberg_version ?? config.icebergVersion;
    const icebergVersion = icebergVersionValue === undefined ? 2 : Number(icebergVersionValue);
    if (!Number.isSafeInteger(icebergVersion) || (icebergVersion !== 2 && icebergVersion !== 3)) {
      throw new DbtError("Snowflake iceberg_version must be 2 or 3", { code: "INVALID_MODEL_CONFIG" });
    }
    clauses.push("ICEBERG_VERSION = " + icebergVersion);
    const changeTracking = config.change_tracking ?? config.changeTracking;
    if (changeTracking !== undefined) {
      if (typeof changeTracking !== "boolean") throw new DbtError("Snowflake change_tracking must be a boolean", { code: "INVALID_MODEL_CONFIG" });
      clauses.push("CHANGE_TRACKING = " + String(changeTracking).toUpperCase());
    }
    for (const key of ["data_retention_time_in_days", "max_data_extension_time_in_days"] as const) {
      const value = config[key] ?? config[key === "data_retention_time_in_days" ? "dataRetentionTimeInDays" : "maxDataExtensionTimeInDays"];
      if (value === undefined) continue;
      const days = Number(value);
      if (!Number.isSafeInteger(days) || days < 0 || days > 90) {
        throw new DbtError("Snowflake " + key + " must be an integer between 0 and 90", { code: "INVALID_MODEL_CONFIG" });
      }
      clauses.push(key.toUpperCase() + " = " + days);
    }
    const serializationPolicy = stringValue(config.storage_serialization_policy ?? config.storageSerializationPolicy);
    if (serializationPolicy !== undefined) {
      const policy = serializationPolicy.toUpperCase();
      if (policy !== "COMPATIBLE" && policy !== "OPTIMIZED") {
        throw new DbtError("Snowflake storage_serialization_policy must be COMPATIBLE or OPTIMIZED", { code: "INVALID_MODEL_CONFIG" });
      }
      clauses.push("STORAGE_SERIALIZATION_POLICY = " + policy);
    }
    const targetFileSize = stringValue(config.target_file_size ?? config.targetFileSize);
    if (targetFileSize !== undefined) {
      const size = targetFileSize.toUpperCase();
      if (!["AUTO", "16MB", "32MB", "64MB", "128MB"].includes(size)) {
        throw new DbtError("Snowflake target_file_size must be AUTO, 16MB, 32MB, 64MB, or 128MB", { code: "INVALID_MODEL_CONFIG" });
      }
      clauses.push("TARGET_FILE_SIZE = " + stringLiteral(size));
    }
    const properties = mapping(config.table_properties ?? config.tableProperties);
    const propertyEntries = Object.entries(properties);
    if (
      propertyEntries.some(([key, value]) => key.trim().length === 0 || !(typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
    ) {
      throw new DbtError("Snowflake table_properties must map non-empty names to scalar values", { code: "INVALID_MODEL_CONFIG" });
    }
    if (propertyEntries.length > 0) {
      clauses.push("TABLE_PROPERTIES = (" + propertyEntries.map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(String(value))).join(", ") + ")");
    }
    return " " + clauses.join(" ");
  }

  private async requireDatabricksIcebergCapability(): Promise<void> {
    if (this.databricksIcebergCapabilityPromise) return this.databricksIcebergCapabilityPromise;
    const capabilityPromise = (async () => {
      let result: QueryResult;
      try {
        result = await this.execute("SELECT current_version().dbr_version AS dbr_version, current_version().dbsql_version AS dbsql_version", { fetch: true });
      } catch (error) {
        throw new DbtError("Could not read the Databricks runtime version to check Iceberg support", {
          code: "DATABRICKS_CAPABILITY_CHECK_FAILED",
          cause: error,
        });
      }
      const dbrVersion = stringValue(result.rows[0]?.[0]);
      const dbsqlVersion = stringValue(result.rows[0]?.[1]);
      if (!dbrVersion && dbsqlVersion) return;
      const match = dbrVersion?.match(/^\s*(\d+)\.(\d+)/);
      const supported = match !== undefined && match !== null && (Number(match[1]) > 14 || (Number(match[1]) === 14 && Number(match[2]) >= 3));
      if (!supported) {
        const runtime = dbrVersion ? `DBR ${dbrVersion}` : "an unknown Databricks runtime";
        throw new DbtError(`Databricks Iceberg tables require DBR 14.3 or later or a Databricks SQL Warehouse; connected to ${runtime}`, {
          code: "UNSUPPORTED_DATABRICKS_CAPABILITY",
        });
      }
    })();
    this.databricksIcebergCapabilityPromise = capabilityPromise;
    try {
      await capabilityPromise;
    } catch (error) {
      if (this.databricksIcebergCapabilityPromise === capabilityPromise) this.databricksIcebergCapabilityPromise = undefined;
      throw error;
    }
  }

  private async databricksTableConfig(modelConfig?: ModelConfig, relation?: RelationParts): Promise<string> {
    const config = modelConfig ?? {};
    const tableFormat = (stringValue(config.table_format ?? config.tableFormat) ?? "").toLowerCase();
    if (tableFormat === "" || tableFormat === "default") return "";
    if (tableFormat !== "iceberg")
      throw new DbtError("Databricks table_format " + JSON.stringify(tableFormat) + " is not supported", { code: "INVALID_MODEL_CONFIG" });
    const useUniformValue = config.use_uniform ?? config.useUniform;
    if (useUniformValue !== undefined && typeof useUniformValue !== "boolean") {
      throw new DbtError("Databricks use_uniform must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const useUniform = useUniformValue === undefined ? !this.projectBooleanFlag("use_managed_iceberg") : useUniformValue;
    if (!useUniform) {
      const catalog = relation?.database ?? this.defaultDatabase();
      if (!catalog || catalog.toLowerCase() === "hive_metastore") {
        throw new DbtError("Managed Iceberg tables require Unity Catalog; set use_managed_iceberg to false for Hive Metastore", {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      const materialized = stringValue(config.materialized)?.toLowerCase();
      if (materialized && !["table", "incremental", "snapshot"].includes(materialized)) {
        throw new DbtError(`Managed Iceberg tables do not support ${JSON.stringify(materialized)} models`, { code: "INVALID_MODEL_CONFIG" });
      }
    }
    const locationRoot = stringValue(config.location_root ?? config.locationRoot);
    let locationClause = "";
    if (locationRoot) {
      if (!useUniform)
        throw new DbtError("Databricks location_root requires use_uniform true for Iceberg-compatible external tables", { code: "INVALID_MODEL_CONFIG" });
      if (!relation) throw new DbtError("Databricks location_root requires a model relation", { code: "INVALID_MODEL_CONFIG" });
      const includeFullName = config.include_full_name_in_path ?? config.includeFullNameInPath;
      if (includeFullName !== undefined && typeof includeFullName !== "boolean") {
        throw new DbtError("Databricks include_full_name_in_path must be a boolean", { code: "INVALID_MODEL_CONFIG" });
      }
      const pathParts = includeFullName === true ? [relation.database, relation.schema, relation.identifier] : [relation.identifier];
      const suffix = pathParts.filter((value): value is string => typeof value === "string" && value.length > 0).join("/");
      locationClause = " LOCATION " + stringLiteral(locationRoot.replace(/\/+$/, "") + "/" + suffix);
    }
    const properties = { ...mapping(config.tblproperties ?? config.tblProperties) };
    if (useUniform) {
      properties["delta.columnMapping.mode"] ??= "id";
      properties["delta.enableIcebergCompatV2"] ??= "true";
      properties["delta.universalFormat.enabledFormats"] ??= "iceberg";
    }
    const propertyEntries = Object.entries(properties);
    if (
      propertyEntries.some(([key, value]) => key.trim().length === 0 || !(typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
    ) {
      throw new DbtError("Databricks tblproperties must map non-empty names to string, number, or boolean values", { code: "INVALID_MODEL_CONFIG" });
    }
    const propertyClause =
      propertyEntries.length > 0
        ? " TBLPROPERTIES (" + propertyEntries.map(([key, value]) => stringLiteral(key) + "=" + stringLiteral(String(value))).join(", ") + ")"
        : "";
    const tableConfig = " USING " + (useUniform ? "DELTA" : "ICEBERG") + propertyClause + locationClause;
    await this.requireDatabricksIcebergCapability();
    return tableConfig;
  }

  private async insertOverwriteBigQuery(options: {
    relation: RelationParts;
    sql: string;
    columns: DbtAdapterColumn[];
    sqlHeader?: string;
    ingestionPartitionField?: string;
    modelConfig?: ModelConfig;
  }): Promise<void> {
    const config = options.modelConfig ?? {};
    const partitionValue = config.partitionBy ?? config.partition_by;
    if (partitionValue === undefined) throw new DbtError("BigQuery insert_overwrite requires partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
    const staticPartitionsValue = config.partitions;
    const staticPartitions = Array.isArray(staticPartitionsValue) ? staticPartitionsValue : [];
    if (staticPartitions.some((value) => typeof value !== "string" || value.trim().length === 0)) {
      throw new DbtError("BigQuery insert_overwrite partitions must be non-empty SQL expressions", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    if (options.columns.length === 0)
      throw new DbtError("BigQuery insert_overwrite requires at least one model column", { code: "INVALID_INCREMENTAL_CONFIG" });
    const tempName = this.quote(`__dbt_overwrite_${randomUUID().replaceAll("-", "")}`);
    const ingestionPartitioning = options.ingestionPartitionField !== undefined;
    const targetPartition = this.bigQueryPartitionExpression(partitionValue, "dbt_target", ingestionPartitioning);
    const sourcePartition = this.bigQueryPartitionExpression(partitionValue, "dbt_source", ingestionPartitioning);
    const sourcePartitionField = ingestionPartitioning ? "_PARTITIONTIME" : (stringValue(mapping(partitionValue).field) ?? String(partitionValue));
    const sourcePartitionPredicate =
      staticPartitions.length > 0
        ? `${targetPartition} IN (${staticPartitions.join(", ")})`
        : `${targetPartition} IN (SELECT DISTINCT ${sourcePartition} FROM ${tempName} AS dbt_source WHERE dbt_source.${this.quote(sourcePartitionField)} IS NOT NULL)`;
    const target = this.renderRelation(options.relation);
    const destinationColumns = [...(ingestionPartitioning ? ["_PARTITIONTIME"] : []), ...options.columns.map((column) => column.name)];
    const insertColumns = destinationColumns.map((column) => this.quote(column)).join(", ");
    const insertValues = [
      ...(ingestionPartitioning ? ["dbt_source._PARTITIONTIME"] : []),
      ...options.columns.map((column) => `dbt_source.${this.quote(column.name)}`),
    ].join(", ");
    const tempSql = ingestionPartitioning
      ? `SELECT dbt_source.${this.quote(options.ingestionPartitionField ?? "")} AS _PARTITIONTIME, ${options.columns.map((column) => `dbt_source.${this.quote(column.name)}`).join(", ")} FROM (${options.sql}) AS dbt_source`
      : options.sql;
    const script =
      `CREATE TEMP TABLE ${tempName} AS\n${tempSql};\n` +
      `MERGE ${target} AS dbt_target USING ${tempName} AS dbt_source ON FALSE\n` +
      `WHEN NOT MATCHED THEN INSERT (${insertColumns}) VALUES (${insertValues})\n` +
      `WHEN NOT MATCHED BY SOURCE AND ${sourcePartitionPredicate} THEN DELETE;\n` +
      `DROP TABLE IF EXISTS ${tempName}`;
    await this.execute(withSqlHeader(options.sqlHeader, script));
  }

  private async replaceTable(relation: RelationParts, sql: string, modelConfig?: ModelConfig, sqlHeader?: string): Promise<void> {
    const ingestionPartitionField = this.bigQueryIngestionPartitionField(modelConfig);
    if (ingestionPartitionField !== undefined) {
      const columns = await this.getColumnsInQuery(sql, sqlHeader);
      const partitionColumn = columns.find((column) => column.name.toLowerCase() === ingestionPartitionField.toLowerCase());
      if (!partitionColumn)
        throw new DbtError(`BigQuery ingestion partition field ${JSON.stringify(ingestionPartitionField)} is not returned by the model query`, {
          code: "INVALID_INCREMENTAL_CONFIG",
        });
      const physicalColumns = columns.filter((column) => column.name.toLowerCase() !== ingestionPartitionField.toLowerCase());
      if (physicalColumns.length === 0)
        throw new DbtError("BigQuery ingestion-time partitioned tables require at least one stored model column", { code: "INVALID_INCREMENTAL_CONFIG" });
      const schema = physicalColumns.map((column) => `${this.quote(column.name)} ${column.type}`).join(", ");
      await this.dropRelation(relation);
      await this.execute(`CREATE TABLE ${this.renderRelation(relation)} (${schema})${this.bigQueryTableConfig(modelConfig, relation)}`);
      await this.insertBigQueryIngestionRows(relation, sql, physicalColumns, partitionColumn.name, sqlHeader);
      return;
    }
    if (this.type === "clickhouse") {
      await this.dropRelation(relation);
      await this.createClickhouseTableFromQuery(relation, sql, modelConfig, undefined, sqlHeader);
      return;
    }
    if (this.type === "athena") {
      await this.dropRelation(relation, modelConfig);
      const ctasSql = await this.athenaCtasQuery(sql, modelConfig, sqlHeader);
      await this.execute(
        withSqlHeader(sqlHeader, `CREATE TABLE ${this.renderRelation(relation)}${await this.athenaCtasOptions(relation, modelConfig)} AS\n${ctasSql}`),
      );
      return;
    }
    if (this.type === "snowflake") {
      const icebergConfig = this.snowflakeIcebergConfig(modelConfig, relation);
      if (icebergConfig !== undefined) {
        await this.dropRelation(relation);
        const catalogType = (stringValue(modelConfig?.catalog_type ?? modelConfig?.catalogType) ?? "horizon").toLowerCase();
        if (catalogType !== "horizon") {
          const columns = await this.getColumnsInQuery(sql, sqlHeader);
          if (columns.length === 0) throw new DbtError(`Model ${relation.identifier} returned no columns`, { code: "EMPTY_MODEL" });
          const definitions = columns.map((column) => `${this.quote(column.name)} ${column.type}`).join(", ");
          const columnNames = columns.map((column) => this.quote(column.name)).join(", ");
          await this.execute(`CREATE ICEBERG TABLE ${this.renderRelation(relation)} (${definitions})${icebergConfig}`);
          await this.execute(withSqlHeader(sqlHeader, `INSERT INTO ${this.renderRelation(relation)} (${columnNames})\n${sql}`));
          return;
        }
        await this.execute(withSqlHeader(sqlHeader, `CREATE ICEBERG TABLE ${this.renderRelation(relation)}${icebergConfig} AS\n${sql}`));
        return;
      }
    }
    await this.dropRelation(relation);
    const tableConfig =
      this.type === "bigquery"
        ? this.bigQueryTableConfig(modelConfig, relation)
        : this.type === "databricks"
          ? await this.databricksTableConfig(modelConfig, relation)
          : "";
    await this.execute(withSqlHeader(sqlHeader, `CREATE TABLE ${this.renderRelation(relation)}${tableConfig} AS\n${sql}`));
    await this.applyExasolTableConfiguration(relation, modelConfig);
  }

  private exasolConfigColumns(value: unknown, configName: string): string[] {
    if (value === undefined || value === null) return [];
    const candidates: unknown[] = Array.isArray(value) ? value : [value];
    if (candidates.some((candidate) => typeof candidate !== "string" || candidate.trim().length === 0)) {
      throw new DbtError(`Exasol ${configName} must be a column name or a list of column names`, { code: "INVALID_MODEL_CONFIG" });
    }
    const names = candidates as string[];
    const unique = new Set(names.map((name) => name.trim().toUpperCase()));
    if (unique.size !== names.length) throw new DbtError(`Exasol ${configName} cannot repeat a column`, { code: "INVALID_MODEL_CONFIG" });
    return names.map((name) => name.trim());
  }

  private async applyExasolTableConfiguration(relation: RelationParts, config?: ModelConfig, contract?: DbtModelContract): Promise<void> {
    if (this.type !== "exasol" || !config) return;
    const distribution = this.exasolConfigColumns(config.distribute_by_config ?? config.distributeByConfig, "distribute_by_config");
    const partitioning = this.exasolConfigColumns(config.partition_by_config ?? config.partitionByConfig, "partition_by_config");
    const configuredPrimaryKey = this.exasolConfigColumns(config.primary_key_config ?? config.primaryKeyConfig, "primary_key_config");
    if (distribution.length === 0 && partitioning.length === 0 && configuredPrimaryKey.length === 0) return;

    const columns = await this.getColumnsInRelation(relation);
    const resolveColumns = (names: string[], configName: string): string[] =>
      names.map((name) => {
        const actual = columns.find((column) => column.name.toUpperCase() === name.toUpperCase());
        if (!actual)
          throw new DbtError(`Exasol ${configName} column ${JSON.stringify(name)} is not present in ${relation.identifier}`, { code: "INVALID_MODEL_CONFIG" });
        return this.quote(actual.name);
      });
    const distributeColumns = resolveColumns(distribution, "distribute_by_config");
    const partitionColumns = resolveColumns(partitioning, "partition_by_config");
    const primaryKeyColumns = resolveColumns(configuredPrimaryKey, "primary_key_config");
    const table = this.renderRelation(relation);
    const physicalConfig: string[] = [];
    if (distributeColumns.length > 0) physicalConfig.push(`DISTRIBUTE BY ${distributeColumns.join(", ")}`);
    if (partitionColumns.length > 0) physicalConfig.push(`PARTITION BY ${partitionColumns.join(", ")}`);
    if (physicalConfig.length > 0) await this.execute(`ALTER TABLE ${table} ${physicalConfig.join(", ")}`);

    if (primaryKeyColumns.length > 0) {
      const contractPrimaryKey = [
        ...(contract?.constraints ?? []),
        ...(contract?.columns.flatMap((column) =>
          (column.constraints ?? [])
            .filter((constraint) => constraint.type === "primary_key")
            .map((constraint) => ({ ...constraint, columns: constraint.columns ?? [column.name] })),
        ) ?? []),
      ].find((constraint) => constraint.type === "primary_key");
      if (contractPrimaryKey) {
        const declared = (contractPrimaryKey.columns ?? []).map((name) => name.toUpperCase()).sort();
        const configured = configuredPrimaryKey.map((name) => name.toUpperCase()).sort();
        if (declared.join("\u0000") !== configured.join("\u0000")) {
          throw new DbtError("Exasol primary_key_config must match the primary key declared by the model contract", { code: "INVALID_MODEL_CONFIG" });
        }
      } else {
        await this.execute(`ALTER TABLE ${table} ADD PRIMARY KEY (${primaryKeyColumns.join(", ")})`);
      }
    }
  }

  private clickhouseSqlExpressions(value: unknown, name: string): string[] {
    if (value === undefined || value === null) return [];
    if (typeof value === "string") return value.trim().length > 0 ? [value.trim()] : [];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      throw new DbtError(`ClickHouse ${name} must be a SQL expression or a list of SQL expressions`, { code: "INVALID_MODEL_CONFIG" });
    }
    return value.map((entry: string) => entry.trim()).filter((entry: string) => entry.length > 0);
  }

  private clickhouseSettingsClause(value: unknown, name: string): string {
    if (value === undefined || value === null) return "";
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new DbtError(`ClickHouse ${name} must be a mapping of setting names to values`, { code: "INVALID_MODEL_CONFIG" });
    }
    const entries = Object.entries(value as Record<string, unknown>);
    const renderValue = (entry: unknown): string => {
      if (typeof entry === "string") return entry.startsWith("'") ? entry : stringLiteral(entry);
      if (typeof entry === "number" || typeof entry === "boolean") return String(entry);
      if (Array.isArray(entry)) return `[${entry.map(renderValue).join(", ")}]`;
      throw new DbtError(`ClickHouse ${name} values must be strings, numbers, booleans, or lists`, { code: "INVALID_MODEL_CONFIG" });
    };
    if (entries.some(([key]) => key.trim().length === 0)) throw new DbtError(`ClickHouse ${name} keys must be non-empty`, { code: "INVALID_MODEL_CONFIG" });
    return entries.length > 0 ? ` SETTINGS ${entries.map(([key, entry]) => `${key}=${renderValue(entry)}`).join(", ")}` : "";
  }

  private clickhouseTableConfig(modelConfig?: ModelConfig): string {
    const config = modelConfig ?? {};
    const engineValue = config.engine;
    if (engineValue !== undefined && (typeof engineValue !== "string" || engineValue.trim().length === 0)) {
      throw new DbtError("ClickHouse engine must be a non-empty SQL expression", { code: "INVALID_MODEL_CONFIG" });
    }
    const engine = typeof engineValue === "string" ? engineValue.trim() : "MergeTree()";
    const orderBy = this.clickhouseSqlExpressions(config.orderBy ?? config.order_by, "order_by");
    const primaryKey = this.clickhouseSqlExpressions(config.primaryKey ?? config.primary_key, "primary_key");
    const partitionBy = this.clickhouseSqlExpressions(config.partitionBy ?? config.partition_by, "partition_by");
    const ttlValue = config.ttl;
    if (ttlValue !== undefined && typeof ttlValue !== "string") throw new DbtError("ClickHouse ttl must be a SQL expression", { code: "INVALID_MODEL_CONFIG" });
    const orderByEngines = ["HDFS", "MaterializedPostgreSQL", "S3", "EmbeddedRocksDB", "Hive"];
    const supportsOrderBy = engine.includes("MergeTree") || orderByEngines.includes(engine);
    const clauses = [`ENGINE = ${engine}`];
    if (supportsOrderBy) clauses.push(`ORDER BY (${orderBy.length > 0 ? orderBy.join(", ") : "tuple()"})`);
    if (primaryKey.length > 0)
      clauses.push(
        `PRIMARY KEY ${primaryKey.length === 1 && typeof (config.primaryKey ?? config.primary_key) === "string" ? primaryKey[0] : `(${primaryKey.join(", ")})`}`,
      );
    if (partitionBy.length > 0) clauses.push(`PARTITION BY (${partitionBy.join(", ")})`);
    if (typeof ttlValue === "string" && ttlValue.trim().length > 0) clauses.push(`TTL ${ttlValue.trim()}`);
    const tableSettings = this.clickhouseSettingsClause(config.settings, "settings");
    return ` ${clauses.join(" ")}${tableSettings}`;
  }

  private clickhouseViewSecurityClause(modelConfig?: ModelConfig): string {
    const configured = modelConfig?.sqlSecurity ?? modelConfig?.sql_security;
    if (configured === undefined || configured === null) return "";
    if (typeof configured !== "string") throw new DbtError("ClickHouse view sql_security must be definer or invoker", { code: "INVALID_MODEL_CONFIG" });
    const mode = configured.trim().toLowerCase();
    if (mode === "invoker") return "SQL SECURITY INVOKER";
    if (mode === "definer") {
      const definerValue = modelConfig?.definer;
      const definer = typeof definerValue === "string" ? definerValue.trim() : "";
      if (!definer) throw new DbtError("ClickHouse view sql_security=definer requires a non-empty definer", { code: "INVALID_MODEL_CONFIG" });
      return `DEFINER = ${definer} SQL SECURITY DEFINER`;
    }
    throw new DbtError("ClickHouse view sql_security must be definer or invoker", { code: "INVALID_MODEL_CONFIG" });
  }

  private async clickhouseIndexProjectionClauses(modelConfig?: ModelConfig): Promise<string[]> {
    const indexValue = modelConfig?.indexes;
    const projectionValue = modelConfig?.projections;
    const indexes = indexValue === undefined || indexValue === null ? [] : indexValue;
    const projections = projectionValue === undefined || projectionValue === null ? [] : projectionValue;
    if (!Array.isArray(indexes)) throw new DbtError("ClickHouse indexes must be a list of mappings", { code: "INVALID_MODEL_CONFIG" });
    if (!Array.isArray(projections)) throw new DbtError("ClickHouse projections must be a list of mappings", { code: "INVALID_MODEL_CONFIG" });

    const clauses: string[] = [];
    for (const [index, value] of indexes.entries()) {
      const item = mapping(value);
      const name = stringValue(item.name)?.trim();
      const definition = stringValue(item.definition)?.trim();
      if (!name || !definition)
        throw new DbtError(`ClickHouse index ${index + 1} requires non-empty name and definition values`, { code: "INVALID_MODEL_CONFIG" });
      clauses.push(`ADD INDEX ${this.quote(name)} ${definition}`);
    }

    const projectionNames = new Set<string>();
    const projectionDetails = projections.map((value, index) => {
      const item = mapping(value);
      const name = stringValue(item.name)?.trim();
      if (!name) throw new DbtError(`ClickHouse projection ${index + 1} requires a non-empty name`, { code: "INVALID_MODEL_CONFIG" });
      const nameKey = name.toLowerCase();
      if (projectionNames.has(nameKey))
        throw new DbtError(`ClickHouse projection ${JSON.stringify(name)} is configured more than once`, { code: "INVALID_MODEL_CONFIG" });
      projectionNames.add(nameKey);

      const queryValue = item.query;
      const query = typeof queryValue === "string" ? queryValue.trim() : "";
      if (queryValue !== undefined && queryValue !== null && typeof queryValue !== "string") {
        throw new DbtError(`ClickHouse projection ${JSON.stringify(name)} query must be a SQL expression`, { code: "INVALID_MODEL_CONFIG" });
      }
      const indexValue = item.index;
      const indexColumns =
        typeof indexValue === "string"
          ? [indexValue.trim()].filter(Boolean)
          : Array.isArray(indexValue) && indexValue.every((column) => typeof column === "string")
            ? indexValue.map((column: string) => column.trim()).filter(Boolean)
            : [];
      if (indexValue !== undefined && indexValue !== null && indexColumns.length === 0) {
        throw new DbtError(`ClickHouse projection ${JSON.stringify(name)} index must be a non-empty string or list of strings`, {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      if (query && indexColumns.length > 0)
        throw new DbtError(`Projection ${JSON.stringify(name)} cannot specify both query and index`, { code: "INVALID_MODEL_CONFIG" });
      if (!query && indexColumns.length === 0)
        throw new DbtError(`Projection ${JSON.stringify(name)} must specify either query or index`, { code: "INVALID_MODEL_CONFIG" });
      return { name, query, indexColumns };
    });

    const serverVersion = projectionDetails.some((projection) => projection.indexColumns.length > 0) ? await this.clickhouseServerVersion() : undefined;
    for (const projection of projectionDetails) {
      const name = this.quote(projection.name);
      if (projection.query) {
        clauses.push(`ADD PROJECTION ${name} (${projection.query})`);
      } else {
        const columns = projection.indexColumns.join(", ");
        const indexExpression = projection.indexColumns.length > 1 ? `(${columns})` : columns;
        const basicProjectionSupported = this.clickhouseVersionAtLeast(serverVersion!, "26.1.1.1");
        clauses.push(
          basicProjectionSupported
            ? `ADD PROJECTION ${name} INDEX ${indexExpression} TYPE basic`
            : `ADD PROJECTION ${name} (SELECT _part_offset ORDER BY ${columns})`,
        );
      }
    }
    return clauses;
  }

  private async clickhouseServerVersion(): Promise<string> {
    if (!this.clickhouseServerVersionPromise) {
      this.clickhouseServerVersionPromise = this.execute("SELECT version()", { fetch: true })
        .then((result) => {
          const version = stringValue(result.rows[0]?.[0])?.trim();
          if (!version) throw new DbtError("ClickHouse did not return a server version", { code: "CLICKHOUSE_VERSION_UNAVAILABLE" });
          return version;
        })
        .catch((error: unknown) => {
          this.clickhouseServerVersionPromise = undefined;
          throw error;
        });
    }
    return this.clickhouseServerVersionPromise;
  }

  private clickhouseVersionAtLeast(version: string, minimum: string): boolean {
    const parts = (value: string): number[] => {
      const match = /\d+(?:\.\d+){1,3}/.exec(value);
      if (!match) throw new DbtError(`Could not parse ClickHouse server version ${JSON.stringify(value)}`, { code: "CLICKHOUSE_VERSION_UNAVAILABLE" });
      return match[0].split(".").map((part) => Number(part));
    };
    const actual = parts(version);
    const expected = parts(minimum);
    for (let index = 0; index < Math.max(actual.length, expected.length); index += 1) {
      const actualPart = actual[index] ?? 0;
      const expectedPart = expected[index] ?? 0;
      if (actualPart !== expectedPart) return actualPart > expectedPart;
    }
    return true;
  }

  private clickhouseColumnOptions(column?: Pick<DbtModelContract["columns"][number], "codec" | "ttl">): string {
    if (!column) return "";
    let suffix = "";
    if (column.codec !== undefined) {
      if (!column.codec.trim()) throw new DbtError("ClickHouse column codec must be a non-empty expression", { code: "INVALID_MODEL_CONTRACT" });
      suffix += ` CODEC(${column.codec.trim()})`;
    }
    if (column.ttl !== undefined) {
      if (!column.ttl.trim()) throw new DbtError("ClickHouse column ttl must be a non-empty expression", { code: "INVALID_MODEL_CONTRACT" });
      suffix += ` TTL ${column.ttl.trim()}`;
    }
    return suffix;
  }

  private clickhouseQuerySettings(modelConfig?: ModelConfig): string {
    return this.clickhouseSettingsClause(this.clickhouseEffectiveQuerySettings(modelConfig), "query_settings");
  }

  private async clickhouseOnClusterClause(relation: RelationParts, modelConfig?: ModelConfig | Record<string, unknown>): Promise<string> {
    const target = this.profile?.target;
    const cluster = stringValue(target?.cluster)?.trim();
    if (!cluster || enabled(modelConfig?.disableOnCluster ?? modelConfig?.disable_on_cluster)) return "";
    const modelEngine = stringValue(modelConfig?.engine)?.trim();
    if (modelEngine && /^replicated\b/i.test(modelEngine)) return "";
    const configuredEngine = stringValue(target?.database_engine)?.trim();
    if (configuredEngine && /^replicated\b/i.test(configuredEngine)) return "";
    const database = relation.schema ?? this.defaultSchema();
    if (database) {
      let engine = this.clickhouseDatabaseEngineCache.get(database);
      if (!this.clickhouseDatabaseEngineCache.has(database)) {
        try {
          const result = await this.execute(`SELECT engine FROM system.databases WHERE name = ${stringLiteral(database)} LIMIT 1`, { fetch: true });
          engine = stringValue(result.rows[0]?.[0])?.trim() ?? null;
          this.clickhouseDatabaseEngineCache.set(database, engine);
        } catch {
          // Keep cluster DDL available when the current user cannot inspect system.databases.
        }
      }
      if (engine && /^replicated\b/i.test(engine)) return "";
    }
    return ` ON CLUSTER ${stringLiteral(cluster)}`;
  }

  private clickhouseDictionaryDdl(relation: RelationParts, sql: string, config: ModelConfig, clusterClause: string): string {
    const fieldsValue = config.fields;
    if (!Array.isArray(fieldsValue) || fieldsValue.length === 0) {
      throw new DbtError("ClickHouse dictionary fields must be a non-empty list of [name, data_type] pairs", { code: "INVALID_MODEL_CONFIG" });
    }
    const fields = fieldsValue.map((field, index) => {
      if (!Array.isArray(field) || field.length !== 2 || field.some((part) => typeof part !== "string" || part.trim().length === 0)) {
        throw new DbtError(`ClickHouse dictionary fields[${index}] must be a [name, data_type] pair of non-empty strings`, { code: "INVALID_MODEL_CONFIG" });
      }
      return `${field[0]!.trim()} ${field[1]!.trim()}`;
    });

    const primaryKeyValue = config.primary_key ?? config.primaryKey;
    let primaryKey = "";
    if (primaryKeyValue !== undefined && primaryKeyValue !== null) {
      if (typeof primaryKeyValue === "string") {
        const value = primaryKeyValue.trim();
        if (value) primaryKey = `PRIMARY KEY ${value}`;
      } else if (Array.isArray(primaryKeyValue) && primaryKeyValue.every((entry) => typeof entry === "string")) {
        const values = primaryKeyValue.map((entry: string) => entry.trim()).filter((entry: string) => entry.length > 0);
        if (values.length > 0) primaryKey = `PRIMARY KEY (${values.join(", ")})`;
      } else {
        throw new DbtError("ClickHouse dictionary primary_key must be a SQL expression or a list of SQL expressions", { code: "INVALID_MODEL_CONFIG" });
      }
    }

    const layout = stringValue(config.layout)?.trim();
    if (!layout) throw new DbtError("ClickHouse dictionary layout must be a non-empty SQL expression", { code: "INVALID_MODEL_CONFIG" });
    const sourceTypeValue = config.source_type ?? config.sourceType;
    const sourceType =
      sourceTypeValue === undefined || sourceTypeValue === null
        ? "clickhouse"
        : typeof sourceTypeValue === "string"
          ? sourceTypeValue.trim().toLowerCase()
          : "";
    if (sourceType !== "clickhouse" && sourceType !== "http") {
      throw new DbtError("ClickHouse dictionary source_type must be clickhouse or http", { code: "INVALID_MODEL_CONFIG" });
    }

    const source = sourceType === "http" ? this.clickhouseDictionaryHttpSource(config) : this.clickhouseDictionaryClickhouseSource(sql, config);
    const lifetime = this.clickhouseDictionaryClause(config.lifetime, "lifetime");
    const range = this.clickhouseDictionaryClause(config.range, "range");
    const sharedSettings =
      stringValue(this.profile?.target.database_engine)?.trim().toLowerCase() === "shared" ? " SETTINGS(select_sequential_consistency = 1)" : "";
    return [
      `CREATE OR REPLACE DICTIONARY ${this.renderRelation(relation)}${clusterClause} (`,
      `  ${fields.join(",\n  ")}`,
      ")",
      primaryKey,
      `SOURCE(${source})`,
      `LAYOUT(${layout})`,
      lifetime ? `LIFETIME(${lifetime})` : "",
      range ? `RANGE(${range})` : "",
      sharedSettings,
    ]
      .filter((part) => part.length > 0)
      .join("\n");
  }

  private clickhouseDictionaryHttpSource(config: ModelConfig): string {
    const url = stringValue(config.url)?.trim();
    const format = stringValue(config.format)?.trim();
    if (!url || !format) {
      throw new DbtError("ClickHouse HTTP dictionaries require non-empty url and format values", { code: "INVALID_MODEL_CONFIG" });
    }
    return `HTTP(URL ${stringLiteral(url)} FORMAT ${stringLiteral(format)})`;
  }

  private clickhouseDictionaryClickhouseSource(sql: string, config: ModelConfig): string {
    const overridesValue = config.connection_overrides ?? config.connectionOverrides;
    if (overridesValue !== undefined && overridesValue !== null && (typeof overridesValue !== "object" || Array.isArray(overridesValue))) {
      throw new DbtError("ClickHouse dictionary connection_overrides must be a mapping", { code: "INVALID_MODEL_CONFIG" });
    }
    const overrides = mapping(overridesValue);
    const keys = ["host", "port", "user", "password", "database"] as const;
    const unknownKeys = Object.keys(overrides).filter((key) => !keys.includes(key as (typeof keys)[number]));
    if (unknownKeys.length > 0) {
      throw new DbtError(`ClickHouse dictionary connection_overrides contains unsupported keys: ${unknownKeys.join(", ")}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const target = this.profile?.target ?? {};
    const values: Record<(typeof keys)[number], string | undefined> = {
      host: stringValue(target.host),
      port: stringValue(target.port),
      user: stringValue(target.user),
      password: stringValue(target.password),
      database: stringValue(target.schema ?? target.database ?? this.profile?.schema),
    };
    for (const key of keys) {
      if (!Object.hasOwn(overrides, key)) continue;
      const override = overrides[key];
      if (typeof override !== "string" && typeof override !== "number") {
        throw new DbtError(`ClickHouse dictionary connection_overrides.${key} must be a string or number`, { code: "INVALID_MODEL_CONFIG" });
      }
      const rendered = String(override).trim();
      values[key] = rendered.length > 0 ? rendered : undefined;
    }
    if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) < 1 || Number(values.port) > 65535)) {
      throw new DbtError("ClickHouse dictionary connection_overrides.port must be an integer between 1 and 65535", { code: "INVALID_MODEL_CONFIG" });
    }
    const connection = [
      values.host ? `host ${stringLiteral(values.host)}` : "",
      values.port ? `port ${values.port}` : "",
      values.user ? `user ${stringLiteral(values.user)}` : "",
      values.password ? `password ${stringLiteral(values.password)}` : "",
      values.database ? `db ${stringLiteral(values.database)}` : "",
    ].filter((part) => part.length > 0);
    const tableValue = config.table;
    let sourceTable: string;
    if (tableValue !== undefined && tableValue !== null) {
      if (typeof tableValue !== "string" || tableValue.trim().length === 0) {
        throw new DbtError("ClickHouse dictionary table must be a non-empty string", { code: "INVALID_MODEL_CONFIG" });
      }
      sourceTable = `table ${stringLiteral(tableValue.trim())}`;
    } else {
      sourceTable = `query ${clickhouseDoubleQuotedString(sql)}`;
    }
    const updateFieldValue = config.update_field ?? config.updateField;
    let updateField = "";
    if (updateFieldValue !== undefined && updateFieldValue !== null) {
      if (typeof updateFieldValue !== "string" || updateFieldValue.trim().length === 0) {
        throw new DbtError("ClickHouse dictionary update_field must be a non-empty string", { code: "INVALID_MODEL_CONFIG" });
      }
      updateField = `update_field ${stringLiteral(updateFieldValue.trim())}`;
    }
    const updateLagValue = config.update_lag ?? config.updateLag;
    let updateLag = "";
    if (updateLagValue !== undefined && updateLagValue !== null) {
      const value = String(updateLagValue).trim();
      if (!/^\d+(?:\.\d+)?$/.test(value)) {
        throw new DbtError("ClickHouse dictionary update_lag must be a non-negative number of seconds", { code: "INVALID_MODEL_CONFIG" });
      }
      updateLag = `update_lag ${value}`;
    }
    return `CLICKHOUSE(${[...connection, sourceTable, updateField, updateLag].filter((part) => part.length > 0).join(" ")})`;
  }

  private clickhouseDictionaryClause(value: unknown, name: "lifetime" | "range"): string {
    if (value === undefined || value === null || value === false || value === "") return "";
    if (typeof value !== "string" && typeof value !== "number") {
      throw new DbtError(`ClickHouse dictionary ${name} must be a SQL expression`, { code: "INVALID_MODEL_CONFIG" });
    }
    const rendered = String(value).trim();
    return rendered.length > 0 ? rendered : "";
  }

  private clickhouseDistributedLocalRelation(relation: RelationParts): RelationParts {
    const target = this.profile?.target ?? {};
    const suffixValue = target.local_suffix ?? target.localSuffix;
    const prefixValue = target.local_db_prefix ?? target.localDbPrefix;
    if (suffixValue !== undefined && typeof suffixValue !== "string") {
      throw new DbtError("ClickHouse local_suffix must be a string", { code: "INVALID_PROFILE" });
    }
    if (prefixValue !== undefined && typeof prefixValue !== "string") {
      throw new DbtError("ClickHouse local_db_prefix must be a string", { code: "INVALID_PROFILE" });
    }
    const schema = relation.schema ?? this.defaultSchema() ?? "default";
    const localRelation = {
      ...relation,
      schema: `${prefixValue ?? ""}${schema}`,
      identifier: `${relation.identifier}${suffixValue ?? "_local"}`,
    };
    if (localRelation.schema === schema && localRelation.identifier === relation.identifier) {
      throw new DbtError("ClickHouse distributed local tables must use a different schema or local_suffix", { code: "INVALID_PROFILE" });
    }
    return localRelation;
  }

  private clickhouseEffectiveQuerySettings(modelConfig?: ModelConfig): Record<string, unknown> {
    const profileSettingsValue = this.profile?.target.custom_settings ?? this.profile?.target.customSettings;
    const modelSettingsValue = modelConfig?.querySettings ?? modelConfig?.query_settings;
    this.clickhouseSettingsClause(profileSettingsValue, "custom_settings");
    this.clickhouseSettingsClause(modelSettingsValue, "query_settings");
    const settings: Record<string, unknown> = {};
    for (const value of [mapping(profileSettingsValue), mapping(modelSettingsValue)]) {
      for (const [key, entry] of Object.entries(value)) {
        const existingKey = Object.keys(settings).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
        if (existingKey) delete settings[existingKey];
        settings[key] = entry;
      }
    }
    if (
      stringValue(this.profile?.target.database_engine)?.trim().toLowerCase() === "shared" &&
      !Object.keys(settings).some((key) => key.toLowerCase() === "select_sequential_consistency")
    ) {
      settings.select_sequential_consistency = 1;
    }
    const distributedSyncKey = Object.keys(settings).find((key) => key.toLowerCase() === "insert_distributed_sync");
    if (distributedSyncKey && ["1", "true"].includes(String(settings[distributedSyncKey]).trim().toLowerCase())) {
      settings[distributedSyncKey] = 1;
    }
    return settings;
  }

  private async clickhouseRequireDistributedSettings(modelConfig?: ModelConfig): Promise<string> {
    const cluster = stringValue(this.profile?.target.cluster)?.trim();
    if (!cluster) {
      throw new DbtError("ClickHouse distributed materializations require cluster in the profile", { code: "INVALID_DISTRIBUTED_MATERIALIZATION" });
    }
    if (enabled(modelConfig?.disableOnCluster ?? modelConfig?.disable_on_cluster)) {
      throw new DbtError("ClickHouse distributed materializations cannot use disable_on_cluster", { code: "INVALID_DISTRIBUTED_MATERIALIZATION" });
    }
    const configuredSync = Object.entries(this.clickhouseEffectiveQuerySettings(modelConfig)).find(
      ([key]) => key.toLowerCase() === "insert_distributed_sync",
    )?.[1];
    const isEnabled = (value: unknown): boolean =>
      value === true || value === 1 || (typeof value === "string" && ["1", "true"].includes(value.trim().toLowerCase()));
    let syncEnabled = isEnabled(configuredSync);
    if (configuredSync === undefined) {
      try {
        const result = await this.execute("SELECT value FROM system.settings WHERE name = 'insert_distributed_sync' LIMIT 1", { fetch: true });
        syncEnabled = isEnabled(result.rows[0]?.[0]);
      } catch {
        syncEnabled = false;
      }
    }
    if (!syncEnabled) {
      throw new DbtError("ClickHouse distributed materializations require insert_distributed_sync=1 in the profile custom_settings or model query_settings", {
        code: "INVALID_DISTRIBUTED_MATERIALIZATION",
      });
    }
    return cluster;
  }

  private async clickhouseDistributedTableDdl(
    relation: RelationParts,
    localRelation: RelationParts,
    cluster: string,
    modelConfig?: ModelConfig,
  ): Promise<string> {
    const shardingValue = modelConfig?.sharding_key ?? modelConfig?.shardingKey;
    if (shardingValue !== undefined && shardingValue !== null && typeof shardingValue !== "string") {
      throw new DbtError("ClickHouse sharding_key must be a SQL expression", { code: "INVALID_MODEL_CONFIG" });
    }
    const sharding = typeof shardingValue === "string" && shardingValue.trim().length > 0 ? shardingValue.trim() : "rand()";
    const clusterClause = await this.clickhouseOnClusterClause(relation);
    return `CREATE OR REPLACE TABLE ${this.renderRelation(relation)}${clusterClause} AS ${this.renderRelation(localRelation)} ENGINE = Distributed(${stringLiteral(cluster)}, ${stringLiteral(localRelation.schema ?? "default")}, ${stringLiteral(localRelation.identifier)}, ${sharding})`;
  }

  private async clickhouseDropDistributedTable(relation: RelationParts, modelConfig?: ModelConfig): Promise<void> {
    const clusterClause = await this.clickhouseOnClusterClause(relation, modelConfig);
    await this.execute(`DROP TABLE IF EXISTS ${this.renderRelation(relation)}${clusterClause}`);
  }

  private async clickhouseRenameDistributedTable(from: RelationParts, to: RelationParts, modelConfig?: ModelConfig): Promise<void> {
    if ((from.schema ?? this.defaultSchema()) !== (to.schema ?? this.defaultSchema())) {
      throw new DbtError("ClickHouse distributed relation renames must stay in the same database", { code: "UNSUPPORTED_RELATION_RENAME" });
    }
    const clusterClause = await this.clickhouseOnClusterClause(from, modelConfig);
    await this.execute(`RENAME TABLE ${this.renderRelation(from)} TO ${this.renderRelation(to)}${clusterClause}`);
  }

  private async createClickhouseDistributedStage(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    cluster: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
  }): Promise<{ relation: RelationParts; localRelation: RelationParts; columns: DbtAdapterColumn[] }> {
    const localRelation = this.clickhouseTemporaryRelation(options.localRelation, "distributed_new_data");
    const relation = this.clickhouseTemporaryRelation(options.relation, "distributed_new_data");
    try {
      const localClusterClause = await this.clickhouseOnClusterClause(localRelation, options.modelConfig);
      const columns = await this.createClickhouseEmptyTableFromQuery(
        localRelation,
        options.sql,
        options.modelConfig,
        options.contract,
        options.sqlHeader,
        localClusterClause,
      );
      await this.execute(await this.clickhouseDistributedTableDdl(relation, localRelation, options.cluster, options.modelConfig));
      const columnList = columns.map((column) => this.quote(column.name)).join(", ");
      await this.execute(
        withSqlHeader(
          options.sqlHeader,
          `INSERT INTO ${this.renderRelation(relation)} (${columnList})\n${options.sql}${this.clickhouseQuerySettings(options.modelConfig)}`,
        ),
      );
      return { relation, localRelation, columns };
    } catch (error) {
      await this.clickhouseDropDistributedTable(relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(localRelation, options.modelConfig).catch(() => undefined);
      throw error;
    }
  }

  private async replaceClickhouseDistributedLocalTable(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    stagedLocalRelation: RelationParts;
    cluster: string;
    modelConfig: ModelConfig;
  }): Promise<void> {
    const backup = this.clickhouseTemporaryRelation(options.localRelation, "distributed_backup");
    const existingLocal = await this.getRelationMetadata(options.localRelation);
    let existingMoved = false;
    let stagedMoved = false;
    try {
      if (existingLocal && existingLocal.type !== "table") {
        await this.dropRelation(options.localRelation, options.modelConfig);
      } else if (existingLocal) {
        await this.clickhouseRenameDistributedTable(options.localRelation, backup, options.modelConfig);
        existingMoved = true;
      }
      await this.clickhouseRenameDistributedTable(options.stagedLocalRelation, options.localRelation, options.modelConfig);
      stagedMoved = true;

      const existingProxy = await this.getRelationMetadata(options.relation);
      if (existingProxy && existingProxy.type !== "table") await this.dropRelation(options.relation);
      await this.execute(await this.clickhouseDistributedTableDdl(options.relation, options.localRelation, options.cluster, options.modelConfig));
      stagedMoved = false;
    } catch (error) {
      if (stagedMoved)
        await this.clickhouseRenameDistributedTable(options.localRelation, options.stagedLocalRelation, options.modelConfig).catch(() => undefined);
      if (existingMoved) await this.clickhouseRenameDistributedTable(backup, options.localRelation, options.modelConfig).catch(() => undefined);
      throw error;
    }
    if (existingMoved) await this.clickhouseDropDistributedTable(backup, options.modelConfig).catch(() => undefined);
  }

  private async createClickhouseDistributedTable(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    modelConfig: ModelConfig;
    cluster: string;
    sqlHeader?: string;
    contract?: DbtModelContract;
  }): Promise<void> {
    const staged = await this.createClickhouseDistributedStage(options);
    try {
      await this.replaceClickhouseDistributedLocalTable({
        relation: options.relation,
        localRelation: options.localRelation,
        stagedLocalRelation: staged.localRelation,
        cluster: options.cluster,
        modelConfig: options.modelConfig,
      });
    } finally {
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.localRelation, options.modelConfig).catch(() => undefined);
    }
  }

  private async createClickhouseDistributedIncremental(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    modelConfig: ModelConfig;
    cluster: string;
    sqlHeader?: string;
    contract?: DbtModelContract;
    incrementalStrategy?: string;
    onSchemaChange?: string;
    uniqueKey?: string | string[];
    fullRefresh: boolean;
    renderIncrementalStrategySql?: DbtIncrementalStrategySqlRenderer;
  }): Promise<void> {
    if (options.renderIncrementalStrategySql) {
      throw new DbtError("ClickHouse distributed_incremental does not support custom incremental strategy macros", {
        code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
      });
    }
    const rawKeys = typeof options.uniqueKey === "string" ? [options.uniqueKey] : (options.uniqueKey ?? []);
    const keys = rawKeys.map((key) => key.trim()).filter((key) => key.length > 0);
    const hasUniqueKey = keys.length > 0;
    const insertsOnly = enabled(options.modelConfig.insertsOnly ?? options.modelConfig.inserts_only);
    const defaultStrategy = hasUniqueKey ? (this.clickhouseUsesLightweightDeletes ? "delete_insert" : "legacy") : "append";
    const requested = options.incrementalStrategy ?? defaultStrategy;
    const normalized = requested === "default" ? defaultStrategy : requested.replaceAll("+", "_");
    const strategy = insertsOnly ? "append" : normalized;
    if (!["legacy", "append", "delete_insert", "insert_overwrite"].includes(strategy)) {
      throw new DbtError(`ClickHouse distributed_incremental strategy ${JSON.stringify(requested)} is not supported`, {
        code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
      });
    }
    if (strategy === "legacy" && !hasUniqueKey) {
      throw new DbtError("ClickHouse distributed_incremental legacy strategy requires a non-empty unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    if (strategy === "delete_insert" && !hasUniqueKey) {
      throw new DbtError("ClickHouse distributed_incremental delete+insert strategy requires a non-empty unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    if (strategy === "delete_insert" && !this.clickhouseHasLightweightDeletes) {
      throw new DbtError(
        "ClickHouse distributed_incremental delete+insert requires lightweight deletes; enable use_lw_deletes in the profile or allow_experimental_lightweight_delete on the server",
        { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" },
      );
    }
    const partitionValue = options.modelConfig.partitionBy ?? options.modelConfig.partition_by;
    if (strategy === "insert_overwrite") {
      if (this.clickhouseSqlExpressions(partitionValue, "partition_by").length === 0) {
        throw new DbtError("ClickHouse distributed_incremental insert_overwrite requires a non-empty partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      if (hasUniqueKey)
        throw new DbtError("ClickHouse distributed_incremental insert_overwrite does not support unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
    }

    const incrementalPredicates = resolveIncrementalPredicates(options.modelConfig);
    if (!insertsOnly && incrementalPredicates.length > 0 && strategy !== "delete_insert") {
      throw new DbtError(`ClickHouse distributed_incremental incremental_predicates are only supported with delete+insert, not ${JSON.stringify(strategy)}`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const schemaChangeValue = options.onSchemaChange ?? stringValue(options.modelConfig.onSchemaChange ?? options.modelConfig.on_schema_change) ?? "ignore";
    const schemaChange = schemaChangeValue.toLowerCase();
    if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange)) {
      throw new DbtError(`clickhouse schema change mode ${JSON.stringify(schemaChange)} is not supported`, { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
    }

    const targetMetadata = await this.getRelationMetadata(options.relation);
    const localMetadata = await this.getRelationMetadata(options.localRelation);
    if (options.fullRefresh || targetMetadata?.type !== "table" || localMetadata?.type !== "table") {
      await this.createClickhouseDistributedTable(options);
      return;
    }

    const sourceColumns = await this.getColumnsInQuery(options.sql, options.sqlHeader);
    const targetColumns = await this.getColumnsInRelation(options.localRelation);
    const clusterClause = await this.clickhouseOnClusterClause(options.localRelation, options.modelConfig);
    const columns = await this.reconcileIncrementalColumns(options.localRelation, sourceColumns, targetColumns, schemaChange, clusterClause, options.contract);
    const reconciledTargetColumns = await this.getColumnsInRelation(options.localRelation);
    const schemaChanged =
      JSON.stringify(targetColumns.map((column) => [column.name.toLowerCase(), column.type.toLowerCase()]).sort()) !==
      JSON.stringify(reconciledTargetColumns.map((column) => [column.name.toLowerCase(), column.type.toLowerCase()]).sort());
    if (schemaChanged) {
      await this.execute(await this.clickhouseDistributedTableDdl(options.relation, options.localRelation, options.cluster, options.modelConfig));
    }
    if (["legacy", "delete_insert"].includes(strategy)) {
      for (const key of keys) {
        if (
          !columns.some((column) => column.name.toLowerCase() === key.toLowerCase()) ||
          !reconciledTargetColumns.some((column) => column.name.toLowerCase() === key.toLowerCase())
        ) {
          throw new DbtError(`ClickHouse distributed_incremental unique_key ${JSON.stringify(key)} must exist in the model query and target table`, {
            code: "INVALID_INCREMENTAL_CONFIG",
          });
        }
      }
    }
    if (strategy === "append") {
      const columnList = columns.map((column) => this.quote(column.name)).join(", ");
      const selectedColumns = columns.map((column) => `dbt_source.${this.quote(column.name)}`).join(", ");
      await this.execute(
        withSqlHeader(
          options.sqlHeader,
          `INSERT INTO ${this.renderRelation(options.relation)} (${columnList})\nSELECT ${selectedColumns} FROM (${options.sql}) AS dbt_source${this.clickhouseQuerySettings(options.modelConfig)}`,
        ),
      );
    } else if (strategy === "delete_insert") {
      await this.clickhouseDistributedDeleteInsert({ ...options, keys, columns, incrementalPredicates });
    } else if (strategy === "insert_overwrite") {
      await this.clickhouseDistributedInsertOverwrite(options);
    } else {
      await this.clickhouseDistributedLegacyIncremental({ ...options, keys, columns });
    }
  }

  private async clickhouseDistributedDeleteInsert(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    cluster: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
    keys: string[];
    columns: DbtAdapterColumn[];
    incrementalPredicates: string[];
  }): Promise<void> {
    const staged = await this.createClickhouseDistributedStage(options);
    try {
      const keyList = options.keys.map((key) => this.quote(key)).join(", ");
      const keyTuple = `(${keyList})`;
      const filters = options.incrementalPredicates.map((predicate) => `AND (${predicate})`).join(" ");
      const localClusterClause = await this.clickhouseOnClusterClause(options.localRelation, options.modelConfig);
      await this.execute(
        `DELETE FROM ${this.renderRelation(options.localRelation)}${localClusterClause} WHERE ${keyTuple} IN (SELECT ${keyList} FROM ${this.renderRelation(staged.relation)}) ${filters}${this.clickhouseQuerySettings(options.modelConfig)}`.trim(),
      );
      const columnList = options.columns.map((column) => this.quote(column.name)).join(", ");
      await this.execute(
        `INSERT INTO ${this.renderRelation(options.relation)} (${columnList})\nSELECT ${columnList} FROM ${this.renderRelation(staged.relation)}${this.clickhouseQuerySettings(options.modelConfig)}`,
      );
    } finally {
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.localRelation, options.modelConfig).catch(() => undefined);
    }
  }

  private async clickhouseDistributedInsertOverwrite(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    cluster: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
  }): Promise<void> {
    const staged = await this.createClickhouseDistributedStage(options);
    try {
      const database = staged.localRelation.schema ?? this.defaultSchema() ?? "default";
      const partitions = await this.execute(
        `SELECT DISTINCT partition_id FROM cluster(${stringLiteral(options.cluster)}, system.parts) WHERE active AND database = ${stringLiteral(database)} AND table = ${stringLiteral(staged.localRelation.identifier)}`,
        { fetch: true },
      );
      const partitionIds = [
        ...new Set(
          partitions.rows
            .map((row) => row[0])
            .filter((value) => value !== null && value !== undefined)
            .map((value) => String(value)),
        ),
      ];
      const localClusterClause = await this.clickhouseOnClusterClause(options.localRelation, options.modelConfig);
      for (const partitionId of partitionIds) {
        await this.execute(
          `ALTER TABLE ${this.renderRelation(options.localRelation)}${localClusterClause} REPLACE PARTITION ID ${stringLiteral(partitionId)} FROM ${this.renderRelation(staged.localRelation)}${this.clickhouseQuerySettings(options.modelConfig)}`,
        );
      }
    } finally {
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.localRelation, options.modelConfig).catch(() => undefined);
    }
  }

  private async clickhouseDistributedLegacyIncremental(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    cluster: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
    keys: string[];
    columns: DbtAdapterColumn[];
  }): Promise<void> {
    const staged = await this.createClickhouseDistributedStage(options);
    const intermediateLocal = this.clickhouseTemporaryRelation(options.localRelation, "distributed_intermediate");
    const intermediateProxy = this.clickhouseTemporaryRelation(options.relation, "distributed_intermediate");
    try {
      const clusterClause = await this.clickhouseOnClusterClause(intermediateLocal, options.modelConfig);
      await this.execute(`CREATE TABLE ${this.renderRelation(intermediateLocal)}${clusterClause} AS ${this.renderRelation(options.localRelation)}`);
      await this.execute(await this.clickhouseDistributedTableDdl(intermediateProxy, intermediateLocal, options.cluster, options.modelConfig));
      const existingColumns = await this.getColumnsInRelation(options.localRelation);
      const existingColumnList = existingColumns.map((column) => this.quote(column.name)).join(", ");
      const newColumnList = options.columns.map((column) => this.quote(column.name)).join(", ");
      const keyList = options.keys.map((key) => this.quote(key)).join(", ");
      const keyTuple = `(${keyList})`;
      await this.execute(
        `INSERT INTO ${this.renderRelation(intermediateProxy)} (${existingColumnList})\nSELECT ${existingColumnList} FROM ${this.renderRelation(options.relation)} WHERE ${keyTuple} NOT IN (SELECT ${keyList} FROM ${this.renderRelation(staged.relation)})${this.clickhouseQuerySettings(options.modelConfig)}`,
      );
      await this.execute(
        `INSERT INTO ${this.renderRelation(intermediateProxy)} (${newColumnList})\nSELECT ${newColumnList} FROM ${this.renderRelation(staged.relation)}${this.clickhouseQuerySettings(options.modelConfig)}`,
      );
      await this.clickhouseDropDistributedTable(intermediateProxy).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.replaceClickhouseDistributedLocalTable({
        relation: options.relation,
        localRelation: options.localRelation,
        stagedLocalRelation: intermediateLocal,
        cluster: options.cluster,
        modelConfig: options.modelConfig,
      });
    } finally {
      await this.clickhouseDropDistributedTable(intermediateProxy).catch(() => undefined);
      await this.clickhouseDropDistributedTable(intermediateLocal, options.modelConfig).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.localRelation, options.modelConfig).catch(() => undefined);
    }
  }

  private async createClickhouseTableFromQuery(
    relation: RelationParts,
    sql: string,
    modelConfig?: ModelConfig,
    contract?: DbtModelContract,
    sqlHeader?: string,
  ): Promise<DbtAdapterColumn[]> {
    const columns = await this.createClickhouseEmptyTableFromQuery(relation, sql, modelConfig, contract, sqlHeader);
    const target = this.renderRelation(relation);
    const columnList = columns.map((column) => this.quote(column.name)).join(", ");
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    await this.execute(withSqlHeader(sqlHeader, `INSERT INTO ${target} (${columnList})\n${sql}${querySettings}`));
    return columns;
  }

  private async createClickhouseEmptyTableFromQuery(
    relation: RelationParts,
    sql: string,
    modelConfig?: ModelConfig,
    contract?: DbtModelContract,
    sqlHeader?: string,
    clusterClause = "",
  ): Promise<DbtAdapterColumn[]> {
    const target = this.renderRelation(relation);
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    if (contract) {
      const queryColumns = await this.getColumnsInQuery(sql, sqlHeader);
      const expectedColumns = contract.columns.map((column) => column.name);
      if (
        queryColumns.length !== expectedColumns.length ||
        expectedColumns.some((name, index) => queryColumns[index]?.name.toLowerCase() !== name.toLowerCase())
      ) {
        throw new DbtError(`Model query columns do not match the enforced contract for ${relation.identifier}`, { code: "MODEL_CONTRACT_MISMATCH" });
      }
      await this.execute(`CREATE TABLE ${target}${clusterClause} (${renderContractTableSchema(this, contract)})${this.clickhouseTableConfig(modelConfig)}`);
    } else {
      await this.execute(
        withSqlHeader(sqlHeader, `CREATE TABLE ${target}${clusterClause}${this.clickhouseTableConfig(modelConfig)} EMPTY AS (\n${sql}\n)${querySettings}`),
      );
    }
    const indexProjectionClauses = await this.clickhouseIndexProjectionClauses(modelConfig);
    if (indexProjectionClauses.length > 0) {
      await this.execute(`ALTER TABLE ${target}${clusterClause}\n${indexProjectionClauses.join(",\n")}`);
    }
    const columns = await this.getColumnsInRelation(relation);
    if (columns.length === 0) throw new DbtError(`ClickHouse model ${relation.identifier} produced no table columns`, { code: "EMPTY_MODEL" });
    return columns;
  }

  private async createClickhouseMaterializedView(
    relation: RelationParts,
    sql: string,
    modelConfig: ModelConfig | undefined,
    fullRefresh: boolean | undefined,
    contract: DbtModelContract | undefined,
    onSchemaChange: string | undefined,
  ): Promise<void> {
    const config = modelConfig ?? {};
    const externalTarget = this.clickhouseMaterializedViewTarget(sql);
    const materializedViews = this.clickhouseMaterializedViewQueries(sql, externalTarget !== undefined);
    const refresh = this.clickhouseRefreshableConfig(config);
    const catchup = config.catchup === undefined ? true : config.catchup;
    if (typeof catchup !== "boolean") throw new DbtError("ClickHouse materialized_view catchup must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    if (contract) await this.validateClickhouseMaterializedViewContract(materializedViews[0]!.sql, contract, relation);
    await this.validateClickhouseRefreshableDependencies(refresh);

    if (externalTarget) {
      await this.createClickhouseExternalMaterializedView(
        relation,
        externalTarget,
        materializedViews[0]!.sql,
        refresh,
        catchup,
        fullRefresh === true,
        config,
        contract,
      );
      return;
    }

    const existingTarget = await this.getRelationMetadata(relation);
    if (existingTarget && existingTarget.type !== "table") {
      throw new DbtError(`ClickHouse materialized_view target ${relation.identifier} must be a table`, { code: "INVALID_MATERIALIZATION_STATE" });
    }
    if (!existingTarget || fullRefresh === true) {
      await this.replaceClickhouseMaterializedViewTarget(relation, materializedViews, refresh, catchup, config, contract, existingTarget !== null);
      return;
    }

    const schemaMode = onSchemaChange ?? stringValue(config.onSchemaChange ?? config.on_schema_change) ?? "ignore";
    if (schemaMode !== "ignore") {
      const sourceColumns = await this.getColumnsInQuery(materializedViews[0]!.sql);
      const targetColumns = await this.getColumnsInRelation(relation);
      await this.reconcileIncrementalColumns(relation, sourceColumns, targetColumns, schemaMode, "", contract);
    }
    for (const view of materializedViews) {
      const viewRelation = { ...relation, identifier: `${relation.identifier}_${view.name}` };
      const definition = await this.clickhouseMaterializedViewDefinition(viewRelation);
      if (!definition) {
        const metadata = await this.getRelationMetadata(viewRelation);
        if (metadata)
          throw new DbtError(`ClickHouse materialized view relation ${viewRelation.identifier} already exists as ${metadata.type}`, {
            code: "INVALID_MATERIALIZATION_STATE",
          });
        await this.createClickhouseMaterializedViewRelation(viewRelation, relation, view.sql, refresh, false, config);
      } else {
        await this.updateClickhouseMaterializedView(viewRelation, relation, view.sql, definition, refresh, config);
      }
    }
  }

  private clickhouseMaterializedViewTarget(sql: string): RelationParts | undefined {
    const match = /^[ \t]*--[ \t]*materialization_target_table:[ \t]*(.+?)[ \t]*$/gim.exec(sql);
    if (!match) return undefined;
    const parts = this.clickhouseQualifiedIdentifierParts((match[1] ?? "").replace(/;\s*$/, ""));
    if (parts.length === 2) return { schema: parts[0]!, identifier: parts[1]! };
    if (parts.length === 3) return { database: parts[0]!, schema: parts[1]!, identifier: parts[2]! };
    throw new DbtError(`ClickHouse materialization_target_table must use schema.table or database.schema.table, got ${JSON.stringify(match[1])}`, {
      code: "INVALID_MODEL_CONFIG",
    });
  }

  private clickhouseQualifiedIdentifierParts(value: string): string[] {
    const parts: string[] = [];
    let index = 0;
    while (index < value.length) {
      while (/\s/.test(value[index] ?? "")) index += 1;
      if (index >= value.length) break;
      const quote = value[index] === "`" || value[index] === '"' ? value[index] : undefined;
      let part = "";
      if (quote) {
        index += 1;
        let closed = false;
        while (index < value.length) {
          const character = value[index]!;
          if (character === quote) {
            if (value[index + 1] === quote) {
              part += quote;
              index += 2;
              continue;
            }
            index += 1;
            closed = true;
            break;
          }
          part += character;
          index += 1;
        }
        if (!closed) throw new DbtError(`Invalid ClickHouse relation ${JSON.stringify(value)}`, { code: "INVALID_MODEL_CONFIG" });
      } else {
        const start = index;
        while (index < value.length && value[index] !== ".") index += 1;
        part = value.slice(start, index).trim();
      }
      if (!part) throw new DbtError(`Invalid ClickHouse relation ${JSON.stringify(value)}`, { code: "INVALID_MODEL_CONFIG" });
      parts.push(part);
      while (/\s/.test(value[index] ?? "")) index += 1;
      if (index < value.length) {
        if (value[index] !== ".") throw new DbtError(`Invalid ClickHouse relation ${JSON.stringify(value)}`, { code: "INVALID_MODEL_CONFIG" });
        index += 1;
      }
    }
    return parts;
  }

  private clickhouseMaterializedViewQueries(sql: string, externalTarget: boolean): Array<{ name: string; sql: string }> {
    const source = cleanSql(externalTarget ? sql.replace(/^[ \t]*--[ \t]*materialization_target_table:[^\r\n]*\r?\n?/gim, "") : sql);
    if (externalTarget) {
      if (!source) throw new DbtError("ClickHouse materialized_view compiled to an empty query", { code: "EMPTY_MODEL" });
      return [{ name: "mv", sql: source }];
    }
    const markers = [...source.matchAll(/--\s*([^:\s]+):begin\b([\s\S]*?)--\s*([^:\s]+):end\b/g)];
    const beginCount = [...source.matchAll(/--\s*[^:\s]+:begin\b/g)].length;
    const endCount = [...source.matchAll(/--\s*[^:\s]+:end\b/g)].length;
    if (beginCount !== endCount || markers.length !== beginCount) {
      throw new DbtError("ClickHouse materialized_view markers must have matching --name:begin and --name:end comments", { code: "INVALID_MODEL_SQL" });
    }
    if (markers.length === 0) return [{ name: "mv", sql: source }];

    const firstMarkerIndex = markers[0]!.index ?? 0;
    const prefix = source.slice(0, firstMarkerIndex).trim();
    const cteMatch = /^(?:--[^\r\n]*\r?\n\s*)*(with\b[\s\S]*)$/i.exec(prefix);
    const leadingCtes = cteMatch?.[1]?.trim() ?? "";
    const ephemeralCtes = leadingCtes.includes("__dbt__cte__") ? leadingCtes : "";
    const modelCtes = leadingCtes && !ephemeralCtes ? leadingCtes : "";
    const seen = new Set<string>();
    return markers.map((marker) => {
      const name = marker[1] ?? "";
      if (name !== marker[3])
        throw new DbtError(`ClickHouse materialized_view marker ${JSON.stringify(name)} has a mismatched end marker`, { code: "INVALID_MODEL_SQL" });
      if (seen.has(name)) throw new DbtError(`ClickHouse materialized_view marker ${JSON.stringify(name)} is duplicated`, { code: "INVALID_MODEL_SQL" });
      seen.add(name);
      let viewSql = cleanSql(marker[2] ?? "");
      const sharedCtes = ephemeralCtes || modelCtes;
      if (sharedCtes && !viewSql.includes(sharedCtes)) {
        if (/^with\b/i.test(viewSql)) {
          const reason = ephemeralCtes ? "injected ephemeral models" : "model-level CTEs";
          const code = ephemeralCtes ? "UNSUPPORTED_EPHEMERAL_MATERIALIZATION" : "INVALID_MODEL_SQL";
          throw new DbtError(`ClickHouse materialized_view ${name} cannot combine ${reason} with its own WITH clause`, { code });
        }
        viewSql = `${sharedCtes}\n${viewSql}`;
      }
      if (!viewSql) throw new DbtError(`ClickHouse materialized_view marker ${JSON.stringify(name)} has an empty query`, { code: "EMPTY_MODEL" });
      return { name, sql: viewSql };
    });
  }

  private clickhouseRefreshableConfig(config: ModelConfig): {
    enabled: boolean;
    clause: string;
    append: boolean;
    dependencies: string[];
    validateDependencies: boolean;
  } {
    const value = config.refreshable;
    if (value === undefined || value === null || value === false)
      return { enabled: false, clause: "", append: false, dependencies: [], validateDependencies: false };
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new DbtError("ClickHouse refreshable must be a mapping with an interval", { code: "INVALID_MODEL_CONFIG" });
    }
    const refreshable = value as Record<string, unknown>;
    const interval = typeof refreshable.interval === "string" ? refreshable.interval.trim() : "";
    if (!interval) throw new DbtError("ClickHouse refreshable.interval must be a non-empty refresh schedule", { code: "INVALID_MODEL_CONFIG" });
    const randomize =
      refreshable.randomize === undefined || refreshable.randomize === null
        ? ""
        : typeof refreshable.randomize === "string"
          ? refreshable.randomize.trim()
          : "";
    if (refreshable.randomize !== undefined && refreshable.randomize !== null && !randomize) {
      throw new DbtError("ClickHouse refreshable.randomize must be a SQL interval expression", { code: "INVALID_MODEL_CONFIG" });
    }
    const dependencyValue = refreshable.depends_on;
    const dependencies =
      typeof dependencyValue === "string"
        ? [dependencyValue.trim()]
        : Array.isArray(dependencyValue) && dependencyValue.every((entry) => typeof entry === "string")
          ? dependencyValue.map((entry: string) => entry.trim())
          : dependencyValue === undefined || dependencyValue === null
            ? []
            : [];
    if (
      dependencyValue !== undefined &&
      dependencyValue !== null &&
      !(typeof dependencyValue === "string" || (Array.isArray(dependencyValue) && dependencyValue.every((entry) => typeof entry === "string")))
    ) {
      throw new DbtError("ClickHouse refreshable.depends_on must be a relation or list of relations", { code: "INVALID_MODEL_CONFIG" });
    }
    if (dependencies.some((dependency) => dependency.length === 0))
      throw new DbtError("ClickHouse refreshable.depends_on entries must be non-empty", { code: "INVALID_MODEL_CONFIG" });
    for (const [key, entry] of [
      ["append", refreshable.append],
      ["depends_on_validation", refreshable.depends_on_validation],
    ] as const) {
      if (entry !== undefined && typeof entry !== "boolean")
        throw new DbtError(`ClickHouse refreshable.${key} must be a boolean`, { code: "INVALID_MODEL_CONFIG" });
    }
    const append = refreshable.append === true;
    const validateDependencies = refreshable.depends_on_validation === true;
    const clauses = [`REFRESH ${interval}`];
    if (randomize) clauses.push(`RANDOMIZE FOR ${randomize}`);
    if (dependencies.length > 0) clauses.push(`DEPENDS ON ${dependencies.join(", ")}`);
    if (append) clauses.push("APPEND");
    return { enabled: true, clause: clauses.join(" "), append, dependencies, validateDependencies };
  }

  private async validateClickhouseMaterializedViewContract(sql: string, contract: DbtModelContract, relation: RelationParts): Promise<void> {
    const queryColumns = await this.getColumnsInQuery(sql);
    const expectedColumns = contract.columns.map((column) => column.name);
    if (
      queryColumns.length !== expectedColumns.length ||
      expectedColumns.some((name, index) => queryColumns[index]?.name.toLowerCase() !== name.toLowerCase())
    ) {
      throw new DbtError(`Model query columns do not match the enforced contract for ${relation.identifier}`, { code: "MODEL_CONTRACT_MISMATCH" });
    }
  }

  private async validateClickhouseRefreshableDependencies(refresh: { enabled: boolean; dependencies: string[]; validateDependencies: boolean }): Promise<void> {
    if (!refresh.enabled || !refresh.validateDependencies) return;
    for (const dependency of refresh.dependencies) {
      const parts = this.clickhouseQualifiedIdentifierParts(dependency);
      if (parts.length !== 2 && parts.length !== 3) {
        throw new DbtError(`ClickHouse refreshable dependency ${JSON.stringify(dependency)} must use schema.view or database.schema.view`, {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      const relation: RelationParts =
        parts.length === 2 ? { schema: parts[0]!, identifier: parts[1]! } : { database: parts[0]!, schema: parts[1]!, identifier: parts[2]! };
      const definition = await this.clickhouseMaterializedViewDefinition(relation);
      const header = definition?.slice(0, definition.search(/\bTO\b/i)) ?? "";
      if (!definition || !/\bREFRESH\b/i.test(header)) {
        throw new DbtError(`ClickHouse refreshable dependency ${JSON.stringify(dependency)} is not an existing refreshable materialized view`, {
          code: "INVALID_MODEL_CONFIG",
        });
      }
    }
  }

  private async replaceClickhouseMaterializedViewTarget(
    relation: RelationParts,
    views: Array<{ name: string; sql: string }>,
    refresh: { enabled: boolean; clause: string; append: boolean },
    catchup: boolean,
    config: ModelConfig,
    contract: DbtModelContract | undefined,
    replaceExisting: boolean,
  ): Promise<void> {
    const firstView = views[0];
    if (!firstView) throw new DbtError(`ClickHouse materialized_view ${relation.identifier} has no queries`, { code: "EMPTY_MODEL" });
    if (!replaceExisting) {
      try {
        if (catchup) await this.createClickhouseTableFromQuery(relation, firstView.sql, config, contract);
        else await this.createClickhouseEmptyTableFromQuery(relation, firstView.sql, config, contract);
        for (const view of views) {
          const viewRelation = { ...relation, identifier: `${relation.identifier}_${view.name}` };
          await this.createClickhouseMaterializedViewRelation(viewRelation, relation, view.sql, refresh, catchup, config);
        }
      } catch (error) {
        for (const view of views)
          await this.dropClickhouseMaterializedView({ ...relation, identifier: `${relation.identifier}_${view.name}` }).catch(() => undefined);
        await this.dropRelation(relation).catch(() => undefined);
        throw error;
      }
      return;
    }

    const staged = this.clickhouseTemporaryRelation(relation, "mv_target");
    const backup = this.clickhouseTemporaryRelation(relation, "mv_backup");
    const oldDefinitions = new Map<string, string>();
    for (const view of views) {
      const viewRelation = { ...relation, identifier: `${relation.identifier}_${view.name}` };
      const definition = await this.clickhouseMaterializedViewDefinition(viewRelation);
      if (definition) oldDefinitions.set(viewRelation.identifier, definition);
    }
    let targetBackedUp = false;
    let stagedPromoted = false;
    try {
      if (catchup) await this.createClickhouseTableFromQuery(staged, firstView.sql, config, contract);
      else await this.createClickhouseEmptyTableFromQuery(staged, firstView.sql, config, contract);
      for (const view of views) await this.dropClickhouseMaterializedView({ ...relation, identifier: `${relation.identifier}_${view.name}` });
      await this.renameRelation(relation, backup);
      targetBackedUp = true;
      await this.renameRelation(staged, relation);
      stagedPromoted = true;
      for (const view of views) {
        await this.createClickhouseMaterializedViewRelation(
          { ...relation, identifier: `${relation.identifier}_${view.name}` },
          relation,
          view.sql,
          refresh,
          catchup,
          config,
        );
      }
      await this.dropRelation(backup);
    } catch (error) {
      for (const view of views)
        await this.dropClickhouseMaterializedView({ ...relation, identifier: `${relation.identifier}_${view.name}` }).catch(() => undefined);
      if (stagedPromoted) await this.dropRelation(relation).catch(() => undefined);
      if (targetBackedUp) await this.renameRelation(backup, relation).catch(() => undefined);
      for (const definition of oldDefinitions.values()) await this.execute(definition).catch(() => undefined);
      throw error;
    } finally {
      await this.dropRelation(staged).catch(() => undefined);
    }
  }

  private async createClickhouseExternalMaterializedView(
    relation: RelationParts,
    target: RelationParts,
    sql: string,
    refresh: { enabled: boolean; clause: string; append: boolean },
    catchup: boolean,
    fullRefresh: boolean,
    config: ModelConfig,
    contract: DbtModelContract | undefined,
  ): Promise<void> {
    const targetMetadata = await this.getRelationMetadata(target);
    if (targetMetadata?.type !== "table") {
      throw new DbtError(`ClickHouse materialized_view target ${this.renderRelation(target)} must exist as a table before this model runs`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    const existingMetadata = await this.getRelationMetadata(relation);
    if (existingMetadata && existingMetadata.type !== "materialized_view") {
      throw new DbtError(`ClickHouse external materialized view ${relation.identifier} already exists as ${existingMetadata.type}`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    const definition = existingMetadata ? await this.clickhouseMaterializedViewDefinition(relation) : undefined;
    if (existingMetadata && !definition && !fullRefresh) {
      throw new DbtError(`Could not read the existing ClickHouse materialized view definition for ${relation.identifier}`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    if (definition && !fullRefresh) {
      const existingTarget = this.clickhouseMaterializedViewTargetFromDefinition(definition);
      if (!existingTarget || !this.clickhouseSameRelation(existingTarget, target)) {
        throw new DbtError(
          `ClickHouse materialized view ${relation.identifier} already writes to a different target table; run with --full-refresh to change its target`,
          { code: "INVALID_MATERIALIZATION_STATE" },
        );
      }
      await this.updateClickhouseMaterializedView(relation, target, sql, definition, refresh, config);
      return;
    }

    if (existingMetadata) await this.dropClickhouseMaterializedView(relation);
    let created = false;
    try {
      if (catchup && refresh.enabled) await this.insertClickhouseMaterializedViewCatchup(target, sql, config, contract);
      await this.createClickhouseMaterializedViewRelation(relation, target, sql, refresh, catchup, config);
      created = true;
      if (catchup && !refresh.enabled) await this.insertClickhouseMaterializedViewCatchup(target, sql, config, contract);
    } catch (error) {
      if (created) await this.dropClickhouseMaterializedView(relation).catch(() => undefined);
      if (definition) await this.execute(definition).catch(() => undefined);
      throw error;
    }
  }

  private async insertClickhouseMaterializedViewCatchup(target: RelationParts, sql: string, config: ModelConfig, contract?: DbtModelContract): Promise<void> {
    const columns = await this.getColumnsInQuery(sql);
    if (columns.length === 0) throw new DbtError("ClickHouse materialized_view catchup query produced no columns", { code: "EMPTY_MODEL" });
    if (contract) {
      const expectedColumns = contract.columns.map((column) => column.name);
      if (columns.length !== expectedColumns.length || expectedColumns.some((name, index) => columns[index]?.name.toLowerCase() !== name.toLowerCase())) {
        throw new DbtError(`Model query columns do not match the enforced contract for ${target.identifier}`, { code: "MODEL_CONTRACT_MISMATCH" });
      }
    }
    const targetColumns = await this.getColumnsInRelation(target);
    const targetNames = new Set(targetColumns.map((column) => column.name.toLowerCase()));
    const missing = columns.filter((column) => !targetNames.has(column.name.toLowerCase()));
    if (missing.length > 0)
      throw new DbtError(`ClickHouse materialized_view target ${target.identifier} is missing columns ${missing.map((column) => column.name).join(", ")}`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    const selected = columns.map((column) => this.quote(column.name)).join(", ");
    await this.execute(`INSERT INTO ${this.renderRelation(target)} (${selected})\n${sql}${this.clickhouseQuerySettings(config)}`);
  }

  private async createClickhouseMaterializedViewRelation(
    relation: RelationParts,
    target: RelationParts,
    sql: string,
    refresh: { enabled: boolean; clause: string; append: boolean },
    createWithEmpty: boolean,
    config: ModelConfig,
  ): Promise<void> {
    const refreshClause = refresh.clause ? ` ${refresh.clause}` : "";
    const empty = createWithEmpty && refresh.enabled ? " EMPTY" : "";
    await this.execute(
      `CREATE MATERIALIZED VIEW IF NOT EXISTS ${this.renderRelation(relation)}${refreshClause} TO ${this.renderRelation(target)}${empty} AS\n${sql}${this.clickhouseQuerySettings(config)}`,
    );
  }

  private async updateClickhouseMaterializedView(
    relation: RelationParts,
    target: RelationParts,
    sql: string,
    definition: string,
    refresh: { enabled: boolean; clause: string; append: boolean },
    config: ModelConfig,
  ): Promise<void> {
    const header = definition.slice(0, definition.search(/\bTO\b/i));
    const wasRefreshable = /\bREFRESH\b/i.test(header);
    if (wasRefreshable !== refresh.enabled) {
      throw new DbtError(`ClickHouse materialized view ${relation.identifier} cannot change between refreshable and regular modes without --full-refresh`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    if (refresh.enabled && /\bAPPEND\b/i.test(header) !== refresh.append) {
      throw new DbtError(`ClickHouse materialized view ${relation.identifier} cannot change its APPEND mode without --full-refresh`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    const existingTarget = this.clickhouseMaterializedViewTargetFromDefinition(definition);
    if (!existingTarget || !this.clickhouseSameRelation(existingTarget, target)) {
      throw new DbtError(
        `ClickHouse materialized view ${relation.identifier} already writes to a different target table; run with --full-refresh to change its target`,
        { code: "INVALID_MATERIALIZATION_STATE" },
      );
    }
    if (refresh.enabled) await this.execute(`ALTER TABLE ${this.renderRelation(relation)} MODIFY ${refresh.clause}`);
    await this.execute(`ALTER TABLE ${this.renderRelation(relation)} MODIFY QUERY\n${sql}${this.clickhouseQuerySettings(config)}`);
  }

  private async clickhouseMaterializedViewDefinition(relation: RelationParts): Promise<string | undefined> {
    const database = relation.schema ?? relation.database ?? this.defaultSchema() ?? this.defaultDatabase() ?? "default";
    const result = await this.execute(
      `SELECT create_table_query FROM system.tables WHERE database = ${stringLiteral(database)} AND name = ${stringLiteral(relation.identifier)} AND engine = 'MaterializedView' LIMIT 1`,
      { fetch: true },
    );
    const definition = result.rows[0]?.[0];
    return typeof definition === "string" && definition.length > 0 ? definition : undefined;
  }

  private clickhouseMaterializedViewTargetFromDefinition(definition: string): RelationParts | undefined {
    const relationPattern = '(?:`(?:``|[^`])+`|"(?:""|[^"])+"|[A-Za-z0-9_$-]+)';
    const match = new RegExp(`\\bTO\\s+(${relationPattern}(?:\\s*\\.\\s*${relationPattern}){0,2})(?=\\s+(?:EMPTY\\b|AS\\b))`, "i").exec(definition);
    if (!match) return undefined;
    const parts = this.clickhouseQualifiedIdentifierParts(match[1] ?? "");
    if (parts.length === 2) return { schema: parts[0]!, identifier: parts[1]! };
    if (parts.length === 3) return { database: parts[0]!, schema: parts[1]!, identifier: parts[2]! };
    return undefined;
  }

  private clickhouseSameRelation(left: RelationParts, right: RelationParts): boolean {
    const leftSchema = left.schema ?? left.database ?? this.defaultSchema() ?? this.defaultDatabase() ?? "default";
    const rightSchema = right.schema ?? right.database ?? this.defaultSchema() ?? this.defaultDatabase() ?? "default";
    return leftSchema === rightSchema && left.identifier === right.identifier;
  }

  private async createClickhouseManagedMaterializedViewTargetTable(options: {
    relation: RelationParts;
    sql: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
    fullRefresh: boolean;
    managedViews: Array<{ schema: string; name: string }>;
  }): Promise<boolean> {
    const managedViews = await this.clickhouseManagedMaterializedViewsForTarget(options.relation, options.managedViews);
    if (managedViews.length === 0) return false;

    const config = options.modelConfig;
    if (options.fullRefresh) {
      const repopulate = config.repopulate_from_mvs_on_full_refresh ?? config.repopulateFromMvsOnFullRefresh;
      if (repopulate !== undefined && typeof repopulate !== "boolean") {
        throw new DbtError("ClickHouse repopulate_from_mvs_on_full_refresh must be a boolean", { code: "INVALID_MODEL_CONFIG" });
      }
      if (repopulate === true) {
        await this.repopulateClickhouseManagedMaterializedViewTarget({
          relation: options.relation,
          sql: options.sql,
          modelConfig: options.modelConfig,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(options.contract ? { contract: options.contract } : {}),
          managedViews,
        });
        return true;
      }
      return false;
    }

    const configuredSchemaChange = config.mv_on_schema_change ?? config.mvOnSchemaChange;
    if (configuredSchemaChange !== undefined && typeof configuredSchemaChange !== "string") {
      throw new DbtError("ClickHouse mv_on_schema_change must be a string", { code: "INVALID_MODEL_CONFIG" });
    }
    const schemaChange = (configuredSchemaChange ?? "fail").trim().toLowerCase();
    if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange)) {
      throw new DbtError(`ClickHouse mv_on_schema_change ${JSON.stringify(schemaChange)} is not supported`, { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
    }
    if (schemaChange !== "ignore") {
      const sourceColumns = await this.getColumnsInQuery(options.sql, options.sqlHeader);
      const targetColumns = await this.getColumnsInRelation(options.relation);
      const clusterClause = await this.clickhouseOnClusterClause(options.relation, config);
      await this.reconcileIncrementalColumns(
        options.relation,
        sourceColumns,
        targetColumns,
        schemaChange,
        clusterClause,
        options.contract,
        "ClickHouse table model",
      );
    }
    return true;
  }

  private async clickhouseManagedMaterializedViewsForTarget(
    relation: RelationParts,
    managedViews: Array<{ schema: string; name: string }>,
  ): Promise<Array<{ name: string; sql?: string }>> {
    const database = relation.schema ?? relation.database ?? this.defaultSchema() ?? this.defaultDatabase() ?? "default";
    const managedNames = new Set(managedViews.filter((view) => view.schema === database).map((view) => view.name));
    if (managedNames.size === 0) return [];
    const result = await this.execute(
      `SELECT name, as_select, create_table_query FROM system.tables WHERE database = ${stringLiteral(database)} AND engine = 'MaterializedView'`,
      { fetch: true },
    );
    return result.rows.flatMap((row) => {
      const name = stringValue(row[0]);
      const definition = stringValue(row[2]);
      if (!name || !managedNames.has(name) || !definition) return [];
      const target = this.clickhouseMaterializedViewTargetFromDefinition(definition);
      if (!target || !this.clickhouseSameRelation(target, relation)) return [];
      const sql = stringValue(row[1])?.trim() || this.clickhouseMaterializedViewSelectFromDefinition(definition);
      return [{ name, ...(sql ? { sql } : {}) }];
    });
  }

  private clickhouseMaterializedViewSelectFromDefinition(definition: string): string | undefined {
    const match = /\bAS\s+((?:SELECT|WITH)\b[\s\S]*)$/i.exec(definition);
    const sql = match?.[1] ? cleanSql(match[1]) : "";
    return sql || undefined;
  }

  private async repopulateClickhouseManagedMaterializedViewTarget(options: {
    relation: RelationParts;
    sql: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
    managedViews: Array<{ name: string; sql?: string }>;
  }): Promise<void> {
    const staged = this.clickhouseTemporaryRelation(options.relation, "mv_repopulate");
    const backup = this.clickhouseTemporaryRelation(options.relation, "mv_backup");
    const supportsExchange = await this.clickhouseSupportsAtomicTableExchange(options.relation);
    let targetMovedToBackup = false;
    try {
      await this.createClickhouseTableFromQuery(staged, options.sql, options.modelConfig, options.contract, options.sqlHeader);
      const stagedColumns = await this.getColumnsInRelation(staged);
      const stagedColumnNames = new Set(stagedColumns.map((column) => column.name.toLowerCase()));
      for (const view of options.managedViews) {
        if (!view.sql) {
          throw new DbtError(`Could not read the SELECT query for ClickHouse materialized view ${view.name}`, { code: "INVALID_MATERIALIZATION_STATE" });
        }
        const viewColumns = await this.getColumnsInQuery(view.sql);
        if (viewColumns.length === 0) {
          throw new DbtError(`ClickHouse materialized view ${view.name} produced no columns`, { code: "EMPTY_MODEL" });
        }
        const missingColumns = viewColumns.filter((column) => !stagedColumnNames.has(column.name.toLowerCase()));
        if (missingColumns.length > 0) {
          throw new DbtError(
            `ClickHouse materialized view ${view.name} returns columns missing from ${options.relation.identifier}: ${missingColumns.map((column) => column.name).join(", ")}`,
            { code: "INVALID_MATERIALIZATION_STATE" },
          );
        }
        const columnList = viewColumns.map((column) => this.quote(column.name)).join(", ");
        await this.execute(`INSERT INTO ${this.renderRelation(staged)} (${columnList})\n${view.sql}${this.clickhouseQuerySettings(options.modelConfig)}`);
      }

      if (supportsExchange) {
        await this.execute(`EXCHANGE TABLES ${this.renderRelation(options.relation)} AND ${this.renderRelation(staged)}`);
      } else {
        await this.renameRelation(options.relation, backup);
        targetMovedToBackup = true;
        await this.renameRelation(staged, options.relation);
        targetMovedToBackup = false;
        await this.dropClickhouseTable(backup).catch(() => undefined);
      }
    } catch (error) {
      if (targetMovedToBackup) {
        await this.renameRelation(backup, options.relation).catch(() => undefined);
        targetMovedToBackup = false;
      }
      throw error;
    } finally {
      await this.dropClickhouseTable(staged).catch(() => undefined);
      if (!targetMovedToBackup) await this.dropClickhouseTable(backup).catch(() => undefined);
    }
  }

  private async clickhouseSupportsAtomicTableExchange(relation: RelationParts): Promise<boolean> {
    const database = relation.schema ?? relation.database ?? this.defaultSchema() ?? this.defaultDatabase() ?? "default";
    let engine = this.clickhouseDatabaseEngineCache.get(database);
    if (!this.clickhouseDatabaseEngineCache.has(database)) {
      try {
        const result = await this.execute(`SELECT engine FROM system.databases WHERE name = ${stringLiteral(database)} LIMIT 1`, { fetch: true });
        engine = stringValue(result.rows[0]?.[0])?.trim() ?? null;
        this.clickhouseDatabaseEngineCache.set(database, engine);
      } catch {
        engine = null;
      }
    }
    engine ??= stringValue(this.profile?.target.database_engine ?? this.profile?.target.databaseEngine)?.trim() ?? null;
    return engine !== null && ["atomic", "replicated", "shared"].includes(engine.toLowerCase());
  }

  private async dropClickhouseMaterializedView(relation: RelationParts): Promise<void> {
    try {
      await this.execute(`DROP VIEW IF EXISTS ${this.renderRelation(relation)}`);
    } catch {
      await this.execute(`DROP TABLE IF EXISTS ${this.renderRelation(relation)}`);
    }
  }

  private clickhouseTemporaryRelation(relation: RelationParts, purpose: string): RelationParts {
    const identifier = `${relation.identifier.slice(0, 128)}__dbt_${purpose}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    return { ...relation, identifier };
  }

  private async dropClickhouseTable(relation: RelationParts): Promise<void> {
    await this.execute(`DROP TABLE IF EXISTS ${this.renderRelation(relation)}`);
  }

  private async clickhouseDeleteInsert(
    relation: RelationParts,
    sql: string,
    columns: DbtAdapterColumn[],
    keys: string[],
    predicates: string[],
    modelConfig?: ModelConfig,
    sqlHeader?: string,
  ): Promise<void> {
    const staged = this.clickhouseTemporaryRelation(relation, "new_data");
    const target = this.renderRelation(relation);
    const source = this.renderRelation(staged);
    const keyTuple = `(${keys.map((key) => this.quote(key)).join(", ")})`;
    const keyPredicate = `${keyTuple} IN (SELECT ${keys.map((key) => this.quote(key)).join(", ")} FROM ${source})`;
    const filters = predicates.map((predicate) => `AND (${predicate})`).join(" ");
    const destinationColumns = columns.map((column) => this.quote(column.name)).join(", ");
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    try {
      await this.createClickhouseTableFromQuery(staged, sql, modelConfig, undefined, sqlHeader);
      await this.execute(`DELETE FROM ${target} WHERE ${keyPredicate} ${filters}${querySettings}`.trim());
      await this.execute(`INSERT INTO ${target} (${destinationColumns})\nSELECT ${destinationColumns} FROM ${source}${querySettings}`);
    } finally {
      await this.dropClickhouseTable(staged).catch(() => undefined);
    }
  }

  private async clickhouseInsertOverwrite(relation: RelationParts, sql: string, modelConfig?: ModelConfig, sqlHeader?: string): Promise<void> {
    const staged = this.clickhouseTemporaryRelation(relation, "new_data");
    const source = this.renderRelation(staged);
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    try {
      await this.createClickhouseTableFromQuery(staged, sql, modelConfig, undefined, sqlHeader);
      const partitionResult = await this.execute(`SELECT _partition_id FROM ${source} GROUP BY _partition_id`, { fetch: true });
      const partitionIds = [
        ...new Set(
          partitionResult.rows
            .map((row) => row[0])
            .filter((value) => value !== null && value !== undefined)
            .map((value) => String(value)),
        ),
      ];
      if (partitionIds.length > 0) {
        const replacements = partitionIds.map((partitionId) => `REPLACE PARTITION ID ${stringLiteral(partitionId)} FROM ${source}`).join(", ");
        await this.execute(`ALTER TABLE ${this.renderRelation(relation)} ${replacements}${querySettings}`);
      }
    } finally {
      await this.dropClickhouseTable(staged).catch(() => undefined);
    }
  }

  private async clickhouseLegacyIncremental(
    relation: RelationParts,
    sql: string,
    columns: DbtAdapterColumn[],
    keys: string[],
    modelConfig?: ModelConfig,
    sqlHeader?: string,
  ): Promise<void> {
    const staged = this.clickhouseTemporaryRelation(relation, "new_data");
    const intermediate = this.clickhouseTemporaryRelation(relation, "intermediate");
    const backup = this.clickhouseTemporaryRelation(relation, "backup");
    const target = this.renderRelation(relation);
    const source = this.renderRelation(staged);
    const intermediateName = this.renderRelation(intermediate);
    const keyTuple = `(${keys.map((key) => this.quote(key)).join(", ")})`;
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    let targetMovedToBackup = false;
    let preserveBackup = false;
    try {
      await this.createClickhouseTableFromQuery(staged, sql, modelConfig, undefined, sqlHeader);
      await this.execute(`CREATE TABLE ${intermediateName} AS ${target}`);
      const targetColumns = await this.getColumnsInRelation(relation);
      const existingColumnList = targetColumns.map((column) => this.quote(column.name)).join(", ");
      const newColumnList = columns.map((column) => this.quote(column.name)).join(", ");
      if (targetColumns.length === 0 || columns.length === 0)
        throw new DbtError(`ClickHouse incremental model ${relation.identifier} has no columns to copy`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
      await this.execute(
        `INSERT INTO ${intermediateName} (${existingColumnList})\nSELECT ${existingColumnList} FROM ${target} WHERE ${keyTuple} NOT IN (SELECT ${keys.map((key) => this.quote(key)).join(", ")} FROM ${source})${querySettings}`,
      );
      await this.execute(`INSERT INTO ${intermediateName} (${newColumnList})\nSELECT ${newColumnList} FROM ${source}${querySettings}`);

      const database = relation.schema ?? this.defaultSchema() ?? relation.database ?? this.defaultDatabase() ?? "default";
      let atomicDatabase = false;
      try {
        const metadata = await this.execute(`SELECT engine FROM system.databases WHERE name = ${stringLiteral(database)} LIMIT 1`, { fetch: true });
        atomicDatabase = String(metadata.rows[0]?.[0] ?? "").toLowerCase() === "atomic";
      } catch {
        atomicDatabase = false;
      }
      if (atomicDatabase) {
        await this.execute(`EXCHANGE TABLES ${target} AND ${intermediateName}`);
      } else {
        await this.renameRelation(relation, backup);
        targetMovedToBackup = true;
        try {
          await this.renameRelation(intermediate, relation);
          targetMovedToBackup = false;
        } catch (error) {
          try {
            await this.renameRelation(backup, relation);
            targetMovedToBackup = false;
          } catch {
            preserveBackup = true;
          }
          throw error;
        }
      }
    } finally {
      await this.dropClickhouseTable(staged).catch(() => undefined);
      await this.dropClickhouseTable(intermediate).catch(() => undefined);
      if (!preserveBackup && !targetMovedToBackup) await this.dropClickhouseTable(backup).catch(() => undefined);
    }
  }

  private async insertBigQueryIngestionRows(
    relation: RelationParts,
    sql: string,
    columns: DbtAdapterColumn[],
    partitionField: string,
    sqlHeader?: string,
  ): Promise<void> {
    const destinationColumns = ["_PARTITIONTIME", ...columns.map((column) => column.name)];
    const selectedColumns = [`dbt_source.${this.quote(partitionField)} AS _PARTITIONTIME`, ...columns.map((column) => `dbt_source.${this.quote(column.name)}`)];
    const source = `SELECT ${selectedColumns.join(", ")} FROM (${sql}) AS dbt_source`;
    await this.execute(
      withSqlHeader(
        sqlHeader,
        `INSERT INTO ${this.renderRelation(relation)} (${destinationColumns.map((column) => this.quote(column)).join(", ")})\n${source}`,
      ),
    );
  }

  private async queryRelationColumns(relation: RelationParts): Promise<DbtAdapterColumn[]> {
    if (this.type === "bigquery" && this.shouldSubmitBigQueryJobs()) {
      const result = await this.execute(`SELECT * FROM ${this.renderRelation(relation)} LIMIT 0`, { fetch: true });
      return result.columns.map((name, index) => ({ name, type: result.columnTypes?.[index] ?? "STRING" }));
    }
    const table = await this.requireConnection().query(`SELECT * FROM ${this.renderRelation(relation)} LIMIT 0`);
    return table.schema.fields.map((field) => ({ name: field.name, type: arrowFieldSqlType(field.type, this.type) }));
  }

  private async reconcileIncrementalColumns(
    relation: RelationParts,
    sourceColumns: DbtAdapterColumn[],
    targetColumns: DbtAdapterColumn[],
    schemaChange: string,
    clusterClause = "",
    contract?: DbtModelContract,
    resourceLabel = "Incremental model",
  ): Promise<DbtAdapterColumn[]> {
    if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange)) {
      throw new DbtError(`${this.type} schema change mode ${JSON.stringify(schemaChange)} is not supported`, { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
    }
    const sourceByName = new Map(sourceColumns.map((column) => [column.name, column]));
    const targetByName = new Map(targetColumns.map((column) => [column.name, column]));
    const newColumns = sourceColumns.filter((column) => !targetByName.has(column.name));
    const removedColumns = targetColumns.filter((column) => !sourceByName.has(column.name));
    const changedTypes = sourceColumns.filter(
      (column) => targetByName.has(column.name) && targetByName.get(column.name)?.type.toLowerCase() !== column.type.toLowerCase(),
    );
    if (schemaChange === "fail" && (newColumns.length > 0 || removedColumns.length > 0 || changedTypes.length > 0)) {
      throw new DbtError(`${resourceLabel} ${relation.identifier} has a changed column set`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
    }
    if ((schemaChange === "append_new_columns" || schemaChange === "sync_all_columns") && newColumns.length > 0) {
      const table = this.renderRelation(relation);
      if (this.type === "databricks" || this.type === "spark") {
        const definitions = newColumns.map((column) => `${this.quote(column.name)} ${column.type}`).join(", ");
        await this.execute(`ALTER TABLE ${table}${clusterClause} ADD COLUMNS (${definitions})`);
      } else {
        for (const column of newColumns) {
          const contractColumn = contract?.columns.find((candidate) => candidate.name.toLowerCase() === column.name.toLowerCase());
          const dataType = this.type === "clickhouse" && contractColumn?.dataType ? contractColumn.dataType : column.type;
          const columnOptions = this.type === "clickhouse" ? this.clickhouseColumnOptions(contractColumn) : "";
          await this.execute(`ALTER TABLE ${table}${clusterClause} ADD COLUMN ${this.quote(column.name)} ${dataType}${columnOptions}`);
        }
      }
    }
    if (schemaChange === "sync_all_columns") {
      for (const column of changedTypes) {
        const contractColumn = contract?.columns.find((candidate) => candidate.name.toLowerCase() === column.name.toLowerCase());
        const dataType = this.type === "clickhouse" && contractColumn?.dataType ? contractColumn.dataType : column.type;
        const columnOptions = this.type === "clickhouse" ? this.clickhouseColumnOptions(contractColumn) : "";
        await this.alterColumnType(relation, column.name, dataType, clusterClause, columnOptions);
      }
      for (const column of removedColumns)
        await this.execute(`ALTER TABLE ${this.renderRelation(relation)}${clusterClause} DROP COLUMN ${this.quote(column.name)}`);
    }
    const targetNames = new Set(
      (schemaChange === "append_new_columns" || schemaChange === "sync_all_columns" ? sourceColumns : targetColumns).map((column) => column.name),
    );
    const selectedColumns = sourceColumns.filter((column) => targetNames.has(column.name));
    if (selectedColumns.length === 0)
      throw new DbtError(`${resourceLabel} ${relation.identifier} has no shared columns with its existing table`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
    return selectedColumns;
  }

  private async alterColumnType(relation: RelationParts, column: string, type: string, clusterClause = "", columnOptions = ""): Promise<void> {
    const table = this.renderRelation(relation);
    const name = this.quote(column);
    if (this.type === "bigquery" || this.type === "snowflake") await this.execute(`ALTER TABLE ${table} ALTER COLUMN ${name} SET DATA TYPE ${type}`);
    else if (this.type === "clickhouse") await this.execute(`ALTER TABLE ${table}${clusterClause} MODIFY COLUMN ${name} ${type}${columnOptions}`);
    else if (this.type === "exasol") await this.execute(`ALTER TABLE ${table} MODIFY COLUMN ${this.quote(column)} ${type}`);
    else await this.execute(`ALTER TABLE ${table} ALTER COLUMN ${name} TYPE ${type}`);
  }

  private keyMatch(keys: string[], target: string, source: string, nullSafe = false): string {
    return keys
      .map((key) => {
        const left = `${target}.${this.quote(key)}`;
        const right = `${source}.${this.quote(key)}`;
        return nullSafe ? `(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))` : `${left} = ${right}`;
      })
      .join(" AND ");
  }

  private distinctPredicate(left: string, right: string): string {
    if (this.type === "spark" || this.type === "databricks") return `NOT (${left} <=> ${right})`;
    if (this.type === "clickhouse") return `(${left} != ${right} OR (${left} IS NULL AND ${right} IS NOT NULL) OR (${left} IS NOT NULL AND ${right} IS NULL))`;
    if (this.type === "exasol") return `(${left} <> ${right} OR (${left} IS NULL AND ${right} IS NOT NULL) OR (${left} IS NOT NULL AND ${right} IS NULL))`;
    return `${left} IS DISTINCT FROM ${right}`;
  }

  private castStringType(): string {
    return this.type === "bigquery" || this.type === "spark" || this.type === "databricks" ? "STRING" : this.type === "clickhouse" ? "String" : "VARCHAR";
  }

  private hashExpression(values: string[]): string {
    const argumentsSql = values.map((value) => `COALESCE(CAST(${value} AS ${this.castStringType()}), '')`);
    if (this.type === "snowflake" || this.type === "redshift") {
      return `MD5(${argumentsSql.join(" || '|' || ")})`;
    }
    const delimitedArguments = argumentsSql.flatMap((argument, index) => (index === 0 ? [argument] : ["'|'", argument]));
    if (this.type === "clickhouse") return `hex(MD5(concat(${delimitedArguments.join(", ")})))`;
    if (isTrinoCompatible(this.type)) return `TO_HEX(MD5(TO_UTF8(CONCAT(${delimitedArguments.join(", ")}))))`;
    const digest = `MD5(CONCAT(${delimitedArguments.join(", ")}))`;
    return this.type === "bigquery" ? `TO_HEX(${digest})` : digest;
  }

  private relationMetadataQuery(relation: RelationParts): string {
    const schema = relation.schema ?? this.defaultSchema() ?? "";
    const database = relation.database ?? this.defaultDatabase();
    const tableName = stringLiteral(relation.identifier);
    if (this.type === "exasol") {
      return `SELECT 'table' AS table_type FROM sys.exa_all_tables WHERE ${this.relationMetadataNamePredicate("table_schema", schema, "schema")} AND ${this.relationMetadataNamePredicate("table_name", relation.identifier, "identifier")} UNION ALL SELECT 'view' AS table_type FROM sys.exa_all_views WHERE ${this.relationMetadataNamePredicate("view_schema", schema, "schema")} AND ${this.relationMetadataNamePredicate("view_name", relation.identifier, "identifier")} LIMIT 1`;
    }
    if (this.type === "clickhouse")
      return `SELECT engine FROM system.tables WHERE database = ${stringLiteral(schema || database || "default")} AND name = ${tableName} LIMIT 1`;
    if (isTrinoCompatible(this.type) && database) {
      return `SELECT CASE WHEN mv.name IS NOT NULL THEN 'MATERIALIZED VIEW' ELSE t.table_type END AS table_type FROM ${this.quote(database)}.information_schema.tables AS t LEFT JOIN system.metadata.materialized_views AS mv ON mv.catalog_name = t.table_catalog AND mv.schema_name = t.table_schema AND mv.name = t.table_name WHERE LOWER(t.table_catalog) = LOWER(${stringLiteral(database)}) AND LOWER(t.table_schema) = LOWER(${stringLiteral(schema)}) AND LOWER(t.table_name) = LOWER(${tableName}) LIMIT 1`;
    }
    if (this.type === "bigquery" && database && schema)
      return `SELECT table_type FROM \`${database}.${schema}.INFORMATION_SCHEMA.TABLES\` WHERE table_name = ${tableName} LIMIT 1`;
    if (this.type === "snowflake" && database) {
      return `SELECT table_type, is_dynamic, is_iceberg, is_transient FROM ${this.quoteRelationPart(database, "database")}.INFORMATION_SCHEMA.TABLES WHERE ${this.relationMetadataNamePredicate("table_schema", schema, "schema")} AND ${this.relationMetadataNamePredicate("table_name", relation.identifier, "identifier")} LIMIT 1`;
    }
    if (this.type === "databricks" && database) {
      return `SELECT table_type FROM ${this.quote(database)}.INFORMATION_SCHEMA.TABLES WHERE table_schema = ${stringLiteral(schema)} AND table_name = ${tableName} LIMIT 1`;
    }
    return `SELECT table_type FROM information_schema.tables WHERE table_schema = ${stringLiteral(schema)} AND table_name = ${tableName} LIMIT 1`;
  }

  private renderSchema(schema: string): string {
    const database = this.defaultDatabase();
    if (this.type === "clickhouse") return this.quoteRelationPart(schema, "schema");
    if ((this.type === "bigquery" || this.type === "snowflake" || this.type === "databricks" || isTrinoCompatible(this.type)) && database)
      return `${this.quoteRelationPart(database, "database")}.${this.quoteRelationPart(schema, "schema")}`;
    return this.quoteRelationPart(schema, "schema");
  }

  private defaultDatabase(): string | null {
    const profile = this.profile;
    if (!profile) return null;
    const target = profile.target;
    if (this.type === "exasol") return null;
    if (this.type === "bigquery") return stringValue(target.project ?? target.project_id) ?? profile.database ?? null;
    if (this.type === "databricks") return stringValue(target.catalog ?? target.database) ?? profile.database ?? null;
    return profile.database ?? null;
  }

  private defaultSchema(): string | null {
    const profile = this.profile;
    if (!profile) return null;
    const target = profile.target;
    if (this.type === "bigquery") return stringValue(target.dataset) ?? profile.schema;
    return stringValue(target.schema) ?? profile.schema;
  }

  private requireConnection(): AdbcConnection {
    if (!this.connection) throw new DbtError(`The ${this.type} adapter is not connected`, { code: "ADAPTER_NOT_CONNECTED" });
    return this.connection;
  }
}
