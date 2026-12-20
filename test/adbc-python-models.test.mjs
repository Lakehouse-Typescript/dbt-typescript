import assert from "node:assert/strict";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

class RecordingAdapter extends AdbcAdapter {
  statements = [];
  async execute(sql) {
    this.statements.push(sql);
    return { columns: [], rows: [], rowCount: 0 };
  }
}

function model(config = {}) {
  return {
    relation: { database: "warehouse", schema: "sales", identifier: "orders" },
    outputRelation: { database: "warehouse", schema: "sales", identifier: "orders_tmp" },
    code: "def model(dbt, session):\n    return dbt.ref('input')",
    config,
    refs: { input: "warehouse.sales.input" },
    sources: {},
    isIncremental: true,
  };
}

test("validates Databricks command API cluster and timeout settings before submission", async () => {
  const adapter = new RecordingAdapter("databricks");
  adapter.profile = { target: { host: "workspace.example.test", token: "test-token" } };
  await assert.rejects(adapter.createPythonModel(model()), { code: "INVALID_PROFILE" });

  adapter.profile.target.cluster_id = "cluster";
  for (const timeout of [0.5, "60", NaN]) {
    await assert.rejects(adapter.createPythonModel(model({ timeout })), { code: "INVALID_PYTHON_CONFIG" });
  }
  assert.ok(adapter.statements.every((statement) => statement.startsWith("CREATE SCHEMA")));
});

test("generates Snowflake Python procedures and cleans up named procedures", async () => {
  const adapter = new RecordingAdapter("snowflake");
  await adapter.createPythonModel(
    model({
      packages: ["pandas", "pandas"],
      python_version: "3.11",
      imports: ["@stage/module.zip"],
      external_access_integrations: ["MY_INTEGRATION"],
      secrets: { api: "warehouse.sales.api_secret" },
      use_anonymous_sproc: false,
    }),
  );
  const sql = adapter.statements.find((statement) => statement.includes("LANGUAGE PYTHON"));
  assert.match(sql, /CREATE OR REPLACE PROCEDURE/);
  assert.match(sql, /RUNTIME_VERSION = '3.11'/);
  assert.match(sql, /snowflake-snowpark-python/);
  assert.match(sql, /EXTERNAL_ACCESS_INTEGRATIONS/);
  assert.match(sql, /SECRETS/);
  assert.match(sql, /@stage\/module.zip/);
  assert.match(sql, /orders_tmp/);
  assert.match(sql, /self.is_incremental = True/);
  assert.match(adapter.statements.at(-1), /^DROP PROCEDURE IF EXISTS/);
  const anonymous = new RecordingAdapter("snowflake");
  await anonymous.createPythonModel(model());
  assert.ok(anonymous.statements.some((statement) => /^WITH .* AS PROCEDURE/s.test(statement)));
});

test("uses the model relation as the Snowflake output when no staging relation is supplied", async () => {
  const adapter = new RecordingAdapter("snowflake");
  const { outputRelation: _outputRelation, ...options } = model({ packages: ["snowflake-snowpark-python==1.25.0"] });
  await adapter.createPythonModel({ ...options, relation: { database: null, identifier: "orders" }, isIncremental: false });
  const sql = adapter.statements.find((statement) => statement.includes("LANGUAGE PYTHON"));
  assert.match(sql, /database = None/);
  assert.match(sql, /schema = "default"/);
  assert.match(sql, /self.is_incremental = False/);
  assert.match(sql, /materialize\(session, df, "[^"]*orders[^"]*"\)/i);
  assert.equal((sql.match(/snowflake-snowpark-python/g) ?? []).length, 2);
});

