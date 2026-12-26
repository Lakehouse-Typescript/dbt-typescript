import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stringify } from "yaml";
import { DuckDBInstance } from "@duckdb/node-api";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";
import { registerAdapter } from "../dist/adapter/registry.js";
import { runMetricFlowCommand } from "../dist/metricflow/cli.js";

test("resolves BigQuery target aliases and reports failed health checks", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-metricflow-bigquery-"));
  const logs = [];
  const events = [];
  t.mock.method(console, "log", (line) => logs.push(String(line)));
  t.mock.method(console, "warn", () => {});
  class Warehouse extends AdbcAdapter {
    constructor() {
      super("bigquery");
    }
    async connect() {
      events.push("connect");
    }
    async execute() {
      events.push("execute");
      return { columns: ["metricflow_health_check"], rows: [[0]], rowCount: 1 };
    }
    async close() {
      events.push("close");
    }
  }
  registerAdapter("bigquery", () => new Warehouse(), { replace: true });
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(
      path.join(root, "dbt_project.yml"),
      stringify({
        name: "analytics",
        version: "1.0",
        "config-version": 2,
        profile: "analytics",
        models: { analytics: { "+database": "{{ target.project }}", "+schema": "{{ target.dataset }}" } },
      }),
    );
    await writeFile(path.join(root, "models/orders.sql"), "select 1 as id");
    await writeFile(
      path.join(root, "models/schema.yml"),
      stringify({
        version: 2,
        semantic_models: [{ name: "orders", model: "ref('orders')", measures: [{ name: "order_count", agg: "count", expr: "id" }] }],
        metrics: [{ name: "order_count", type: "simple", type_params: { measure: "order_count" } }],
      }),
    );
    const options = ["--project-dir", root, "--profiles-dir", root];
    for (const target of [
      { type: "bigquery", schema: "sales", database: "warehouse-project" },
      { type: "bigquery", dataset: "sales", project: "warehouse-project" },
    ]) {
      await writeFile(path.join(root, "profiles.yml"), stringify({ analytics: { target: "dev", outputs: { dev: target } } }));
      assert.equal(await runMetricFlowCommand(["query", "--metrics", "order_count", "--compile", ...options]), 0);
      assert.match(logs.at(-1), /warehouse-project.*sales/i);
    }
    await assert.rejects(runMetricFlowCommand(["health-checks", ...options]), { code: "METRICFLOW_HEALTH_CHECK_FAILED" });
    assert.deepEqual(events, ["connect", "execute", "close"]);
    await writeFile(
      path.join(root, "profiles.yml"),
      stringify({ analytics: { target: "dev", outputs: { dev: { type: "missing_adapter", schema: "main" } } } }),
    );
    await assert.rejects(runMetricFlowCommand(["health-checks", ...options]), { code: "ADAPTER_NOT_FOUND" });
  } finally {
    registerAdapter("bigquery", () => new AdbcAdapter("bigquery"), { replace: true });
    await rm(root, { recursive: true, force: true });
  }
});

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-metricflow-"));
  const project = path.join(root, "project");
  const profiles = path.join(root, "profiles");
  try {
    await mkdir(path.join(project, "models"), { recursive: true });
    await mkdir(profiles);
    await writeFile(path.join(project, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\nprofile: analytics\n");
    await writeFile(
      path.join(profiles, "profiles.yml"),
      stringify({
        analytics: { target: "dev", outputs: { dev: { type: "duckdb", path: path.join(root, "warehouse.duckdb"), schema: "main" } } },
      }),
    );
    await writeFile(
      path.join(project, "models/orders.sql"),
      "select 1 as id, 'open' as status, timestamp '2025-01-01' as ordered_at union all select 2, 'paid', timestamp '2025-01-02'",
    );
    await writeFile(
      path.join(project, "models/semantic.yml"),
      stringify({
        version: 2,
        semantic_models: [
          {
            name: "orders",
            model: "ref('orders')",
            defaults: { agg_time_dimension: "ordered_at" },
            entities: [{ name: "order", type: "primary", expr: "id", description: "Order ID" }],
            dimensions: [
              { name: "status", type: "categorical", expr: "status", description: "Order status" },
              { name: "channel", type: "categorical", expr: "status", entity: "customer" },
              { name: "family", type: "categorical", expr: "status", entity: { name: "product" } },
              { name: "campaign", expr: "status" },
              { name: "ordered_at", type: "time", type_params: { time_granularity: "day" } },
            ],
            measures: [
              { name: "order_count", agg: "count", expr: "id" },
              { name: "average_order_id", agg: "average", expr: "id" },
            ],
          },
        ],
        metrics: [
          { name: "order_count", description: "Number of orders", type: "simple", type_params: { measure: "order_count" } },
          { name: "average_order_id", type: "simple", type_params: { measure: "average_order_id" } },
        ],
        saved_queries: [
          {
            name: "orders_by_status",
            description: "Orders by status",
            query_params: { metrics: ["order_count"], group_by: ["order__status"] },
            exports: [{ name: "status_report", config: { export_as: "view" } }],
          },
        ],
      }),
    );
    const database = await DuckDBInstance.create(path.join(root, "warehouse.duckdb"));
    const connection = await database.connect();
    try {
      await connection.run(
        "CREATE TABLE main.orders AS SELECT 1 AS id, 'open' AS status, TIMESTAMP '2025-01-01' AS ordered_at UNION ALL SELECT 2, 'paid', TIMESTAMP '2025-01-02'",
      );
    } finally {
      connection.disconnectSync();
      database.closeSync();
    }
    const options = ["--project-dir", project, "--profiles-dir", profiles];
    await run({ root, options });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("lists metrics, dimensions, entities and saved queries", async (t) => {
  const tables = [];
  t.mock.method(console, "table", (value) => tables.push(value));
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  await fixture(async ({ options }) => {
    for (const args of [
      ["list", "metrics", "--search", "orders", "--show-all-dimensions"],
      ["list", "dimensions", "--metrics", "order_count"],
      ["list", "entities", "--metrics", "order_count"],
      ["list", "saved-queries", "--show-exports", "--show-parameters"],
    ])
      assert.equal(await runMetricFlowCommand([...args, ...options]), 0);
    assert.equal(tables[0][0].name, "order_count");
    assert.ok(tables[1].some((entry) => entry.name === "order__status"));
    assert.ok(tables[1].some((entry) => entry.name === "customer__channel"));
    assert.ok(tables[1].some((entry) => entry.name === "product__family"));
    assert.ok(tables[1].some((entry) => entry.name === "order__campaign"));
    assert.equal(tables[2][0].name, "order");
    assert.equal(tables[3][0].name, "orders_by_status");
    assert.equal(tables[3][0].exports, "status_report");
    assert.deepEqual(JSON.parse(tables[3][0].parameters).metrics, ["order_count"]);
    assert.equal(await runMetricFlowCommand(["validate", ...options]), 0);
    assert.equal(await runMetricFlowCommand(["validate-configs", ...options]), 0);
    assert.equal(await runMetricFlowCommand(["health-checks", ...options]), 0);
  });
});

test("lists only dimensions and entities shared by selected metrics", async (t) => {
  const tables = [];
  t.mock.method(console, "table", (value) => tables.push(value));
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  await fixture(async ({ options }) => {
    const project = options[1];
    await writeFile(path.join(project, "models/customers.sql"), "select 1 as id, timestamp '2025-01-01' as joined_at");
    await writeFile(
      path.join(project, "models/customers.yml"),
      stringify({
        version: 2,
        semantic_models: [
          {
            name: "customers",
            model: "ref('customers')",
            defaults: { agg_time_dimension: "joined_at" },
            entities: [{ name: "customer", type: "primary", expr: "id" }],
            dimensions: [{ name: "joined_at", type: "time", type_params: { time_granularity: "day" } }],
            measures: [{ name: "customer_count", agg: "count", expr: "id" }],
          },
        ],
        metrics: [{ name: "customer_count", type: "simple", type_params: { measure: "customer_count" } }],
      }),
    );
    for (const resource of ["dimensions", "entities"]) {
      assert.equal(await runMetricFlowCommand(["list", resource, "--metrics", "order_count,customer_count", ...options]), 0);
    }
    assert.deepEqual(
      tables[0].map((entry) => entry.name),
      ["metric_time"],
    );
    assert.deepEqual(tables[1], []);
  });
});

test("compiles and executes queries and exports CSV", async (t) => {
  const logs = [];
  const tables = [];
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, (...args) => logs.push(args.join(" ")));
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ root, options }) => {
    assert.equal(await runMetricFlowCommand(["query", "--metrics", "order_count", "--group-by", "order__status", ...options]), 0);
    assert.equal(tables[0].length, 2);
    assert.equal(await runMetricFlowCommand(["query", "--metrics", "order_count", "--group-by", "order__status", "--where", "1=0", ...options]), 0);
    assert.ok(logs.includes("(no rows)"));
    assert.equal(await runMetricFlowCommand(["query", "--saved-query", "orders_by_status", "--compile", "--show-sql-descriptions", ...options]), 0);
    assert.ok(logs.some((line) => line.includes("SELECT")));
    assert.equal(await runMetricFlowCommand(["query", "--metrics", "order_count", "--group-by", "order__status", "--show-dataflow-plan", ...options]), 0);
    assert.ok(logs.some((line) => line.includes("source_relation")));
    assert.equal(await runMetricFlowCommand(["query", "--saved-query", "orders_by_status", "--output", "json", "--decimals", "2", ...options]), 0);
    assert.ok(logs.some((line) => line.includes('"order_count"') && line.includes("open")));
    assert.equal(await runMetricFlowCommand(["query", "--metrics", "average_order_id", "--output", "json", "--decimals", "0", ...options]), 0);
    assert.ok(logs.some((line) => line.includes('"average_order_id": 2')));
    assert.equal(await runMetricFlowCommand(["query", "--metrics", "order_count", "--group-by", "metric_time__day", "--output", "json", ...options]), 0);
    assert.ok(logs.some((line) => line.includes("2025-01-01T00:00:00.000Z")));
    assert.equal(await runMetricFlowCommand(["query", "--metrics", "order_count", "--output", "csv", ...options]), 0);
    assert.ok(logs.some((line) => line === "order_count"));
    const csv = path.join(root, "results.csv");
    assert.equal(
      await runMetricFlowCommand(["query", "--metrics=order_count", "--group-by=order__status", "--order-by=order_count", "--csv", csv, ...options]),
      0,
    );
    const output = await readFile(csv, "utf8");
    assert.match(output, /order_count/);
    assert.match(output, /open/);
    assert.equal(
      await runMetricFlowCommand(["list", "dimension-values", "--dimension", "order__status", "--metrics", "order_count", "--output", "json", ...options]),
      0,
    );
    assert.equal(
      await runMetricFlowCommand(["list", "dimension-values", "--dimension", "order__status", "--metrics", "order_count", "--compile", ...options]),
      0,
    );
  });
});

