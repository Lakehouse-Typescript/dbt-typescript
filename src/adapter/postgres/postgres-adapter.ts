import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import os from "node:os";
import path from "node:path";
import { Client, Pool } from "pg";
import type { PoolConfig, PoolClient, QueryResult as PgQueryResult } from "pg";
import { DbtError } from "../../core/errors.js";
import { expandedColumnType } from "../../core/relation.js";
import { renderContractTableSchema } from "../../core/model-contract.js";
import { incrementalMergeUpdateColumns, resolveIncrementalPredicates } from "../incremental-config.js";
import { renderCreateFunctionSql } from "../function-sql.js";
import { buildSnapshotSqlPlan, normalizeSnapshotConfig } from "../snapshot-sql.js";
import { parseSeedCsvRows, trimTrailingEmptySeedColumns } from "../seed-csv.js";
import { emitDbtWarning } from "../../core/warnings.js";
import type {
  DbtAdapter,
  DbtAdapterColumn,
  DbtCachedRelation,
  DbtFunctionMetadata,
  DbtIncrementalStrategySqlRenderer,
  DbtMicrobatchExecution,
  DbtModelContract,
  DbtProfile,
  DbtQueryCommentRuntime,
  DbtRelationMetadata,
  Materialization,
  ModelConfig,
  QueryResult,
  RelationParts,
  SnapshotOptions,
} from "../../core/types.js";

interface CsvTable {
  columns: string[];
  rows: string[][];
}

interface TableColumn {
  name: string;
  type: string;
}

function postgresQueryType(typeId: number): string {
  switch (typeId) {
    case 18:
      return "CHAR";
    case 25:
      return "TEXT";
    case 16:
      return "BOOLEAN";
    case 20:
      return "BIGINT";
    case 21:
      return "SMALLINT";
    case 23:
      return "INTEGER";
    case 26:
      return "OID";
    case 1042:
      return "CHAR";
    case 1043:
      return "VARCHAR";
    case 1082:
      return "DATE";
    case 1114:
      return "TIMESTAMP";
    case 1184:
      return "TIMESTAMPTZ";
    case 700:
      return "REAL";
    case 701:
      return "DOUBLE PRECISION";
    case 1700:
      return "NUMERIC";
    default:
      return `OID ${typeId}`;
  }
}

interface PostgresExecutionContext {
  transactionClient?: PoolClient;
}

function mapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function cleanSql(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "");
}

function withSqlHeader(sqlHeader: string | undefined, sql: string): string {
  const header = sqlHeader?.trim();
  return header ? `${header}\n${sql}` : sql;
}

interface PostgresIndexConfig {
  columns: string[];
  unique: boolean;
  type: string;
}

interface PostgresIndexState extends PostgresIndexConfig {
  name: string;
}

const POSTGRES_INDEX_TYPES = new Set(["btree", "hash", "gist", "spgist", "gin", "brin"]);
const POSTGRES_MODEL_INDEX_PREFIX = "__dbt_ts_idx_";

function postgresModelIndexes(value: unknown, modelName: string): PostgresIndexConfig[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new DbtError(`PostgreSQL model ${modelName} indexes must be a list`, { code: "INVALID_INDEX_CONFIG" });
  }
  return value.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new DbtError(`PostgreSQL model ${modelName} index ${index + 1} must be a mapping`, { code: "INVALID_INDEX_CONFIG" });
    }
    const config = entry as Record<string, unknown>;
    if (
      !Array.isArray(config.columns) ||
      config.columns.length === 0 ||
      config.columns.some((column) => typeof column !== "string" || column.trim().length === 0)
    ) {
      throw new DbtError(`PostgreSQL model ${modelName} index ${index + 1} requires a non-empty columns list`, { code: "INVALID_INDEX_CONFIG" });
    }
    if (config.unique !== undefined && typeof config.unique !== "boolean") {
      throw new DbtError(`PostgreSQL model ${modelName} index ${index + 1} unique must be a boolean`, { code: "INVALID_INDEX_CONFIG" });
    }
    const type = config.type === undefined ? "btree" : typeof config.type === "string" ? config.type.trim().toLowerCase() : "";
    if (!POSTGRES_INDEX_TYPES.has(type)) {
      throw new DbtError(`PostgreSQL model ${modelName} index ${index + 1} type must be one of ${[...POSTGRES_INDEX_TYPES].join(", ")}`, {
        code: "INVALID_INDEX_CONFIG",
      });
    }
    const unexpected = Object.keys(config).filter((key) => !["columns", "unique", "type"].includes(key));
    if (unexpected.length > 0) {
      throw new DbtError(
        `PostgreSQL model ${modelName} index ${index + 1} has unsupported option${unexpected.length === 1 ? "" : "s"} ${unexpected.map((key) => JSON.stringify(key)).join(", ")}`,
        { code: "INVALID_INDEX_CONFIG" },
      );
    }
    return {
      columns: (config.columns as string[]).map((column) => column.trim()),
      unique: config.unique === true,
      type,
    };
  });
}

function postgresModelIndexName(relation: RelationParts, index: number, defaultSchema: string): string {
  const stableKey = [relation.schema ?? defaultSchema, relation.identifier, String(index)].join("\u0000");
  return `${POSTGRES_MODEL_INDEX_PREFIX}${createHash("sha256").update(stableKey).digest("hex").slice(0, 32)}`;
}

function postgresMaterializedViewOnConfigurationChange(config: ModelConfig | undefined): "apply" | "continue" | "fail" {
  const value = config?.on_configuration_change ?? config?.onConfigurationChange ?? "apply";
  if (typeof value !== "string" || !["apply", "continue", "fail"].includes(value.trim().toLowerCase())) {
    throw new DbtError("PostgreSQL materialized view on_configuration_change must be apply, continue, or fail", { code: "INVALID_MODEL_CONFIG" });
  }
  return value.trim().toLowerCase() as "apply" | "continue" | "fail";
}

function parseSeedCsv(source: string, config: ModelConfig): CsvTable {
  const delimiter = typeof config.delimiter === "string" ? config.delimiter : ",";
  const quote = typeof config.quote === "string" ? config.quote : '"';
  const escape = typeof config.escape === "string" ? config.escape : quote;
  if (delimiter.length !== 1 || quote.length !== 1 || escape.length !== 1) {
    throw new DbtError("PostgreSQL seed delimiter, quote, and escape values must each be one character", { code: "INVALID_SEED_CSV" });
  }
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

function inferColumnType(values: string[]): string {
  const nonEmpty = values.filter((value) => value.length > 0);
  if (nonEmpty.length === 0) return "TEXT";
  if (nonEmpty.every((value) => /^(true|false)$/i.test(value))) return "BOOLEAN";
  if (nonEmpty.every((value) => /^[-+]?\d+$/.test(value))) {
    const numbers = nonEmpty.map(BigInt);
    if (numbers.every((value) => value >= -2147483648n && value <= 2147483647n)) return "INTEGER";
    if (numbers.every((value) => value >= -9223372036854775808n && value <= 9223372036854775807n)) return "BIGINT";
    return "NUMERIC";
  }
  if (nonEmpty.every((value) => /^[-+]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][-+]?\d+)?$/.test(value))) return "NUMERIC";
  if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) return "DATE";
  if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value))) return "TIMESTAMP";
  return "TEXT";
}

