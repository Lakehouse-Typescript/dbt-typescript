import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { stringify } from "yaml";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { createCheckInfoSchema, queryInformationSchema, writeInformationSchemaArtifact } from "../dist/project/info-schema.js";

test("merges catalog columns and retains runtime history across invocations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-info-artifacts-"));
  let instance;
  let connection;
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models/orders.sql"), "select 1 as id");
    await writeFile(path.join(root, "models/schema.yml"), "version: 2\nmodels:\n  - name: orders\n    columns: [{name: id, description: Order ID}]\n");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const node = discovered.nodes[0];
    node.inferredColumns = [
      { name: "id", dataType: "INTEGER" },
      { name: "inferred", dataType: "VARCHAR" },
      { name: "inferred_only", dataType: "BOOLEAN" },
    ];
    node.columnLineage = [
      { parentNodeUniqueId: "model.analytics.raw_orders", parentColumnName: "order_id", childNodeUniqueId: node.uniqueId, childColumnName: "id" },
    ];
    const catalog = {
      nodes: {
        [node.uniqueId]: {
          unique_id: node.uniqueId,
          columns: {
            id: { name: "id", type: "BIGINT", index: 1, comment: "Order ID", quote: true, granularity: "day", classifiers: ["primary_key"] },
            extra: { name: "extra", type: "VARCHAR", index: 2 },
            inferred: { name: "inferred", type: "UNKNOWN" },
            unindexed: { name: "unindexed", type: "VARCHAR" },
          },
        },
      },
      sources: {},
      errors: null,
    };
    const runtime = (invocationId, status, completed) => ({
      invocationId,
      startedAt: new Date(completed),
      command: "run",
      args: {},
      results: [
        {
          unique_id: node.uniqueId,
          status,
          execution_time: 1,
          thread_id: "Thread-1",
          message: status,
          failures: null,
          relation_name: "main.orders",
          adapter_response: {},
          timing: [{ completed_at: completed }],
        },
      ],
    });
    const output = await writeInformationSchemaArtifact({ project, discovered, catalog, runtime: runtime("first", "success", "2025-01-01T00:00:00Z") });
    await writeInformationSchemaArtifact({ project, discovered, catalog, runtime: runtime("second", "error", "2025-01-02T00:00:00Z") });
    instance = await DuckDBInstance.create(":memory:");
    connection = await instance.connect();
    const read = async (name, projection) => {
      const file = path.join(output, `${name}.parquet`).replaceAll("'", "''");
      return (await connection.runAndReadAll(`SELECT ${projection} FROM read_parquet('${file}') ORDER BY 1`)).getRowsJS();
    };
    assert.deepEqual(await read("dbt.node_columns", "column_name, data_type_actual, data_type_inferred"), [
      ["extra", "VARCHAR", null],
      ["id", "BIGINT", "INTEGER"],
      ["inferred", null, "VARCHAR"],
      ["inferred_only", null, "BOOLEAN"],
      ["unindexed", "VARCHAR", null],
    ]);
    const inferredOnly = (await read("dbt.node_columns", "column_name, column_index, data_type")).find(([name]) => name === "inferred_only");
    assert.deepEqual(inferredOnly, ["inferred_only", 5, "BOOLEAN"]);
    const idMetadata = (await read("dbt.node_columns", "column_name, quote, granularity, classifiers, comment")).find(([name]) => name === "id");
    assert.deepEqual(idMetadata, ["id", true, "day", ["primary_key"], "Order ID"]);
    const unindexed = (await read("dbt.node_columns", "column_name, column_index")).find(([name]) => name === "unindexed");
    assert.ok(unindexed[1] > 0);
    assert.deepEqual(await read("dbt.column_lineage", "parent_node_unique_id, parent_column_name, child_node_unique_id, child_column_name"), [
      ["model.analytics.raw_orders", "order_id", node.uniqueId, "id"],
    ]);
    assert.deepEqual(await read("dbt_rt.run_results", "invocation_id, status"), [
      ["first", "success"],
      ["second", "error"],
    ]);
    assert.deepEqual(await read("dbt_rt.run_results_latest", "invocation_id, status"), [["second", "error"]]);
  } finally {
    connection?.disconnectSync();
    instance?.closeSync();
    await rm(root, { recursive: true, force: true });
  }
});

