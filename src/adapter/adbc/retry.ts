type ProfileTarget = Record<string, unknown>;

const BIGQUERY_TRANSIENT_JOB_REASONS = new Set([
  "backendError",
  "internalError",
  "badGateway",
  "rateLimitExceeded",
  "jobBackendError",
  "jobInternalError",
  "jobRateLimitExceeded",
]);

const BRIDGE_SQL_STATES = new Set(["08R01", "08R06", "08R07", "28R00", "08R16", "08R17", "08R12", "28R07", "HYR09", "XXR05"]);

const ADBC_STATUS_NAMES: Readonly<Record<number, string>> = {
  1: "unknown",
  2: "not_implemented",
  3: "not_found",
  4: "already_exists",
  5: "invalid_argument",
  6: "invalid_state",
  7: "invalid_data",
  8: "integrity",
  9: "internal",
  10: "io",
  11: "cancelled",
  12: "timeout",
  13: "unauthenticated",
  14: "unauthorized",
  15: "unavailable",
  16: "not_supported",
};

const LAKE_COMPUTE_RETRYABLE_VENDOR_CODES = new Set([4200, 5000, 5003, 5004, 5005, 5205, 5208, 5209, 5210]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function errorChain(error: unknown): unknown[] {
  const values: unknown[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && current !== null && !seen.has(current) && values.length < 5) {
    values.push(current);
    seen.add(current);
    current = record(current)?.cause;
  }
  return values;
}

function errorMessage(error: unknown): string {
  const value = record(error)?.message;
  return typeof value === "string" ? value : String(error);
}

function profileValue(target: ProfileTarget, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(target, key)) return target[key];
  }
  return undefined;
}

function integer(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function boolean(value: unknown): boolean {
  return value === true || value === 1 || (typeof value === "string" && /^(?:true|1|yes)$/i.test(value.trim()));
}

function statusName(error: unknown): string {
  for (const item of errorChain(error)) {
    const value = record(item)?.status ?? record(item)?.statusCode;
    if (typeof value === "number") return ADBC_STATUS_NAMES[value] ?? String(value);
    if (typeof value === "string") return value.toLowerCase().replaceAll(" ", "_");
  }
  return "";
}

function decodedText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  if (value instanceof ArrayBuffer) return new TextDecoder().decode(value);
  if (Array.isArray(value) && value.every((entry) => typeof entry === "number" && entry >= 0 && entry <= 255)) {
    return new TextDecoder().decode(Uint8Array.from(value));
  }
  return undefined;
}

function sqlState(error: unknown): string | undefined {
  for (const item of errorChain(error)) {
    const value = record(item)?.sqlState ?? record(item)?.sqlstate ?? record(item)?.sql_state;
    const decoded = decodedText(value)?.trim();
    if (decoded) return decoded.toUpperCase();
  }
  return undefined;
}

function isBridgeError(error: unknown): boolean {
  return errorChain(error).some((item) => /\[bridge\]/i.test(errorMessage(item))) || BRIDGE_SQL_STATES.has(sqlState(error) ?? "");
}

function vendorCode(error: unknown): number | undefined {
  for (const item of errorChain(error)) {
    const raw = record(item)?.vendorCode ?? record(item)?.vendor_code;
    const parsed = integer(raw);
    if (parsed !== undefined && parsed !== 0) return parsed;
  }
  return undefined;
}

function lakeComputeVendorCode(error: unknown): number | undefined {
  for (const item of errorChain(error)) {
    const raw = record(item)?.vendorCode ?? record(item)?.vendor_code;
    const parsed = integer(raw);
    if (parsed !== undefined) return parsed;
    const match = /vendor_code\s*[:=]\s*(-?\d+)/i.exec(errorMessage(item));
    if (match?.[1]) return Number(match[1]);
  }
  return undefined;
}

function isRetryableLakeComputeError(error: unknown): boolean {
  const code = lakeComputeVendorCode(error);
  if (code === undefined || code === 0) return statusName(error) === "timeout";
  return LAKE_COMPUTE_RETRYABLE_VENDOR_CODES.has(code);
}