test("validates Python configurations for supported warehouses", async () => {
  const snowflake = new RecordingAdapter("snowflake");
  for (const config of [
    { packages: "pandas" },
    { python_version: "3" },
    { imports: [1] },
    { external_access_integrations: "bad" },
    { secrets: [] },
    { secrets: { api: 1 } },
  ])
    await assert.rejects(snowflake.createPythonModel(model(config)), { code: "INVALID_PYTHON_CONFIG" });
  await assert.rejects(snowflake.createPythonModel({ ...model(), code: "# $$" }), { code: "INVALID_PYTHON_MODEL" });
  await assert.rejects(new RecordingAdapter("trino").createPythonModel(model()), { code: "PYTHON_MODEL_EXECUTOR_UNAVAILABLE" });

  const databricks = new RecordingAdapter("databricks");
  databricks.profile = { target: { host: "workspace.example.test", token: "test-token", cluster_id: "cluster" } };
  for (const [config, code] of [
    [{ submission_method: "unknown" }, "UNSUPPORTED_PYTHON_SUBMISSION_METHOD"],
    [{ packages: "bad" }, "INVALID_PYTHON_CONFIG"],
    [{ packages: ["pandas"] }, "UNSUPPORTED_PYTHON_CONFIG"],
    [{ python_job_config: [] }, "INVALID_PYTHON_CONFIG"],
    [{ python_job_config: null }, "INVALID_PYTHON_CONFIG"],
    [{ additional_libs: ["bad"] }, "INVALID_PYTHON_CONFIG"],
    [{ additional_libs: [null] }, "INVALID_PYTHON_CONFIG"],
    [{ additional_libs: [[]] }, "INVALID_PYTHON_CONFIG"],
    [{ python_job_config: { foo: true } }, "UNSUPPORTED_PYTHON_CONFIG"],
    [{ timeout: -1 }, "INVALID_PYTHON_CONFIG"],
  ])
    await assert.rejects(databricks.createPythonModel(model(config)), { code }, JSON.stringify(config));
});

test("requires a connected profile for warehouse Python models", async () => {
  for (const warehouse of ["bigquery", "databricks"]) {
    const adapter = new RecordingAdapter(warehouse);
    await assert.rejects(adapter.createPythonModel(model()), { code: "INVALID_PROFILE" }, warehouse);
    assert.equal(
      adapter.statements.some((sql) => sql.includes("LANGUAGE PYTHON")),
      false,
    );
  }
});

test("defaults BigQuery Python submissions to Dataproc", async () => {
  const adapter = new RecordingAdapter("bigquery");
  adapter.profile = { database: "warehouse", schema: "sales", target: {} };
  await assert.rejects(
    adapter.createPythonModel(model()),
    (error) => error.code === "INVALID_PROFILE" && /BigQuery Python models require gcs_bucket/.test(error.message),
  );
  assert.ok(adapter.statements[0].startsWith("CREATE SCHEMA"));
});

test("submits Databricks commands and destroys contexts on success and failure", async (t) => {
  const adapter = new RecordingAdapter("databricks");
  adapter.profile = { target: { host: "workspace.example.test", token: "test-token", http_path: "/sql/protocolv1/o/123/cluster" } };
  const calls = [];
  let fail = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const endpoint = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ endpoint, body });
    assert.equal(options.headers.authorization, "Bearer test-token");
    const responses = {
      "/api/1.2/contexts/create": { id: "context" },
      "/api/1.2/contexts/status": { status: "Running" },
      "/api/1.2/commands/execute": { id: "command" },
      "/api/1.2/commands/status": fail ? { status: "Error", results: { summary: "bad model" } } : { status: "Finished", results: { resultType: "text" } },
    };
    return Response.json(responses[endpoint] ?? {});
  });
  await adapter.createPythonModel(model());
  assert.deepEqual(
    calls.map((call) => call.endpoint),
    ["/api/1.2/contexts/create", "/api/1.2/contexts/status", "/api/1.2/commands/execute", "/api/1.2/commands/status", "/api/1.2/contexts/destroy"],
  );
  assert.equal(calls[0].body.clusterId, "cluster");
  assert.match(calls[2].body.command, /orders_tmp/);
  const { outputRelation: _outputRelation, ...withoutStaging } = model();
  calls.length = 0;
  await adapter.createPythonModel(withoutStaging);
  assert.match(calls[2].body.command, /orders/);
  assert.doesNotMatch(calls[2].body.command, /orders_tmp/);
  fail = true;
  calls.length = 0;
  await assert.rejects(adapter.createPythonModel(model()), { code: "DATABRICKS_PYTHON_MODEL_FAILED" });
  assert.deepEqual(
    calls.slice(-2).map((call) => call.endpoint),
    ["/api/1.2/commands/cancel", "/api/1.2/contexts/destroy"],
  );
});