test("validates MetricFlow command options", async () => {
  for (const args of [
    ["unknown"],
    ["list", "unknown"],
    ["query"],
    ["query", "--metrics"],
    ["query", "--metrics", "x", "--limit", "-1"],
    ["query", "--metrics", "x", "--decimals", "16"],
    ["query", "--metrics", "x", "--output", "xml"],
    ["query", "--metrics", "x", "--compile", "--output", "json"],
    ["list", "dimensions", "--show-exports"],
    ["list", "dimension-values", "--metrics", "x"],
    ["validate", "--where", "x"],
    ["query", "--vars", "[1, 2]", "--metrics", "x"],
    ["query", "--vars", "{bad", "--metrics", "x"],
  ])
    await assert.rejects(runMetricFlowCommand(args), (error) => error.code === "CLI_USAGE", args.join(" "));
});

test("rejects options outside their supported MetricFlow commands", async () => {
  const cases = [
    [["validate", "--metrics", "orders"], /--metrics is supported/],
    [["list", "dimension-values", "--dimension", "status"], /requires --metrics/],
    [["list", "metrics", "--saved-query", "orders"], /--saved-query is supported/],
    [["list", "metrics", "--group-by", "status"], /--group-by.*supported/],
    [["list", "metrics", "--start-time", "2025-01-01"], /--start-time.*supported/],
    [["query", "--metrics", "orders", "--dimension", "status"], /--dimension is supported/],
    [["list", "entities", "--search", "orders"], /--search.*supported/],
    [["validate", "--show-all-dimensions"], /--search.*supported/],
    [["list", "metrics", "--show-parameters"], /--show-exports.*supported/],
    [["validate", "--show-dataflow-plan"], /--show-dataflow-plan.*supported/],
    [["validate", "--show-sql-descriptions"], /--show-dataflow-plan.*supported/],
    [["list", "metrics", "--explain"], /--compile.*supported/],
    [["validate", "--output", "json"], /output-format options/],
    [["query", "--metrics", "orders", "--csv", "out.csv", "--output", "json"], /--csv cannot be combined/],
    [["query", "--metrics", "orders", "--show-sql-descriptions", "--output", "table"], /SQL display options/],
    [["query", "--metrics", "orders", "--threads", "-1"], /requires a value/],
    [["query", "--metrics", "orders", "--threads", "1.5"], /non-negative integer/],
    [["query", "--metrics", "orders", "--limit", "1.5"], /non-negative integer/],
    [["query", "--metrics", "orders", "--csv="], /requires an output filename/],
    [["query", "--metrics", "orders", "--where", "--compile"], /--where requires/],
    [["query", "--metrics", "orders", "extra"], /Unexpected MetricFlow argument/],
    [["query", "--metrics", "orders", "--unknown"], /Unknown MetricFlow option/],
  ];
  for (const [args, message] of cases) {
    await assert.rejects(runMetricFlowCommand(args), (error) => error.code === "CLI_USAGE" && message.test(error.message), args.join(" "));
  }
});