function snowflakeErrorNumber(error: unknown): number | undefined {
  const code = vendorCode(error);
  if (code !== undefined) return code;
  for (const item of errorChain(error)) {
    const message = errorMessage(item)
      .trim()
      .replace(/^\[Snowflake\]\s*/i, "");
    const match = /^(\d{6})\s+\(/.exec(message);
    if (match?.[1]) return Number(match[1]);
  }
  return undefined;
}

function retryableHttpStatus(error: unknown): boolean {
  for (const item of errorChain(error)) {
    const match = /HTTP:\s*(\d{3})/i.exec(errorMessage(item));
    if (!match?.[1]) continue;
    const status = Number(match[1]);
    return status === 408 || status === 429 || (status >= 500 && status <= 599);
  }
  return false;
}

function retryAll(target: ProfileTarget): boolean {
  return boolean(profileValue(target, "retry_all", "retryAll"));
}

function isRetryableConnectionError(warehouse: string, target: ProfileTarget, error: unknown): boolean {
  if (isBridgeError(error)) return false;
  if (warehouse === "lakecompute") return isRetryableLakeComputeError(error);
  if (["snowflake", "databricks", "redshift"].includes(warehouse) && retryAll(target)) return true;
  const message = errorMessage(error).toLowerCase();
  const status = statusName(error);

  if (warehouse === "snowflake") {
    if (status === "unauthenticated" || status === "unauthorized") return false;
    if (["i/o timeout", "connection refused", "connection reset", "no such host", "context deadline exceeded"].some((pattern) => message.includes(pattern)))
      return true;
    if (
      [
        "client.timeout exceeded while awaiting headers",
        "internal server error",
        "bad gateway",
        "service unavailable",
        "gateway timeout",
        "request timeout",
        "bindupload",
      ].some((pattern) => message.includes(pattern))
    )
      return true;

    const number = snowflakeErrorNumber(error);
    if (number !== undefined && number >= 261004 && number <= 261007) return retryableHttpStatus(error);
    if (number !== undefined && number >= 390000 && number <= 390999) {
      return boolean(profileValue(target, "retry_on_database_errors", "retryOnDatabaseErrors"));
    }
    if (message.includes("external browser sign-in failed recently")) return false;
    if (status === "io") return true;
    return boolean(profileValue(target, "retry_on_database_errors", "retryOnDatabaseErrors")) && (status === "internal" || status === "unknown");
  }

  if (warehouse === "databricks") return message.includes("retryableerror");
  if (warehouse === "redshift") {
    return [
      "i/o timeout",
      "connection refused",
      "connection reset",
      "no such host",
      "context deadline exceeded",
      "sqlstate 0800",
      "failed to acquire lease",
      "throttlingexception",
      "serviceunavailable",
      "internalservererror",
    ].some((pattern) => message.includes(pattern));
  }
  return false;
}

function detailEntries(value: unknown): Array<[string, unknown]> {
  if (value instanceof Map) return [...value.entries()].map(([key, entry]) => [String(key), entry]);
  if (Array.isArray(value)) {
    return value.flatMap((entry) => (Array.isArray(entry) && entry.length >= 2 ? [[String(entry[0]), entry[1]] as [string, unknown]] : []));
  }
  const details = record(value);
  return details ? Object.entries(details) : [];
}

export function isBigQueryTransientJobReason(reason: unknown): boolean {
  return typeof reason === "string" && BIGQUERY_TRANSIENT_JOB_REASONS.has(reason);
}

function isBigQueryRetryableQueryError(error: unknown): boolean {
  for (const item of errorChain(error)) {
    const code = record(item)?.code;
    if (code === "BIGQUERY_RETRYABLE_QUERY_ERROR" || code === "BIGQUERY_RATE_LIMIT_RETRYABLE_QUERY_ERROR") return true;
    for (const [key, value] of detailEntries(record(item)?.details)) {
      if (key === "adbc.bigquery.job.error_reason" && isBigQueryTransientJobReason(decodedText(value) ?? value)) return true;
    }
  }
  return false;
}

function isRetryableQueryError(warehouse: string, target: ProfileTarget, error: unknown): boolean {
  if (isBridgeError(error)) return false;
  if (warehouse === "lakecompute") return isRetryableLakeComputeError(error);
  if (warehouse === "bigquery") return isBigQueryRetryableQueryError(error);
  if (warehouse !== "redshift") return false;
  if (retryAll(target)) return true;
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes("could not open relation with oid") ||
    message.includes("conflict with concurrent transaction") ||
    (message.includes("schema") && message.includes("does not exist"))
  );
}

