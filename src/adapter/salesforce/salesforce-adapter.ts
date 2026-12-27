import { createHash, createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DbtError } from "../../core/errors.js";
import type {
  DbtAdapter,
  DbtAdapterColumn,
  DbtProfile,
  DbtQueryCommentRuntime,
  DbtRelationMetadata,
  Materialization,
  ModelConfig,
  QueryResult,
  RelationParts,
  SnapshotOptions,
} from "../../core/types.js";

type Mapping = Record<string, unknown>;

interface SalesforceQueryResponse extends Mapping {
  columns: string[];
  columnTypes: string[];
  rows: unknown[][];
  rowCount: number;
  queryId?: string;
}

function mapping(value: unknown): Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Mapping) : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function cleanSql(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "");
}

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function profileString(profile: DbtProfile, key: string): string {
  const value = profile.target[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DbtError(`Salesforce profile requires ${JSON.stringify(key)}`, { code: "INVALID_PROFILE" });
  }
  return value.trim();
}

function resolvedPrivateKeyPath(value: string, profilesPath?: string): string {
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.resolve(os.homedir(), value.slice(2));
  if (path.isAbsolute(value)) return value;
  return path.resolve(profilesPath ? path.dirname(profilesPath) : process.cwd(), value);
}

function normalizedApiVersion(value: unknown): string {
  const candidate = typeof value === "number" || typeof value === "string" ? String(value).replace(/^v/i, "") : "64.0";
  if (!/^\d+\.\d+$/.test(candidate)) {
    throw new DbtError(`Salesforce api_version must use the format major.minor, received ${JSON.stringify(value)}`, { code: "INVALID_PROFILE" });
  }
  return candidate;
}

function salesforceObjectName(identifier: string): string {
  const value = identifier.endsWith("__dll") ? identifier : `${identifier}__dll`;
  if (!/^[A-Za-z][A-Za-z0-9_]*__dll$/.test(value)) {
    throw new DbtError(
      `Salesforce Data 360 model name ${JSON.stringify(identifier)} must start with a letter and contain only letters, numbers, or underscores`,
      { code: "INVALID_MODEL_NAME" },
    );
  }
  return value;
}

function dataTransformName(identifier: string): string {
  const base = identifier.replace(/__dll$/, "");
  if (base.includes("__")) {
    throw new DbtError(`Salesforce Data 360 model name ${JSON.stringify(identifier)} cannot contain a double underscore before the __dll suffix`, {
      code: "INVALID_MODEL_NAME",
    });
  }
  let name = `dbt_${base}`.replace(/[^A-Za-z0-9_]/g, "_");
  if (name.length > 40) name = `dbt_${base.slice(0, 27)}_${createHash("sha256").update(base).digest("hex").slice(0, 8)}`;
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || name.includes("__")) {
    throw new DbtError(`Salesforce Data 360 could not derive a valid data transform name from ${JSON.stringify(identifier)}`, { code: "INVALID_MODEL_NAME" });
  }
  return name;
}

function fieldType(sqlType: string): string {
  const type = sqlType
    .trim()
    .toLowerCase()
    .replace(/\s*\(.*\)$/, "");
  if (["bool", "boolean"].includes(type)) return "Boolean";
  if (type === "date") return "Date";
  if (["timestamp", "datetime", "timestamp with time zone", "timestamp without time zone"].includes(type)) return "DateTime";
  if (["tinyint", "smallint", "integer", "int", "bigint", "float", "real", "double", "decimal", "numeric", "number"].includes(type)) return "Number";
  if (["text", "string", "varchar", "char", "character", "uuid", "binary", "varbinary"].includes(type)) return "Text";
  throw new DbtError(`Salesforce Data 360 cannot create a profile field from SQL type ${JSON.stringify(sqlType)}`, { code: "UNSUPPORTED_COLUMN_TYPE" });
}

function resultRows(payload: Mapping, columns: string[]): unknown[][] {
  const candidates = [payload.data, payload.rows, payload.records, payload.returnedRows];
  const raw = candidates.find(Array.isArray);
  if (!Array.isArray(raw)) return [];
  return raw.map((entry): unknown[] => {
    if (Array.isArray(entry)) return entry;
    const record = mapping(mapping(entry).record);
    const values = Object.keys(record).length > 0 ? record : mapping(entry);
    if (columns.length > 0) return columns.map((column) => values[column]);
    return Object.values(values);
  });
}