test("writes sparse runtime metadata with nullable defaults", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-info-sparse-runtime-"));
  let instance;
  let connection;
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models/orders.sql"), "select 1 as id");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const directory = await writeInformationSchemaArtifact({
      project,
      discovered,
      runtime: {
        invocationId: "minimal",
        startedAt: new Date("2025-01-01T00:00:00Z"),
        command: "parse",
        args: {},
        results: [
          { unique_id: "model.analytics.orders", status: "success", timing: [] },
          { unique_id: "batch.explicit", status: "success", adapter_response: { batch_results: ["explicit"] }, timing: [] },
          { unique_id: "batch.completed", status: "success", adapter_response: { microbatch_batches: ["completed"] }, timing: [] },
          { unique_id: "batch.failed", status: "success", adapter_response: { microbatch_failed_batches: ["failed"] }, timing: [] },
        ],
        freshnessResults: [{ unique_id: "source.analytics.raw.orders", resource_type: "source", status: "pass" }],
        adapterQueries: [
          {
            uniqueId: "model.analytics.orders",
            queryIndex: Number.MAX_SAFE_INTEGER + 1,
            querySql: "select 1",
            queryCost: Number.POSITIVE_INFINITY,
            startedAt: new Date("2025-01-01T00:00:00Z"),
            completedAt: new Date("2025-01-01T00:00:01Z"),
          },
        ],
        includeInvocation: false,
      },
    });
    instance = await DuckDBInstance.create(":memory:");
    connection = await instance.connect();
    const read = async (view, projection) => {
      const file = path.join(directory, `dbt_rt.${view}.parquet`).replaceAll("'", "''");
      return (await connection.runAndReadAll(`SELECT ${projection} FROM read_parquet('${file}')`)).getRowsJS();
    };
    assert.deepEqual(await read("invocations", "count(*)"), [[0n]]);
    assert.deepEqual(await read("run_results", "unique_id, json_extract_string(batch_results, '$[0]')"), [
      ["model.analytics.orders", null],
      ["batch.explicit", "explicit"],
      ["batch.completed", "completed"],
      ["batch.failed", "failed"],
    ]);
    assert.deepEqual(await read("freshness", "max_loaded_at, snapshotted_at, warn_after_count, error_after_count, freshness_filter"), [
      [null, null, null, null, null],
    ]);
    assert.deepEqual(await read("adapter_queries", "query_id, rows_affected, bytes_scanned, query_cost, error_message, query_index"), [
      [null, null, null, null, null, null],
    ]);
  } finally {
    connection?.disconnectSync();
    instance?.closeSync();
    await rm(root, { recursive: true, force: true });
  }
});

test("validates information schema queries before creating artifacts", async () => {
  for (const options of [{ limit: -1 }, { limit: 1.5 }]) {
    await assert.rejects(queryInformationSchema(options), { code: "CLI_USAGE" });
  }
  for (const options of [{ limit: 1 }, { limit: 1, view: "other.models" }, { limit: 1, view: "dbt.models.extra" }, { limit: 1, view: "" }]) {
    await assert.rejects(queryInformationSchema(options), { code: "INFO_SCHEMA_VIEW_NOT_FOUND" });
  }
});

test("creates queryable check relations with quoted values and typed metadata", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-check-relations-"));
  let instance;
  let connection;
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models/orders.sql"), "select 1 as id");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const model = discovered.nodes[0];
    model.description = "Owner's orders; select 'quoted'";
    model.tags = ["finance", "O'Brien"];
    model.config.meta = { owner: "O'Brien", active: true };
    instance = await DuckDBInstance.create(":memory:");
    connection = await instance.connect();
    const tables = await createCheckInfoSchema(
      { quote: (value) => `"${value.replaceAll('"', '""')}"`, execute: (sql) => connection.run(sql) },
      discovered,
      "duckdb",
    );
    const result = await connection.runAndReadAll(`SELECT description, tags, meta, enabled FROM "${tables.get("models")}"`);
    const [[description, tags, meta, enabled]] = result.getRowsJS();
    assert.equal(description, model.description);
    assert.deepEqual(tags, model.tags);
    assert.deepEqual(JSON.parse(meta), model.config.meta);
    assert.equal(enabled, true);
    assert.deepEqual((await connection.runAndReadAll(`SELECT count(*) FROM "${tables.get("sources")}"`)).getRowsJS(), [[0n]]);
  } finally {
    connection?.disconnectSync();
    instance?.closeSync();
    await rm(root, { recursive: true, force: true });
  }
});

