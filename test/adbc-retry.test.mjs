import assert from "node:assert/strict";
import test from "node:test";
import { isAdbcBackpressureError, isBigQueryTransientJobReason, retryAdbcConnection, retryAdbcQuery } from "../dist/adapter/adbc/retry.js";

test("retries transient connection errors according to warehouse rules", async () => {
  const cases = [
    ["snowflake", { connect_retries: 1 }, { message: "connection reset" }, true],
    ["snowflake", { connect_retries: 1 }, { status: 13, message: "connection reset" }, false],
    ["snowflake", { connect_retries: 1 }, { message: "[Snowflake] 261006 (x) HTTP: 503" }, true],
    ["snowflake", { connect_retries: 1 }, { message: "261006 (x) HTTP: 408" }, true],
    ["snowflake", { connect_retries: 1 }, { message: "261006 (x) HTTP: 429" }, true],
    ["snowflake", { connect_retries: 1 }, { message: "261006 (x) HTTP: 599" }, true],
    ["snowflake", { connect_retries: 1 }, { message: "261006 (x) HTTP: 403" }, false],
    ["snowflake", { connect_retries: 1 }, { message: "261006 (x) HTTP: 200" }, false],
    ["snowflake", { connect_retries: 1 }, { message: "261006 (x) response unavailable" }, false],
    ["snowflake", { connect_retries: 1, retry_on_database_errors: true }, { vendorCode: 390100 }, true],
    ["snowflake", { connect_retries: 1, retry_on_database_errors: true }, { status: "unknown" }, true],
    ["snowflake", { connect_retries: 1, retry_all: "yes" }, { message: "temporary connection failure" }, true],
    ["snowflake", { connect_retries: 1 }, { message: "client.timeout exceeded while awaiting headers" }, true],
    ["snowflake", { connect_retries: 1 }, { status: "io" }, true],
    ["snowflake", { connect_retries: 1 }, { message: "external browser sign-in failed recently" }, false],
    ["databricks", { connect_retries: 1 }, { message: "RetryableError" }, true],
    ["redshift", { retries: 1 }, { message: "ThrottlingException" }, true],
    ["redshift", { retries: 1, retry_all: true }, { message: "other" }, true],
    ["databricks", { connect_retries: 1, retry_all: 1 }, { message: "other" }, true],
    ["lakecompute", { connect_retries: 1 }, { vendorCode: 5003 }, true],
    ["lakecompute", { connect_retries: 1 }, { message: "vendor_code=5208" }, true],
    ["lakecompute", { connect_retries: 1 }, { status: "timeout" }, true],
    ["lakecompute", { connect_retries: 1 }, { vendorCode: 999 }, false],
    ["snowflake", { connect_retries: 1, retry_all: true }, { message: "[Bridge] connection reset" }, false],
    ["snowflake", { connect_retries: 1, retry_all: true }, { sqlState: new TextEncoder().encode("08R01") }, false],
    ["snowflake", { connect_retries: 1, retry_all: true }, { sqlState: [48, 56, 82, 48, 49] }, false],
    ["snowflake", { connect_retries: 1, retry_all: true }, { sqlState: new TextEncoder().encode("08R01").buffer }, false],
    ["trino", { connect_retries: 1 }, { message: "connection reset" }, false],
  ];
  for (const [warehouse, target, error, shouldRetry] of cases) {
    let calls = 0;
    let retries = 0;
    const result = retryAdbcConnection(
      warehouse,
      { ...target, connect_timeout: "0ms" },
      async () => {
        if (++calls === 1) throw error;
        return "connected";
      },
      () => retries++,
    );
    if (shouldRetry) assert.equal(await result, "connected", warehouse);
    else await assert.rejects(result, (actual) => actual === error, warehouse);
    assert.equal(calls, shouldRetry ? 2 : 1, warehouse);
    assert.equal(retries, shouldRetry ? 1 : 0, warehouse);
  }
});