function metadataColumns(payload: Mapping): DbtAdapterColumn[] {
  const metadata = payload.metadata;
  const fields = Array.isArray(metadata) ? metadata : Array.isArray(mapping(metadata).fields) ? (mapping(metadata).fields as unknown[]) : [];
  return fields.flatMap((entry) => {
    const field = mapping(entry);
    const name = stringValue(field.name) ?? stringValue(field.fieldName) ?? stringValue(field.label);
    const type = stringValue(field.type) ?? stringValue(field.dataType) ?? stringValue(field.typeName) ?? "UNKNOWN";
    return name ? [{ name, type }] : [];
  });
}

function queryStatus(payload: Mapping): string {
  const status = mapping(payload.status);
  return (stringValue(status.completionStatus) ?? stringValue(status.status) ?? stringValue(payload.completionStatus) ?? "").toLowerCase();
}

function queryIdentifier(payload: Mapping): string | undefined {
  return stringValue(mapping(payload.status).queryId) ?? stringValue(payload.queryId) ?? stringValue(payload.queryID);
}

function isQueryComplete(payload: Mapping): boolean {
  const status = queryStatus(payload);
  const progress = Number(mapping(payload.status).progress ?? payload.progress);
  return ["finished", "resultsproduced", "complete", "completed", "success", "successful"].includes(status) || progress >= 1;
}

function apiErrorMessage(payload: unknown): string | undefined {
  if (Array.isArray(payload)) {
    const messages = payload
      .map((entry) => {
        const item = mapping(entry);
        return stringValue(item.message) ?? stringValue(item.error_description);
      })
      .filter((entry): entry is string => entry !== undefined);
    if (messages.length > 0) return messages.join("; ");
  }
  const record = mapping(payload);
  return stringValue(record.message) ?? stringValue(record.error_description) ?? stringValue(record.error);
}

export class SalesforceData360Adapter implements DbtAdapter {
  readonly type = "salesforce";

  private profile: DbtProfile | undefined;
  private accessToken: string | undefined;
  private instanceUrl: string | undefined;
  private privateKey: string | undefined;
  private clientId: string | undefined;
  private username: string | undefined;
  private loginUrl: string | undefined;
  private apiVersion = "64.0";
  private queryCommentRuntime?: DbtQueryCommentRuntime;

  async connect(profile: DbtProfile): Promise<void> {
    this.profile = profile;
    this.clientId = profileString(profile, "client_id");
    this.username = profileString(profile, "username");
    this.loginUrl = profileString(profile, "login_url").replace(/\/+$/, "");
    const keyPath = resolvedPrivateKeyPath(profileString(profile, "private_key_path"), profile.profilesPath);
    this.apiVersion = normalizedApiVersion(profile.target.api_version ?? profile.target.apiVersion);
    const method = profile.target.method ?? "jwt_bearer";
    if (method !== "jwt_bearer") {
      throw new DbtError(`Salesforce authentication method ${JSON.stringify(method)} is not supported`, { code: "UNSUPPORTED_AUTH_METHOD" });
    }
    try {
      this.privateKey = await readFile(keyPath, "utf8");
    } catch (error) {
      throw new DbtError(`Could not read Salesforce private key at ${JSON.stringify(keyPath)}`, { code: "SALESFORCE_PRIVATE_KEY_UNAVAILABLE", cause: error });
    }
    await this.authenticate();
  }