test("routes Databricks notebook and job submissions through the workspace API", async (t) => {
  const adapter = new RecordingAdapter("databricks");
  adapter.profile = { target: { host: "workspace.example.test", token: "test-token", cluster_id: "cluster" } };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const endpoint = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : undefined;
    requests.push({ endpoint, body });
    assert.equal(options.headers.authorization, "Bearer test-token");
    const responses = {
      "/api/2.0/workspace/import": {},
      "/api/2.2/jobs/create": { job_id: 2 },
      "/api/2.2/jobs/run-now": { run_id: 3 },
      "/api/2.2/jobs/runs/submit": { run_id: 3 },
      "/api/2.2/jobs/runs/get": { status: { state: "TERMINATED", termination_details: { code: "SUCCESS" } } },
    };
    return Response.json(responses[endpoint] ?? {});
  });
  for (const [method, config, submission] of [
    ["all_purpose_cluster", { create_notebook: true }, "/api/2.2/jobs/runs/submit"],
    ["all_purpose_cluster", { packages: ["pandas"], notebook_scoped_libraries: true }, "/api/2.2/jobs/runs/submit"],
    ["job_cluster", { job_cluster_config: { spark_version: "16.4", num_workers: 1 } }, "/api/2.2/jobs/runs/submit"],
    ["serverless_cluster", {}, "/api/2.2/jobs/runs/submit"],
    ["workflow_job", {}, "/api/2.2/jobs/run-now"],
  ]) {
    requests.length = 0;
    await adapter.createPythonModel(model({ ...config, submission_method: method }));
    const notebook = requests.find((request) => request.endpoint === "/api/2.0/workspace/import");
    assert.ok(notebook, method);
    assert.match(Buffer.from(notebook.body.content, "base64").toString("utf8"), /orders_tmp/);
    const submitted = requests.find((request) => request.endpoint === submission);
    assert.ok(submitted, method);
    if (method === "job_cluster") assert.equal(submitted.body.tasks[0].new_cluster.num_workers, 1);
  }
  const { outputRelation: _outputRelation, ...withoutStaging } = model({ submission_method: "serverless_cluster" });
  requests.length = 0;
  await adapter.createPythonModel(withoutStaging);
  const notebook = requests.find((request) => request.endpoint === "/api/2.0/workspace/import");
  const code = Buffer.from(notebook.body.content, "base64").toString("utf8");
  assert.match(code, /orders/);
  assert.doesNotMatch(code, /orders_tmp/);
});

test("reuses paginated workflow jobs and cancels runs at their deadline", async (t) => {
  const adapter = new RecordingAdapter("databricks");
  adapter.profile = { target: { host: "workspace.example.test", token: "test-token", cluster_id: "cluster" } };
  const calls = [];
  let duplicate = false;
  let timedOut = false;
  let now = 0;
  t.mock.method(Date, "now", () => (timedOut ? (now += 1100) : 0));
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const parsed = new URL(url);
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push([parsed.pathname, body]);
    if (parsed.pathname === "/api/2.2/jobs/list") {
      return Response.json(
        parsed.searchParams.has("page_token")
          ? { jobs: duplicate ? [{ job_id: 8, settings: { name: "orders job" } }] : [] }
          : { jobs: [{ job_id: 7, settings: { name: "Orders Job" } }], next_page_token: "next" },
      );
    }
    if (parsed.pathname === "/api/2.2/jobs/run-now") return Response.json({ run_id: 9 });
    if (parsed.pathname === "/api/2.2/jobs/runs/get") return Response.json({ status: { state: "TERMINATED", termination_details: { code: "SUCCESS" } } });
    if (parsed.pathname === "/api/2.2/jobs/runs/cancel") throw new Error("cancel unavailable");
    return Response.json({});
  });
  const config = { submission_method: "workflow_job", python_job_config: { name: "orders job" } };
  await adapter.createPythonModel(model(config));
  assert.equal(calls.find(([path]) => path === "/api/2.2/jobs/reset")[1].job_id, 7);
  assert.ok(calls.some(([path]) => path === "/api/2.2/jobs/runs/get"));
  duplicate = true;
  await assert.rejects(adapter.createPythonModel(model(config)), { code: "DATABRICKS_PYTHON_JOB_AMBIGUOUS" });
  duplicate = false;
  timedOut = true;
  await assert.rejects(adapter.createPythonModel(model({ ...config, timeout: 1 })), { code: "DATABRICKS_PYTHON_TIMEOUT" });
  assert.deepEqual(calls.at(-1), ["/api/2.2/jobs/runs/cancel", { run_id: 9 }]);
});