export function isAdbcBackpressureError(warehouse: string, error: unknown): boolean {
  if (isBridgeError(error)) return false;
  const message = errorChain(error).map(errorMessage).join("\n").toLowerCase();
  const platformPressure =
    /\b(?:429|500|502|503|504)\b|rate.?limit|quota.?exceeded|throttl|resource.?exhausted|too many (?:requests|concurrent)|warehouse.{0,40}(?:overload|queue|suspend)|service.?unavailable|internal.?server.?error|bad.?gateway|gateway.?timeout/i.test(
      message,
    );
  if (warehouse === "bigquery") {
    return errorChain(error).some((item) => record(item)?.code === "BIGQUERY_RATE_LIMIT_RETRYABLE_QUERY_ERROR") || platformPressure;
  }
  return ["databricks", "redshift", "snowflake"].includes(warehouse) && platformPressure;
}

function connectionRetryCount(warehouse: string, target: ProfileTarget): number {
  const value =
    warehouse === "redshift"
      ? profileValue(target, "retries")
      : warehouse === "lakecompute"
        ? profileValue(target, "connect_retries", "connectRetries", "retries")
        : profileValue(target, "connect_retries", "connectRetries");
  const fallback = warehouse === "snowflake" ? 0 : warehouse === "lakecompute" ? 5 : 1;
  return integer(value) ?? fallback;
}

function queryRetryCount(warehouse: string, target: ProfileTarget): number {
  if (warehouse === "lakecompute") return integer(profileValue(target, "query_retries", "queryRetries", "retries")) ?? 5;
  if (warehouse === "redshift") return integer(profileValue(target, "retries")) ?? 1;
  if (warehouse === "bigquery") return integer(profileValue(target, "job_retries", "jobRetries", "retries")) ?? 1;
  return 0;
}

function connectDelayOverride(target: ProfileTarget): number | undefined {
  const value = profileValue(target, "connect_timeout", "connectTimeout");
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value * 1000;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (/^\d+$/.test(normalized)) return Number(normalized) * 1000;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|min|minutes?|h|hours?)$/i.exec(normalized);
  if (!match?.[1] || !match[2]) return undefined;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier = unit === "ms" ? 1 : unit === "m" || unit.startsWith("min") ? 60_000 : unit === "h" || unit.startsWith("hour") ? 3_600_000 : 1000;
  return amount * multiplier;
}

function wait(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, Math.min(milliseconds, 2_147_000_000)));
}

async function retry<T>(options: {
  maxRetries: number;
  deadlineMs?: number;
  isRetryable(error: unknown): boolean;
  delay(attempt: number): number;
  shouldStop?: () => boolean;
  onRetry?: (error: unknown) => void;
  run(): Promise<T>;
}): Promise<T> {
  const startedAt = Date.now();
  let retries = 0;
  while (true) {
    try {
      return await options.run();
    } catch (error) {
      if (retries >= options.maxRetries || options.shouldStop?.() || !options.isRetryable(error)) throw error;
      const delayMs = options.delay(retries + 1);
      if (options.deadlineMs !== undefined && Date.now() - startedAt + delayMs >= options.deadlineMs) throw error;
      options.onRetry?.(error);
      await wait(delayMs);
      retries += 1;
    }
  }
}

export function retryAdbcConnection<T>(warehouse: string, target: ProfileTarget, run: () => Promise<T>, onRetry?: (error: unknown) => void): Promise<T> {
  const maxRetries = connectionRetryCount(warehouse, target);
  const delayOverride = connectDelayOverride(target);
  return retry({
    maxRetries,
    isRetryable: (error) => isRetryableConnectionError(warehouse, target, error),
    delay: (attempt) => delayOverride ?? Math.min(2_147_000_000, attempt * attempt * 1000),
    ...(onRetry ? { onRetry } : {}),
    run,
  });
}

export function retryAdbcQuery<T>(
  warehouse: string,
  target: ProfileTarget,
  run: () => Promise<T>,
  shouldStop?: () => boolean,
  onRetry?: (error: unknown) => void,
): Promise<T> {
  const retryDeadlineSeconds = warehouse === "bigquery" ? integer(profileValue(target, "job_retry_deadline_seconds", "jobRetryDeadlineSeconds")) : undefined;
  return retry({
    maxRetries: queryRetryCount(warehouse, target),
    ...(retryDeadlineSeconds && retryDeadlineSeconds > 0 ? { deadlineMs: retryDeadlineSeconds * 1000 } : {}),
    isRetryable: (error) => isRetryableQueryError(warehouse, target, error),
    delay: (attempt) => Math.min(60_000, 1000 * 2 ** Math.min(30, attempt - 1)),
    ...(shouldStop ? { shouldStop } : {}),
    ...(onRetry ? { onRetry } : {}),
    run,
  });
}
