import assert from "node:assert/strict";
import test from "node:test";
import {
  planSnowflakeQueryPerformanceQuery,
  planSnowflakeWarehouseUsageQuery,
  querySnowflakeQueryPerformance,
  querySnowflakeWarehouseUsage,
} from "../dist/snowflake/analytics.js";

const range = {
  startTime: "2026-01-01",
  endTime: "2026-01-03T00:00:00Z",
};

test("plans warehouse usage queries with normalized dates, filters, grain, and limits", () => {
  const sql = planSnowflakeWarehouseUsageQuery({
    ...range,
    warehouse: "  O'NEIL_WH  ",
    grain: "hour",
    limit: 12,
  });
  assert.match(sql, /DATE_TRUNC\('hour', start_time\)/);
  assert.match(sql, /start_time >= TO_TIMESTAMP_TZ\('2026-01-01T00:00:00\.000Z'\)/);
  assert.match(sql, /UPPER\(warehouse_name\) = UPPER\('O''NEIL_WH'\)/);
  assert.match(sql, /LIMIT 12$/);

  const defaults = planSnowflakeWarehouseUsageQuery(range);
  assert.match(defaults, /DATE_TRUNC\('day', start_time\)/);
  assert.match(defaults, /LIMIT 1000$/);
  assert.doesNotMatch(defaults, /warehouse_name\) = UPPER/);
});

test("plans query performance filters with exact query tags", () => {
  const sql = planSnowflakeQueryPerformanceQuery({
    ...range,
    warehouse: " COMPUTE_WH ",
    user: " analyst ",
    queryTag: "load' nightly ",
    grain: "hour",
    limit: 25,
  });
  assert.match(sql, /DATE_TRUNC\('hour', start_time\)/);
  assert.match(sql, /UPPER\(warehouse_name\) = UPPER\('COMPUTE_WH'\)/);
  assert.match(sql, /UPPER\(user_name\) = UPPER\('analyst'\)/);
  assert.match(sql, /query_tag = 'load'' nightly'/);
  assert.match(sql, /FROM SNOWFLAKE\.ACCOUNT_USAGE\.QUERY_HISTORY/);
  assert.match(sql, /LIMIT 25$/);

  const withoutFilters = planSnowflakeQueryPerformanceQuery(range);
  assert.doesNotMatch(withoutFilters, /warehouse_name\) = UPPER/);
  assert.doesNotMatch(withoutFilters, /user_name\) = UPPER/);
  assert.doesNotMatch(withoutFilters, /query_tag =/);
});

test("rejects invalid dates, ranges, grains, and limits", () => {
  for (const startTime of [undefined, "2026-01-01T00:00:00", "2026-01-01T99:99Z", "2026-02-30", "not a date"]) {
    assert.throws(
      () => planSnowflakeWarehouseUsageQuery({ ...range, startTime }),
      (error) => error.code === "INVALID_SNOWFLAKE_ANALYTICS_RANGE",
    );
  }
  for (const request of [
    { startTime: "2026-01-03", endTime: "2026-01-03" },
    { startTime: "2026-01-04", endTime: "2026-01-03" },
    { startTime: "2025-01-01", endTime: "2026-01-02" },
  ]) {
    assert.throws(
      () => planSnowflakeWarehouseUsageQuery(request),
      (error) => error.code === "INVALID_SNOWFLAKE_ANALYTICS_RANGE",
    );
  }
  assert.throws(
    () => planSnowflakeWarehouseUsageQuery({ ...range, grain: "minute" }),
    (error) => error.code === "INVALID_SNOWFLAKE_ANALYTICS_GRAIN",
  );
  for (const limit of [0, 10_001, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => planSnowflakeQueryPerformanceQuery({ ...range, limit }),
      (error) => error.code === "INVALID_SNOWFLAKE_ANALYTICS_LIMIT",
    );
  }
});

test("executes analytics queries only through the Snowflake adapter", async () => {
  const calls = [];
  const adapter = {
    type: "snowflake",
    async execute(sql, options) {
      calls.push({ sql, options });
      return { columns: ["value"], rows: [[1]] };
    },
  };
  const warehouseResult = await querySnowflakeWarehouseUsage(adapter, range);
  assert.deepEqual(warehouseResult, { columns: ["value"], rows: [[1]] });
  assert.equal(calls[0].sql, "ALTER SESSION SET TIMEZONE = UTC");
  assert.match(calls[1].sql, /WAREHOUSE_METERING_HISTORY/);
  assert.deepEqual(calls[1].options, { fetch: true });

  await querySnowflakeQueryPerformance(adapter, range);
  assert.equal(calls[2].sql, "ALTER SESSION SET TIMEZONE = UTC");
  assert.match(calls[3].sql, /QUERY_HISTORY/);
  assert.deepEqual(calls[3].options, { fetch: true });

  const other = { ...adapter, type: "duckdb" };
  await assert.rejects(querySnowflakeWarehouseUsage(other, range), (error) => error.code === "SNOWFLAKE_ANALYTICS_ADAPTER_REQUIRED");
  await assert.rejects(querySnowflakeQueryPerformance(other, range), (error) => error.code === "SNOWFLAKE_ANALYTICS_ADAPTER_REQUIRED");
});