test("cleans up Databricks contexts after submission errors", async (t) => {
  const adapter = new RecordingAdapter("databricks");
  adapter.profile = { target: { host: "workspace.example.test", token: "test-token", cluster_id: "cluster" } };
  let scenario;
  let endpoints = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const endpoint = new URL(url).pathname;
    endpoints.push(endpoint);
    const responses = {
      "/api/1.2/contexts/create": scenario === "missing_context" ? {} : { contextId: "context" },
      "/api/1.2/contexts/status":
        scenario === "context_error"
          ? { status: "Error", error: "unavailable" }
          : scenario === "empty_context_error"
            ? { status: "Error" }
            : { status: "Running" },
      "/api/1.2/commands/execute": scenario === "missing_command" ? {} : { commandId: "command" },
      "/api/1.2/commands/status": { status: "Finished", results: { resultType: "error", cause: "model failed" } },
    };
    return Response.json(responses[endpoint] ?? {});
  });
  for (const [name, code, destroyed] of [
    ["missing_context", "DATABRICKS_PYTHON_SUBMISSION_FAILED", false],
    ["context_error", "DATABRICKS_PYTHON_SUBMISSION_FAILED", true],
    ["empty_context_error", "DATABRICKS_PYTHON_SUBMISSION_FAILED", true],
    ["missing_command", "DATABRICKS_PYTHON_SUBMISSION_FAILED", true],
    ["finished_error", "DATABRICKS_PYTHON_MODEL_FAILED", true],
  ]) {
    scenario = name;
    endpoints = [];
    await assert.rejects(adapter.createPythonModel(model()), { code });
    assert.equal(endpoints.includes("/api/1.2/contexts/destroy"), destroyed, name);
    assert.equal(endpoints.includes("/api/1.2/commands/cancel"), false, name);
  }
});

test("validates Snowflake procedure identifiers and preserves pinned Snowpark packages", async () => {
  const adapter = new RecordingAdapter("snowflake");
  await adapter.createPythonModel(
    model({
      packages: ["Snowflake-Snowpark-Python==1.20.0", "pandas"],
      pythonVersion: "3.11",
      external_access_integrations: ["MY_INTEGRATION"],
      secrets: { api: 'warehouse.sales."Api Secret"' },
    }),
  );
  const sql = adapter.statements.find((statement) => statement.includes("LANGUAGE PYTHON"));
  assert.match(sql, /Snowflake-Snowpark-Python==1.20.0/);
  assert.doesNotMatch(sql, /'snowflake-snowpark-python'/);
  assert.match(sql, /"Api Secret"/);
  for (const config of [
    { external_access_integrations: ["bad.name"] },
    { secrets: { api: "a.b.c.d" } },
    { secrets: { " ": "secret" } },
    { secrets: { api: "" } },
    { python_version: "3.11.1" },
  ]) {
    await assert.rejects(adapter.createPythonModel(model(config)), { code: "INVALID_PYTHON_CONFIG" }, JSON.stringify(config));
  }
});