function parsePort(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new DbtError("PostgreSQL port must be an integer from 1 to 65535", { code: "INVALID_PROFILE" });
  return port;
}

function effectiveThreadLimit(threads: number): number {
  return threads > 0 ? threads : Math.max(1, os.availableParallelism());
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function retryableConnectionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"].includes(code);
}

export class PostgresAdapter implements DbtAdapter {
  readonly tracksAdapterQueriesAtConnection = true;
  readonly type = "postgres";
  readonly supportsIncrementalContracts = true;
  readonly supportsModelConstraints = true;
  private pool: Pool | undefined;
  private fallbackTransactionClient: PoolClient | undefined;
  private readonly transactionClients = new Set<PoolClient>();
  private readonly activeQueryCounts = new Map<PoolClient, number>();
  private readonly executionContext = new AsyncLocalStorage<PostgresExecutionContext>();
  private queryCommentRuntime: DbtQueryCommentRuntime | undefined;
  private readonly queryCommentTargets = new WeakSet<object>();
  private profile: DbtProfile | undefined;
  private projectQuotingPolicy: Readonly<Record<string, boolean | null>> = {};
  private serverVersionNum = 0;
  private cancellationClientConfig: PoolConfig | undefined;
  private executionInterrupted = false;

  get maxConcurrentNodes(): number {
    return this.profile ? effectiveThreadLimit(this.profile.threads) : 1;
  }

  setQueryCommentRuntime(runtime: DbtQueryCommentRuntime): void {
    this.queryCommentRuntime = runtime;
  }

  private decorateQueryArgument(query: unknown): unknown {
    const runtime = this.queryCommentRuntime;
    if (!runtime) return query;
    if (typeof query === "string") return runtime.decorate(query);
    if (typeof query === "object" && query !== null && !Array.isArray(query) && typeof (query as { text?: unknown }).text === "string") {
      const config = query as Record<string, unknown>;
      return { ...config, text: runtime.decorate(String(config.text)) };
    }
    return query;
  }

  private installClientQueryCommentRuntime(client: PoolClient): void {
    if (this.queryCommentTargets.has(client)) return;
    const target = client as unknown as { query: (...args: unknown[]) => unknown };
    const originalQuery = target.query.bind(client);
    target.query = (query, ...args) => {
      const querySql =
        typeof query === "string"
          ? query
          : typeof query === "object" && query !== null && !Array.isArray(query) && typeof (query as { text?: unknown }).text === "string"
            ? String((query as { text: string }).text)
            : undefined;
      const callbackIndex = args.findIndex((argument) => typeof argument === "function");
      const callback = callbackIndex >= 0 ? (args[callbackIndex] as (...callbackArgs: unknown[]) => unknown) : undefined;
      if (this.executionInterrupted) {
        const error = new DbtError("The dbt command was interrupted", { code: "COMMAND_INTERRUPTED" });
        if (callback) {
          callback(error);
          return undefined;
        }
        return Promise.reject(error);
      }
      this.activeQueryCounts.set(client, (this.activeQueryCounts.get(client) ?? 0) + 1);
      const finish = (): void => {
        const activeCount = this.activeQueryCounts.get(client) ?? 0;
        if (activeCount <= 1) this.activeQueryCounts.delete(client);
        else this.activeQueryCounts.set(client, activeCount - 1);
      };
      if (callback && callbackIndex >= 0) {
        const runtime = this.queryCommentRuntime;
        let resolveTracked: ((value: unknown) => void) | undefined;
        let rejectTracked: ((error: unknown) => void) | undefined;
        const trackingPromise =
          runtime?.trackAdapterQuery && querySql !== undefined
            ? new Promise<unknown>((resolve, reject) => {
                resolveTracked = resolve;
                rejectTracked = reject;
              })
            : undefined;
        const tracking = trackingPromise && runtime?.trackAdapterQuery ? runtime.trackAdapterQuery(querySql!, () => trackingPromise) : undefined;
        void tracking?.catch(() => undefined);
        const callbackArgs = [...args];
        callbackArgs[callbackIndex] = (...values: unknown[]) => {
          finish();
          if (values[0] !== undefined && values[0] !== null) rejectTracked?.(values[0]);
          else resolveTracked?.(values[1]);
          return callback(...values);
        };
        try {
          return originalQuery(this.decorateQueryArgument(query), ...callbackArgs);
        } catch (error) {
          finish();
          rejectTracked?.(error);
          throw error;
        }
      }
      try {
        const result = originalQuery(this.decorateQueryArgument(query), ...args);
        if (typeof result === "object" && result !== null && "then" in result && typeof result.then === "function") {
          const queryResult = Promise.resolve(result);
          const runtime = this.queryCommentRuntime;
          const tracked = runtime?.trackAdapterQuery && querySql !== undefined ? runtime.trackAdapterQuery(querySql, () => queryResult) : queryResult;
          return tracked.finally(finish);
        }
        finish();
        return result;
      } catch (error) {
        finish();
        throw error;
      }
    };
    this.queryCommentTargets.add(client);
  }

  private async connectClient(): Promise<PoolClient> {
    const client = await this.requirePool().connect();
    this.installClientQueryCommentRuntime(client);
    return client;
  }

