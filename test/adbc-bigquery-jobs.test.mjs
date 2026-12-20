import assert from "node:assert/strict";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

function connected(target = {}) {
  const adapter = new AdbcAdapter("bigquery");
  adapter.profile = { database: "project", schema: "sales", threads: 2, target: { access_token: "token", ...target } };
  adapter.defaultConnection = {
    async query() {
      throw new Error("Unexpected ADBC query");
    },
    async execute() {
      throw new Error("Unexpected ADBC execution");
    },
  };
  adapter.setQueryCommentRuntime({
    decorate: (sql) => "/* query */ " + sql,
    jobLabelEnabled: true,
    jobLabelsForCurrentQuery: () => ({ "1 Model": "Orders/2025" }),
  });
  return adapter;
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

test("submits labeled BigQuery jobs and reads paginated results", async (t) => {
  const adapter = connected({
    location: "EU",
    priority: "batch",
    maximum_bytes_billed: "1000",
    reservation: "projects/p/reservations/r",
    job_execution_timeout_seconds: 5,
    quota_project: "billing",
  });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    calls.push(parsed);
    assert.equal(init.headers.get("authorization"), "Bearer token");
    assert.equal(init.headers.get("x-goog-user-project"), "billing");
    if (init.method === "POST") {
      const body = JSON.parse(init.body);
      assert.equal(body.jobReference.location, "EU");
      assert.match(body.configuration.query.query, /^\/\* query \*\/ (SELECT id|UPDATE orders SET active = true)$/);
      assert.equal(body.configuration.query.priority, "BATCH");
      assert.equal(body.configuration.query.maximumBytesBilled, "1000");
      assert.deepEqual(body.configuration.query.defaultDataset, { projectId: "project", datasetId: "sales" });
      assert.deepEqual(body.configuration.labels, { dbt_1_model: "orders_2025" });
      assert.equal(body.configuration.jobTimeoutMs, 5000);
      assert.equal(body.configuration.reservation, "projects/p/reservations/r");
      return json({ jobReference: body.jobReference });
    }
    if (parsed.pathname.includes("/queries/")) {
      assert.equal(parsed.searchParams.get("location"), "EU");
      if (parsed.searchParams.has("pageToken")) return json({ rows: [{ f: [{ v: "2" }, { v: "false" }] }] });
      return json({
        jobComplete: true,
        totalRows: "2",
        pageToken: "next",
        schema: {
          fields: [
            { name: "id", type: "INTEGER" },
            { name: "active", type: "BOOLEAN" },
          ],
        },
        rows: [{ f: [{ v: "1" }, { v: "true" }] }],
      });
    }
    return json({ status: {}, statistics: { query: { numDmlAffectedRows: "3" } } });
  });
  const result = await adapter.execute("SELECT id", { fetch: true });
  assert.deepEqual(result.columns, ["id", "active"]);
  assert.deepEqual(result.rows, [
    [1, true],
    [2, false],
  ]);
  assert.equal(result.rowCount, 2);
  assert.equal(calls.length, 4);
  assert.deepEqual(await adapter.execute("UPDATE orders SET active = true"), { columns: [], rows: [], rowCount: 3 });
});

test("resolves dataset locations once and submits metadata in the matching region", async (t) => {
  const adapter = connected({ location: "US" });
  let lookups = 0;
  const tracked = [];
  adapter.setQueryCommentRuntime({
    decorate: (sql) => "/* query */ " + sql,
    jobLabelEnabled: true,
    trackAdapterQuery: async (sql, execute) => {
      tracked.push(sql);
      return execute();
    },
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.includes("/datasets/")) {
      lookups++;
      return json({ location: "EU" });
    }
    if (init.method === "POST") {
      const body = JSON.parse(init.body);
      assert.equal(body.jobReference.location, "EU");
      assert.match(body.configuration.query.query, /region-eu/);
      return json({ jobReference: body.jobReference });
    }
    if (parsed.pathname.includes("/queries/"))
      return json({ jobComplete: true, schema: { fields: [{ name: "modified", type: "STRING" }] }, rows: [{ f: [{ v: "2025-01-01" }] }] });
    return json({ status: {} });
  });
  const relation = { database: "project", schema: "sales", identifier: "orders" };
  assert.equal(await adapter.getRelationLastModifiedAt(relation), "2025-01-01");
  assert.equal(await adapter.getRelationLastModifiedAt(relation), "2025-01-01");
  assert.equal(lookups, 1);
  assert.equal(tracked.length, 2);
  assert.ok(tracked.every((sql) => sql.includes("region-eu.INFORMATION_SCHEMA.TABLE_STORAGE")));
});