test("prints MetricFlow help, version and tutorial without loading a project", async (t) => {
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(line));
  for (const args of [
    [],
    ["--help"],
    ["--version"],
    ["list", "--help"],
    ["query", "-h"],
    ["query", "--help"],
    ["list", "dimension-values", "--help"],
    ["tutorial"],
  ]) {
    assert.equal(await runMetricFlowCommand(args), 0);
  }
  assert.match(logs[0], /query/i);
  assert.match(logs[2], /MetricFlow/);
  assert.match(logs.at(-2), /semantic metric/);
});

test("validates projects without a profile and requires a connection for queries", async (t) => {
  t.mock.method(console, "log", () => {});
  await fixture(async ({ options }) => {
    await rm(path.join(options[3], "profiles.yml"));
    assert.equal(await runMetricFlowCommand(["validate", ...options]), 0);
    await assert.rejects(runMetricFlowCommand(["query", "--metrics", "order_count", "--compile", ...options]), { code: "PROFILES_NOT_FOUND" });
    await assert.rejects(runMetricFlowCommand(["health-checks", ...options]), { code: "PROFILES_NOT_FOUND" });
    await writeFile(path.join(options[3], "profiles.yml"), "analytics: [invalid\n");
    await assert.rejects(runMetricFlowCommand(["validate", ...options]), (error) => error.code !== "PROFILES_NOT_FOUND");
  });
});