  async connect(profile: DbtProfile): Promise<void> {
    if (this.pool) return;
    const modeValue = profile.target.sslmode;
    const mode = typeof modeValue === "string" ? modeValue.toLowerCase() : "prefer";
    if (!["disable", "allow", "prefer", "require", "verify-ca", "verify-full"].includes(mode)) {
      throw new DbtError(`PostgreSQL sslmode ${JSON.stringify(mode)} is not supported`, { code: "INVALID_PROFILE" });
    }
    const sslSettings = await this.sslSettings(profile, mode);
    const attempts = mode === "disable" ? [false] : mode === "allow" ? [false, sslSettings] : mode === "prefer" ? [sslSettings, false] : [sslSettings];
    const retries = Math.max(0, Number(profile.target.retries ?? 1) || 0);
    let lastError: unknown;
    for (let retry = 0; retry <= retries; retry += 1) {
      for (const ssl of attempts) {
        const poolConfig = this.poolConfig(profile, ssl);
        const pool = new Pool(poolConfig);
        pool.on("error", (error) => console.error(`PostgreSQL connection error: ${error.message}`));
        pool.on("connect", (client) => this.installClientQueryCommentRuntime(client));
        pool.on("remove", (client) => this.activeQueryCounts.delete(client));
        try {
          await pool.query("SELECT 1");
          const version = await pool.query<{ server_version_num: string }>("SHOW server_version_num");
          this.serverVersionNum = Number(version.rows[0]?.server_version_num ?? 0);
          this.pool = pool;
          this.profile = profile;
          this.cancellationClientConfig = poolConfig;
          return;
        } catch (error) {
          lastError = error;
          await pool.end();
          const text = errorMessage(error).toLowerCase();
          const sslFallback =
            (mode === "prefer" && ssl !== false && text.includes("does not support ssl")) ||
            (mode === "allow" && ssl === false && (text.includes("ssl off") || text.includes("no encryption")));
          if (sslFallback) continue;
          if (retryableConnectionError(error) && retry < retries) break;
          throw new DbtError(`Could not connect to PostgreSQL: ${errorMessage(error)}`, { code: "POSTGRES_CONNECTION_FAILED", cause: error });
        }
      }
      if (retry < retries) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new DbtError(`Could not connect to PostgreSQL: ${errorMessage(lastError)}`, { code: "POSTGRES_CONNECTION_FAILED", cause: lastError });
  }

  private async sslSettings(profile: DbtProfile, mode: string): Promise<PoolConfig["ssl"]> {
    if (mode === "disable") return false;
    const target = profile.target;
    const readCertificate = async (key: string): Promise<Buffer | undefined> => {
      const filename = target[key];
      if (typeof filename !== "string" || filename.length === 0) return undefined;
      const expanded = filename.startsWith("~/") ? path.join(os.homedir(), filename.slice(2)) : filename;
      return readFile(path.resolve(expanded));
    };
    const [ca, key, cert] = await Promise.all([readCertificate("sslrootcert"), readCertificate("sslkey"), readCertificate("sslcert")]);
    return {
      rejectUnauthorized: mode === "verify-ca" || mode === "verify-full",
      ...(ca ? { ca } : {}),
      ...(key ? { key } : {}),
      ...(cert ? { cert } : {}),
    };
  }

  private poolConfig(profile: DbtProfile, ssl: PoolConfig["ssl"]): PoolConfig {
    const target = profile.target;
    const timeout = Number(target.connect_timeout ?? 10);
    const config: PoolConfig = {
      max: effectiveThreadLimit(profile.threads),
      connectionTimeoutMillis: Number.isFinite(timeout) && timeout >= 0 ? timeout * 1000 : 10_000,
      ssl,
    };
    const host = target.host;
    const user = target.user ?? target.username;
    const password = target.password;
    const database = target.dbname ?? target.database ?? profile.database;
    const port = parsePort(target.port);
    if (typeof host === "string") config.host = host;
    if (typeof user === "string") config.user = user;
    if (typeof password === "string") config.password = password;
    if (typeof database === "string") config.database = database;
    if (port !== undefined) config.port = port;
    const keepalivesIdle = Number(target.keepalives_idle ?? 0);
    if (keepalivesIdle > 0) {
      config.keepAlive = true;
      config.keepAliveInitialDelayMillis = keepalivesIdle * 1000;
    }
    if (typeof target.application_name === "string") config.application_name = target.application_name;
    config.onConnect = async (client) => {
      if (typeof target.role === "string" && target.role.length > 0) await client.query(`SET ROLE ${quoteIdentifier(target.role)}`);
      if (typeof target.search_path === "string" && target.search_path.length > 0)
        await client.query("SELECT set_config('search_path', $1, false)", [target.search_path]);
    };
    return config;
  }

  /** Calls `close()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async close(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    this.fallbackTransactionClient = undefined;
    this.profile = undefined;
    this.serverVersionNum = 0;
    this.cancellationClientConfig = undefined;
    this.executionInterrupted = false;
    this.activeQueryCounts.clear();
    const transactionClients = [...this.transactionClients];
    this.transactionClients.clear();
    for (const client of transactionClients) {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    await pool?.end();
  }

  async cancelActiveQuery(): Promise<boolean> {
    this.executionInterrupted = true;
    const activeClients = [...this.activeQueryCounts.keys()];
    const config = this.cancellationClientConfig;
    if (activeClients.length === 0 || !config) return false;
    const cancellationClient = new Client(config);
    await cancellationClient.connect();
    try {
      let cancelled = false;
      for (const client of activeClients) {
        const processId = (client as unknown as { processID?: unknown }).processID;
        if (typeof processId !== "number") continue;
        const result = await cancellationClient.query<{ cancelled: boolean }>("SELECT pg_cancel_backend($1) AS cancelled", [processId]);
        cancelled ||= result.rows[0]?.cancelled === true;
      }
      return cancelled;
    } finally {
      await cancellationClient.end().catch(() => undefined);
    }
  }

  async withExecutionContext<T>(action: () => Promise<T>): Promise<T> {
    if (this.executionContext.getStore()) return action();
    return this.executionContext.run({}, action);
  }

  async beginTransaction(): Promise<void> {
    const context = this.executionContext.getStore();
    if (context?.transactionClient || this.fallbackTransactionClient)
      throw new DbtError("A PostgreSQL transaction is already active", { code: "TRANSACTION_ALREADY_ACTIVE" });
    const client = await this.connectClient();
    try {
      await client.query("BEGIN");
      this.transactionClients.add(client);
      if (context) context.transactionClient = client;
      else this.fallbackTransactionClient = client;
    } catch (error) {
      client.release();
      throw error;
    }
  }

  async commitTransaction(): Promise<void> {
    const context = this.executionContext.getStore();
    const client = context?.transactionClient ?? this.fallbackTransactionClient;
    if (!client) return;
    try {
      await client.query("COMMIT");
    } finally {
      if (context?.transactionClient === client) delete context.transactionClient;
      if (this.fallbackTransactionClient === client) this.fallbackTransactionClient = undefined;
      this.transactionClients.delete(client);
      client.release();
    }
  }

  async rollbackTransaction(): Promise<void> {
    const context = this.executionContext.getStore();
    const client = context?.transactionClient ?? this.fallbackTransactionClient;
    if (!client) return;
    try {
      await client.query("ROLLBACK");
    } finally {
      if (context?.transactionClient === client) delete context.transactionClient;
      if (this.fallbackTransactionClient === client) this.fallbackTransactionClient = undefined;
      this.transactionClients.delete(client);
      client.release();
    }
  }

  async execute(sql: string, options: { fetch?: boolean } = {}): Promise<QueryResult> {
    const response = await this.currentConnection().query(sql);
    const result = (Array.isArray(response) ? response[response.length - 1] : response) as PgQueryResult<Record<string, unknown>> | undefined;
    if (!result) return { columns: [], rows: [], rowCount: 0 };
    const columns = result.fields.map((field) => field.name);
    const rows = options.fetch ? result.rows.map((row) => columns.map((column) => (row as Record<string, unknown>)[column])) : [];
    return {
      columns,
      columnTypes: result.fields.map((field) => postgresQueryType(field.dataTypeID)),
      rows,
      rowCount: result.rowCount ?? rows.length,
    };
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
    const parts: Array<[string | undefined, "schema" | "identifier"]> = [
      [relation.schema, "schema"],
      [relation.identifier, "identifier"],
    ];
    const included = parts.filter((entry): entry is [string, "schema" | "identifier"] => typeof entry[0] === "string" && entry[0].length > 0);
    if (included.length === 0) throw new DbtError("PostgreSQL relations require an identifier", { code: "INVALID_RELATION" });
    return included.map(([part, name]) => this.quoteRelationPart(part, name)).join(".");
  }

  async createSchema(schema: string): Promise<void> {
    await this.currentConnection().query(`CREATE SCHEMA IF NOT EXISTS ${this.quoteRelationPart(schema, "schema")}`);
  }

  async dropSchema(schema: string): Promise<void> {
    await this.currentConnection().query("DROP SCHEMA IF EXISTS " + this.quoteRelationPart(schema, "schema") + " CASCADE");
  }

  async dropRelation(relation: RelationParts): Promise<void> {
    const connection = this.currentConnection();
    const result = await connection.query<{ relkind: string }>("SELECT c.relkind FROM pg_class c WHERE c.oid = to_regclass($1) LIMIT 1", [
      this.renderRelation(relation),
    ]);
    const relkind = result.rows[0]?.relkind;
    if (!relkind) return;
    const objectType = relkind === "m" ? "MATERIALIZED VIEW" : relkind === "v" ? "VIEW" : relkind === "f" ? "FOREIGN TABLE" : "TABLE";
    await connection.query(`DROP ${objectType} IF EXISTS ${this.renderRelation(relation)}`);
  }

  async renameRelation(from: RelationParts, to: RelationParts): Promise<void> {
    if (from.database && to.database && from.database !== to.database) {
      throw new DbtError("PostgreSQL relation renames must stay within the connected database", { code: "UNSUPPORTED_RELATION_RENAME" });
    }
    const metadata = await this.getRelationMetadata(from);
    if (!metadata) return;
    const objectType = metadata.type === "materialized_view" ? "MATERIALIZED VIEW" : metadata.type === "view" ? "VIEW" : "TABLE";
    const defaultSchema = this.profile?.schema ?? "public";
    const fromSchema = from.schema ?? defaultSchema;
    const toSchema = to.schema ?? defaultSchema;
    const current: RelationParts = { ...from, schema: fromSchema };
    const moved: RelationParts = { ...from, schema: toSchema };
    const destination: RelationParts = { ...to, schema: toSchema };
    const transactionClient = this.currentTransactionClient();
    const client = transactionClient ?? (await this.connectClient());
    try {
      if (!transactionClient) await client.query("BEGIN");
      if (fromSchema !== toSchema) {
        await client.query("ALTER " + objectType + " " + this.renderRelation(current) + " SET SCHEMA " + this.quoteRelationPart(toSchema, "schema"));
      }
      await client.query(
        "ALTER " + objectType + " " + this.renderRelation(moved) + " RENAME TO " + this.quoteRelationPart(destination.identifier, "identifier"),
      );
      if (!transactionClient) await client.query("COMMIT");
    } catch (error) {
      if (!transactionClient) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (!transactionClient) client.release();
    }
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
    const transactionClient = this.currentTransactionClient();
    const client = transactionClient ?? (await this.connectClient());
    try {
      if (!transactionClient) await client.query("BEGIN");
      for (const column of expansions) {
        await client.query("ALTER TABLE " + this.renderRelation(to) + " ALTER COLUMN " + quoteIdentifier(column.name) + " TYPE " + column.type);
      }
      if (!transactionClient) await client.query("COMMIT");
    } catch (error) {
      if (!transactionClient) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (!transactionClient) client.release();
    }
  }

  async createFunction(options: { relation: RelationParts; body: string; metadata: DbtFunctionMetadata; config?: ModelConfig }): Promise<void> {
    await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "public");
    const sql = renderCreateFunctionSql({
      adapterType: this.type,
      relation: this.renderRelation(options.relation),
      body: options.body,
      metadata: options.metadata,
      config: options.config ?? {},
      quote: (identifier) => this.quote(identifier),
    });
    await this.requirePool().query(sql);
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
    const sql = cleanSql(options.sql);
    if (!sql) throw new DbtError(`Model ${options.relation.identifier} compiled to an empty query`, { code: "EMPTY_MODEL" });
    await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "public");
    const relation = this.renderRelation(options.relation);
    if (options.materialized === "ephemeral") return;
    if (options.materialized === "view") {
      await this.dropRelation(options.relation);
      await this.requirePool().query(withSqlHeader(options.sqlHeader, `CREATE VIEW ${relation} AS\n${sql}`));
      return;
    }
    if (options.materialized === "table") {
      if (options.contract) await this.createContractTable(options.relation, sql, options.contract, options.sqlHeader);
      else {
        await this.dropRelation(options.relation);
        await this.requirePool().query(withSqlHeader(options.sqlHeader, `CREATE TABLE ${relation} AS\n${sql}`));
      }
      await this.ensurePostgresModelIndexes(options.relation, options.modelConfig);
      return;
    }
    if (options.materialized === "materialized_view") {
      await this.createPostgresMaterializedView({
        relation: options.relation,
        sql,
        ...(options.modelConfig === undefined ? {} : { modelConfig: options.modelConfig }),
        fullRefresh: options.fullRefresh === true,
      });
      return;
    }
    if (options.materialized === "incremental") {
      const configuredStrategy = options.incrementalStrategy ?? (options.uniqueKey === undefined || options.uniqueKey === null ? "append" : "delete+insert");
      const customMicrobatchWithoutBatch =
        configuredStrategy === "microbatch" && options.microbatch === undefined && options.renderIncrementalStrategySql !== undefined;
      if (configuredStrategy === "microbatch" && !customMicrobatchWithoutBatch) {
        if (!options.microbatch) throw new DbtError("PostgreSQL microbatch execution requires a batch context", { code: "INVALID_MICROBATCH_CONFIG" });
        const eventTime = options.microbatch.eventTime.trim();
        const queryColumns = await this.getColumnsInQuery(sql, options.sqlHeader);
        if (!eventTime || !queryColumns.some((column) => column.name.toLowerCase() === eventTime.toLowerCase())) {
          throw new DbtError(`PostgreSQL microbatch event_time ${JSON.stringify(eventTime)} must be returned by the model query`, {
            code: "INVALID_INCREMENTAL_CONFIG",
          });
        }
        const keys = typeof options.uniqueKey === "string" ? [options.uniqueKey] : (options.uniqueKey ?? []);
        if (keys.length === 0 || keys.some((key) => typeof key !== "string" || key.trim().length === 0)) {
          throw new DbtError("PostgreSQL microbatch models require a non-empty unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
        }
      } else if (options.microbatch) {
        throw new DbtError("PostgreSQL batch context requires incremental_strategy='microbatch'", { code: "INVALID_MICROBATCH_CONFIG" });
      }
      if (options.fullRefresh || !(await this.relationExists(options.relation))) {
        if (options.contract) await this.createContractTable(options.relation, sql, options.contract, options.sqlHeader);
        else {
          await this.dropRelation(options.relation);
          await this.requirePool().query(withSqlHeader(options.sqlHeader, `CREATE TABLE ${relation} AS\n${sql}`));
        }
        await this.ensurePostgresModelIndexes(options.relation, options.modelConfig);
        return;
      }
      if (options.microbatch) {
        const eventTime = options.microbatch.eventTime.toLowerCase();
        const targetColumns = await this.getColumnsInRelation(options.relation);
        if (!targetColumns.some((column) => column.name.toLowerCase() === eventTime)) {
          throw new DbtError(`PostgreSQL microbatch event_time ${JSON.stringify(options.microbatch.eventTime)} does not exist in the target table`, {
            code: "INVALID_INCREMENTAL_CONFIG",
          });
        }
      }
      const strategy = configuredStrategy === "microbatch" ? "merge" : configuredStrategy;
      if (strategy === "append") {
        if (options.contractEnforced) await this.appendContractRows(options.relation, sql, options.onSchemaChange ?? "fail", options.sqlHeader);
        else await this.requirePool().query(withSqlHeader(options.sqlHeader, `INSERT INTO ${relation}\n${sql}`));
        await this.ensurePostgresModelIndexes(options.relation, options.modelConfig);
        return;
      }
      if (
        options.renderIncrementalStrategySql &&
        (options.microbatch !== undefined || customMicrobatchWithoutBatch || !["merge", "delete+insert"].includes(strategy))
      ) {
        const keys = typeof options.uniqueKey === "string" ? [options.uniqueKey] : (options.uniqueKey ?? []);
        await this.upsertIncremental({
          relation: options.relation,
          sql,
          strategy,
          keys,
          ...(options.uniqueKey === undefined ? {} : { uniqueKey: options.uniqueKey }),
          renderIncrementalStrategySql: options.renderIncrementalStrategySql,
          ...(options.modelConfig ? { modelConfig: options.modelConfig } : {}),
          nullSafeKeyEquality: options.nullSafeKeyEquality === true,
          ...(options.onSchemaChange ? { onSchemaChange: options.onSchemaChange } : {}),
          ...(options.microbatch ? { microbatch: options.microbatch } : {}),
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
        });
        await this.ensurePostgresModelIndexes(options.relation, options.modelConfig);
        return;
      }
      if ((strategy === "merge" || strategy === "delete+insert") && options.uniqueKey) {
        const keys = Array.isArray(options.uniqueKey) ? options.uniqueKey : [options.uniqueKey];
        if (keys.length === 0 || keys.some((key) => typeof key !== "string" || key.trim().length === 0))
          throw new DbtError(`Incremental strategy ${JSON.stringify(strategy)} requires a non-empty unique_key`, { code: "INVALID_INCREMENTAL_CONFIG" });
        await this.upsertIncremental({
          relation: options.relation,
          sql,
          strategy,
          keys,
          ...(options.modelConfig ? { modelConfig: options.modelConfig } : {}),
          nullSafeKeyEquality: options.nullSafeKeyEquality === true,
          ...(options.onSchemaChange ? { onSchemaChange: options.onSchemaChange } : {}),
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
        });
        await this.ensurePostgresModelIndexes(options.relation, options.modelConfig);
        return;
      }
      if (strategy === "merge" || strategy === "delete+insert")
        throw new DbtError(`Incremental strategy ${JSON.stringify(strategy)} requires a unique_key`, { code: "INVALID_INCREMENTAL_CONFIG" });
      throw new DbtError(`PostgreSQL incremental strategy ${JSON.stringify(strategy)} is not supported`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    }
    throw new DbtError(`PostgreSQL materialization ${JSON.stringify(options.materialized)} is not supported`, { code: "UNSUPPORTED_MATERIALIZATION" });
  }

  private async withPostgresTransaction<T>(action: (client: PoolClient) => Promise<T>): Promise<T> {
    const transactionClient = this.currentTransactionClient();
    const client = transactionClient ?? (await this.connectClient());
    try {
      if (!transactionClient) await client.query("BEGIN");
      const result = await action(client);
      if (!transactionClient) await client.query("COMMIT");
      return result;
    } catch (error) {
      if (!transactionClient) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (!transactionClient) client.release();
    }
  }

  private async postgresModelIndexState(client: Pool | PoolClient, relation: RelationParts): Promise<PostgresIndexState[]> {
    const schema = relation.schema ?? this.profile?.schema ?? "public";
    const result = await client.query<{
      name: string;
      is_unique: boolean;
      method: string;
      columns: string[];
    }>(
      "SELECT index_class.relname AS name, index_info.indisunique AS is_unique, access_method.amname AS method, ARRAY(SELECT attribute.attname::text FROM pg_attribute AS attribute WHERE attribute.attrelid = index_info.indrelid AND attribute.attnum = ANY(index_info.indkey) ORDER BY array_position(index_info.indkey::smallint[], attribute.attnum)) AS columns FROM pg_index AS index_info JOIN pg_class AS table_class ON table_class.oid = index_info.indrelid JOIN pg_namespace AS table_namespace ON table_namespace.oid = table_class.relnamespace JOIN pg_class AS index_class ON index_class.oid = index_info.indexrelid JOIN pg_am AS access_method ON access_method.oid = index_class.relam WHERE table_namespace.nspname = $1 AND table_class.relname = $2 AND left(index_class.relname, length($3)) = $3",
      [schema, relation.identifier, POSTGRES_MODEL_INDEX_PREFIX],
    );
    return result.rows.map((row) => ({
      name: row.name,
      unique: row.is_unique,
      type: row.method.toLowerCase(),
      columns: row.columns ?? [],
    }));
  }

  private postgresModelIndexStates(relation: RelationParts, indexes: PostgresIndexConfig[]): PostgresIndexState[] {
    const defaultSchema = this.profile?.schema ?? "public";
    return indexes.map((index, position) => ({
      ...index,
      name: postgresModelIndexName(relation, position, defaultSchema),
    }));
  }

  private samePostgresModelIndex(current: PostgresIndexState, expected: PostgresIndexState): boolean {
    return (
      current.name === expected.name &&
      current.unique === expected.unique &&
      current.type === expected.type &&
      current.columns.length === expected.columns.length &&
      current.columns.every((column, index) => column === expected.columns[index])
    );
  }

  private async reconcilePostgresModelIndexes(client: PoolClient, relation: RelationParts, expectedIndexes: PostgresIndexState[]): Promise<void> {
    const currentIndexes = await this.postgresModelIndexState(client, relation);
    const expectedByName = new Map(expectedIndexes.map((index) => [index.name, index]));
    const matchingNames = new Set<string>();
    const schema = relation.schema ?? this.profile?.schema ?? "public";

    for (const current of currentIndexes) {
      const expected = expectedByName.get(current.name);
      if (expected && this.samePostgresModelIndex(current, expected)) {
        matchingNames.add(current.name);
        continue;
      }
      await client.query(`DROP INDEX IF EXISTS ${this.renderRelation({ schema, identifier: current.name })}`);
    }

    for (const expected of expectedIndexes) {
      if (matchingNames.has(expected.name)) continue;
      const unique = expected.unique ? "UNIQUE " : "";
      const columns = expected.columns.map(quoteIdentifier).join(", ");
      await client.query(`CREATE ${unique}INDEX ${quoteIdentifier(expected.name)} ON ${this.renderRelation(relation)} USING ${expected.type} (${columns})`);
    }
  }

  private async ensurePostgresModelIndexes(relation: RelationParts, modelConfig?: ModelConfig): Promise<void> {
    const indexes = postgresModelIndexes(modelConfig?.indexes, relation.identifier);
    const expectedIndexes = this.postgresModelIndexStates(relation, indexes);
    if (expectedIndexes.length === 0 && (await this.postgresModelIndexState(this.currentConnection(), relation)).length === 0) return;
    await this.withPostgresTransaction(async (client) => {
      await this.reconcilePostgresModelIndexes(client, relation, expectedIndexes);
    });
  }

  private async createPostgresMaterializedView(options: {
    relation: RelationParts;
    sql: string;
    modelConfig?: ModelConfig;
    fullRefresh: boolean;
  }): Promise<void> {
    const { relation, sql, modelConfig, fullRefresh } = options;
    const requestedIndexes = postgresModelIndexes(modelConfig?.indexes, relation.identifier);
    const expectedIndexes = this.postgresModelIndexStates(relation, requestedIndexes);
    const onConfigurationChange = postgresMaterializedViewOnConfigurationChange(modelConfig);
    const relationName = this.renderRelation(relation);
    const existing = await this.getRelationMetadata(relation);

    if (existing?.type !== "materialized_view" || fullRefresh) {
      await this.withPostgresTransaction(async (client) => {
        if (existing) {
          const objectType = existing.type === "view" ? "VIEW" : existing.type === "materialized_view" ? "MATERIALIZED VIEW" : "TABLE";
          await client.query(`DROP ${objectType} IF EXISTS ${relationName}`);
        }
        await client.query(`CREATE MATERIALIZED VIEW ${relationName} AS\n${sql}`);
        await this.reconcilePostgresModelIndexes(client, relation, expectedIndexes);
      });
      return;
    }

    const currentIndexes = await this.postgresModelIndexState(this.currentConnection(), relation);
    const currentByName = new Map(currentIndexes.map((index) => [index.name, index]));
    const expectedByName = new Map(expectedIndexes.map((index) => [index.name, index]));
    const indexConfigurationChanged =
      currentIndexes.length !== expectedIndexes.length ||
      expectedIndexes.some((expected) => {
        const current = currentByName.get(expected.name);
        return current === undefined || !this.samePostgresModelIndex(current, expected);
      }) ||
      currentIndexes.some((current) => !expectedByName.has(current.name));

    if (indexConfigurationChanged && onConfigurationChange === "fail") {
      throw new DbtError(`PostgreSQL materialized view ${relation.identifier} has index configuration changes`, {
        code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED",
      });
    }
    if (indexConfigurationChanged && onConfigurationChange === "continue") {
      emitDbtWarning(
        "MaterializedViewConfigurationChange",
        `Index configuration changes were identified and on_configuration_change was set to continue for ${relationName}.`,
      );
    }

    await this.withPostgresTransaction(async (client) => {
      if (indexConfigurationChanged && onConfigurationChange === "apply") {
        await this.reconcilePostgresModelIndexes(client, relation, expectedIndexes);
      }
      await client.query(`REFRESH MATERIALIZED VIEW ${relationName}`);
    });
  }

  private async createContractTable(relationParts: RelationParts, sql: string, contract: DbtModelContract, sqlHeader?: string): Promise<void> {
    const relation = this.renderRelation(relationParts);
    const stagingParts: RelationParts = { ...relationParts, identifier: `__dbt_contract_${randomUUID().replaceAll("-", "")}` };
    const staging = this.renderRelation(stagingParts);
    const existing = await this.getRelationMetadata(relationParts);
    const columns = contract.columns.map((column) => quoteIdentifier(column.name)).join(", ");
    const client = await this.connectClient();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE TABLE ${staging} (\n${renderContractTableSchema(this, contract)}\n)`);
      await client.query(withSqlHeader(sqlHeader, `INSERT INTO ${staging} (${columns})\n${sql}`));
      if (existing) {
        const objectType = existing.type === "view" ? "VIEW" : existing.type === "materialized_view" ? "MATERIALIZED VIEW" : "TABLE";
        await client.query(`DROP ${objectType} ${relation}`);
      }
      await client.query(`ALTER TABLE ${staging} RENAME TO ${this.quoteRelationPart(relationParts.identifier, "identifier")}`);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async appendContractRows(relationParts: RelationParts, sql: string, schemaChange: string, sqlHeader?: string): Promise<void> {
    const sourceColumns = await this.getColumnsInQuery(sql, sqlHeader);
    const relation = this.renderRelation(relationParts);
    const client = await this.connectClient();
    try {
      await client.query("BEGIN");
      const targetColumns = await this.readColumns(client, relation);
      const sourceNames = new Set(sourceColumns.map((column) => column.name));
      const targetNames = new Set(targetColumns.map((column) => column.name));
      if (targetColumns.some((column) => !sourceNames.has(column.name))) {
        throw new DbtError(`Incremental model ${relationParts.identifier} has columns outside its enforced contract`, { code: "MODEL_CONTRACT_MISMATCH" });
      }
      const missing = sourceColumns.filter((column) => !targetNames.has(column.name));
      if (missing.length > 0 && schemaChange === "fail") {
        throw new DbtError(`Incremental model ${relationParts.identifier} has a changed column set`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
      }
      if (schemaChange === "append_new_columns") {
        for (const column of missing) await client.query(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`);
      }
      const columns = sourceColumns.map((column) => quoteIdentifier(column.name)).join(", ");
      await client.query(withSqlHeader(sqlHeader, `INSERT INTO ${relation} (${columns})\n${sql}`));
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async upsertIncremental(options: {
    relation: RelationParts;
    sql: string;
    strategy: string;
    keys: string[];
    uniqueKey?: string | string[];
    modelConfig?: ModelConfig;
    renderIncrementalStrategySql?: DbtIncrementalStrategySqlRenderer;
    nullSafeKeyEquality?: boolean;
    onSchemaChange?: string;
    microbatch?: DbtMicrobatchExecution;
    sqlHeader?: string;
  }): Promise<void> {
    const relation = this.renderRelation(options.relation);
    const stageName = `__dbt_incremental_${randomUUID().replaceAll("-", "")}`;
    const stageRelation = quoteIdentifier(stageName);
    const client = await this.connectClient();
    try {
      await client.query("BEGIN");
      await client.query(withSqlHeader(options.sqlHeader, `CREATE TEMP TABLE ${stageRelation} AS\n${options.sql}`));
      const [stageColumns, targetColumns] = await Promise.all([this.readColumns(client, `pg_temp.${stageRelation}`), this.readColumns(client, relation)]);
      const stageNames = new Set(stageColumns.map((column) => column.name));
      const targetNames = new Set(targetColumns.map((column) => column.name));
      const newColumns = stageColumns.filter((column) => !targetNames.has(column.name));
      const removedColumns = targetColumns.filter((column) => !stageNames.has(column.name));
      const stageTypes = new Map(stageColumns.map((column) => [column.name, column.type.toLowerCase()]));
      const changedTypes = targetColumns.filter((column) => stageTypes.has(column.name) && stageTypes.get(column.name) !== column.type.toLowerCase());
      const schemaChange = options.onSchemaChange ?? "ignore";
      if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange))
        throw new DbtError(`PostgreSQL schema change mode ${JSON.stringify(schemaChange)} is not supported`, { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
      if (schemaChange === "fail" && (newColumns.length > 0 || removedColumns.length > 0 || changedTypes.length > 0))
        throw new DbtError(`Incremental model ${options.relation.identifier} has a changed column set`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
      if (schemaChange === "append_new_columns" || schemaChange === "sync_all_columns") {
        for (const column of newColumns) await client.query(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`);
      }
      if (schemaChange === "sync_all_columns") {
        for (const column of changedTypes) {
          const type = stageColumns.find((entry) => entry.name === column.name)?.type;
          if (type)
            await client.query(
              `ALTER TABLE ${relation} ALTER COLUMN ${quoteIdentifier(column.name)} TYPE ${type} USING ${quoteIdentifier(column.name)}::${type}`,
            );
        }
        for (const column of removedColumns) await client.query(`ALTER TABLE ${relation} DROP COLUMN ${quoteIdentifier(column.name)}`);
      }
      const currentTargetNames = new Set((await this.readColumns(client, relation)).map((column) => column.name));
      const columns = stageColumns.map((column) => column.name).filter((name) => currentTargetNames.has(name));
      if (columns.length === 0)
        throw new DbtError(`Incremental model ${options.relation.identifier} has no shared columns with its existing table`, {
          code: "INCREMENTAL_SCHEMA_CHANGED",
        });
      if (options.keys.some((key) => !columns.includes(key)))
        throw new DbtError(`Incremental model ${options.relation.identifier} is missing a unique key column`, { code: "INVALID_INCREMENTAL_CONFIG" });
      if (options.renderIncrementalStrategySql) {
        const currentTargetColumns = await this.readColumns(client, relation);
        const destColumns = columns.flatMap((name) => {
          const column = currentTargetColumns.find((entry) => entry.name === name);
          return column ? [{ name: column.name, type: column.type }] : [];
        });
        const customSql = await this.withExecutionContext(async () => {
          const context = this.executionContext.getStore();
          const previousClient = context?.transactionClient;
          if (context) context.transactionClient = client;
          try {
            return options.renderIncrementalStrategySql!({
              targetRelation: options.relation,
              tempRelation: { identifier: stageName },
              ...(options.uniqueKey === undefined ? (options.keys.length > 0 ? { uniqueKey: options.keys } : {}) : { uniqueKey: options.uniqueKey }),
              destColumns,
              incrementalPredicates: resolveIncrementalPredicates(options.modelConfig),
              ...(options.microbatch === undefined ? {} : { microbatch: options.microbatch }),
            });
          } finally {
            if (context) {
              if (previousClient) context.transactionClient = previousClient;
              else delete context.transactionClient;
            }
          }
        });
        await client.query(customSql);
        await client.query("COMMIT");
        return;
      }
      const matches = [
        ...options.keys.map((key) =>
          options.nullSafeKeyEquality === true
            ? `DBT_INTERNAL_DEST.${quoteIdentifier(key)} IS NOT DISTINCT FROM DBT_INTERNAL_SOURCE.${quoteIdentifier(key)}`
            : `DBT_INTERNAL_DEST.${quoteIdentifier(key)} = DBT_INTERNAL_SOURCE.${quoteIdentifier(key)}`,
        ),
        ...resolveIncrementalPredicates(options.modelConfig).map((predicate) => `(${predicate})`),
      ].join(" AND ");
      const quotedColumns = columns.map(quoteIdentifier).join(", ");
      if (options.strategy === "merge") {
        const updateColumns = incrementalMergeUpdateColumns(columns, options.modelConfig);
        const updateClause =
          updateColumns.length > 0
            ? ` WHEN MATCHED THEN UPDATE SET ${updateColumns.map((column) => `${quoteIdentifier(column)} = DBT_INTERNAL_SOURCE.${quoteIdentifier(column)}`).join(",")}`
            : "";
        if (this.serverVersionNum >= 150000) {
          const values = columns.map((column) => `DBT_INTERNAL_SOURCE.${quoteIdentifier(column)}`).join(", ");
          await client.query(
            `MERGE INTO ${relation} AS DBT_INTERNAL_DEST USING ${stageRelation} AS DBT_INTERNAL_SOURCE ON ${matches}${updateClause} WHEN NOT MATCHED THEN INSERT (${quotedColumns}) VALUES (${values})`,
          );
        } else {
          if (updateColumns.length > 0) {
            await client.query(
              `UPDATE ${relation} AS DBT_INTERNAL_DEST SET ${updateColumns.map((column) => `${quoteIdentifier(column)} = DBT_INTERNAL_SOURCE.${quoteIdentifier(column)}`).join(", ")} FROM ${stageRelation} AS DBT_INTERNAL_SOURCE WHERE ${matches}`,
            );
          }
          await client.query(
            `INSERT INTO ${relation} (${quotedColumns}) SELECT ${columns.map((column) => `DBT_INTERNAL_SOURCE.${quoteIdentifier(column)}`).join(", ")} FROM ${stageRelation} AS DBT_INTERNAL_SOURCE WHERE NOT EXISTS (SELECT 1 FROM ${relation} AS DBT_INTERNAL_DEST WHERE ${matches})`,
          );
        }
      } else {
        await client.query(`DELETE FROM ${relation} AS DBT_INTERNAL_DEST USING ${stageRelation} AS DBT_INTERNAL_SOURCE WHERE ${matches}`);
        await client.query(`INSERT INTO ${relation} (${quotedColumns}) SELECT ${quotedColumns} FROM ${stageRelation}`);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${stageRelation}`).catch(() => undefined);
      client.release();
    }
  }

  async createSnapshot(options: SnapshotOptions): Promise<void> {
    const sql = cleanSql(options.sql);
    if (!sql) throw new DbtError(`Snapshot ${options.relation.identifier} compiled to an empty query`, { code: "EMPTY_SNAPSHOT" });
    const config = options.config as ModelConfig & Record<string, unknown>;
    const stageRelation = quoteIdentifier(`__dbt_snapshot_${randomUUID().replaceAll("-", "")}`);
    const relation = this.renderRelation(options.relation);
    await this.createSchema(options.relation.schema ?? this.profile?.schema ?? "public");
    const client = await this.connectClient();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE TEMP TABLE ${stageRelation} AS\n${sql}`);
      const sourceColumns = await this.readColumns(client, `pg_temp.${stageRelation}`);
      const names = sourceColumns.map((column) => column.name);
      const snapshot = normalizeSnapshotConfig(config, names, options.relation.identifier);
      const targetColumns = await this.readColumns(client, relation);
      if (targetColumns.length === 0) {
        const plan = buildSnapshotSqlPlan({
          ...snapshot,
          relation,
          stage: `pg_temp.${stageRelation}`,
          sourceColumns: names,
          stringType: "TEXT",
          nullTimestamp: "NULL::TIMESTAMP",
          nullSafeKeyEquality: options.nullSafeKeyEquality === true,
        });
        await client.query(plan.createTable);
      } else {
        const existingNames = new Set(targetColumns.map((column) => column.name));
        const requiredMetadata = [snapshot.validFrom, snapshot.validTo, snapshot.scdId, snapshot.updatedAtColumn];
        const missingMetadata = requiredMetadata.filter((name) => !existingNames.has(name));
        if (missingMetadata.length > 0) {
          throw new DbtError(`Snapshot target ${options.relation.identifier} is missing metadata columns: ${missingMetadata.join(", ")}`, {
            code: "INVALID_SNAPSHOT_TARGET",
          });
        }
        for (const column of sourceColumns) {
          if (!existingNames.has(column.name)) await client.query(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`);
        }
        if (snapshot.hardDeletes === "new_record") {
          if (!existingNames.has(snapshot.isDeleted)) {
            await client.query(`ALTER TABLE ${relation} ADD COLUMN ${quoteIdentifier(snapshot.isDeleted)} BOOLEAN`);
          }
          await client.query(`UPDATE ${relation} SET ${quoteIdentifier(snapshot.isDeleted)} = FALSE WHERE ${quoteIdentifier(snapshot.isDeleted)} IS NULL`);
        }
        const plan = buildSnapshotSqlPlan({
          ...snapshot,
          relation,
          stage: `pg_temp.${stageRelation}`,
          sourceColumns: names,
          stringType: "TEXT",
          nullTimestamp: "NULL::TIMESTAMP",
          nullSafeKeyEquality: options.nullSafeKeyEquality === true,
        });
        await client.query(plan.closeChangedRows);
        await client.query(plan.insertSourceRows);
        if (plan.insertDeletedRows) await client.query(plan.insertDeletedRows);
        if (plan.closeDeletedRows) await client.query(plan.closeDeletedRows);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      await client.query(`DROP TABLE IF EXISTS ${stageRelation}`).catch(() => undefined);
      client.release();
    }
  }

  async loadSeed(options: { relation: RelationParts; filePath: string; config?: ModelConfig; empty?: boolean; fullRefresh?: boolean }): Promise<void> {
    const config = options.config ?? {};
    const seed = parseSeedCsv(await readFile(options.filePath, "utf8"), config);
    const columnTypes = mapping(config.columnTypes ?? config.column_types);
    const nullValues = new Set(stringList(config.null_values ?? config.nullValues ?? [""]));
    const columns = seed.columns.map((name, index) => {
      const explicitType = columnTypes[name];
      const type =
        typeof explicitType === "string" && explicitType.trim().length > 0 ? explicitType : inferColumnType(seed.rows.map((row) => row[index] ?? ""));
      return { name, type };
    });
    const relation = this.renderRelation(options.relation);
    const definitions = columns.map((column) => `${quoteIdentifier(column.name)} ${column.type}`).join(", ");
    const transaction = this.currentTransactionClient();
    const client = transaction ?? (await this.connectClient());
    try {
      if (!transaction) await client.query("BEGIN");
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${this.quoteRelationPart(options.relation.schema ?? this.profile?.schema ?? "public", "schema")}`);
      const existing = await client.query<{ relkind: string }>("SELECT c.relkind FROM pg_class c WHERE c.oid = to_regclass($1) LIMIT 1", [relation]);
      const kind = existing.rows[0]?.relkind;
      let recreate = kind !== "r" && kind !== "p";
      if (!recreate && options.fullRefresh) {
        const stage = quoteIdentifier("__dbt_seed_" + randomUUID().replaceAll("-", ""));
        await client.query(`CREATE TEMP TABLE ${stage} (${definitions}) ON COMMIT DROP`);
        const matching = await client.query<{ matches: boolean }>(
          `WITH old_columns AS (
            SELECT attnum, attname, atttypid, atttypmod FROM pg_attribute
            WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped
          ), new_columns AS (
            SELECT attnum, attname, atttypid, atttypmod FROM pg_attribute
            WHERE attrelid = to_regclass($2) AND attnum > 0 AND NOT attisdropped
          )
          SELECT NOT EXISTS (
            (SELECT * FROM old_columns EXCEPT SELECT * FROM new_columns)
            UNION ALL (SELECT * FROM new_columns EXCEPT SELECT * FROM old_columns)
          ) AS matches`,
          [relation, stage],
        );
        recreate = matching.rows[0]?.matches !== true;
        await client.query(`DROP TABLE ${stage}`);
      }
      if (recreate) {
        if (kind) {
          const objectType = kind === "m" ? "MATERIALIZED VIEW" : kind === "v" ? "VIEW" : kind === "f" ? "FOREIGN TABLE" : "TABLE";
          await client.query(`DROP ${objectType} IF EXISTS ${relation}`);
        }
        await client.query(`CREATE TABLE ${relation} (${definitions})`);
      } else {
        await client.query(`TRUNCATE TABLE ${relation}`);
      }
      const maxParameters = 60_000;
      const batchSize = Math.max(1, Math.floor(maxParameters / columns.length));
      for (let start = 0; !options.empty && start < seed.rows.length; start += batchSize) {
        const batch = seed.rows.slice(start, start + batchSize);
        const values: unknown[] = [];
        const valueRows = batch.map((row) => {
          const placeholders = row.map((value) => {
            values.push(nullValues.has(value) ? null : value);
            return `$${values.length}`;
          });
          return `(${placeholders.join(", ")})`;
        });
        const names = columns.map((column) => quoteIdentifier(column.name)).join(", ");
        await client.query(`INSERT INTO ${relation} (${names}) VALUES ${valueRows.join(", ")}`, values);
      }
      if (!transaction) await client.query("COMMIT");
    } catch (error) {
      if (!transaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (!transaction) client.release();
    }
  }

  async relationExists(relation: RelationParts): Promise<boolean> {
    return (await this.getRelationMetadata(relation)) !== null;
  }

  async getRelationMetadata(relation: RelationParts): Promise<DbtRelationMetadata | null> {
    const result = await this.currentConnection().query<{ relkind: string }>("SELECT c.relkind FROM pg_class c WHERE c.oid = to_regclass($1) LIMIT 1", [
      this.renderRelation(relation),
    ]);
    const relkind = result.rows[0]?.relkind;
    if (!relkind || !["r", "p", "f", "m", "v"].includes(relkind)) return null;
    return { type: relkind === "m" ? "materialized_view" : relkind === "v" ? "view" : "table" };
  }

  async listRelationsInSchema(schema: Pick<RelationParts, "database" | "schema">): Promise<DbtCachedRelation[]> {
    const result = await this.currentConnection().query<{ table_schema: string; table_name: string; relkind: string }>(
      "SELECT n.nspname AS table_schema, c.relname AS table_name, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'f', 'm', 'v')",
      [schema.schema ?? "public"],
    );
    return result.rows.map((row) => ({
      database: schema.database ?? null,
      schema: row.table_schema,
      identifier: row.table_name,
      type: row.relkind === "m" ? "materialized_view" : row.relkind === "v" ? "view" : "table",
    }));
  }

  async getColumnsInRelation(relation: RelationParts): Promise<DbtAdapterColumn[]> {
    return (await this.readColumns(this.currentConnection(), this.renderRelation(relation))).map((column) => ({ name: column.name, type: column.type }));
  }

  async getColumnsInQuery(sql: string, sqlHeader?: string): Promise<DbtAdapterColumn[]> {
    const query = cleanSql(sql);
    if (!query) throw new DbtError("Cannot inspect an empty model query", { code: "EMPTY_MODEL" });
    const client = await this.connectClient();
    const temporaryView = `__dbt_contract_${randomUUID().replaceAll("-", "")}`;
    const quotedTemporaryView = quoteIdentifier(temporaryView);
    let temporaryViewCreated = false;
    try {
      await client.query(withSqlHeader(sqlHeader, `CREATE TEMP VIEW ${quotedTemporaryView} AS\n${query}`));
      temporaryViewCreated = true;
      return (await this.readColumns(client, `pg_temp.${quotedTemporaryView}`)).map((column) => ({ name: column.name, type: column.type }));
    } finally {
      try {
        if (temporaryViewCreated) await client.query(`DROP VIEW IF EXISTS pg_temp.${quotedTemporaryView}`);
      } finally {
        client.release();
      }
    }
  }

  private async readColumns(client: Pool | PoolClient, relation: string): Promise<TableColumn[]> {
    const result = await client.query<{ name: string; type: string }>(
      "SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
      [relation],
    );
    return result.rows.map((row) => ({ name: row.name, type: row.type }));
  }

  private requirePool(): Pool {
    if (!this.pool) throw new DbtError("The PostgreSQL adapter is not connected", { code: "ADAPTER_NOT_CONNECTED" });
    return this.pool;
  }

  private currentConnection(): Pool | PoolClient {
    return this.currentTransactionClient() ?? this.requirePool();
  }

  private currentTransactionClient(): PoolClient | undefined {
    return this.executionContext.getStore()?.transactionClient ?? this.fallbackTransactionClient;
  }
}
