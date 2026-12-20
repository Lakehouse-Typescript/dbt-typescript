import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { PostgresAdapter } from "../dist/adapter/postgres/postgres-adapter.js";
import { registerAdapter } from "../dist/adapter/registry.js";
import { parseArguments } from "../dist/cli/arguments.js";
import { connectAdapterMap, createAdaptersForTypes, executeSelectedModels } from "../dist/cli/model-execution.js";
import { DbtRunner } from "../dist/cli/runner.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

test("validates Python materializations when executing discovered models directly", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stderr, "write", () => true);
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-python-materializations-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.py"), "def model(dbt, session):\n    return session.table('orders')\n");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    for (const [type, materialized, code, message] of [
      ["duckdb", "dynamic_table", "UNSUPPORTED_PYTHON_MATERIALIZATION", /dynamic_table models require SQL/],
      ["duckdb", "interactive_table", "UNSUPPORTED_PYTHON_MATERIALIZATION", /interactive_table models require SQL/],
      ["duckdb", "view", "UNSUPPORTED_PYTHON_MATERIALIZATION", /DuckDB external materialization/],
      ["postgres", "external", "UNSUPPORTED_PYTHON_MATERIALIZATION", /requires table or incremental/],
      ["postgres", "table", "PYTHON_MODEL_EXECUTOR_UNAVAILABLE", /does not provide a native Python model executor/],
    ]) {
      const data = structuredClone(discovered);
      const node = data.nodes.find((entry) => entry.name === "orders");
      node.config.materialized = materialized;
      if (node.unrenderedConfig) node.unrenderedConfig.materialized = materialized;
      const adapter = type === "duckdb" ? new DuckDbAdapter() : new PostgresAdapter();
      adapter.connect = adapter.close = async () => {};
      adapter.getRelationMetadata = async () => null;
      adapter.relationExists = async () => false;
      const profile = { profileName: "example", targetName: "dev", adapterType: type, schema: "main", threads: 1, target: { type }, credentials: {} };
      await assert.rejects(
        executeSelectedModels({ args: parseArguments(["run", "--no-write-json"]), project, profile, adapter, discovered: data, preparsed: true }),
        { code, message },
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("applies ClickHouse grants to distributed and local relations", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-distributed-grants-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    for (const materialized of ["distributed_table", "distributed_incremental"]) {
      await writeFile(
        path.join(root, "models", `${materialized}.sql`),
        `{{ config(materialized='${materialized}', grants={'SELECT': ['reader']}) }} select 1 as id`,
      );
    }
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "clickhouse",
      database: "warehouse",
      schema: "analytics",
      threads: 1,
      target: { type: "clickhouse", local_db_prefix: "local_", local_suffix: "_shard" },
    };
    const adapter = new AdbcAdapter("clickhouse");
    const grants = [];
    adapter.connect = adapter.close = async () => {};
    adapter.createModel = async () => {};
    adapter.getRelationMetadata = async () => ({ type: "table" });
    adapter.execute = async (sql, options) => {
      if (!options?.fetch) grants.push(sql);
      return { columns: [], rows: [] };
    };
    const result = await executeSelectedModels({ args: parseArguments(["run"]), project, profile, adapter, discovered });
    assert.equal(result.modelCount, 2);
    for (const name of ["distributed_table", "distributed_incremental"]) {
      assert.ok(grants.includes(`GRANT SELECT ON \`analytics\`.\`${name}\` TO \`reader\``));
      assert.ok(grants.includes(`GRANT SELECT ON \`local_analytics\`.\`${name}_shard\` TO \`reader\``));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves a compilation failure when an additional adapter fails to close", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-test-adapter-close-"));
  const previous = process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
  process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = "true";
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  let closes = 0;
  class RemoteAdapter extends DuckDbAdapter {
    type = "postgres";
    async connect() {
      throw new Error("Unexpected connection");
    }
    async close() {
      closes += 1;
      if (closes === 2) throw new Error("Cleanup failed");
    }
  }
  registerAdapter("postgres", () => new RemoteAdapter(), { replace: true });
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\nprofile: example\n");
    await writeFile(
      path.join(root, "profiles.yml"),
      "example:\n  target: dev\n  outputs:\n    dev:\n      - {type: duckdb, default: true, path: local.duckdb, schema: main}\n      - {type: postgres, path: remote.duckdb, schema: main}\n",
    );
    await writeFile(
      path.join(root, "models", "remote.sql"),
      "{{ config(materialized='table', adapter='postgres', static_analysis='strict') }} select missing from no_such_table",
    );
    await writeFile(
      path.join(root, "models", "checks.yml"),
      "version: 2\nmodels:\n  - name: remote\n    columns:\n      - name: id\n        data_tests: [not_null]\n",
    );
    const result = await new DbtRunner().invoke(["test", "--select", "remote"], {
      projectDirectory: root,
      profilesDirectory: root,
      sendAnonymousUsageStats: false,
      noVersionCheck: true,
    });
    assert.equal(result.exception?.code, "STATIC_ANALYSIS_FAILED");
    assert.match(result.exception.message, /no_such_table/);
    assert.equal(closes, 2);
  } finally {
    registerAdapter("postgres", () => new PostgresAdapter(), { replace: true });
    if (previous === undefined) delete process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
    else process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = previous;
    await rm(root, { recursive: true, force: true });
  }
});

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