test("queries a project without saved runtime artifacts and builds check relations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-info-empty-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const result = await queryInformationSchema({
      project,
      discovered,
      directory: "missing",
      limit: 10,
      renderQuery: (tables) => `SELECT count(*) FROM "${tables.get("dbt.models")}"`,
    });
    assert.deepEqual(result.rows, [[1n]]);
    await assert.rejects(queryInformationSchema({ project, discovered, directory: "missing", limit: 0, view: "dbt.unknown" }), {
      code: "INFO_SCHEMA_VIEW_NOT_FOUND",
    });
    await writeFile(path.join(root, "not-a-directory"), "file");
    await assert.rejects(queryInformationSchema({ project, discovered, directory: "not-a-directory", limit: 1, view: "models" }), { code: "ENOTDIR" });

    const statements = [];
    const tables = await createCheckInfoSchema({ quote: (name) => `"${name}"`, execute: async (sql) => statements.push(sql) }, discovered, "duckdb");
    assert.equal(tables.get("models"), "__dbt_info_schema_models");
    assert.ok(statements.some((sql) => sql.startsWith('CREATE TEMP TABLE "__dbt_info_schema_models"')));
    assert.ok(statements.some((sql) => sql.includes("WHERE FALSE")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writes linked resource metadata and project hooks to information schema", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-info-resources-"));
  let instance;
  let connection;
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(
      path.join(root, "dbt_project.yml"),
      stringify({
        name: "analytics",
        version: "1.0",
        "config-version": 2,
        vars: { fiscal_start: "2025-01-01" },
        models: { analytics: { "+schema": "{{ env_var('DBT_INFO_SCHEMA_SCHEMA', 'main') }}" } },
        "on-run-start": ["select 1", { sql: "select 2" }, { sql: 3 }],
        "on-run-end": [{ sql: "select 3" }],
      }),
    );
    await writeFile(path.join(root, "models/orders.sql"), "select 1 as id, 'open' as status");
    await writeFile(path.join(root, "models/calendar.sql"), "select 1 as date_day, 2 as fiscal_week");
    await mkdir(path.join(root, "analyses"));
    await writeFile(path.join(root, "analyses/revenue.sql"), "select 1 as revenue");
    await mkdir(path.join(root, "functions"));
    await mkdir(path.join(root, "macros"));
    await writeFile(
      path.join(root, "macros/helpers.sql"),
      ["{% macro base(value) %}{{ value }}{% endmacro %}", "{% macro wrapped(value) %}{{ base(value) }}{% endmacro %}"].join("\n"),
    );
    await writeFile(path.join(root, "macros/properties.yml"), stringify({ version: 2, macros: [{ name: "base", docs: { show: false } }] }));
    await writeFile(path.join(root, "functions/double_value.sql"), "x * 2");
    await writeFile(
      path.join(root, "functions/properties.yml"),
      stringify({ version: 2, functions: [{ name: "double_value", arguments: [{ name: "x", data_type: "INTEGER" }], returns: { data_type: "INTEGER" } }] }),
    );
    await writeFile(path.join(root, "models/docs.md"), "{% docs order_details %}Order details{% enddocs %}");
    await writeFile(
      path.join(root, "models/schema.yml"),
      stringify({
        version: 2,
        models: [
          { name: "orders", config: { group: "finance" }, columns: [{ name: "id", data_tests: ["unique"] }, { name: "status" }] },
          {
            name: "calendar",
            columns: [{ name: "date_day", granularity: "day" }, { name: "fiscal_week" }],
            time_spine: { standard_granularity_column: "date_day", custom_granularities: [{ name: "fiscal_week", column_name: "fiscal_week" }] },
          },
        ],
        sources: [{ name: "raw", schema: "raw_data", tables: [{ name: "orders", columns: [{ name: "id" }] }] }],
        groups: [
          { name: "finance", owner: { name: "Finance", email: "finance@example.com" } },
          { name: "operations", owner: { name: "Operations" } },
          { name: "compliance", owner: { email: "compliance@example.com" } },
        ],
        semantic_models: [
          {
            name: "orders",
            model: "ref('orders')",
            entities: [{ name: "order", type: "primary", expr: "id" }],
            dimensions: [{ name: "status", type: "categorical", expr: "status" }],
            measures: [{ name: "order_count", agg: "count", expr: "id" }],
          },
        ],
        metrics: [
          { name: "order_count", type: "simple", type_params: { measure: "order_count" } },
          { name: "double_count", type: "derived", type_params: { expr: "order_count * 2", metrics: [{ name: "order_count" }] } },
        ],
        saved_queries: [{ name: "orders_by_status", query_params: { metrics: ["order_count"], group_by: ["order__status"] } }],
        exposures: [{ name: "dashboard", type: "dashboard", owner: { email: "finance@example.com" }, depends_on: ["ref('orders')", "metric('order_count')"] }],
      }),
    );
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    delete discovered.project.config.raw["on-run-end"];
    discovered.project.config.raw.on_run_end = [{ sql: "select 3" }];
    const directory = await writeInformationSchemaArtifact({ project, discovered, adapterType: "duckdb" });
    instance = await DuckDBInstance.create(":memory:");
    connection = await instance.connect();
    const rows = async (view, projection) => {
      const file = path.join(directory, `dbt.${view}.parquet`).replaceAll("'", "''");
      return (await connection.runAndReadAll(`SELECT ${projection} FROM read_parquet('${file}') ORDER BY 1`)).getRowsJS();
    };
    assert.deepEqual(await rows("groups", "name, owner_name, owner_email"), [
      ["compliance", null, "compliance@example.com"],
      ["finance", "Finance", "finance@example.com"],
      ["operations", "Operations", null],
    ]);
    assert.deepEqual(await rows("exposures", "name, exposure_type, owner_email"), [["dashboard", "dashboard", "finance@example.com"]]);
    assert.deepEqual(await rows("semantic_entities", "name, expr"), [["order", "id"]]);
    assert.deepEqual(await rows("semantic_measures", "name, agg"), [["order_count", "count"]]);
    assert.deepEqual(await rows("semantic_dimensions", "name, expr"), [["status", "status"]]);
    assert.deepEqual(await rows("metrics", "name, metric_type, input_metric_names"), [
      ["double_count", "derived", ["order_count"]],
      ["order_count", "simple", []],
    ]);
    assert.deepEqual(await rows("saved_queries", "name"), [["orders_by_status"]]);
    assert.deepEqual(await rows("time_spines", "primary_column, primary_granularity, custom_granularities"), [["date_day", "day", ["fiscal_week"]]]);
    assert.deepEqual(await rows("hooks", "name, raw_code"), [
      ["on-run-end-1", "select 3"],
      ["on-run-start-1", "select 1"],
      ["on-run-start-2", "select 2"],
    ]);
    const macros = await rows("macros", "name, docs_show, depends_on_macros");
    assert.deepEqual(
      macros.map(([name, docsShow]) => [name, docsShow]),
      [
        ["base", false],
        ["wrapped", true],
      ],
    );
    assert.deepEqual(macros.find(([name]) => name === "wrapped")[2], ["macro.analytics.base"]);
    assert.equal((await rows("project_vars", "var_name")).at(0)[0], "fiscal_start");
    assert.deepEqual(await rows("analyses", "name, raw_code"), [["revenue", "select 1 as revenue"]]);
    assert.deepEqual(await rows("functions", "name"), [["double_value"]]);
    assert.deepEqual(await rows("docs_blocks", "name, content"), [["order_details", "Order details"]]);
    assert.deepEqual(await rows("project_env_vars", "env_var_name"), [["DBT_INFO_SCHEMA_SCHEMA"]]);
    assert.ok(
      (await rows("edges", "parent_unique_id, child_unique_id")).some(
        ([parent, child]) => parent === "model.analytics.orders" && child === "exposure.analytics.dashboard",
      ),
    );
    assert.ok((await rows("node_columns", "node_unique_id, column_name")).some(([id, column]) => id === "source.analytics.raw.orders" && column === "id"));
  } finally {
    connection?.disconnectSync();
    instance?.closeSync();
    await rm(root, { recursive: true, force: true });
  }
});

