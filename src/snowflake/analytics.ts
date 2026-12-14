import { DbtError } from "../core/errors.js";
import type { DbtAdapter, QueryResult } from "../core/types.js";

export type SnowflakeAnalyticsGrain = "hour" | "day";

export interface SnowflakeAnalyticsTimeRange {
  startTime: string;
  endTime: string;
}

export interface SnowflakeWarehouseUsageRequest extends SnowflakeAnalyticsTimeRange {
  warehouse?: string;
  grain?: SnowflakeAnalyticsGrain;
  limit?: number;
}

export interface SnowflakeQueryPerformanceRequest extends SnowflakeAnalyticsTimeRange {
  warehouse?: string;
  user?: string;
  queryTag?: string;
  grain?: SnowflakeAnalyticsGrain;
  limit?: number;
}

interface NormalizedTimeRange {
  startTime: string;
  endTime: string;
}

const MAX_ANALYTICS_RANGE_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_ANALYTICS_LIMIT = 10_000;

function normalizeTime(value: string, field: string): { iso: string; epoch: number } {
  if (typeof value !== "string") {
    throw new DbtError(`${field} must be an ISO date or a timezone-qualified ISO timestamp`, { code: "INVALID_SNOWFLAKE_ANALYTICS_RANGE" });
  }
  const candidate = value.trim();
  const hasDate = /^\d{4}-\d{2}-\d{2}$/.test(candidate);
  const hasZonedTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(candidate);
  if (!hasDate && !hasZonedTime) {
    throw new DbtError(`${field} must be an ISO date or a timezone-qualified ISO timestamp`, { code: "INVALID_SNOWFLAKE_ANALYTICS_RANGE" });
  }
  const epoch = Date.parse(candidate);
  if (!Number.isFinite(epoch)) {
    throw new DbtError(`${field} must be a valid ISO date or timestamp`, { code: "INVALID_SNOWFLAKE_ANALYTICS_RANGE" });
  }
  const datePart = candidate.slice(0, 10);
  if (new Date(`${datePart}T00:00:00.000Z`).toISOString().slice(0, 10) !== datePart) {
    throw new DbtError(`${field} must contain a valid calendar date`, { code: "INVALID_SNOWFLAKE_ANALYTICS_RANGE" });
  }
  return { iso: new Date(epoch).toISOString(), epoch };
}

function normalizedRange(request: SnowflakeAnalyticsTimeRange): NormalizedTimeRange {
  const start = normalizeTime(request.startTime, "startTime");
  const end = normalizeTime(request.endTime, "endTime");
  if (start.epoch >= end.epoch) {
    throw new DbtError("startTime must be earlier than endTime", { code: "INVALID_SNOWFLAKE_ANALYTICS_RANGE" });
  }
  if (end.epoch - start.epoch > MAX_ANALYTICS_RANGE_MS) {
    throw new DbtError("Snowflake Account Usage analytics supports a maximum time range of 365 days", { code: "INVALID_SNOWFLAKE_ANALYTICS_RANGE" });
  }
  return { startTime: start.iso, endTime: end.iso };
}

function normalizedGrain(value: SnowflakeAnalyticsGrain | undefined): SnowflakeAnalyticsGrain {
  const grain = value ?? "day";
  if (grain !== "hour" && grain !== "day") {
    throw new DbtError("grain must be hour or day", { code: "INVALID_SNOWFLAKE_ANALYTICS_GRAIN" });
  }
  return grain;
}

function normalizedLimit(value: number | undefined): number {
  const limit = value ?? 1_000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ANALYTICS_LIMIT) {
    throw new DbtError(`limit must be an integer between 1 and ${MAX_ANALYTICS_LIMIT}`, { code: "INVALID_SNOWFLAKE_ANALYTICS_LIMIT" });
  }
  return limit;
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function rangePredicate(range: NormalizedTimeRange): string {
  return `start_time >= TO_TIMESTAMP_TZ(${sqlString(range.startTime)}) AND start_time < TO_TIMESTAMP_TZ(${sqlString(range.endTime)})`;
}

function optionalEqualsPredicate(column: string, value: string | undefined): string[] {
  const normalized = value?.trim();
  if (!normalized) return [];
  return [`UPPER(${column}) = UPPER(${sqlString(normalized)})`];
}

function optionalExactPredicate(column: string, value: string | undefined): string[] {
  const normalized = value?.trim();
  if (!normalized) return [];
  return [`${column} = ${sqlString(normalized)}`];
}