  /** Calls `close()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async close(): Promise<void> {
    this.accessToken = undefined;
    this.instanceUrl = undefined;
    this.privateKey = undefined;
    this.clientId = undefined;
    this.username = undefined;
    this.loginUrl = undefined;
    this.profile = undefined;
  }

  setQueryCommentRuntime(runtime: DbtQueryCommentRuntime): void {
    this.queryCommentRuntime = runtime;
  }

  private async authenticate(): Promise<void> {
    if (!this.privateKey || !this.clientId || !this.username || !this.loginUrl) {
      throw new DbtError("Salesforce adapter is not configured; call connect() first", { code: "ADAPTER_NOT_CONNECTED" });
    }
    const now = Math.floor(Date.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64Url(
      JSON.stringify({
        iss: this.clientId,
        sub: this.username,
        aud: this.loginUrl,
        exp: now + 180,
      }),
    );
    const unsignedToken = `${header}.${claims}`;
    const signer = createSign("RSA-SHA256");
    signer.update(unsignedToken);
    signer.end();
    const assertion = `${unsignedToken}.${signer.sign(this.privateKey, "base64url")}`;
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
    let response: Response;
    try {
      response = await fetch(new URL("/services/oauth2/token", `${this.loginUrl}/`), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new DbtError(`Could not reach Salesforce login URL ${JSON.stringify(this.loginUrl)}`, { code: "SALESFORCE_AUTH_FAILED", cause: error });
    }
    const text = await response.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { message: text };
    }
    if (!response.ok) {
      throw new DbtError(`Salesforce JWT authentication failed: ${apiErrorMessage(payload) ?? response.statusText}`, { code: "SALESFORCE_AUTH_FAILED" });
    }
    const tokenPayload = mapping(payload);
    const accessToken = stringValue(tokenPayload.access_token);
    const instanceUrl = stringValue(tokenPayload.instance_url);
    if (!accessToken || !instanceUrl) {
      throw new DbtError("Salesforce JWT authentication response did not include access_token and instance_url", { code: "SALESFORCE_AUTH_FAILED" });
    }
    this.accessToken = accessToken;
    this.instanceUrl = instanceUrl.replace(/\/+$/, "");
  }

  private async apiRequest(apiPath: string, options: { method?: string; body?: unknown; retryUnauthorized?: boolean } = {}): Promise<unknown> {
    if (!this.accessToken || !this.instanceUrl) {
      throw new DbtError("Salesforce adapter is not connected", { code: "ADAPTER_NOT_CONNECTED" });
    }
    const method = options.method ?? "GET";
    const url = new URL(apiPath, `${this.instanceUrl}/`);
    const headers: Record<string, string> = { authorization: `Bearer ${this.accessToken}`, accept: "application/json" };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    let response: Response;
    try {
      response = await fetch(url, { method, headers, ...(body === undefined ? {} : { body }), signal: AbortSignal.timeout(120_000) });
    } catch (error) {
      throw new DbtError(`Salesforce ${method} ${url.pathname} request failed`, { code: "SALESFORCE_API_ERROR", cause: error });
    }
    if (response.status === 401 && options.retryUnauthorized !== false) {
      await this.authenticate();
      return this.apiRequest(apiPath, { ...options, retryUnauthorized: false });
    }
    const text = await response.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { message: text };
    }
    if (!response.ok) {
      const code = response.status === 404 ? "SALESFORCE_API_NOT_FOUND" : "SALESFORCE_API_ERROR";
      throw new DbtError(`Salesforce ${method} ${url.pathname} failed (${response.status}): ${apiErrorMessage(payload) ?? response.statusText}`, { code });
    }
    return payload;
  }

  private dataSpace(): string {
    return this.profile?.schema || "default";
  }

  private queryPath(queryId?: string, rows = false): string {
    const suffix = queryId === undefined ? "" : `/${encodeURIComponent(queryId)}${rows ? "/rows" : ""}`;
    const url = new URL(`/services/data/v${this.apiVersion}/ssot/query-sql${suffix}`, "https://salesforce.invalid");
    url.searchParams.set("dataspace", this.dataSpace());
    return `${url.pathname}${url.search}`;
  }

  private async querySql(sql: string, fetchRows: boolean): Promise<SalesforceQueryResponse> {
    const response = mapping(
      await this.apiRequest(this.queryPath(), {
        method: "POST",
        body: { sql, adaptiveTimeout: 15, rowLimit: fetchRows ? 2_000 : 1 },
      }),
    );
    const firstMetadata = metadataColumns(response);
    const firstColumns = firstMetadata.map((column) => column.name);
    const queryId = queryIdentifier(response);
    let columns = firstColumns;
    let columnTypes = firstMetadata.map((column) => column.type);
    const rows = fetchRows ? resultRows(response, columns) : [];
    const initialRowCount = Number(mapping(response.status).rowCount ?? response.rowCount ?? response.returnedRows ?? rows.length);
    let expectedRowCount = Number.isFinite(initialRowCount) ? initialRowCount : rows.length;
    let latestResponse = response;

    if (queryId) {
      const statusPath = this.queryPath(queryId);
      const startedAt = Date.now();
      let statusResponse: Mapping = response;
      let status = queryStatus(statusResponse);
      while (!isQueryComplete(statusResponse) && !["failed", "error", "cancelled", "canceled"].includes(status)) {
        if (Date.now() - startedAt > 600_000) {
          throw new DbtError(`Salesforce query ${queryId} did not finish within 10 minutes`, { code: "SALESFORCE_QUERY_TIMEOUT" });
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
        const statusUrl = new URL(statusPath, "https://salesforce.invalid");
        statusUrl.searchParams.set("waitTimeMs", "10000");
        const updated = mapping(await this.apiRequest(`${statusUrl.pathname}${statusUrl.search}`));
        latestResponse = updated;
        statusResponse = updated;
        status = queryStatus(updated);
        const updatedRowCount = Number(mapping(updated.status).rowCount ?? updated.rowCount);
        if (Number.isFinite(updatedRowCount)) expectedRowCount = updatedRowCount;
        const updatedMetadata = metadataColumns(updated);
        if (updatedMetadata.length > 0) {
          columns = updatedMetadata.map((column) => column.name);
          columnTypes = updatedMetadata.map((column) => column.type);
        }
      }
      if (["failed", "error", "cancelled", "canceled"].includes(status)) {
        throw new DbtError(`Salesforce query ${queryId} finished with status ${status}`, { code: "SALESFORCE_QUERY_FAILED" });
      }
      if (fetchRows && isQueryComplete(statusResponse)) {
        const pageSize = 2_000;
        while (rows.length < expectedRowCount) {
          const rowsUrl = new URL(this.queryPath(queryId, true), "https://salesforce.invalid");
          rowsUrl.searchParams.set("rowLimit", String(pageSize));
          rowsUrl.searchParams.set("offset", String(rows.length));
          const page = mapping(await this.apiRequest(`${rowsUrl.pathname}${rowsUrl.search}`));
          const pageMetadata = metadataColumns(page);
          if (columns.length === 0 && pageMetadata.length > 0) {
            columns = pageMetadata.map((column) => column.name);
            columnTypes = pageMetadata.map((column) => column.type);
          }
          const pageRows = resultRows(page, columns);
          if (pageRows.length === 0) break;
          rows.push(...pageRows);
          if (pageRows.length < pageSize) break;
        }
      }
    }

    if (columns.length === 0 && rows.length > 0 && !Array.isArray(rows[0])) columns = Object.keys(mapping(rows[0]));
    const rowCount = Number(mapping(latestResponse.status).rowCount ?? latestResponse.rowCount ?? response.returnedRows ?? rows.length);
    return {
      columns,
      columnTypes,
      rows,
      rowCount: Number.isFinite(rowCount) ? rowCount : rows.length,
      ...(queryId === undefined ? {} : { queryId }),
    };
  }

  async execute(sql: string, options: { fetch?: boolean } = {}): Promise<QueryResult> {
    const query = cleanSql(sql);
    if (!query) throw new DbtError("Cannot execute an empty Salesforce Data 360 query", { code: "EMPTY_QUERY" });
    const runtime = this.queryCommentRuntime;
    const executableSql = runtime?.decorate(query) ?? query;
    const run = async (): Promise<QueryResult> => {
      const result = await this.querySql(executableSql, options.fetch === true);
      return {
        columns: options.fetch ? result.columns : [],
        ...(options.fetch ? { columnTypes: result.columnTypes } : {}),
        rows: options.fetch ? result.rows : [],
        rowCount: result.rowCount,
        ...(result.queryId === undefined ? {} : { queryId: result.queryId }),
      };
    };
    return runtime?.trackAdapterQuery ? runtime.trackAdapterQuery(query, run) : run();
  }

  quote(identifier: string): string {
    return `"${identifier.replaceAll('"', '""')}"`;
  }

  renderRelation(relation: RelationParts): string {
    const identifier = relation.identifier.trim();
    if (!identifier) throw new DbtError("Salesforce relations require an identifier", { code: "INVALID_RELATION" });
    return this.quote(identifier.endsWith("__dll") || identifier.startsWith("__dbt") ? identifier : `${identifier}__dll`);
  }

  async relationExists(relation: RelationParts): Promise<boolean> {
    return (await this.getRelationMetadata(relation)) !== null;
  }

  async getRelationMetadata(relation: RelationParts): Promise<DbtRelationMetadata | null> {
    const objectName = salesforceObjectName(relation.identifier);
    try {
      await this.apiRequest(`/services/data/v${this.apiVersion}/ssot/data-lake-objects/${encodeURIComponent(objectName)}`);
      return { type: "table" };
    } catch (error) {
      if (error instanceof DbtError && error.code === "SALESFORCE_API_NOT_FOUND") return null;
      throw error;
    }
  }

  async getColumnsInRelation(relation: RelationParts): Promise<DbtAdapterColumn[]> {
    const query = `SELECT * FROM ${this.renderRelation(relation)} LIMIT 0`;
    const result = await this.querySql(query, true);
    return result.columns.map((name, index) => ({ name, type: result.columnTypes[index] ?? "UNKNOWN" }));
  }

  async getColumnsInQuery(sql: string, sqlHeader?: string): Promise<DbtAdapterColumn[]> {
    const query = cleanSql(sql);
    if (!query) throw new DbtError("Cannot inspect an empty Salesforce Data 360 query", { code: "EMPTY_QUERY" });
    const header = sqlHeader?.trim();
    const wrapped = `SELECT * FROM (${query}) AS ${this.quote("__dbt_columns")} LIMIT 0`;
    const result = await this.querySql(header ? `${header}\n${wrapped}` : wrapped, true);
    return result.columns.map((name, index) => ({ name, type: result.columnTypes[index] ?? "UNKNOWN" }));
  }

  async createSchema(_schema: string): Promise<void> {
    // Data spaces are provisioned in Data 360 and are not created by SQL DDL.
  }

  async dropSchema(_schema: string): Promise<void> {
    throw new DbtError("Salesforce Data 360 data spaces cannot be dropped through dbt", { code: "UNSUPPORTED_SCHEMA_OPERATION" });
  }

  async dropRelation(relation: RelationParts): Promise<void> {
    throw new DbtError(`Salesforce Data 360 cannot drop ${this.renderRelation(relation)} while transforms depend on it`, { code: "UNSUPPORTED_RELATION_DROP" });
  }

  async renameRelation(from: RelationParts, to: RelationParts): Promise<void> {
    throw new DbtError(`Salesforce Data 360 cannot rename ${this.renderRelation(from)} to ${this.renderRelation(to)}`, { code: "UNSUPPORTED_RELATION_RENAME" });
  }

  async expandTargetColumnTypes(_from: RelationParts, _to: RelationParts): Promise<void> {
    throw new DbtError("Salesforce Data 360 does not support incremental column expansion", { code: "UNSUPPORTED_SCHEMA_CHANGE" });
  }

  async createModel(options: {
    relation: RelationParts;
    sql: string;
    materialized: Materialization;
    sqlHeader?: string;
    modelConfig?: ModelConfig;
    contract?: { aliasTypes: boolean; columns: Array<{ name: string; dataType: string }> };
    contractEnforced?: boolean;
  }): Promise<void> {
    if (options.materialized !== "table") {
      throw new DbtError(`Salesforce Data 360 supports table materialization; received ${JSON.stringify(options.materialized)}`, {
        code: "UNSUPPORTED_MATERIALIZATION",
      });
    }
    const modelConfig = options.modelConfig ?? {};
    const primaryKey = modelConfig.primary_key;
    if (typeof primaryKey !== "string" || primaryKey.trim().length === 0) {
      throw new DbtError(`Salesforce Data 360 model ${JSON.stringify(options.relation.identifier)} requires primary_key`, { code: "INVALID_MODEL_CONFIG" });
    }
    const category = modelConfig.category;
    if (typeof category !== "string" || category.toLowerCase() !== "profile") {
      throw new DbtError(`Salesforce Data 360 model ${JSON.stringify(options.relation.identifier)} requires category='Profile'`, {
        code: "INVALID_MODEL_CONFIG",
      });
    }
    const objectName = salesforceObjectName(options.relation.identifier);
    const transformName = dataTransformName(objectName);
    if (await this.relationExists({ ...options.relation, identifier: objectName })) {
      throw new DbtError(`Salesforce Data 360 model ${objectName} already exists; remove its Data 360 transform and DLO before rebuilding`, {
        code: "SALESFORCE_MODEL_ALREADY_EXISTS",
      });
    }
    const sql = cleanSql(options.sql);
    if (!sql) throw new DbtError(`Model ${objectName} compiled to an empty query`, { code: "EMPTY_MODEL" });
    const header = options.sqlHeader?.trim();
    const query = header ? `${header}\n${sql}` : sql;
    const columns = options.contract?.columns.map((column) => ({ name: column.name, type: column.dataType })) ?? (await this.getColumnsInQuery(query));
    if (columns.length === 0) throw new DbtError(`Salesforce Data 360 could not discover columns for ${objectName}`, { code: "MODEL_COLUMNS_UNAVAILABLE" });
    const invalidColumns = columns.filter((column) => !column.name.endsWith("__c"));
    if (invalidColumns.length > 0) {
      throw new DbtError(`Salesforce Data 360 columns must end with __c: ${invalidColumns.map((column) => column.name).join(", ")}`, {
        code: "INVALID_MODEL_COLUMN_NAME",
      });
    }
    if (!columns.some((column) => column.name.toLowerCase() === primaryKey.toLowerCase())) {
      throw new DbtError(`Salesforce Data 360 primary_key ${JSON.stringify(primaryKey)} must be returned by the model query`, { code: "INVALID_MODEL_CONFIG" });
    }
    const fields = columns.map((column) => ({
      name: column.name,
      label: column.name.replace(/__c$/, "").replaceAll("_", " "),
      type: fieldType(column.type),
      isPrimaryKey: column.name.toLowerCase() === primaryKey.toLowerCase(),
    }));
    const transform = {
      name: transformName,
      label: `dbt ${objectName.replace(/__dll$/, "")}`,
      type: "BATCH",
      definition: {
        expression: sql,
        outputDataObjects: [{ name: objectName, label: objectName, category: "Profile", fields }],
      },
    };
    await this.apiRequest(`/services/data/v${this.apiVersion}/ssot/data-transforms`, { method: "POST", body: transform });
    await this.apiRequest(`/services/data/v${this.apiVersion}/ssot/data-transforms/${encodeURIComponent(transformName)}/actions/run`, { method: "POST" });
    await this.waitForTransform(transformName);
  }

  private async waitForTransform(transformName: string): Promise<void> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < 600_000) {
      const transform = mapping(await this.apiRequest(`/services/data/v${this.apiVersion}/ssot/data-transforms/${encodeURIComponent(transformName)}`));
      const status = (stringValue(transform.lastRunStatus) ?? stringValue(transform.dataTransformStatus) ?? stringValue(transform.status) ?? "").toLowerCase();
      if (["success", "successful", "completed", "complete", "succeeded"].includes(status)) return;
      if (["failed", "error", "cancelled", "canceled"].includes(status)) {
        const reason = stringValue(transform.lastRunStatusErrorCode) ?? stringValue(transform.lastRunErrorMessage) ?? status;
        throw new DbtError(`Salesforce Data 360 transform ${transformName} failed: ${reason}`, { code: "SALESFORCE_TRANSFORM_FAILED" });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
    }
    throw new DbtError(`Salesforce Data 360 transform ${transformName} did not finish within 10 minutes`, { code: "SALESFORCE_TRANSFORM_TIMEOUT" });
  }

  async createSnapshot(_options: SnapshotOptions): Promise<void> {
    throw new DbtError("Salesforce Data 360 does not support snapshots", { code: "UNSUPPORTED_SNAPSHOT" });
  }

  async loadSeed(_options: { relation: RelationParts; filePath: string; config?: ModelConfig; empty?: boolean }): Promise<void> {
    throw new DbtError("Salesforce Data 360 does not support seeds", { code: "UNSUPPORTED_SEED" });
  }
}