test("reports BigQuery API and job failures", async (t) => {
  const adapter = connected();
  let mode = "http";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (mode === "http") return json({ error: { message: "permission denied" } }, 403);
    if (mode === "invalid") return new Response("not JSON", { status: 500 });
    if (init.method === "POST") return json({});
    if (new URL(url).pathname.includes("/queries/")) return json({ jobComplete: true });
    return json({ status: { errorResult: { reason: "invalidQuery", message: "bad SQL" } } });
  });
  await assert.rejects(adapter.execute("SELECT 1", { fetch: true }), { code: "BIGQUERY_QUERY_FAILED", message: /permission denied/ });
  mode = "invalid";
  await assert.rejects(adapter.execute("SELECT 1", { fetch: true }), { code: "BIGQUERY_QUERY_FAILED", message: /not JSON/ });
  mode = "job";
  await assert.rejects(adapter.execute("SELECT bad", { fetch: true }), { code: "BIGQUERY_QUERY_FAILED", message: /bad SQL/ });
});

test("falls back to the configured location and retries failed dataset lookups", async (t) => {
  const adapter = connected({ location: "US" });
  const relation = { database: "project", schema: "sales", identifier: "orders" };
  const queries = [];
  adapter.execute = async (sql) => {
    queries.push(sql);
    return { columns: ["modified"], rows: [[123]], rowCount: 1 };
  };
  let lookups = 0;
  let response = () => json({ error: "unavailable" }, 503);
  t.mock.method(globalThis, "fetch", async () => {
    lookups++;
    return response();
  });
  assert.equal(await adapter.getRelationLastModifiedAt(relation), 123);
  assert.match(queries[0], /region-us/);
  response = () => json({ location: "US" });
  assert.equal(await adapter.getRelationLastModifiedAt(relation), 123);
  assert.equal(lookups, 2);
  assert.equal(await adapter.getRelationLastModifiedAt(relation), 123);
  assert.equal(lookups, 2);

  const missing = connected();
  response = () => json({ error: "unavailable" }, 503);
  await assert.rejects(missing.getRelationLastModifiedAt(relation), { code: "BIGQUERY_DATASET_LOCATION_FAILED" });
  response = () => json({ error: "not found" }, 404);
  assert.equal(await missing.getRelationLastModifiedAt(relation), null);
  const invalid = connected();
  response = () => json({ location: "invalid location" });
  assert.equal(await invalid.getRelationLastModifiedAt(relation), null);
});

test("polls a BigQuery job using its returned location and retries transient failures", async (t) => {
  const adapter = connected({ job_retries: 1 });
  const calls = [];
  let jobs = 0;
  let polls = 0;
  t.mock.method(globalThis, "setTimeout", (callback) => {
    queueMicrotask(callback);
    return 0;
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    calls.push(parsed);
    if (init.method === "POST") {
      jobs++;
      return json({ jobReference: { location: "EU" } });
    }
    assert.equal(parsed.searchParams.get("location"), "EU");
    if (parsed.pathname.includes("/queries/")) {
      polls++;
      return json(
        polls === 1 ? { jobComplete: false } : { jobComplete: true, schema: { fields: [{ name: "id", type: "INTEGER" }] }, rows: [{ f: [{ v: "7" }] }] },
      );
    }
    if (jobs === 1) return json({ status: { errorResult: { reason: "backendError", message: "try again" } } });
    return json({ status: {} });
  });
  const result = await adapter.execute("SELECT 7 AS id", { fetch: true });
  assert.equal(jobs, 2);
  assert.equal(polls, 3);
  assert.deepEqual(result.rows, [[7]]);
  assert.equal(result.rowCount, 1);
  assert.equal(calls.length, 7);
});

test("classifies BigQuery API errors by their reported reasons", async (t) => {
  const adapter = connected({ job_retries: 0 });
  let reason = "rateLimitExceeded";
  t.mock.method(globalThis, "fetch", async () => json({ error: { message: "request failed", errors: [{ reason }] } }, 400));
  for (const [value, code] of [
    ["rateLimitExceeded", "BIGQUERY_RATE_LIMIT_RETRYABLE_QUERY_ERROR"],
    ["backendError", "BIGQUERY_RETRYABLE_QUERY_ERROR"],
    ["invalidQuery", "BIGQUERY_QUERY_FAILED"],
  ]) {
    reason = value;
    await assert.rejects(adapter.execute("SELECT 1"), { code, message: /request failed/ });
  }
});