export function planSnowflakeWarehouseUsageQuery(request: SnowflakeWarehouseUsageRequest): string {
  const range = normalizedRange(request);
  const grain = normalizedGrain(request.grain);
  const limit = normalizedLimit(request.limit);
  const predicates = [rangePredicate(range), ...optionalEqualsPredicate("warehouse_name", request.warehouse)];
  return [
    "SELECT",
    `  DATE_TRUNC('${grain}', start_time) AS period_start,`,
    "  warehouse_name,",
    "  SUM(credits_used) AS credits_used,",
    "  SUM(credits_used_compute) AS credits_used_compute,",
    "  SUM(credits_used_cloud_services) AS credits_used_cloud_services,",
    "  SUM(credits_attributed_compute_queries) AS credits_attributed_compute_queries,",
    "  SUM(CASE WHEN credits_attributed_compute_queries IS NULL THEN NULL ELSE GREATEST(credits_used_compute - credits_attributed_compute_queries, 0) END) AS estimated_idle_compute_credits,",
    "  COALESCE(COUNT_IF(credits_attributed_compute_queries IS NULL), 0) AS hours_without_query_attribution",
    "FROM SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY",
    `WHERE ${predicates.join("\n  AND ")}`,
    "GROUP BY 1, 2",
    "ORDER BY period_start DESC, credits_used DESC NULLS LAST",
    `LIMIT ${limit}`,
  ].join("\n");
}

export function planSnowflakeQueryPerformanceQuery(request: SnowflakeQueryPerformanceRequest): string {
  const range = normalizedRange(request);
  const grain = normalizedGrain(request.grain);
  const limit = normalizedLimit(request.limit);
  const predicates = [
    rangePredicate(range),
    ...optionalEqualsPredicate("warehouse_name", request.warehouse),
    ...optionalEqualsPredicate("user_name", request.user),
    ...optionalExactPredicate("query_tag", request.queryTag),
  ];
  return [
    "SELECT",
    `  DATE_TRUNC('${grain}', start_time) AS period_start,`,
    "  COALESCE(warehouse_name, '(no warehouse)') AS warehouse_name,",
    "  COUNT(*) AS query_count,",
    "  COALESCE(COUNT_IF(execution_status = 'success'), 0) AS successful_queries,",
    "  COALESCE(COUNT_IF(execution_status <> 'success'), 0) AS non_successful_queries,",
    "  ROUND(COALESCE(COUNT_IF(execution_status = 'success'), 0) * 100.0 / NULLIF(COUNT(*), 0), 2) AS success_rate_pct,",
    "  ROUND(AVG(execution_time), 2) AS avg_execution_time_ms,",
    "  APPROX_PERCENTILE(execution_time, 0.50) AS p50_execution_time_ms,",
    "  APPROX_PERCENTILE(execution_time, 0.95) AS p95_execution_time_ms,",
    "  ROUND(AVG(percentage_scanned_from_cache) * 100, 2) AS avg_cache_read_pct,",
    "  SUM(COALESCE(queued_provisioning_time, 0) + COALESCE(queued_repair_time, 0) + COALESCE(queued_overload_time, 0)) AS queued_time_ms,",
    "  SUM(bytes_scanned) AS bytes_scanned,",
    "  SUM(bytes_spilled_to_local_storage) AS bytes_spilled_to_local_storage,",
    "  SUM(bytes_spilled_to_remote_storage) AS bytes_spilled_to_remote_storage",
    "FROM SNOWFLAKE.ACCOUNT_USAGE.QUERY_HISTORY",
    `WHERE ${predicates.join("\n  AND ")}`,
    "GROUP BY 1, 2",
    "ORDER BY p95_execution_time_ms DESC NULLS LAST, query_count DESC",
    `LIMIT ${limit}`,
  ].join("\n");
}

function requireSnowflakeAdapter(adapter: DbtAdapter): void {
  if (adapter.type !== "snowflake") {
    throw new DbtError(`Snowflake analytics requires a Snowflake adapter (received ${adapter.type})`, { code: "SNOWFLAKE_ANALYTICS_ADAPTER_REQUIRED" });
  }
}

async function executeSnowflakeAnalyticsQuery(adapter: DbtAdapter, sql: string): Promise<QueryResult> {
  await adapter.execute("ALTER SESSION SET TIMEZONE = UTC");
  return adapter.execute(sql, { fetch: true });
}

export async function querySnowflakeWarehouseUsage(adapter: DbtAdapter, request: SnowflakeWarehouseUsageRequest): Promise<QueryResult> {
  requireSnowflakeAdapter(adapter);
  return executeSnowflakeAnalyticsQuery(adapter, planSnowflakeWarehouseUsageQuery(request));
}

export async function querySnowflakeQueryPerformance(adapter: DbtAdapter, request: SnowflakeQueryPerformanceRequest): Promise<QueryResult> {
  requireSnowflakeAdapter(adapter);
  return executeSnowflakeAnalyticsQuery(adapter, planSnowflakeQueryPerformanceQuery(request));
}