test("retries queries, honors cancellation, and recognizes platform pressure", async (t) => {
  const delays = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  });
  const cases = [
    ["bigquery", { code: "BIGQUERY_RETRYABLE_QUERY_ERROR" }, true],
    ["bigquery", { details: { "adbc.bigquery.job.error_reason": "backendError" } }, true],
    ["bigquery", { details: new Map([["adbc.bigquery.job.error_reason", new TextEncoder().encode("backendError")]]) }, true],
    ["bigquery", { details: [null, ["short"], ["adbc.bigquery.job.error_reason", "backendError"]] }, true],
    ["bigquery", { details: [["adbc.bigquery.job.error_reason", "invalidQuery"]] }, false],
    ["redshift", { message: "conflict with concurrent transaction" }, true],
    ["redshift", { message: "schema sales does not exist" }, true],
    ["redshift", { message: "could not open relation with OID" }, true],
    ["redshift", { message: "unclassified query failure" }, true, { retry_all: true }],
    ["redshift", { message: "[Bridge] conflict with concurrent transaction" }, false],
    ["lakecompute", { cause: { vendor_code: "5003" } }, true],
    ["snowflake", { status: "io" }, false],
  ];
  for (const [warehouse, error, shouldRetry, retryOptions = {}] of cases) {
    let calls = 0;
    const result = retryAdbcQuery(warehouse, { retries: 1, job_retries: 1, query_retries: 1, ...retryOptions }, async () => {
      if (++calls === 1) throw error;
      return "done";
    });
    if (shouldRetry) assert.equal(await result, "done");
    else await assert.rejects(result, (actual) => actual === error);
    assert.equal(calls, shouldRetry ? 2 : 1);
  }
  assert.ok(delays.every((delay) => delay === 1000));
  const error = { message: "conflict with concurrent transaction" };
  await assert.rejects(
    retryAdbcQuery(
      "redshift",
      { retries: 3 },
      async () => {
        throw error;
      },
      () => true,
    ),
    (actual) => actual === error,
  );
  assert.equal(isBigQueryTransientJobReason("backendError"), true);
  assert.equal(isBigQueryTransientJobReason("invalidQuery"), false);
  for (const warehouse of ["bigquery", "databricks", "redshift", "snowflake"]) {
    assert.equal(isAdbcBackpressureError(warehouse, new Error("HTTP 429 rate limit")), true);
    assert.equal(isAdbcBackpressureError(warehouse, new Error("[Bridge] HTTP 429")), false);
  }
  assert.equal(isAdbcBackpressureError("trino", new Error("HTTP 429")), false);
});

test("recognizes documented BigQuery transient job reasons", () => {
  assert.equal(isBigQueryTransientJobReason("backendError"), true);
  assert.equal(isBigQueryTransientJobReason("rateLimitExceeded"), true);
  assert.equal(isBigQueryTransientJobReason("invalidQuery"), false);
  assert.equal(isBigQueryTransientJobReason(503), false);
});

test("retries a transient BigQuery query failure returned in Arrow details", async () => {
  let attempts = 0;
  const failure = Object.assign(new Error("job did not complete"), {
    details: new Map([["adbc.bigquery.job.error_reason", new TextEncoder().encode("rateLimitExceeded")]]),
  });

  const result = await retryAdbcQuery("bigquery", { job_retries: 1 }, async () => {
    attempts += 1;
    if (attempts === 1) throw failure;
    return "complete";
  });

  assert.equal(result, "complete");
  assert.equal(attempts, 2);
});

test("keeps bridge failures out of warehouse retry policies", async () => {
  let attempts = 0;
  const failure = Object.assign(new Error("[bridge] request failed"), { code: "BIGQUERY_RETRYABLE_QUERY_ERROR" });
  await assert.rejects(
    retryAdbcQuery("bigquery", { job_retries: 3 }, async () => {
      attempts += 1;
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.equal(attempts, 1);
});

test("uses a zero delay for configured connection retries and reports each retry", async () => {
  let attempts = 0;
  const retried = [];
  const result = await retryAdbcConnection(
    "snowflake",
    { connect_retries: 1, connect_timeout: "0ms" },
    async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("connection refused");
      return "connected";
    },
    (error) => retried.push(error),
  );

  assert.equal(result, "connected");
  assert.equal(attempts, 2);
  assert.equal(retried.length, 1);
});

test("parses alternate retry settings and stops before a query deadline", async (t) => {
  const delays = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  });

  for (const [target, expectedDelay] of [
    [{ connectRetries: "1", connectTimeout: 0.25 }, 250],
    [{ connect_retries: 1, connect_timeout: "2" }, 2000],
    [{ connect_retries: 1, connect_timeout: "2m" }, 120000],
    [{ connect_retries: 1, connect_timeout: "1 hour" }, 3600000],
    [{ connect_retries: 1, connect_timeout: "invalid" }, 1000],
  ]) {
    delays.length = 0;
    let attempts = 0;
    await retryAdbcConnection("snowflake", target, async () => {
      if (++attempts === 1) throw new Error("connection reset");
      return "connected";
    });
    assert.deepEqual(delays, [expectedDelay]);
  }

  delays.length = 0;
  let nowCalls = 0;
  t.mock.method(Date, "now", () => (nowCalls++ === 0 ? 0 : 1));
  const deadlineError = { code: "BIGQUERY_RETRYABLE_QUERY_ERROR" };
  let queryAttempts = 0;
  await assert.rejects(
    retryAdbcQuery("bigquery", { job_retries: 2, job_retry_deadline_seconds: 1 }, async () => {
      queryAttempts++;
      throw deadlineError;
    }),
    (error) => error === deadlineError,
  );
  assert.equal(queryAttempts, 1);
  assert.deepEqual(delays, []);
});

test("classifies backpressure by warehouse and excludes bridge errors", () => {
  assert.equal(isAdbcBackpressureError("snowflake", new Error("HTTP 429 rate limit")), true);
  assert.equal(isAdbcBackpressureError("postgres", new Error("HTTP 429 rate limit")), false);
  assert.equal(isAdbcBackpressureError("snowflake", new Error("[bridge] HTTP 429 rate limit")), false);
});
