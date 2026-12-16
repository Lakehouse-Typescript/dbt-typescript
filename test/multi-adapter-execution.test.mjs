import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { registerAdapter } from "../dist/adapter/registry.js";
import { parseArguments } from "../dist/cli/arguments.js";
import { connectAdapterMap, createAdaptersForTypes, executeSelectedModels } from "../dist/cli/model-execution.js";
import { DbtRunner } from "../dist/cli/runner.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

test("closes every connected adapter when connecting or closing fails", async () => {
  const connection = (type) => ({ adapterType: type, schema: "main", threads: 1, target: { type } });
  const profile = {
    ...connection("duckdb"),
    targetName: "dev",
    adapters: {
      postgres: { defaultConnection: 0, connections: [connection("postgres")] },
      snowflake: { defaultConnection: 0, connections: [connection("snowflake")] },
    },
  };
  const calls = [];
  const connectFailure = new Error("connection failed");
  const closeFailure = new Error("close failed");
  const adapter = (type, failConnect = false, failClose = false) => ({
    async connect(adapterProfile, catalogs) {
      calls.push(["connect", type, adapterProfile.adapterType, catalogs]);
      if (failConnect) throw connectFailure;
    },
    async close() {
      calls.push(["close", type]);
      if (failClose) throw closeFailure;
    },
  });
  const catalogs = [{ name: "catalog" }];
  await assert.rejects(
    connectAdapterMap(
      profile,
      new Map([
        ["duckdb", adapter("duckdb", false, true)],
        ["postgres", adapter("postgres", true, true)],
        ["snowflake", adapter("snowflake")],
      ]),
      catalogs,
    ),
    (error) => error === connectFailure,
  );
  assert.deepEqual(calls, [
    ["connect", "duckdb", "duckdb", catalogs],
    ["connect", "postgres", "postgres", catalogs],
    ["close", "postgres"],
    ["close", "duckdb"],
  ]);
  calls.length = 0;
  const close = await connectAdapterMap(
    profile,
    new Map([
      ["duckdb", adapter("duckdb")],
      ["postgres", adapter("postgres", false, true)],
      ["snowflake", adapter("snowflake")],
    ]),
    catalogs,
  );
  await assert.rejects(close(), (error) => error === closeFailure);
  assert.deepEqual(calls.slice(3), [
    ["close", "snowflake"],
    ["close", "postgres"],
    ["close", "duckdb"],
  ]);
});

test("closes created adapters if a later adapter is missing", async () => {
  const connection = (type) => ({ adapterType: type, schema: "main", threads: 1, target: { type } });
  const profile = {
    ...connection("duckdb"),
    targetName: "dev",
    adapters: {
      temporary: { defaultConnection: 0, connections: [connection("temporary")] },
      missing: { defaultConnection: 0, connections: [connection("missing")] },
    },
  };
  const closed = [];
  const defaultAdapter = {
    type: "duckdb",
    async close() {
      closed.push("duckdb");
    },
  };
  registerAdapter(
    "temporary",
    () => {
      const instance = new DuckDbAdapter();
      instance.type = "temporary";
      instance.close = async () => {
        closed.push("temporary");
      };
      return instance;
    },
    { replace: true },
  );
  await assert.rejects(
    createAdaptersForTypes(profile, defaultAdapter, ["duckdb", "temporary", "temporary", "missing"], {
      root: process.cwd(),
      config: { raw: {} },
    }),
    { code: "ADAPTER_NOT_FOUND" },
  );
  assert.deepEqual(closed, ["temporary"]);
});