test("preserves quoted Snowflake integration and secret names", async () => {
  const adapter = new RecordingAdapter("snowflake");
  await adapter.createPythonModel(
    model({
      external_access_integrations: ["FIRST_INTEGRATION", '"Second Integration"'],
      secrets: { first: "warehouse.sales.first_secret", second: 'warehouse.sales."Second Secret"' },
      use_anonymous_sproc: false,
    }),
  );
  const sql = adapter.statements.find((statement) => statement.includes("LANGUAGE PYTHON"));
  assert.match(sql, /EXTERNAL_ACCESS_INTEGRATIONS = \(FIRST_INTEGRATION, "Second Integration"\)/);
  assert.match(sql, /SECRETS = \('first' = warehouse\.sales\.first_secret, 'second' = warehouse\.sales\."Second Secret"\)/);
  assert.match(adapter.statements.at(-1), /^DROP PROCEDURE IF EXISTS/);
});

test("cancels a Databricks command when its deadline expires", async (t) => {
  const adapter = new RecordingAdapter("databricks");
  adapter.profile = { target: { host: "workspace.example.test", token: "test-token", cluster_id: "cluster" } };
  const calls = [];
  let now = 0;
  t.mock.method(Date, "now", () => (now += 1100));
  t.mock.method(globalThis, "fetch", async (url) => {
    const endpoint = new URL(url).pathname;
    calls.push(endpoint);
    const responses = {
      "/api/1.2/contexts/create": { id: "context" },
      "/api/1.2/contexts/status": { status: "Running" },
      "/api/1.2/commands/execute": { id: "command" },
      "/api/1.2/commands/status": { status: "Running" },
    };
    return Response.json(responses[endpoint] ?? {});
  });
  await assert.rejects(adapter.createPythonModel(model({ timeout: 1 })), { code: "DATABRICKS_PYTHON_TIMEOUT" });
  assert.deepEqual(calls.slice(-2), ["/api/1.2/commands/cancel", "/api/1.2/contexts/destroy"]);
});

test("expires Databricks polling when the deadline passes during a wait", async (t) => {
  const adapter = new RecordingAdapter("databricks");
  adapter.profile = { target: { host: "workspace.example.test", token: "test-token", cluster_id: "cluster" } };
  const calls = [];
  let now = 0;
  let pending = "context";
  const schedule = globalThis.setTimeout;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) =>
    delay === 1000
      ? schedule(() => {
          now = 1001;
          callback(...args);
        }, 0)
      : schedule(callback, delay, ...args),
  );
  t.mock.method(globalThis, "fetch", async (url) => {
    const endpoint = new URL(url).pathname;
    calls.push(endpoint);
    const responses = {
      "/api/1.2/contexts/create": { id: "context" },
      "/api/1.2/contexts/status": { status: pending === "context" ? "Pending" : "Running" },
      "/api/1.2/commands/execute": { id: "command" },
      "/api/1.2/commands/status": { status: "Running" },
    };
    return Response.json(responses[endpoint] ?? {});
  });
  for (pending of ["context", "command"]) {
    now = 0;
    calls.length = 0;
    await assert.rejects(adapter.createPythonModel(model({ timeout: 1 })), { code: "DATABRICKS_PYTHON_TIMEOUT" });
    assert.equal(calls.at(-1), "/api/1.2/contexts/destroy");
    assert.equal(calls.includes("/api/1.2/commands/cancel"), pending === "command");
  }
});

test("cleans up a completed Databricks command without cancelling it", async (t) => {
  const adapter = new RecordingAdapter("databricks");
  adapter.profile = { target: { host: "workspace.example.test", token: "test-token", cluster: "cluster" } };
  const calls = [];
  let detail = { cause: "bad model" };
  t.mock.method(globalThis, "fetch", async (url) => {
    const endpoint = new URL(url).pathname;
    calls.push(endpoint);
    const responses = {
      "/api/1.2/contexts/create": { contextId: "context" },
      "/api/1.2/contexts/status": { status: "Running" },
      "/api/1.2/commands/execute": { commandId: "command" },
      "/api/1.2/commands/status": { status: "Finished", results: { resultType: "error", ...detail } },
    };
    return Response.json(responses[endpoint] ?? {});
  });
  await assert.rejects(adapter.createPythonModel(model()), (error) => error.code === "DATABRICKS_PYTHON_MODEL_FAILED" && /bad model/.test(error.message));
  assert.equal(calls.at(-1), "/api/1.2/contexts/destroy");
  assert.ok(!calls.includes("/api/1.2/commands/cancel"));
  detail = {};
  await assert.rejects(
    adapter.createPythonModel(model()),
    (error) => error.code === "DATABRICKS_PYTHON_MODEL_FAILED" && /unknown Python error/.test(error.message),
  );
  assert.equal(calls.at(-1), "/api/1.2/contexts/destroy");
  assert.ok(!calls.includes("/api/1.2/commands/cancel"));
});

