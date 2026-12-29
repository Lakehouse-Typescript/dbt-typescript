import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import os from "node:os";
import type { AdbcDatabase, AdbcConnection as DriverConnection } from "@apache-arrow/adbc-driver-manager";
import { queryBatches, type QueryTable } from "./adbc-adapter-helpers.js";
import { DbtError } from "../../core/errors.js";
import { enabled, isTrinoCompatible, mapping, optionMap, stringList, stringValue, type AdbcWarehouse } from "./adbc-profile-options.js";
import { isAdbcBackpressureError, isBigQueryTransientJobReason, retryAdbcConnection, retryAdbcQuery } from "./retry.js";
import { expandedColumnType } from "../../core/relation.js";

import { emitDbtWarning } from "../../core/warnings.js";

import { serializeSeedCsvTable } from "../seed-csv.js";
import { snapshotIdInput } from "../snapshot-sql.js";
import { renderCreateFunctionSql } from "../function-sql.js";
import { executeBigQueryBigFramesPythonModel, executeBigQueryDataprocPythonModel } from "./bigquery-python.js";
import { executeDatabricksPythonJob, prepareDatabricksPythonCode, shouldUseDatabricksJobsApi } from "./databricks-python-jobs.js";
import { buildDatabricksPythonModelCode } from "./databricks-python-code.js";
import { parseDatabricksMlflowConfig } from "./databricks-mlflow.js";
import type { AthenaAwsResources } from "./athena-aws.js";
import { googleCloudAccessToken } from "./google-auth.js";
import type {
  DbtAdapter,
  DbtAdapterColumn,
  DbtCachedRelation,
  DbtFunctionMetadata,
  DbtModelConstraintSupport,
  DbtNode,
  DbtProfile,
  DbtProjectConfig,
  DbtQueryCommentRuntime,
  DbtRelationMetadata,
  ModelConfig,
  PythonModelOptions,
  QueryResult,
  RelationParts,
  SnapshotOptions,
} from "../../core/types.js";

type ParametersTable = Parameters<DriverConnection["query"]>[1];
type AdbcConnection = Omit<DriverConnection, "query"> & {
  query(sql: string, params?: ParametersTable): Promise<QueryTable>;
};

async function loadAdbc() {
  try {
    return await import("@apache-arrow/adbc-driver-manager");
  } catch (cause) {
    throw new DbtError("For ADBC connections, install @apache-arrow/adbc-driver-manager alongside dbt-typescript.", { cause });
  }
}

export type { AdbcWarehouse } from "./adbc-profile-options.js";

import {
  ADBC_DEFAULT_MAX_CONCURRENT_NODES,
  separatelyExecutedSqlHeader,
  type CsvTable,
  isIgnorableBigQuerySchemaCreationPermissionError,
  adbcConnectOptions,
  parseSeedCsv,
  inferSeedType,
  normalizeBigQuerySeedType,
  bigQueryApiFieldSqlType,
  arrowFieldSqlType,
  stringLiteral,
  snowflakeIdentifierReference,
  isNumericType,
  cleanSql,
  withSqlHeader,
  metadataType,
  arrowTableResult,
  bigQueryRows,
  databricksWorkspaceUrl,
  databricksAccessToken,
  databricksApiRequest,
} from "./adbc-adapter-helpers.js";

import { AdbcModelMaterialization, type AdbcModelMaterializationContext } from "./adbc-model-materialization.js";