test("queries freshness, catalog statistics and adapter history across replacements", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-info-history-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models/orders.sql"), "select 1 as id");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const id = discovered.nodes[0].uniqueId;
    const directory = "history";
    const startedAt = new Date("2025-01-01T00:00:00Z");
    const catalog = {
      nodes: {
        [id]: {
          unique_id: id,
          metadata: { type: "TABLE", database: "warehouse", schema: "main", name: "orders", owner: "analytics" },
          columns: { id: { name: "id", type: "INTEGER" } },
          stats: { row_count: { value: 42 }, bytes: "1024", last_modified: "2025-01-01" },
        },
        ignored: { unique_id: "ignored", metadata: { name: "ignored" } },
      },
      sources: {},
      errors: ["ignored: unavailable"],
    };
    const runtime = {
      invocationId: "first",
      startedAt,
      command: "source freshness",
      selector: "orders",
      args: { select: "orders" },
      variables: { region: "west" },
      profile: { targetName: "dev", adapterType: "duckdb", schema: "main", threads: 2 },
      results: [],
      freshnessResults: [
        {
          unique_id: "source.analytics.raw.orders",
          resource_type: "source",
          status: "warn",
          max_loaded_at: "2025-01-01 00:00:00",
          criteria: { warn_after: { count: 1, period: "hour" }, error_after: { count: 2, period: "hour" }, filter: "active" },
        },
      ],
      adapterQueries: [
        {
          uniqueId: id,
          queryIndex: 1,
          querySql: "select 1",
          queryId: "query-1",
          rowsAffected: 1,
          bytesScanned: 1024,
          queryCost: 0.5,
          startedAt,
          completedAt: new Date("2025-01-01T00:00:01Z"),
        },
      ],
    };
    await writeInformationSchemaArtifact({ project, discovered, directory, catalog, runtime });
    await writeInformationSchemaArtifact({
      project,
      discovered,
      directory,
      catalog,
      runtime: { ...runtime, freshnessResults: [{ ...runtime.freshnessResults[0], status: "pass" }] },
    });
    await writeInformationSchemaArtifact({ project, discovered, directory, catalog, runtime: { ...runtime, invocationId: "second" } });
    const query = (view) => queryInformationSchema({ project, discovered, directory, view, limit: 10 });
    assert.deepEqual(
      (await query("dbt_rt.relations")).rows.map((row) => [row[0], Number(row[6]), Number(row[7])]),
      [[id, 42, 1024]],
    );
    const freshness = await query("freshness");
    const status = freshness.columns.indexOf("status");
    const invocation = freshness.columns.indexOf("invocation_id");
    assert.deepEqual(freshness.rows.map((row) => [row[invocation], row[status]]).sort(), [
      ["first", "pass"],
      ["second", "warn"],
    ]);
    assert.equal((await query("dbt_rt.adapter_queries")).rowCount, 2);
    assert.equal((await query("dbt_rt.invocations")).rowCount, 2);
    const rendered = await queryInformationSchema({
      project,
      discovered,
      directory,
      limit: 10,
      renderQuery: (tables) => `select count(*) as total from "${tables.get("dbt_rt.freshness")}"`,
    });
    assert.equal(Number(rendered.rows[0][0]), 2);
    await assert.rejects(query("dbt.missing"), { code: "INFO_SCHEMA_VIEW_NOT_FOUND" });
    await assert.rejects(queryInformationSchema({ project, discovered, directory, limit: 1, renderQuery: () => " " }), { code: "EMPTY_QUERY" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