test("routes a source's generic tests through the source adapter", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-source-adapter-"));
  const previous = process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
  process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = "true";
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const calls = [];
  class SourceAdapter extends DuckDbAdapter {
    type = "postgres";
    async connect(profile, catalogs) {
      calls.push(profile.adapterType);
      await super.connect(profile, catalogs);
    }
  }
  registerAdapter("postgres", () => new SourceAdapter(), { replace: true });
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(
      path.join(root, "models", "sources.yml"),
      "version: 2\nsources:\n  - name: raw\n    schema: main\n    tables:\n      - name: orders\n        config: {adapter: postgres}\n        columns:\n          - name: id\n            data_tests: [not_null]\n",
    );
    const local = path.join(root, "local.duckdb");
    const remote = path.join(root, "remote.duckdb");
    const database = await DuckDBInstance.create(remote);
    const connection = await database.connect();
    try {
      await connection.run("create table orders(id integer); insert into orders values (1), (2)");
    } finally {
      connection.disconnectSync();
      database.closeSync();
    }
    const connectionProfile = (type, file) => ({ adapterType: type, schema: "main", threads: 1, path: file, target: { type, path: file } });
    const profile = {
      ...connectionProfile("duckdb", local),
      profileName: "example",
      targetName: "dev",
      defaultAdapterType: "duckdb",
      credentials: {},
      adapters: { postgres: { defaultConnection: 0, connections: [connectionProfile("postgres", remote)] } },
    };
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    assert.equal(discovered.sources[0].config.adapter, "postgres");
    assert.equal(discovered.nodes.find((node) => node.resourceType === "test")?.testMetadata?.attachedNode, discovered.sources[0].uniqueId);
    const result = await executeSelectedModels({
      args: parseArguments(["build", "--select", "source:raw.orders"]),
      project,
      discovered,
      profile,
      adapter: new DuckDbAdapter(),
    });
    assert.deepEqual(result.testResult, { passed: 1, warned: 0, failed: 0 });
    assert.deepEqual(calls, ["postgres"]);
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
    else process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("renders freshness queries with each source's adapter profile", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-source-freshness-adapters-"));
  const previous = process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
  process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = "true";
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const queries = [];
  class SourceAdapter extends DuckDbAdapter {
    type = "postgres";
    async execute(sql, options) {
      queries.push(sql);
      return super.execute(sql, options);
    }
  }
  registerAdapter("postgres", () => new SourceAdapter(), { replace: true });
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(
      path.join(root, "models", "sources.yml"),
      [
        "version: 2",
        "sources:",
        "  - name: raw",
        "    schema: main",
        "    tables:",
        "      - name: local_events",
        "        loaded_at_field: loaded_at",
        "        freshness: {warn_after: {count: 1, period: hour}}",
        "      - name: remote_events",
        "        config: {adapter: postgres}",
        "        loaded_at_query: |",
        "          {% raw %}select max(loaded_at) from {{ source('raw', 'remote_events') }} where '{{ target.type }}' = '{{ var('expected_adapter') }}'{% endraw %}",
        "        freshness: {warn_after: {count: 1, period: hour}}",
      ].join("\n"),
    );
    const local = path.join(root, "local.duckdb");
    const remote = path.join(root, "remote.duckdb");
    for (const [file, table] of [
      [local, "local_events"],
      [remote, "remote_events"],
    ]) {
      const database = await DuckDBInstance.create(file);
      const connection = await database.connect();
      try {
        await connection.run(`create table ${table} as select timestamp '2099-01-01' as loaded_at`);
      } finally {
        connection.disconnectSync();
        database.closeSync();
      }
    }
    await writeFile(
      path.join(root, "profiles.yml"),
      [
        "example:",
        "  target: dev",
        "  outputs:",
        "    dev:",
        "      - type: duckdb",
        "        default: true",
        `        path: ${local}`,
        "        schema: main",
        "      - type: postgres",
        `        path: ${remote}`,
        "        schema: main",
      ].join("\n"),
    );
    const result = await new DbtRunner().invoke(["freshness", "--vars", "{expected_adapter: postgres}"], {
      projectDirectory: root,
      profilesDirectory: root,
      sendAnonymousUsageStats: false,
    });
    assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(queries));
    const artifact = JSON.parse(await readFile(path.join(root, "target", "freshness.json"), "utf8"));
    assert.equal(artifact.results.length, 2);
    assert.ok(artifact.results.every((row) => row.status === "Pass"));
    assert.ok(
      queries.some((sql) => sql.includes("'postgres' = 'postgres'")),
      queries.join("\n"),
    );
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

test("passes Exasol documentation options when building models", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-exasol-docs-"));
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const created = [];
  const comments = [];
  class RecordingExasolAdapter extends DuckDbAdapter {
    type = "exasol";
    async createModel(options) {
      created.push(options);
      await super.createModel(options);
    }
    async execute(sql, options) {
      if (sql.startsWith("COMMENT ON")) {
        comments.push(sql);
        return { columns: [], rows: [], rowCount: 0 };
      }
      return super.execute(sql, options);
    }
  }
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "{{ config(materialized='table') }} select 1 as id");
    await writeFile(
      path.join(root, "models", "schema.yml"),
      "version: 2\nmodels:\n  - name: orders\n    description: Order records\n    config:\n      persist_docs:\n        relation: true\n        columns: true\n    columns:\n      - name: id\n        description: Order ID\n",
    );
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "exasol",
      schema: "main",
      threads: 1,
      path: path.join(root, "warehouse.duckdb"),
      target: { type: "exasol" },
      credentials: {},
    };
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    await executeSelectedModels({ args: parseArguments(["run"]), project, discovered, profile, adapter: new RecordingExasolAdapter() });
    assert.equal(created.length, 1);
    assert.equal(created[0].documentation.description, "Order records");
    assert.equal(created[0].documentation.columns[0].description, "Order ID");
    assert.equal(created[0].modelConfig.description, "Order records");
    assert.ok(comments.some((sql) => sql.includes("Order records")));
    assert.ok(comments.some((sql) => sql.includes("Order ID")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("records propagated seed relations before project hooks", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-seed-propagation-"));
  const projectDirectory = path.join(root, "project");
  const profilesDirectory = path.join(root, "profiles");
  const localPath = path.join(root, "local.duckdb");
  const lakePath = path.join(root, "lake.duckdb");
  const previous = process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
  process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = "true";
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const loaded = [];
  class LakeAdapter extends DuckDbAdapter {
    type = "lakecompute";
    async connect(profile, catalogs) {
      await super.connect({ ...profile, database: "lake" }, catalogs);
    }
    async loadSeed(options) {
      loaded.push(options.config.propagate);
      await super.loadSeed({ ...options, relation: { ...options.relation, database: null } });
    }
  }
  registerAdapter("lakecompute", () => new LakeAdapter(), { replace: true });
  try {
    await mkdir(path.join(projectDirectory, "seeds"), { recursive: true });
    await mkdir(profilesDirectory);
    const hook = [
      "create table seed_audit as select",
      "'{{ graph.nodes['seed.workflow.lake_seed'].canonical_relation_adapter | default('none') }}' as delta,",
      "'{{ graph.nodes['seed.workflow.snow_seed'].canonical_relation_adapter | default('none') }}' as snow,",
      "'{{ graph.nodes['seed.workflow.local_seed'].canonical_relation_adapter | default('none') }}' as local",
    ].join(" ");
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      JSON.stringify({
        name: "workflow",
        version: "1.0",
        "config-version": 2,
        profile: "workflow",
        seeds: {
          workflow: {
            lake_seed: { "+adapter": "lakecompute", "+propagate": ["databricks"] },
            snow_seed: { "+adapter": "lakecompute", "+propagate": ["snowflake"] },
          },
        },
        "on-run-start": [hook],
      }),
    );
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      JSON.stringify({
        workflow: {
          target: "dev",
          outputs: {
            dev: [
              { type: "duckdb", default: true, path: localPath, schema: "main" },
              { type: "lakecompute", path: lakePath, schema: "main" },
              { type: "databricks", catalog: "catalog", schema: "main" },
              { type: "snowflake", database: "warehouse", schema: "main" },
            ],
          },
        },
      }),
    );
    for (const [name, row] of [
      ["lake_seed", "1,User01"],
      ["local_seed", "2,User14"],
      ["snow_seed", "3,User17"],
    ]) {
      await writeFile(path.join(projectDirectory, "seeds", name + ".csv"), "id,name\n" + row + "\n");
    }
    const result = await new DbtRunner().invoke(["seed"], {
      projectDirectory,
      profilesDirectory,
      sendAnonymousUsageStats: false,
      noVersionCheck: true,
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.deepEqual(loaded, [["databricks"], ["snowflake"]]);
    for (const [file, queries] of [
      [
        localPath,
        [
          ["select * from seed_audit", [["databricks", "none", "none"]]],
          ["select * from local_seed", [[2n, "User14"]]],
        ],
      ],
      [
        lakePath,
        [
          ["select * from lake_seed", [[1n, "User01"]]],
          ["select * from snow_seed", [[3n, "User17"]]],
        ],
      ],
    ]) {
      const database = await DuckDBInstance.create(file);
      const connection = await database.connect();
      try {
        for (const [sql, expected] of queries) assert.deepEqual((await connection.runAndReadAll(sql)).getRowsJS(), expected);
      } finally {
        connection.disconnectSync();
        database.closeSync();
      }
    }
  } finally {
    registerAdapter("lakecompute", () => new AdbcAdapter("lakecompute"), { replace: true });
    if (previous === undefined) delete process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER;
    else process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = previous;
    await rm(root, { recursive: true, force: true });
  }
});