test("routes models to their configured adapter and closes owned connections", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-multi-adapter-"));
  const previous = process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
  process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = "true";
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const calls = [];
  class LakeAdapter extends DuckDbAdapter {
    type = "lakecompute";
    opened = false;
    async connect(profile, catalogs) {
      calls.push(["connect", profile.adapterType, profile.path]);
      await super.connect(profile, catalogs);
      this.opened = true;
    }
    async close() {
      if (this.opened) calls.push(["close"]);
      this.opened = false;
      await super.close();
    }
  }
  registerAdapter("lakecompute", () => new LakeAdapter(), { replace: true });
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "local.sql"), "{{ config(materialized='table') }} select 1 as id");
    await writeFile(path.join(root, "models", "lake.sql"), "{{ config(materialized='table', adapter='lakecompute') }} select 2 as id");
    const localPath = path.join(root, "local.duckdb");
    const lakePath = path.join(root, "lake.duckdb");
    const connection = (type, file) => ({ schema: "main", threads: 1, path: file, target: { type, path: file } });
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "duckdb",
      defaultAdapterType: "duckdb",
      schema: "main",
      threads: 1,
      path: localPath,
      target: { type: "duckdb", path: localPath },
      credentials: {},
      adapters: {
        duckdb: { defaultConnection: 0, connections: [connection("duckdb", localPath)] },
        lakecompute: { defaultConnection: 0, connections: [connection("lakecompute", lakePath)] },
      },
    };
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    await executeSelectedModels({ args: parseArguments(["run"]), project, discovered, profile, adapter: new DuckDbAdapter() });
    assert.deepEqual(calls, [["connect", "lakecompute", lakePath], ["close"]]);
    for (const [file, table, id] of [
      [localPath, "local", 1],
      [lakePath, "lake", 2],
    ]) {
      const database = await DuckDBInstance.create(file);
      const session = await database.connect();
      try {
        assert.deepEqual((await session.runAndReadAll(`select id from ${table}`)).getRowsJS(), [[id]]);
      } finally {
        session.disconnectSync();
        database.closeSync();
      }
    }
    let failedConnectionClosed = false;
    registerAdapter(
      "lakecompute",
      () => {
        const adapter = new LakeAdapter();
        adapter.connect = async () => {
          throw new Error("lake connection unavailable");
        };
        adapter.close = async () => {
          failedConnectionClosed = true;
        };
        return adapter;
      },
      { replace: true },
    );
    await assert.rejects(
      executeSelectedModels({ args: parseArguments(["run"]), project, discovered, profile, adapter: new DuckDbAdapter() }),
      /lake connection unavailable/,
    );
    assert.equal(failedConnectionClosed, true);
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
    else process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("compiles and builds selected models using their profile connections", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-multi-cli-"));
  const previous = process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
  process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = "true";
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const calls = [];
  const instances = [];
  let failRemoteClose = false;
  class RemoteAdapter extends DuckDbAdapter {
    type = "postgres";
    opened = false;
    constructor() {
      super();
      instances.push(this);
    }
    async connect(profile, catalogs) {
      calls.push(["connect", profile.adapterType]);
      await super.connect(profile, catalogs);
      this.opened = true;
    }
    async close() {
      calls.push(["close"]);
      await super.close();
      this.opened = false;
      if (failRemoteClose) throw new Error("remote cleanup failed");
    }
  }
  registerAdapter("postgres", () => new RemoteAdapter(), { replace: true });
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\nprofile: example\n");
    await writeFile(
      path.join(root, "profiles.yml"),
      [
        "example:",
        "  target: dev",
        "  outputs:",
        "    dev:",
        "      - {type: duckdb, default: true, path: local.duckdb, schema: main}",
        "      - {type: postgres, path: remote.duckdb, schema: main}",
      ].join("\n"),
    );
    await writeFile(path.join(root, "models", "local.sql"), "select 1 as id");
    await writeFile(path.join(root, "models", "remote.sql"), "{{ config(materialized='table', adapter='postgres', database='remote') }} select 2 as id");
    const runner = new DbtRunner();
    for (const command of ["compile", "build"]) {
      calls.length = 0;
      const result = await runner.invoke([command, "--select", "remote"], { projectDirectory: root, profilesDirectory: root });
      assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
      assert.ok(result.result.some((entry) => entry.unique_id === "model.example.remote" && entry.status === "success"));
      assert.ok(calls.some(([action, type]) => action === "connect" && type === "postgres"));
      assert.ok(calls.some(([action]) => action === "close"));
      assert.ok(instances.every((instance) => !instance.opened));
    }
    const database = await DuckDBInstance.create(path.join(root, "remote.duckdb"));
    const connection = await database.connect();
    try {
      assert.deepEqual((await connection.runAndReadAll("select id from remote")).getRowsJS(), [[2]]);
      await connection.run("create table raw_orders as select 3 as id");
    } finally {
      connection.disconnectSync();
      database.closeSync();
    }
    await writeFile(
      path.join(root, "models", "sources.yml"),
      [
        "version: 2",
        "sources:",
        "  - name: raw",
        "    schema: main",
        "    config: {adapter: postgres, database: remote}",
        "    tables: [{name: orders, identifier: raw_orders}]",
      ].join("\n"),
    );
    await rm(path.join(root, "models", "remote.sql"));
    const projectFile = path.join(root, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    const hook = `create table hook_source as select '{{ source("raw", "orders") }}' as relation`;
    await writeFile(projectFile, project + `on-run-start:\n  - ${JSON.stringify(hook)}\n`);
    calls.length = 0;
    failRemoteClose = true;
    let hookRun;
    try {
      hookRun = await runner.invoke(["run", "--select", "local"], { projectDirectory: root, profilesDirectory: root });
    } finally {
      failRemoteClose = false;
    }
    assert.equal(hookRun.exitCode, 0, hookRun.exception?.message ?? JSON.stringify(hookRun.result));
    assert.ok(calls.some(([action]) => action === "close"));
    const localDatabase = await DuckDBInstance.create(path.join(root, "local.duckdb"));
    const localConnection = await localDatabase.connect();
    try {
      const rows = (await localConnection.runAndReadAll("select relation from hook_source")).getRowsJS();
      assert.match(rows[0][0], /raw_orders/);
    } finally {
      localConnection.disconnectSync();
      localDatabase.closeSync();
    }
    await writeFile(projectFile, project);
    await mkdir(path.join(root, "macros"));
    await writeFile(path.join(root, "macros", "source.sql"), "{% macro source_name() %}select * from {{ source('raw', 'orders') }}{% endmacro %}");
    await writeFile(
      path.join(root, "models", "remote.sql"),
      "{{ config(materialized='table', adapter='postgres', database='remote') }} select * from {{ source('raw', 'orders') }}",
    );
    for (const args of [
      ["compile", "--inline", "select * from {{ source('raw', 'orders') }}"],
      ["show", "--inline", "select * from {{ source('raw', 'orders') }}", "--adapter", "postgres"],
      ["run-operation", "source_name", "--adapter", "postgres"],
      ["docs", "generate"],
    ]) {
      calls.length = 0;
      const result = await runner.invoke(args, { projectDirectory: root, profilesDirectory: root });
      assert.equal(result.exitCode, 0, args.join(" ") + ": " + result.exception?.message);
      assert.ok(
        calls.some(([action, type]) => action === "connect" && type === "postgres"),
        args.join(" "),
      );
      assert.ok(
        instances.every((instance) => !instance.opened),
        args.join(" "),
      );
    }
    const previousExports = process.env.DBT_ENGINE_EXPORT_SAVED_QUERIES;
    process.env.DBT_ENGINE_EXPORT_SAVED_QUERIES = "true";
    try {
      await writeFile(
        path.join(root, "models", "semantic.yml"),
        [
          "version: 2",
          "semantic_models:",
          "  - name: local",
          "    model: ref('local')",
          "    measures: [{name: local_count, agg: count, expr: id}]",
          "  - name: remote",
          "    model: ref('remote')",
          "    measures: [{name: remote_count, agg: count, expr: id}]",
          "metrics:",
          "  - name: local_count",
          "    type: simple",
          "    type_params: {measure: local_count, metric_aggregation_params: {agg: count, semantic_model: local, expr: id}}",
          "  - name: remote_count",
          "    type: simple",
          "    type_params: {measure: remote_count, metric_aggregation_params: {agg: count, semantic_model: remote, expr: id}}",
          "saved_queries:",
          "  - name: combined",
          "    query_params: {metrics: [local_count, remote_count]}",
          "    exports: [{name: combined_export}]",
        ].join("\n"),
      );
      const result = await runner.invoke(["build", "--select", "combined"], { projectDirectory: root, profilesDirectory: root });
      assert.equal(result.exception?.code, "SAVED_QUERY_CROSS_ADAPTER", result.exception?.message);
    } finally {
      if (previousExports === undefined) delete process.env.DBT_ENGINE_EXPORT_SAVED_QUERIES;
      else process.env.DBT_ENGINE_EXPORT_SAVED_QUERIES = previousExports;
    }
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
    else process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("passes managed ClickHouse view names to model execution", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-clickhouse-views-"));
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const created = [];
  class RecordingClickHouseAdapter extends DuckDbAdapter {
    type = "clickhouse";
    async createModel(options) {
      created.push(options);
      await super.createModel(options);
    }
  }
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    for (const [name, sql] of [
      ["orders", "select 1 as id"],
      ["marked", "{{ config(materialized='materialized_view') }}\n-- daily:begin\nselect 1 as id\n-- daily:end"],
      ["implicit", "{{ config(materialized='materialized_view') }} select 1 as id"],
      ["external", "{{ config(materialized='materialized_view') }}\n-- materialization_target_table: other\nselect 1 as id"],
    ]) {
      await writeFile(path.join(root, "models", name + ".sql"), sql);
    }
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "clickhouse",
      schema: "main",
      threads: 1,
      path: path.join(root, "warehouse.duckdb"),
      target: { type: "clickhouse" },
      credentials: {},
    };
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    await executeSelectedModels({
      args: parseArguments(["run", "--select", "orders"]),
      project,
      discovered,
      profile,
      adapter: new RecordingClickHouseAdapter(),
    });
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].clickhouseManagedMaterializedViews.map((entry) => entry.name).sort(), [
      "external",
      "implicit",
      "implicit_mv",
      "marked",
      "marked_daily",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