export class AdbcAdapter implements DbtAdapter {
  private readonly modelMaterialization: AdbcModelMaterialization;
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
    this.modelMaterialization = new AdbcModelMaterialization(this.modelMaterializationContext());
  }

  private modelMaterializationContext(): AdbcModelMaterializationContext {
    const adapter = this;
    return {
      get type() {
        return adapter.type;
      },
      get profile() {
        return adapter.profile;
      },
      get projectFlags() {
        return adapter.projectFlags;
      },
      get userSettingsFlags() {
        return adapter.userSettingsFlags;
      },
      get athenaAwsResources() {
        return adapter.athenaAwsResources;
      },
      set athenaAwsResources(value: AthenaAwsResources | undefined) {
        adapter.athenaAwsResources = value;
      },
      get clickhouseDatabaseEngineCache() {
        return adapter.clickhouseDatabaseEngineCache;
      },
      get clickhouseHasLightweightDeletes() {
        return adapter.clickhouseHasLightweightDeletes;
      },
      get clickhouseUsesLightweightDeletes() {
        return adapter.clickhouseUsesLightweightDeletes;
      },
      get clickhouseServerVersionPromise() {
        return adapter.clickhouseServerVersionPromise;
      },
      set clickhouseServerVersionPromise(value: Promise<string> | undefined) {
        adapter.clickhouseServerVersionPromise = value;
      },
      get databricksIcebergCapabilityPromise() {
        return adapter.databricksIcebergCapabilityPromise;
      },
      set databricksIcebergCapabilityPromise(value: Promise<void> | undefined) {
        adapter.databricksIcebergCapabilityPromise = value;
      },
      get supportsModelConstraints() {
        return adapter.supportsModelConstraints;
      },
      execute: (sql, options) => adapter.execute(sql, options),
      quote: (identifier) => adapter.quote(identifier),
      renderRelation: (relation) => adapter.renderRelation(relation),
      getRelationMetadata: (relation) => adapter.getRelationMetadata(relation),
      getColumnsInRelation: (relation) => adapter.getColumnsInRelation(relation),
      getColumnsInQuery: (sql, sqlHeader) => adapter.getColumnsInQuery(sql, sqlHeader),
      createSchema: (schema) => adapter.createSchema(schema),
      dropRelation: (relation, config) => adapter.dropRelation(relation, config),
      renameRelation: (from, to) => adapter.renameRelation(from, to),
      getModelConstraintSupport: (constraintType) => adapter.getModelConstraintSupport(constraintType),
      bigQueryApiRequest: (url, init) => adapter.bigQueryApiRequest(url, init),
      defaultDatabase: () => adapter.defaultDatabase(),
      defaultSchema: () => adapter.defaultSchema(),
      quoteRelationPart: (identifier, part) => adapter.quoteRelationPart(identifier, part),
      relationPartIsQuoted: (part, identifier) => adapter.relationPartIsQuoted(part, identifier),
    };
  }

  setProjectQuotingPolicy(policy: Readonly<Record<string, boolean | null>>): void {
    this.projectQuotingPolicy = { ...policy };
  }

  setProjectFlags(projectFlags: Readonly<Record<string, unknown>>, userSettingsFlags: Readonly<Record<string, unknown>> = {}): void {
    this.projectFlags = { ...projectFlags };
    this.userSettingsFlags = { ...userSettingsFlags };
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

  private async executeLakeComputeQuery(connection: AdbcConnection, sql: string, params?: ParametersTable): Promise<QueryTable> {
    const statement = await connection.createStatement();
    try {
      await statement.setSqlQuery(sql);
      if (params) await statement.bind(params);
      return await this.retryConnectionQuery(connection, async () => {
        const reader = await statement.executeQuery();
        try {
          const batches = [];
          for await (const batch of reader) batches.push(batch);
          return queryBatches(reader.schema, batches);
        } catch (error) {
          await Promise.resolve(reader.cancel()).catch(() => undefined);
          throw error;
        }
      });
    } finally {
      await statement.close().catch(() => undefined);
    }
  }

  private async executeLakeComputeUpdate(connection: AdbcConnection, sql: string, params?: ParametersTable): Promise<number> {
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
    const { AdbcDatabase } = await loadAdbc();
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
    return this.modelMaterialization.athenaAws().persistTableDocs(this.modelMaterialization.athenaGlueRelation(relation), {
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
    await this.modelMaterialization
      .athenaAws()
      .applyLakeFormationTags(this.modelMaterialization.athenaGlueRelation(options.relation), options.config, options.filePath);
  }

  private athenaNativeDrop(config?: ModelConfig | Record<string, unknown>): boolean {
    const configured = config?.native_drop ?? config?.nativeDrop;
    if (configured !== undefined) return enabled(configured);
    return enabled(this.profile?.target.native_drop ?? this.profile?.target.nativeDrop);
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

  // Older snapshots can share a version ID across unrelated keys. Match the
  // staged row to its original key as well, including any null components.
  private snapshotVersionMatch(uniqueKey: string[], scdId: string, target: string, stage: string): string {
    const version = `${target}.${this.quote(scdId)} = ${stage}.${this.quote(scdId)}`;
    const keys =
      this.type === "clickhouse"
        ? uniqueKey.map((key) => `isNotDistinctFrom(${target}.${this.quote(key)}, ${stage}.${this.quote(key)})`).join(" AND ")
        : this.modelMaterialization.keyMatch(uniqueKey, target, stage, true);
    return `${version} AND ${keys}`;
  }

  private async replaceAthenaHiveSnapshot(options: {
    relation: RelationParts;
    stageQuery: string;
    insertColumns: string[];
    uniqueKey: string[];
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
      `WHERE NOT EXISTS (SELECT 1 FROM dbt_snapshot_changes AS dbt_snapshot_updated WHERE ${this.snapshotVersionMatch(options.uniqueKey, scdId, "dbt_snapshot_target", "dbt_snapshot_updated")} AND dbt_snapshot_updated.${this.quote(changeType)} = 'update')\n` +
      `UNION ALL\nSELECT ${stagedProjection.join(", ")} FROM dbt_snapshot_changes WHERE ${this.quote(changeType)} IN ('update', 'insert')`;
    const suffix = randomUUID().replaceAll("-", "");
    const staged: RelationParts = { ...relation, identifier: `__dbt_snapshot_${suffix}` };
    const backup: RelationParts = { ...relation, identifier: `__dbt_snapshot_backup_${suffix}` };
    const oldLocation =
      this.type === "athena" && !this.athenaNativeDrop(modelConfig) && this.modelMaterialization.athenaUsesGlueCatalog()
        ? await this.modelMaterialization.athenaAws().getTableLocation(this.modelMaterialization.athenaGlueRelation(relation))
        : undefined;
    let targetMovedToBackup = false;
    try {
      await this.execute(
        `CREATE TABLE ${this.renderRelation(staged)}${await this.modelMaterialization.athenaCtasOptions(staged, { table_type: "hive" })} AS\n${replacementQuery}`,
      );
      await this.renameRelation(relation, backup);
      targetMovedToBackup = true;
      await this.renameRelation(staged, relation);
      await this.dropRelation(backup, { native_drop: true });
      targetMovedToBackup = false;
      if (oldLocation) await this.modelMaterialization.athenaAws().deleteS3Prefix(oldLocation);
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
    const { AdbcDatabase } = await loadAdbc();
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
          if (await this.modelMaterialization.snowflakeInteractiveTableState(relation)) type = "interactive_table";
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
        const interactiveTables = await this.modelMaterialization.snowflakeInteractiveTableRows({ database, schema: schemaName });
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
          type: metadataType(row[2], this.type === "snowflake" ? row[3] : undefined, interactiveTableNames.has(identifier)) ?? "table",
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
    const externalTarget = this.modelMaterialization.clickhouseMaterializedViewTarget(sql);
    return this.modelMaterialization.clickhouseMaterializedViewQueries(sql, externalTarget !== undefined)[0]!.sql;
  }

  async createSchema(schema: string): Promise<void> {
    const relation = this.renderSchema(schema);
    if (this.type === "clickhouse") {
      const engine = stringValue(this.profile?.target.database_engine)?.trim();
      const clusterClause = await this.modelMaterialization.clickhouseOnClusterClause({ schema, identifier: "" });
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
        await this.modelMaterialization.athenaAws().addLakeFormationDatabaseTags(schema, tags, this.modelMaterialization.athenaGlueCatalogId());
      }
    }
  }

  async dropSchema(schema: string): Promise<void> {
    const relation = this.renderSchema(schema);
    if (this.type === "clickhouse") {
      const clusterClause = await this.modelMaterialization.clickhouseOnClusterClause({ schema, identifier: "" });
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
      this.type === "athena" && metadata.type === "table" && !this.athenaNativeDrop(config) && this.modelMaterialization.athenaUsesGlueCatalog()
        ? await this.modelMaterialization.athenaAws().getTableLocation(this.modelMaterialization.athenaGlueRelation(relation))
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
        const clusterClause = this.type === "clickhouse" ? await this.modelMaterialization.clickhouseOnClusterClause(relation, config) : "";
        await this.execute(`DROP ${kind} IF EXISTS ${this.renderRelation(relation)}${clusterClause}`);
      } catch (error) {
        lastError = error;
        continue;
      }
      if (athenaLocation) await this.modelMaterialization.athenaAws().deleteS3Prefix(athenaLocation);
      return;
    }
    throw new DbtError(`Could not drop ${metadata.type} relation ${relation.identifier}`, { code: "RELATION_DROP_FAILED", cause: lastError });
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
      if (expanded) await this.modelMaterialization.alterColumnType(to, targetColumn.name, expanded);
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

  async createModel(options: Parameters<DbtAdapter["createModel"]>[0]): Promise<void> {
    return this.modelMaterialization.createModel(options);
  }

  async createSnapshot(options: SnapshotOptions): Promise<void> {
    const sql = cleanSql(options.sql);
    if (!sql) throw new DbtError(`Snapshot ${options.relation.identifier} compiled to an empty query`, { code: "EMPTY_SNAPSHOT" });
    const config = options.config as ModelConfig & Record<string, unknown>;
    if (this.type === "athena") this.modelMaterialization.athenaTableType(config);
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

  // Keep adjacent versions distinct even when the source clock is ahead of the warehouse.
  private snapshotAfter(start: string, now: string): string {
    let next: string;
    switch (this.type) {
      case "clickhouse":
        next = `addMicroseconds(${start}, 1)`;
        break;
      case "bigquery":
        next = `TIMESTAMP_ADD(${start}, INTERVAL 1 MICROSECOND)`;
        break;
      case "exasol":
        next = `ADD_SECONDS(${start}, 0.001)`;
        break;
      case "athena":
      case "trino":
      case "starburst":
        next = `date_add('millisecond', 1, ${start})`;
        break;
      case "redshift":
        next = `${start} + INTERVAL '1 microsecond'`;
        break;
      case "snowflake":
        next = `DATEADD(microsecond, 1, ${start})`;
        break;
      default:
        next = `${start} + INTERVAL 1 MICROSECOND`;
    }
    return `GREATEST(${now}, ${next})`;
  }

  private snapshotScdExpression(uniqueKey: string[], alias: string, timestampExpression: string): string {
    const keys = uniqueKey.map((key) => `${alias}.${this.quote(key)}`);
    const usePipes = this.type === "snowflake" || this.type === "redshift" || this.type === "clickhouse";
    const input = snapshotIdInput(keys, timestampExpression, this.castStringType(), usePipes);
    if (this.type === "clickhouse") return `halfMD5(${input})`;
    if (isTrinoCompatible(this.type)) return `TO_HEX(MD5(TO_UTF8(${input})))`;
    const digest = `MD5(${input})`;
    return this.type === "bigquery" ? `TO_HEX(${digest})` : digest;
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
    const resourceTagsOption = this.type === "bigquery" ? this.modelMaterialization.bigQueryResourceTagsOption(config) : undefined;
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
    const snapshotTimestamp = this.type === "clickhouse" ? "now64(6)" : "CAST(CURRENT_TIMESTAMP AS TIMESTAMP)";
    const rawTimestamp = `${source}.${this.quote(updatedAt)}`;
    const timestampExpression = updatedAt
      ? `COALESCE(CAST(${rawTimestamp} AS ${this.type === "clickhouse" ? "Nullable(DateTime64(6))" : "TIMESTAMP"}), ${snapshotTimestamp})`
      : snapshotTimestamp;
    const active =
      validToCurrent === undefined
        ? `${target}.${this.quote(validTo)} IS NULL`
        : `(${target}.${this.quote(validTo)} = ${validToCurrent} OR ${target}.${this.quote(validTo)} IS NULL)`;
    const keyMatch = this.modelMaterialization.keyMatch(uniqueKey, target, source, snapshot.nullSafeKeyEquality === true);
    const changed =
      strategy === "timestamp"
        ? `${rawTimestamp} IS NOT NULL AND (${target}.${this.quote(updatedAt)} IS NULL OR ${timestampExpression} > ${target}.${this.quote(updatedAtColumn)})`
        : checkColumns.map((column) => this.distinctPredicate(`${target}.${this.quote(column)}`, `${source}.${this.quote(column)}`)).join(" OR ");
    const sourceScd = this.snapshotScdExpression(uniqueKey, source, timestampExpression);
    const snapshotHasDeletes = hardDeletes === "new_record";
    const metadataNames = [scdId, updatedAtColumn, validFrom, validTo, ...(snapshotHasDeletes ? [isDeleted] : [])];
    const insertColumns = [...sourceNames, ...metadataNames];
    const changeType = "__dbt_change_type";
    const sourceRefs = sourceNames.map((name) => `${source}.${this.quote(name)}`);
    const targetRefs = sourceNames.map((name) => `${target}.${this.quote(name)}`);
    const start = `${target}.${this.quote(validFrom)}`;
    const observed = this.snapshotAfter(start, snapshotTimestamp);
    const boundary = `CASE WHEN ${timestampExpression} <= ${start} THEN ${observed} ELSE ${timestampExpression} END`;
    // Invalidate mode leaves a gap between deletion and restoration. A restored
    // key has no active row to join, so look up its previous closing time.
    let priorJoin = "";
    let insertTime = boundary;
    if (hardDeletes === "invalidate" && updatedAt) {
      const keys = uniqueKey.map((key) => this.quote(key)).join(", ");
      const priorMatch = this.modelMaterialization.keyMatch(uniqueKey, "dbt_prior", source, snapshot.nullSafeKeyEquality === true);
      const end = this.quote(validTo);
      priorJoin = ` LEFT JOIN (SELECT ${keys}, MAX(${end}) AS ${end} FROM ${relation} AS ${target} WHERE NOT (${active}) GROUP BY ${keys}) AS dbt_prior ON ${priorMatch}`;
      insertTime = `CASE WHEN ${target}.${this.quote(scdId)} IS NULL AND ${timestampExpression} < dbt_prior.${end} THEN GREATEST(${snapshotTimestamp}, dbt_prior.${end}) ELSE ${boundary} END`;
    }
    const activeTargetMatch = `${active} AND ${keyMatch}`;
    const sourceInsertCondition = [
      `${target}.${this.quote(scdId)} IS NULL`,
      ...(snapshotHasDeletes ? [`COALESCE(${target}.${this.quote(isDeleted)}, FALSE) = TRUE`] : []),
      `(${changed})`,
    ].join(" OR ");
    const sourceInsert = `SELECT ${[
      ...sourceRefs,
      `${this.snapshotScdExpression(uniqueKey, source, insertTime)} AS ${this.quote(scdId)}`,
      `${timestampExpression} AS ${this.quote(updatedAtColumn)}`,
      `${insertTime} AS ${this.quote(validFrom)}`,
      `${validToOpen} AS ${this.quote(validTo)}`,
      ...(snapshotHasDeletes ? [`FALSE AS ${this.quote(isDeleted)}`] : []),
      `${stringLiteral("insert")} AS ${this.quote(changeType)}`,
    ].join(", ")} FROM dbt_snapshot_source AS ${source} LEFT JOIN ${relation} AS ${target} ON ${activeTargetMatch}${priorJoin} WHERE ${sourceInsertCondition}`;

    const sourceUpdateCondition = snapshotHasDeletes ? `((${changed}) OR COALESCE(${target}.${this.quote(isDeleted)}, FALSE) = TRUE)` : `(${changed})`;
    const sourceUpdate = `SELECT ${[
      ...targetRefs,
      `${target}.${this.quote(scdId)} AS ${this.quote(scdId)}`,
      `${target}.${this.quote(updatedAtColumn)} AS ${this.quote(updatedAtColumn)}`,
      `${target}.${this.quote(validFrom)} AS ${this.quote(validFrom)}`,
      `${boundary} AS ${this.quote(validTo)}`,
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
        `${observed} AS ${this.quote(validTo)}`,
        ...(snapshotHasDeletes ? [`COALESCE(${target}.${this.quote(isDeleted)}, FALSE) AS ${this.quote(isDeleted)}`] : []),
        `${stringLiteral("update")} AS ${this.quote(changeType)}`,
      ];
      const missingFromSource = `NOT EXISTS (SELECT 1 FROM dbt_snapshot_source AS ${source} WHERE ${this.modelMaterialization.keyMatch(uniqueKey, target, source, snapshot.nullSafeKeyEquality === true)})`;
      const deletedFilter = snapshotHasDeletes ? ` AND COALESCE(${target}.${this.quote(isDeleted)}, FALSE) = FALSE` : "";
      branches.push(`SELECT ${sourceNamesAndMetadata.join(", ")} FROM ${relation} AS ${target} WHERE ${active} AND ${missingFromSource}${deletedFilter}`);

      if (snapshotHasDeletes) {
        const deletedScd = this.snapshotScdExpression(uniqueKey, target, observed);
        branches.push(
          `SELECT ${[
            ...targetRefs,
            `${deletedScd} AS ${this.quote(scdId)}`,
            `${observed} AS ${this.quote(updatedAtColumn)}`,
            `${observed} AS ${this.quote(validFrom)}`,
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
        await this.modelMaterialization.createClickhouseTableFromQuery(snapshot.relation, initialSnapshotSql, config);
      } else if (this.type === "athena") {
        const athenaInitialSnapshotSql = await this.modelMaterialization.athenaCtasQuery(initialSnapshotSql, config);
        await this.execute(
          `CREATE TABLE ${relation}${await this.modelMaterialization.athenaCtasOptions(snapshot.relation, config)} AS ${athenaInitialSnapshotSql}`,
        );
      } else {
        await this.execute(`CREATE TABLE ${relation}${formatClause}${tableOptions} AS ${initialSnapshotSql}`);
      }
      return;
    }

    if (this.type === "athena") {
      const actualType = await this.athenaRelationTableType(snapshot.relation);
      const configuredType = this.modelMaterialization.athenaTableType(config);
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
      if (!(this.type === "athena" && this.modelMaterialization.athenaTableType(config) === "hive")) {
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
        uniqueKey,
        scdId,
        validTo,
        changeType,
        modelConfig: config,
      });
      return;
    }
    if (this.type === "athena" && this.modelMaterialization.athenaTableType(config) === "hive") {
      await this.replaceAthenaHiveSnapshot({
        relation: snapshot.relation,
        stageQuery,
        insertColumns,
        uniqueKey,
        scdId,
        changeType,
        ...(snapshotHasDeletes ? { isDeleted } : {}),
        modelConfig: config,
      });
      return;
    }
    const versionMatch = this.snapshotVersionMatch(uniqueKey, scdId, "dbt_target", "dbt_stage");
    const stageName = this.quote(`__dbt_snapshot_${randomUUID().replaceAll("-", "")}`);
    if (this.type === "redshift") {
      await this.execute(`CREATE TEMP TABLE ${stageName} AS ${stageQuery}`);
      try {
        await this.execute("BEGIN TRANSACTION");
        await this.execute(
          `UPDATE ${relation} AS dbt_target SET ${this.quote(validTo)} = dbt_stage.${this.quote(validTo)} FROM ${stageName} AS dbt_stage WHERE ${versionMatch} AND ${mergeActive} AND dbt_stage.${this.quote(changeType)} = 'update'`,
        );
        await this.execute(
          `INSERT INTO ${relation} (${insertColumns.map((name) => this.quote(name)).join(", ")}) SELECT ${insertColumns.map((name) => `dbt_stage.${this.quote(name)}`).join(", ")} FROM ${stageName} AS dbt_stage WHERE dbt_stage.${this.quote(changeType)} = 'insert' AND NOT EXISTS (SELECT 1 FROM ${relation} AS dbt_target WHERE ${versionMatch})`,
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
        await this.execute(`MERGE INTO ${relation} AS dbt_target USING ${stageName} AS dbt_stage ON ${versionMatch} ${updateClause} ${insertClause}`);
      } finally {
        await this.execute(`DROP VIEW IF EXISTS ${stageName}`).catch(() => undefined);
      }
      return;
    }
    const mergeSource = `(${stageQuery})`;
    const aliasKeyword = this.type === "exasol" ? "" : " AS";
    await this.execute(
      `MERGE INTO ${relation}${aliasKeyword} dbt_target USING ${mergeSource}${aliasKeyword} dbt_stage ON ${versionMatch} ${updateClause} ${insertClause}`,
    );
  }

  private async clickhouseSnapshotMerge(options: {
    relation: RelationParts;
    stageQuery: string;
    insertColumns: string[];
    uniqueKey: string[];
    scdId: string;
    validTo: string;
    changeType: string;
    modelConfig: ModelConfig;
  }): Promise<void> {
    const stage = this.modelMaterialization.clickhouseTemporaryRelation(options.relation, "snapshot_stage");
    const upsert = this.modelMaterialization.clickhouseTemporaryRelation(options.relation, "snapshot_upsert");
    const backup = this.modelMaterialization.clickhouseTemporaryRelation(options.relation, "snapshot_backup");
    const targetName = this.renderRelation(options.relation);
    const stageName = this.renderRelation(stage);
    const upsertName = this.renderRelation(upsert);
    const insertColumns = options.insertColumns.map((column) => this.quote(column)).join(", ");
    const querySettings = this.modelMaterialization.clickhouseQuerySettings(options.modelConfig);
    const versionMatch = this.snapshotVersionMatch(options.uniqueKey, options.scdId, "dbt_snapshot_target", "dbt_snapshot_changes");
    const retainedColumns = options.insertColumns.map((column) => `dbt_snapshot_target.${this.quote(column)}`).join(", ");
    let targetMovedToBackup = false;
    let preserveBackup = false;
    try {
      await this.modelMaterialization.createClickhouseTableFromQuery(stage, options.stageQuery, options.modelConfig);
      await this.execute(`CREATE TABLE ${upsertName} AS ${targetName}`);
      await this.execute(
        `INSERT INTO ${upsertName} (${insertColumns})\nSELECT ${retainedColumns} FROM ${targetName} AS dbt_snapshot_target LEFT ANTI JOIN ${stageName} AS dbt_snapshot_changes ON ${versionMatch}${querySettings}`,
      );

      const changedFields = [...new Set([options.scdId, ...options.uniqueKey, options.validTo])].map((name) => this.quote(name));
      const changedRows = `SELECT ${changedFields.join(", ")} FROM ${stageName} WHERE ${this.quote(options.changeType)} IN ('update', 'delete')`;
      const updatedColumns = options.insertColumns.map((column) =>
        column.toLowerCase() === options.validTo.toLowerCase()
          ? `dbt_snapshot_changes.${this.quote(options.validTo)}`
          : `dbt_snapshot_target.${this.quote(column)}`,
      );
      await this.execute(
        `INSERT INTO ${upsertName} (${insertColumns})\nSELECT ${updatedColumns.join(", ")} FROM ${targetName} AS dbt_snapshot_target INNER JOIN (${changedRows}) AS dbt_snapshot_changes ON ${versionMatch}${querySettings}`,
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
      await this.modelMaterialization.dropClickhouseTable(stage).catch(() => undefined);
      await this.modelMaterialization.dropClickhouseTable(upsert).catch(() => undefined);
      if (!preserveBackup && !targetMovedToBackup) await this.modelMaterialization.dropClickhouseTable(backup).catch(() => undefined);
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
    const stagingLocation = this.modelMaterialization.athenaTableLocation(stagingRelation, config, true);
    const delimiter = typeof config.delimiter === "string" ? config.delimiter : ",";
    const quote = typeof config.quote === "string" ? config.quote : '"';
    const escape = typeof config.escape === "string" ? config.escape : quote;
    const csvRows = [seed.columns, ...(empty ? [] : seed.rows.map((row) => row.map((value) => (nullValues.has(value) ? "" : value))))];
    const body = new TextEncoder().encode(serializeSeedCsvTable(csvRows, delimiter, quote, escape));
    const uploadArgs = mapping(
      config.seed_s3_upload_args ?? config.seedS3UploadArgs ?? this.profile?.target.seed_s3_upload_args ?? this.profile?.target.seedS3UploadArgs,
    );
    const aws = this.modelMaterialization.athenaAws();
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
      const ctasQuery = await this.modelMaterialization.athenaCtasQuery(select, config);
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

  async loadSeed(options: { relation: RelationParts; filePath: string; config?: ModelConfig; empty?: boolean; fullRefresh?: boolean }): Promise<void> {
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
    const athenaSeedCtasOptions = athenaSeedByS3 ? await this.modelMaterialization.athenaCtasOptions(options.relation, config) : undefined;
    await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "default");
    const relation = this.renderRelation(options.relation);
    const reuseTable = this.type !== "athena" && !options.fullRefresh && (await this.getRelationMetadata(options.relation))?.type === "table";
    if (reuseTable) await this.execute(`TRUNCATE TABLE ${relation}`);
    else await this.dropRelation(options.relation, config);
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
      const tableType = this.modelMaterialization.athenaTableType(config);
      const location = this.modelMaterialization.athenaTableLocation(options.relation, config);
      if (tableType === "iceberg") {
        await this.execute(`CREATE TABLE ${relation} (${definitions}) LOCATION ${stringLiteral(location)} TBLPROPERTIES ('table_type' = 'ICEBERG')`);
      } else {
        await this.execute(`CREATE EXTERNAL TABLE ${relation} (${definitions}) STORED AS PARQUET LOCATION ${stringLiteral(location)}`);
      }
    } else if (!reuseTable) {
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

  private bigQueryResourceTagsConfig(config?: ModelConfig): string {
    const option = this.modelMaterialization.bigQueryResourceTagsOption(config);
    return option === undefined ? "" : ` OPTIONS(${option})`;
  }

  private async queryRelationColumns(relation: RelationParts): Promise<DbtAdapterColumn[]> {
    if (this.type === "bigquery" && this.shouldSubmitBigQueryJobs()) {
      const result = await this.execute(`SELECT * FROM ${this.renderRelation(relation)} LIMIT 0`, { fetch: true });
      return result.columns.map((name, index) => ({ name, type: result.columnTypes?.[index] ?? "STRING" }));
    }
    const table = await this.requireConnection().query(`SELECT * FROM ${this.renderRelation(relation)} LIMIT 0`);
    return table.schema.fields.map((field) => ({ name: field.name, type: arrowFieldSqlType(field.type, this.type) }));
  }

  private distinctPredicate(left: string, right: string): string {
    if (this.type === "spark" || this.type === "databricks") return `NOT (${left} <=> ${right})`;
    if (this.type === "clickhouse") return `(${left} != ${right} OR (${left} IS NULL AND ${right} IS NOT NULL) OR (${left} IS NOT NULL AND ${right} IS NULL))`;
    if (this.type === "exasol") return `(${left} <> ${right} OR (${left} IS NULL AND ${right} IS NOT NULL) OR (${left} IS NOT NULL AND ${right} IS NULL))`;
    return `${left} IS DISTINCT FROM ${right}`;
  }

  private castStringType(): string {
    return this.type === "bigquery" || this.type === "spark" || this.type === "databricks"
      ? "STRING"
      : this.type === "clickhouse"
        ? "Nullable(String)"
        : "VARCHAR";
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