test("polls pending Databricks contexts and commands and tolerates cleanup failures", async (t) => {
  const adapter = new RecordingAdapter("databricks");
  adapter.profile = { target: { host: "workspace.example.test", token: "test-token", cluster_id: "cluster" } };
  const calls = [];
  let contextPolls = 0;
  let commandPolls = 0;
  let cancelled = false;
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => (delay === 1000 ? timeout(callback, 0, ...args) : timeout(callback, delay, ...args)));
  t.mock.method(globalThis, "fetch", async (url) => {
    const endpoint = new URL(url).pathname;
    calls.push(endpoint);
    if (endpoint.endsWith("/contexts/create")) return Response.json({ id: "context" });
    if (endpoint.endsWith("/contexts/status")) return Response.json({ status: ++contextPolls === 1 ? "Pending" : "Running" });
    if (endpoint.endsWith("/commands/execute")) return Response.json({ id: "command" });
    if (endpoint.endsWith("/commands/status")) return Response.json({ status: ++commandPolls === 1 ? "Running" : cancelled ? "Cancelled" : "Finished" });
    if (endpoint.endsWith("/commands/cancel") || endpoint.endsWith("/contexts/destroy")) throw new Error("cleanup unavailable");
    throw new Error(`Unexpected endpoint ${endpoint}`);
  });
  await adapter.createPythonModel(model({ timeout: 30 }));
  assert.equal(contextPolls, 2);
  assert.equal(commandPolls, 2);
  assert.equal(calls.at(-1), "/api/1.2/contexts/destroy");
  cancelled = true;
  await assert.rejects(adapter.createPythonModel(model()), (error) => error.code === "DATABRICKS_PYTHON_MODEL_FAILED" && /Cancelled/.test(error.message));
  assert.deepEqual(calls.slice(-2), ["/api/1.2/commands/cancel", "/api/1.2/contexts/destroy"]);
});

test("preserves Snowflake execution errors when procedure cleanup fails", async () => {
  const adapter = new RecordingAdapter("snowflake");
  const execute = adapter.execute.bind(adapter);
  const failure = new Error("procedure failed");
  adapter.execute = async (sql) => {
    await execute(sql);
    if (sql.includes("LANGUAGE PYTHON")) throw failure;
    if (sql.startsWith("DROP PROCEDURE")) throw new Error("cleanup failed");
    return { columns: [], rows: [], rowCount: 0 };
  };
  await assert.rejects(adapter.createPythonModel(model({ use_anonymous_sproc: false })), (error) => error === failure);
  assert.match(adapter.statements.at(-1), /^DROP PROCEDURE IF EXISTS/);
});

test("routes BigQuery Python models using model and profile submission settings", async () => {
  const adapter = new RecordingAdapter("bigquery");
  await assert.rejects(adapter.createPythonModel(model()), { code: "INVALID_PROFILE" });
  adapter.profile = { database: "warehouse", schema: "sales", target: { python_submission_method: "bigframes" } };
  await assert.rejects(adapter.createPythonModel(model()), /BigFrames models require gcs_bucket/);
  assert.match(adapter.statements.at(-1), /^CREATE SCHEMA IF NOT EXISTS/);
  await assert.rejects(adapter.createPythonModel(model({ submission_method: "workflow" })), { code: "UNSUPPORTED_PYTHON_SUBMISSION_METHOD" });
  adapter.profile.target.python_submission_method = "serverless";
  await assert.rejects(adapter.createPythonModel(model()), /BigQuery Python models require gcs_bucket/);
});
