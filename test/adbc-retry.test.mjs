import assert from "node:assert/strict";
import test from "node:test";
import { isAdbcBackpressureError, isBigQueryTransientJobReason, retryAdbcConnection, retryAdbcQuery } from "../dist/adapter/adbc/retry.js";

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

test("classifies backpressure by warehouse and excludes bridge errors", () => {
  assert.equal(isAdbcBackpressureError("snowflake", new Error("HTTP 429 rate limit")), true);
  assert.equal(isAdbcBackpressureError("postgres", new Error("HTTP 429 rate limit")), false);
  assert.equal(isAdbcBackpressureError("snowflake", new Error("[bridge] HTTP 429 rate limit")), false);
});