test("reports missing BigQuery projects and non-JSON API failures", async (t) => {
  const adapter = connected({ job_retries: 0 });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("upstream unavailable", { status: 503 }));
  delete adapter.profile.database;
  await assert.rejects(adapter.execute("SELECT 1"), { code: "INVALID_PROFILE", message: /requires a project ID/ });
  assert.equal(fetch.mock.callCount(), 0);

  adapter.profile.database = "project";
  await assert.rejects(adapter.execute("SELECT 1"), {
    code: "BIGQUERY_QUERY_FAILED",
    message: /HTTP 503.*upstream unavailable/,
  });
  fetch.mock.mockImplementation(async () => new Response(null, { status: 500 }));
  await assert.rejects(adapter.execute("SELECT 1"), { code: "BIGQUERY_QUERY_FAILED", message: /HTTP 500.*HTTP 500/ });
});

test("limits job labels and handles jobs without optional result metadata", async (t) => {
  const adapter = connected({ maximum_bytes_billed: "unlimited", job_execution_timeout_seconds: 0 });
  adapter.profile.schema = undefined;
  const labels = Object.fromEntries([["", "ignored"], ...Array.from({ length: 70 }, (_, index) => [`label_${index}`, "Value / 1"])]);
  adapter.setQueryCommentRuntime({ decorate: (sql) => sql, jobLabelEnabled: true, jobLabelsForCurrentQuery: () => labels });
  const configurations = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "POST") {
      const body = JSON.parse(init.body);
      configurations.push(body.configuration);
      return json({});
    }
    if (new URL(url).pathname.includes("/queries/")) return json({ jobComplete: true });
    return json({ status: {} });
  });
  assert.deepEqual(await adapter.execute("SELECT 1", { fetch: true }), { columns: [], columnTypes: [], rows: [], rowCount: 0 });
  assert.deepEqual(await adapter.execute("UPDATE orders SET active = true"), { columns: [], rows: [], rowCount: 0 });
  for (const config of configurations) {
    assert.equal(Object.keys(config.labels).length, 64);
    assert.equal(config.labels.label_63, "value___1");
    assert.equal(config.labels.label_64, undefined);
    assert.equal(config.query.priority, "INTERACTIVE");
    assert.equal(config.query.defaultDataset, undefined);
    assert.equal(config.query.maximumBytesBilled, undefined);
    assert.equal(config.jobTimeoutMs, undefined);
  }
});

test("classifies failed BigQuery jobs by their reported reason", async (t) => {
  const adapter = connected({ job_retries: 0 });
  let reason;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "POST") return json({});
    if (new URL(url).pathname.includes("/queries/")) return json({ jobComplete: true });
    return json({ status: { errorResult: { reason, message: "job failed" } } });
  });
  for (const [value, code] of [
    ["jobRateLimitExceeded", "BIGQUERY_RATE_LIMIT_RETRYABLE_QUERY_ERROR"],
    ["backendError", "BIGQUERY_RETRYABLE_QUERY_ERROR"],
    ["invalidQuery", "BIGQUERY_QUERY_FAILED"],
  ]) {
    reason = value;
    await assert.rejects(adapter.execute("SELECT 1", { fetch: true }), { code, message: /job failed/ });
  }
});

test("inspects query and relation columns through labeled BigQuery jobs", async (t) => {
  const adapter = connected();
  const queries = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    if (init.method === "POST") {
      const job = JSON.parse(init.body);
      queries.push(job.configuration.query.query);
      return json({ jobReference: job.jobReference });
    }
    if (parsed.pathname.includes("/queries/")) {
      return json({
        jobComplete: true,
        schema: {
          fields: [
            { name: "id", type: "INTEGER" },
            { name: "status", type: "STRING" },
          ],
        },
        rows: [],
      });
    }
    return json({ status: {} });
  });
  const expected = [
    { name: "id", type: "INT64" },
    { name: "status", type: "STRING" },
  ];
  assert.deepEqual(await adapter.getColumnsInQuery("SELECT id, status FROM orders;"), expected);
  assert.deepEqual(await adapter.getColumnsInRelation({ database: "project", schema: "sales", identifier: "orders" }), expected);
  assert.match(queries[0], /SELECT \* FROM \(SELECT id, status FROM orders\) AS __dbt_columns LIMIT 0/);
  assert.match(queries[1], /SELECT \* FROM .*orders.* LIMIT 0/);
});

test("defaults missing BigQuery column types when inspecting query and relation results", async () => {
  const adapter = connected();
  adapter.execute = async () => ({ columns: ["id", "status"], columnTypes: ["INT64"], rows: [], rowCount: 0 });
  const expected = [
    { name: "id", type: "INT64" },
    { name: "status", type: "STRING" },
  ];
  assert.deepEqual(await adapter.getColumnsInQuery("SELECT id, status FROM orders"), expected);
  assert.deepEqual(await adapter.getColumnsInRelation({ database: "project", schema: "sales", identifier: "orders" }), expected);
});