test("escapes CSV fields and displays empty query results", async (t) => {
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(String(line)));
  await fixture(async ({ root, options }) => {
    const database = await DuckDBInstance.create(path.join(root, "warehouse.duckdb"));
    const connection = await database.connect();
    try {
      await connection.run(
        `insert into orders values (3, 'a,"b"', timestamp '2025-01-03'), (4, 'line' || chr(10) || 'break', timestamp '2025-01-04'), (5, NULL, timestamp '2025-01-05')`,
      );
    } finally {
      connection.disconnectSync();
      database.closeSync();
    }
    const query = ["query", "--metrics", "order_count", "--group-by", "order__status"];
    assert.equal(await runMetricFlowCommand([...query, "--output", "csv", ...options]), 0);
    assert.ok(logs.includes('"a,""b""",1'));
    assert.ok(logs.includes('"line\nbreak",1'));
    assert.ok(logs.includes(",1"));
    assert.equal(await runMetricFlowCommand([...query, "--where", "{{ Dimension('status') }} = 'absent'", ...options]), 0);
    assert.ok(logs.includes("(no rows)"));
  });
});

test("passes project settings and time bounds through to metric queries", async (t) => {
  const logs = [];
  const tables = [];
  t.mock.method(console, "log", (line) => logs.push(String(line)));
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ root, options }) => {
    const settings = ["--profile=analytics", "--target=dev", "--threads=2", "--vars={region: west}", "--no-version-check", ...options];
    assert.equal(await runMetricFlowCommand(["list", "dimensions", ...settings]), 0);
    assert.ok(tables[0].some((entry) => entry.name === "order__status"));
    assert.equal(await runMetricFlowCommand(["list", "entities", ...settings]), 0);
    assert.equal(tables[1][0].name, "order");
    assert.equal(await runMetricFlowCommand(["list", "metrics", "order_count", ...settings]), 0);
    assert.equal(tables[2][0].name, "order_count");
    const csv = path.join(root, "bounded.csv");
    assert.equal(
      await runMetricFlowCommand([
        "query",
        "--metrics=order_count",
        "--group-by=order__status",
        "--start-time=2025-01-02",
        "--end-time=2025-01-03",
        "--limit=5",
        `--csv=${csv}`,
        "--version-check",
        ...settings,
      ]),
      0,
    );
    assert.match(await readFile(csv, "utf8"), /paid/);
    assert.equal(
      await runMetricFlowCommand([
        "list",
        "dimension-values",
        "--metrics=order_count",
        "--dimension=order__status",
        "--start-time=2025-01-02",
        "--end-time=2025-01-03",
        "--compile",
        ...settings,
      ]),
      0,
    );
    assert.ok(logs.some((line) => /SELECT/i.test(line)));
  });
});

test("reports malformed metric option values consistently", async () => {
  for (const args of [
    ["query", "--metrics=orders", "--vars=null"],
    ["query", "--metrics=orders", "--vars=42"],
    ["query", "--metrics=orders", "--threads=NaN"],
    ["query", "--metrics=orders", "--limit=Infinity"],
    ["query", "--metrics=orders", "--decimals=16"],
    ["query", "--metrics=orders", "--csv=-"],
    ["list", "dimension-values", "--metrics=orders"],
    ["list", "dimensions", "--where=anything"],
  ]) {
    await assert.rejects(runMetricFlowCommand(args), { code: "CLI_USAGE" }, args.join(" "));
  }
});
