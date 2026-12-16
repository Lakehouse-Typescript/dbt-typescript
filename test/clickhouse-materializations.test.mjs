import assert from "node:assert/strict";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

const relation = { database: "analytics", schema: "sales", identifier: "orders" };
const sql = "SELECT id, status FROM source_orders";
const columns = [
  { name: "id", type: "UInt64" },
  { name: "status", type: "String" },
];
const result = (value) => ({ columns: ["value"], columnTypes: ["String"], rows: [[value]], rowCount: 1 });
const code = (expected) => (error) => error?.code === expected;

class ClickHouse extends AdbcAdapter {
  statements = [];
  metadata = null;
  version = "26.1.1.1";
  engine = "Atomic";
  failure;
  definitions = new Map();
  relations = new Map();
  operations = [];
  constructor(target = {}) {
    super("clickhouse");
    this.profile = { schema: "sales", target };
  }
  async execute(statement) {
    this.statements.push(statement);
    if (this.failure && statement.startsWith(this.failure)) throw new Error("database failed");
    if (statement === "SELECT version()") return result(this.version);
    if (statement.startsWith("SELECT engine FROM system.databases")) return result(this.engine);
    if (statement.startsWith("SELECT value FROM system.settings")) return result("1");
    if (statement.startsWith("SELECT create_table_query FROM system.tables")) {
      const definition = [...this.definitions].find(([name]) => statement.includes("name = '" + name + "'"))?.[1];
      return definition ? result(definition) : { columns: [], columnTypes: [], rows: [], rowCount: 0 };
    }
    if (statement.startsWith("SELECT DISTINCT partition_id")) {
      return { columns: ["partition_id"], columnTypes: ["String"], rows: [["202501"], ["202501"], [null], ["202502"]], rowCount: 4 };
    }
    return { columns: [], columnTypes: [], rows: [], rowCount: 0 };
  }
  async createSchema() {}
  async dropRelation(target) {
    this.operations.push(["drop", target.identifier]);
  }
  async renameRelation(from, to) {
    this.operations.push(["rename", from.identifier, to.identifier]);
  }
  async getRelationMetadata(target) {
    if (this.relations.has(target.identifier)) return this.relations.get(target.identifier);
    if (this.definitions.has(target.identifier)) return { type: "materialized_view" };
    if (target.identifier === "orders_local") return this.metadata;
    return target.identifier === relation.identifier ? this.metadata : null;
  }
  async getColumnsInQuery() {
    return columns;
  }
  async getColumnsInRelation() {
    return columns;
  }
  create(materialized, modelConfig, extra = {}) {
    return this.createModel({ relation, sql, materialized, modelConfig, ...extra });
  }
}

const dictionary = {
  fields: [
    ["id", "UInt64"],
    ["status", "String"],
  ],
  primary_key: ["id"],
  layout: "HASHED()",
  lifetime: "MIN 60 MAX 120",
};

test("merges ClickHouse query settings with shared database defaults", async () => {
  const adapter = new ClickHouse({ database_engine: "Shared", custom_settings: { max_threads: 4, insert_distributed_sync: "true" } });
  adapter.metadata = { type: "table" };
  await adapter.create("incremental", { query_settings: { MAX_THREADS: 2 } }, { incrementalStrategy: "append" });
  const insert = adapter.statements.find((statement) => statement.startsWith("INSERT INTO"));
  assert.match(insert, /MAX_THREADS=2/);
  assert.doesNotMatch(insert, /max_threads=4/);
  assert.match(insert, /insert_distributed_sync=1/);
  assert.match(insert, /select_sequential_consistency=1/);

  const explicit = new ClickHouse({ database_engine: "Shared" });
  explicit.metadata = { type: "table" };
  await explicit.create("incremental", { query_settings: { SELECT_SEQUENTIAL_CONSISTENCY: 0 } }, { incrementalStrategy: "append" });
  const explicitInsert = explicit.statements.find((statement) => statement.startsWith("INSERT INTO"));
  assert.match(explicitInsert, /SELECT_SEQUENTIAL_CONSISTENCY=0/);
  assert.doesNotMatch(explicitInsert, /select_sequential_consistency=1/);
});

class ManagedClickHouse extends ClickHouse {
  viewRows = [["orders_mv", "", "CREATE MATERIALIZED VIEW sales.orders_mv TO sales.orders AS SELECT id, status FROM events"]];
  async execute(statement) {
    if (statement.startsWith("SELECT name, as_select, create_table_query")) {
      this.statements.push(statement);
      return { columns: ["name", "as_select", "create_table_query"], rows: this.viewRows, rowCount: this.viewRows.length };
    }
    if (statement.startsWith("SELECT _partition_id FROM")) {
      this.statements.push(statement);
      return { columns: ["_partition_id"], rows: [["202501"], ["202501"], [null], ["202502"]], rowCount: 4 };
    }
    return super.execute(statement);
  }
}

test("repopulates managed materialized views when refreshing their target", async () => {
  for (const engine of ["Atomic", "Ordinary"]) {
    const adapter = new ManagedClickHouse();
    adapter.engine = engine;
    await adapter.create(
      "table",
      { repopulate_from_mvs_on_full_refresh: true },
      {
        fullRefresh: true,
        clickhouseManagedMaterializedViews: [{ schema: "sales", name: "orders_mv" }],
      },
    );
    assert.ok(adapter.statements.some((statement) => /INSERT INTO .*mv_repopulate[\s\S]*SELECT id, status FROM events/.test(statement)));
    if (engine === "Atomic") assert.ok(adapter.statements.some((statement) => statement.startsWith("EXCHANGE TABLES")));
    else assert.equal(adapter.operations.filter(([operation]) => operation === "rename").length, 2);
    assert.ok(adapter.statements.some((statement) => /DROP TABLE IF EXISTS .*mv_repopulate/.test(statement)));
  }
});

test("validates managed view queries and schema change settings", async () => {
  const managed = [{ schema: "sales", name: "orders_mv" }];
  for (const [definition, select, expected] of [
    ["CREATE MATERIALIZED VIEW orders_mv TO sales.orders EMPTY", "", "INVALID_MATERIALIZATION_STATE"],
    ["CREATE MATERIALIZED VIEW orders_mv TO sales.orders AS SELECT missing FROM events", "", "INVALID_MATERIALIZATION_STATE"],
  ]) {
    const adapter = new ManagedClickHouse();
    adapter.viewRows = [["orders_mv", select, definition]];
    if (definition.includes("missing")) adapter.getColumnsInQuery = async (sql) => (sql.includes("missing") ? [{ name: "missing", type: "String" }] : columns);
    await assert.rejects(
      adapter.create(
        "table",
        { repopulate_from_mvs_on_full_refresh: true },
        {
          fullRefresh: true,
          clickhouseManagedMaterializedViews: managed,
        },
      ),
      code(expected),
    );
    assert.ok(adapter.statements.some((statement) => /DROP TABLE IF EXISTS .*mv_repopulate/.test(statement)));
  }
  const adapter = new ManagedClickHouse();
  await assert.rejects(
    adapter.create("table", { mv_on_schema_change: "invalid" }, { clickhouseManagedMaterializedViews: managed }),
    code("UNSUPPORTED_SCHEMA_CHANGE_MODE"),
  );
  await adapter.create("table", { mv_on_schema_change: "ignore" }, { clickhouseManagedMaterializedViews: managed });
});

test("replaces each distinct ClickHouse partition during insert overwrite", async () => {
  const adapter = new ManagedClickHouse();
  adapter.metadata = { type: "table" };
  await adapter.create("incremental", { partition_by: "toYYYYMM(created_at)" }, { incrementalStrategy: "insert_overwrite" });
  const alter = adapter.statements.find((statement) => statement.startsWith("ALTER TABLE") && statement.includes("REPLACE PARTITION"));
  assert.match(alter, /REPLACE PARTITION ID '202501'/);
  assert.match(alter, /REPLACE PARTITION ID '202502'/);
  assert.equal(alter.match(/REPLACE PARTITION/g).length, 2);
  assert.ok(adapter.statements.some((statement) => /DROP TABLE IF EXISTS .*new_data/.test(statement)));
});

test("renders ClickHouse dictionary sources and connection overrides", async () => {
  const http = new ClickHouse({ cluster: "east", database_engine: "Shared" });
  await http.create("dictionary", { ...dictionary, source_type: "http", url: "https://example.test/data", format: "CSV", range: "MIN start MAX end" });
  const ddl = http.statements.at(-1);
  assert.match(ddl, /CREATE OR REPLACE DICTIONARY .* ON CLUSTER 'east'/);
  assert.match(ddl, /PRIMARY KEY \(id\)/);
  assert.match(ddl, /SOURCE\(HTTP\(URL 'https:\/\/example.test\/data' FORMAT 'CSV'\)\)/);
  assert.match(ddl, /LAYOUT\(HASHED\(\)\)/);
  assert.match(ddl, /LIFETIME\(MIN 60 MAX 120\)/);
  assert.match(ddl, /RANGE\(MIN start MAX end\)/);
  assert.match(ddl, /select_sequential_consistency = 1/);

  const local = new ClickHouse({ host: "db", port: 9000, user: "reader", schema: "warehouse" });
  await local.create("dictionary", {
    ...dictionary,
    table: "source_orders",
    connection_overrides: { host: "other", password: "pa'ss" },
    update_field: "updated_at",
    update_lag: 5,
  });
  assert.match(
    local.statements.at(-1),
    /CLICKHOUSE\(host 'other' port 9000 user 'reader' password 'pa''ss' db 'warehouse' table 'source_orders' update_field 'updated_at' update_lag 5\)/,
  );
  const query = new ClickHouse();
  await query.create("dictionary", { ...dictionary, primary_key: "id" });
  assert.match(query.statements.at(-1), /query "SELECT id, status FROM source_orders"/);
});

test("rejects invalid ClickHouse dictionary configurations", async () => {
  for (const override of [
    { fields: [] },
    { fields: [["id"]] },
    { primary_key: 4 },
    { layout: "" },
    { source_type: "file" },
    { source_type: "http", url: "https://example.test" },
    { connection_overrides: [] },
    { connection_overrides: { unknown: "x" } },
    { connection_overrides: { port: 70000 } },
    { connection_overrides: { user: true } },
    { table: "" },
    { update_field: "" },
    { update_lag: -1 },
    { lifetime: {} },
    { range: [] },
  ]) {
    await assert.rejects(new ClickHouse().create("dictionary", { ...dictionary, ...override }), code("INVALID_MODEL_CONFIG"), JSON.stringify(override));
  }
  await assert.rejects(new ClickHouse().create("dictionary", dictionary, { contractEnforced: true }), code("UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION"));
});

test("renders ClickHouse view security and handles cluster inspection failures", async () => {
  const view = new ClickHouse({ cluster: "east", custom_settings: { max_threads: 2 } });
  view.failure = "SELECT engine FROM system.databases";
  await view.create("view", { sql_security: "definer", definer: "owner", query_settings: { max_threads: 4 } });
  assert.match(view.statements.at(-1), /ON CLUSTER 'east' DEFINER = owner SQL SECURITY DEFINER AS/);
  assert.match(view.statements.at(-1), /max_threads=4/);
  const replicated = new ClickHouse({ cluster: "east" });
  replicated.engine = "Replicated";
  await replicated.create("view", { sql_security: "invoker" });
  assert.match(replicated.statements.at(-1), /SQL SECURITY INVOKER/);
  assert.doesNotMatch(replicated.statements.at(-1), /ON CLUSTER/);
  for (const config of [{ sql_security: 1 }, { sql_security: "other" }, { sql_security: "definer" }]) {
    await assert.rejects(new ClickHouse().create("view", config), code("INVALID_MODEL_CONFIG"));
  }
});

test("resolves cluster DDL using relation and profile schemas", async () => {
  for (const [relationParts, profileSchema, targetSchema, expectedDatabase] of [
    [{ schema: "sales" }, "main", "other", "sales"],
    [{}, "main", "other", "other"],
    [{}, "main", undefined, "main"],
    [{ database: "analytics" }, undefined, undefined, undefined],
  ]) {
    const adapter = new ClickHouse({ cluster: "east", ...(targetSchema ? { schema: targetSchema } : {}) });
    adapter.profile.schema = profileSchema;
    const target = { identifier: "orders", ...relationParts };
    await adapter.create("view", {}, { relation: target });
    await adapter.create("view", {}, { relation: target });
    const inspections = adapter.statements.filter((statement) => statement.startsWith("SELECT engine FROM system.databases"));
    assert.equal(inspections.length, expectedDatabase ? 1 : 0);
    if (expectedDatabase) assert.match(inspections[0], new RegExp("name = '" + expectedDatabase + "'"));
    assert.ok(adapter.statements.filter((statement) => statement.startsWith("CREATE VIEW")).every((statement) => statement.includes("ON CLUSTER 'east'")));
  }

  for (const [target, config, materialized] of [
    [{ cluster: "east", database_engine: "Replicated" }, {}, "view"],
    [{ cluster: "east" }, { engine: "ReplicatedMergeTree()" }, "table"],
    [{ cluster: "east" }, { disable_on_cluster: true }, "view"],
  ]) {
    const adapter = new ClickHouse(target);
    await adapter.create(materialized, config);
    assert.ok(!adapter.statements.some((statement) => statement.includes("ON CLUSTER")), JSON.stringify({ target, config, statements: adapter.statements }));
    assert.ok(!adapter.statements.some((statement) => statement.startsWith("SELECT engine FROM system.databases")));
  }
});

test("renders ClickHouse table options and version dependent projections", async () => {
  for (const [version, expected] of [
    ["25.12.1.1", /ADD PROJECTION .*SELECT _part_offset ORDER BY id, status/],
    ["26.1.1.1", /ADD PROJECTION .*INDEX \(id, status\) TYPE basic/],
  ]) {
    const adapter = new ClickHouse();
    adapter.version = version;
    await adapter.create("table", {
      engine: "MergeTree()",
      order_by: ["id", "status"],
      primary_key: "id",
      partition_by: "toYYYYMM(created_at)",
      ttl: "created_at + INTERVAL 1 DAY",
      settings: { index_granularity: 8192 },
      indexes: [{ name: "idx", definition: "status TYPE set(10) GRANULARITY 1" }],
      projections: [
        { name: "p", index: ["id", "status"] },
        { name: "q", query: "SELECT id ORDER BY id" },
      ],
      query_settings: { max_threads: 2 },
    });
    const create = adapter.statements.find((s) => s.startsWith("CREATE TABLE"));
    assert.match(create, /ORDER BY \(id, status\) PRIMARY KEY id PARTITION BY \(toYYYYMM\(created_at\)\)/);
    assert.match(create, /TTL created_at \+ INTERVAL 1 DAY SETTINGS index_granularity=8192/);
    const alter = adapter.statements.find((s) => s.startsWith("ALTER TABLE"));
    assert.match(alter, /ADD INDEX/);
    assert.match(alter, expected);
    assert.match(alter, /ADD PROJECTION .*\(SELECT id ORDER BY id\)/);
    assert.equal(adapter.statements.filter((s) => s === "SELECT version()").length, 1);
    assert.match(adapter.statements.at(-1), /max_threads=2/);
  }
});

test("validates ClickHouse table and projection options and retries version lookup", async () => {
  for (const config of [
    { engine: "" },
    { order_by: [1] },
    { ttl: 2 },
    { settings: [] },
    { indexes: {} },
    { indexes: [{}] },
    { projections: {} },
    { projections: [{}] },
    {
      projections: [
        { name: "a", query: "SELECT 1" },
        { name: "A", query: "SELECT 2" },
      ],
    },
    { projections: [{ name: "p", query: 1 }] },
    { projections: [{ name: "p", index: [] }] },
    { projections: [{ name: "p", query: "SELECT 1", index: "id" }] },
    { projections: [{ name: "p" }] },
  ]) {
    await assert.rejects(new ClickHouse().create("table", config), code("INVALID_MODEL_CONFIG"), JSON.stringify(config));
  }
  const adapter = new ClickHouse();
  adapter.version = "";
  const config = { projections: [{ name: "p", index: "id" }] };
  await assert.rejects(adapter.create("table", config), code("CLICKHOUSE_VERSION_UNAVAILABLE"));
  adapter.version = "26.1.1.1";
  await adapter.create("table", config);
  assert.equal(adapter.statements.filter((s) => s === "SELECT version()").length, 2);
});

test("creates and refreshes distributed ClickHouse tables", async () => {
  const target = { cluster: "east", local_suffix: "_shard", local_db_prefix: "local_", custom_settings: { insert_distributed_sync: true } };
  const adapter = new ClickHouse(target);
  await adapter.create("distributed_table", { sharding_key: "cityHash64(id)" });
  assert.ok(adapter.statements.some((s) => /CREATE TABLE .*local_sales.*EMPTY AS/.test(s)));
  assert.ok(adapter.statements.some((s) => /ENGINE = Distributed\('east', 'local_sales', 'orders_shard', cityHash64\(id\)\)/.test(s)));
  assert.ok(adapter.statements.some((s) => /^RENAME TABLE .* TO .*orders_shard/.test(s)));
  assert.ok(adapter.statements.some((s) => /^DROP TABLE IF EXISTS/.test(s)));
  const failed = new ClickHouse(target);
  failed.failure = "INSERT INTO";
  await assert.rejects(failed.create("distributed_table", {}), /database failed/);
  assert.ok(failed.statements.filter((s) => s.startsWith("DROP TABLE IF EXISTS")).length >= 2);
});

test("restores distributed tables when publishing the proxy fails", async () => {
  for (const localType of ["table", "view"]) {
    const adapter = new ClickHouse({ cluster: "east", custom_settings: { insert_distributed_sync: 1 } });
    adapter.getRelationMetadata = async (target) => {
      if (target.identifier === "orders_local") return { type: localType };
      if (target.identifier === "orders") return { type: "table" };
      return null;
    };
    const execute = adapter.execute.bind(adapter);
    let distributedCreates = 0;
    adapter.execute = async (statement) => {
      const result = await execute(statement);
      if (statement.startsWith("CREATE OR REPLACE TABLE") && statement.includes("ENGINE = Distributed") && ++distributedCreates === 2) {
        throw new Error("proxy publication failed");
      }
      return result;
    };
    await assert.rejects(adapter.create("distributed_table", {}), /proxy publication failed/);
    const renames = adapter.statements.filter((statement) => statement.startsWith("RENAME TABLE"));
    assert.equal(renames.length, localType === "table" ? 4 : 2);
    assert.match(renames.at(-1), localType === "table" ? /distributed_backup.* TO .*orders_local/ : /orders_local.* TO .*distributed_new_data/);
    assert.equal(
      adapter.operations.some(([operation, name]) => operation === "drop" && name === "orders_local"),
      localType === "view",
    );
    assert.ok(adapter.statements.filter((statement) => statement.startsWith("DROP TABLE IF EXISTS")).length >= 2);
  }
});

test("validates distributed incremental keys and refresh settings before staging", async () => {
  for (const [config, extra, expected] of [
    [{}, { incrementalStrategy: "delete+insert" }, "INVALID_INCREMENTAL_CONFIG"],
    [{ partition_by: "id" }, { incrementalStrategy: "insert_overwrite", uniqueKey: "id" }, "INVALID_INCREMENTAL_CONFIG"],
    [{ on_schema_change: "invalid" }, {}, "UNSUPPORTED_SCHEMA_CHANGE_MODE"],
    [{}, { incrementalStrategy: "legacy", uniqueKey: "missing" }, "INVALID_INCREMENTAL_CONFIG"],
    [{ sharding_key: 42 }, { fullRefresh: true }, "INVALID_MODEL_CONFIG"],
  ]) {
    const adapter = new ClickHouse({ cluster: "east", custom_settings: { insert_distributed_sync: 1 } });
    adapter.metadata = { type: "table" };
    await assert.rejects(adapter.create("distributed_incremental", config, extra), code(expected));
  }
  const adapter = new ClickHouse({ cluster: "east" });
  await adapter.create("distributed_table", { sharding_key: "id" });
  assert.ok(adapter.statements.some((statement) => statement.includes("system.settings")));
});

test("runs distributed incremental strategies and cleans up staging", async () => {
  for (const strategy of ["append", "legacy", "delete+insert", "insert_overwrite"]) {
    const adapter = new ClickHouse({ cluster: "east", custom_settings: { insert_distributed_sync: 1 } });
    adapter.metadata = { type: "table" };
    adapter.clickhouseHasLightweightDeletes = true;
    const config = strategy === "insert_overwrite" ? { partition_by: "toYYYYMM(created_at)" } : {};
    const extra = { incrementalStrategy: strategy, ...(["legacy", "delete+insert"].includes(strategy) ? { uniqueKey: "id" } : {}) };
    await adapter.create("distributed_incremental", config, extra);
    if (strategy === "append")
      assert.ok(
        adapter.statements.some((s) => /^INSERT INTO [\s\S]*SELECT dbt_source/.test(s)),
        JSON.stringify(adapter.statements),
      );
    if (strategy === "legacy") assert.ok(adapter.statements.some((s) => /NOT IN \(SELECT/.test(s)));
    if (strategy === "delete+insert") assert.ok(adapter.statements.some((s) => /^DELETE FROM /.test(s)));
    if (strategy === "insert_overwrite") {
      assert.equal(adapter.statements.filter((s) => /REPLACE PARTITION ID/.test(s)).length, 2);
    }
    if (strategy !== "append") assert.ok(adapter.statements.some((s) => /^DROP TABLE IF EXISTS/.test(s)));
  }
});

test("swaps or restores tables for the ClickHouse legacy incremental strategy", async () => {
  for (const engine of ["Atomic", "Ordinary"]) {
    const adapter = new ClickHouse();
    adapter.metadata = { type: "table" };
    adapter.engine = engine;
    await adapter.create("incremental", {}, { incrementalStrategy: "legacy", uniqueKey: "id" });
    assert.ok(adapter.statements.some((statement) => /NOT IN \(SELECT/.test(statement)));
    if (engine === "Atomic") assert.ok(adapter.statements.some((statement) => /^EXCHANGE TABLES/.test(statement)));
    else assert.equal(adapter.operations.filter(([operation]) => operation === "rename").length, 2);
    assert.ok(adapter.statements.filter((statement) => /^DROP TABLE IF EXISTS/.test(statement)).length >= 2);
  }
  for (const restoreFails of [false, true]) {
    const adapter = new ClickHouse();
    adapter.metadata = { type: "table" };
    adapter.engine = "Ordinary";
    let renames = 0;
    adapter.renameRelation = async (from, to) => {
      adapter.operations.push(["rename", from.identifier, to.identifier]);
      renames += 1;
      if (renames === 2 || (restoreFails && renames === 3)) throw new Error("rename failed");
    };
    await assert.rejects(adapter.create("incremental", {}, { incrementalStrategy: "legacy", uniqueKey: "id" }), /rename failed/);
    assert.equal(renames, 3);
    const backupDropped = adapter.statements.some((statement) => /^DROP TABLE IF EXISTS.*backup/.test(statement));
    assert.equal(backupDropped, !restoreFails);
  }
});

test("validates distributed settings and strategies before writing", async () => {
  for (const [target, config, extra, expected] of [
    [{}, {}, {}, "INVALID_DISTRIBUTED_MATERIALIZATION"],
    [{ cluster: "east" }, { disable_on_cluster: true }, {}, "INVALID_DISTRIBUTED_MATERIALIZATION"],
    [{ cluster: "east" }, { query_settings: { insert_distributed_sync: 0 } }, {}, "INVALID_DISTRIBUTED_MATERIALIZATION"],
    [{ cluster: "east", local_suffix: "", local_db_prefix: "" }, {}, {}, "INVALID_PROFILE"],
    [{ cluster: "east", local_suffix: 1 }, {}, {}, "INVALID_PROFILE"],
    [{ cluster: "east" }, {}, { incrementalStrategy: "unknown" }, "UNSUPPORTED_INCREMENTAL_STRATEGY"],
    [{ cluster: "east" }, {}, { incrementalStrategy: "legacy" }, "INVALID_INCREMENTAL_CONFIG"],
    [{ cluster: "east" }, {}, { incrementalStrategy: "delete+insert", uniqueKey: "id" }, "UNSUPPORTED_INCREMENTAL_STRATEGY"],
    [{ cluster: "east" }, {}, { incrementalStrategy: "insert_overwrite" }, "INVALID_INCREMENTAL_CONFIG"],
    [{ cluster: "east" }, { incremental_predicates: ["id > 0"] }, { incrementalStrategy: "append" }, "INVALID_INCREMENTAL_CONFIG"],
  ]) {
    await assert.rejects(new ClickHouse(target).create("distributed_incremental", config, extra), code(expected), JSON.stringify([target, config, extra]));
  }
});

test("creates materialized views with multiple queries and refresh schedules", async () => {
  const adapter = new ClickHouse();
  await adapter.create(
    "materialized_view",
    {
      refreshable: { interval: "EVERY 1 HOUR", randomize: "5 MINUTE", depends_on: ["sales.upstream"], append: true },
      catchup: false,
    },
    { sql: "--first:begin\nSELECT id FROM a\n--first:end\n--second:begin\nSELECT id FROM b\n--second:end" },
  );
  assert.ok(adapter.statements.some((s) => /^CREATE TABLE .*EMPTY AS/.test(s)));
  const views = adapter.statements.filter((s) => s.startsWith("CREATE MATERIALIZED VIEW"));
  assert.equal(views.length, 2);
  assert.match(views[0], /REFRESH EVERY 1 HOUR RANDOMIZE FOR 5 MINUTE DEPENDS ON sales.upstream APPEND TO .* AS/);
  assert.match(views[1], /SELECT id FROM b/);
});

test("shares leading CTEs across materialized views and rejects conflicting clauses", async () => {
  for (const name of ["shared", "__dbt__cte__orders"]) {
    const adapter = new ClickHouse();
    const cte = `WITH ${name} AS (SELECT id FROM source_orders)`;
    const markers = `--first:begin\nSELECT id FROM ${name}\n--first:end\n--second:begin\nSELECT count(*) AS total FROM ${name}\n--second:end`;
    await adapter.create("materialized_view", {}, { sql: `${cte}\n${markers}` });
    const views = adapter.statements.filter((statement) => statement.startsWith("CREATE MATERIALIZED VIEW"));
    assert.equal(views.length, 2);
    for (const view of views) assert.ok(view.includes(cte), name);

    const conflicting = `${cte}\n--first:begin\nWITH local AS (SELECT 1) SELECT * FROM local\n--first:end`;
    await assert.rejects(new ClickHouse().create("materialized_view", {}, { sql: conflicting }), {
      code: name.startsWith("__dbt__cte__") ? "UNSUPPORTED_EPHEMERAL_MATERIALIZATION" : "INVALID_MODEL_SQL",
    });
  }
  await assert.rejects(new ClickHouse().create("materialized_view", {}, { sql: "--first:begin\n \n--first:end" }), { code: "EMPTY_MODEL" });
});

test("updates existing materialized views and checks refresh mode changes", async () => {
  const adapter = new ClickHouse();
  adapter.metadata = { type: "table" };
  adapter.definitions.set("orders_mv", "CREATE MATERIALIZED VIEW orders_mv REFRESH EVERY 1 HOUR TO sales.orders AS SELECT id FROM old");
  await adapter.create("materialized_view", { refreshable: { interval: "EVERY 2 HOUR" } });
  assert.ok(adapter.statements.some((s) => /ALTER TABLE .* MODIFY REFRESH EVERY 2 HOUR/.test(s)));
  assert.ok(adapter.statements.some((s) => /MODIFY QUERY[\s\S]*SELECT id, status/.test(s)));
  await assert.rejects(adapter.create("materialized_view", {}), code("INVALID_MATERIALIZATION_STATE"));
  await assert.rejects(adapter.create("materialized_view", { refreshable: { interval: "EVERY 1 HOUR", append: true } }), code("INVALID_MATERIALIZATION_STATE"));
  const missing = new ClickHouse();
  missing.metadata = { type: "table" };
  await missing.create("materialized_view", {});
  assert.ok(missing.statements.some((s) => s.startsWith("CREATE MATERIALIZED VIEW")));
});

test("writes external materialized views to an existing target", async () => {
  const adapter = new ClickHouse();
  adapter.relations.set("destination", { type: "table" });
  const external = { sql: "-- materialization_target_table: sales.destination\nSELECT id, status FROM source_orders" };
  await adapter.create("materialized_view", {}, external);
  assert.ok(adapter.statements[0].startsWith("CREATE MATERIALIZED VIEW"));
  assert.ok(adapter.statements[1].startsWith("INSERT INTO"));
  const refresh = new ClickHouse();
  refresh.relations.set("destination", { type: "table" });
  await refresh.create("materialized_view", { refreshable: { interval: "EVERY 1 HOUR" } }, external);
  assert.ok(refresh.statements[0].startsWith("INSERT INTO"));
  assert.ok(refresh.statements[1].startsWith("CREATE MATERIALIZED VIEW"));
  await assert.rejects(new ClickHouse().create("materialized_view", {}, external), code("INVALID_MATERIALIZATION_STATE"));
});

test("checks existing external materialized view types and targets before replacing them", async () => {
  const external = { sql: "-- materialization_target_table: sales.destination\nSELECT id, status FROM source_orders" };
  for (const [metadata, definition, message] of [
    [{ type: "table" }, undefined, /already exists as table/],
    [{ type: "materialized_view" }, undefined, /Could not read/],
    [{ type: "materialized_view" }, "CREATE MATERIALIZED VIEW orders TO sales.other AS SELECT id FROM old", /different target/],
  ]) {
    const adapter = new ClickHouse();
    adapter.relations.set("destination", { type: "table" });
    adapter.metadata = metadata;
    if (definition) adapter.definitions.set("orders", definition);
    await assert.rejects(adapter.create("materialized_view", {}, external), { code: "INVALID_MATERIALIZATION_STATE", message });
    assert.ok(!adapter.statements.some((statement) => /^(DROP|CREATE|INSERT)/.test(statement)));
  }
  const replace = new ClickHouse();
  replace.relations.set("destination", { type: "table" });
  replace.metadata = { type: "materialized_view" };
  await replace.create("materialized_view", {}, { ...external, fullRefresh: true });
  assert.ok(replace.statements.some((statement) => statement.startsWith("DROP VIEW")));
  assert.ok(replace.statements.some((statement) => statement.startsWith("CREATE MATERIALIZED VIEW")));
});

test("restores an external view when its catchup cannot be written", async () => {
  const external = { sql: "-- materialization_target_table: sales.destination\nSELECT id, status FROM source_orders", fullRefresh: true };
  const definition = "CREATE MATERIALIZED VIEW orders_mv TO sales.destination AS SELECT id FROM old";
  for (const cleanupFails of [false, true]) {
    const adapter = new ClickHouse();
    adapter.relations.set("destination", { type: "table" });
    adapter.metadata = { type: "materialized_view" };
    adapter.definitions.set("orders", definition);
    const execute = adapter.execute.bind(adapter);
    let drops = 0;
    adapter.execute = async (statement) => {
      const result = await execute(statement);
      if (statement.startsWith("INSERT INTO")) throw new Error("catchup failed");
      if (statement.startsWith("DROP VIEW")) {
        drops++;
        if (cleanupFails && drops > 1) throw new Error("cleanup failed");
      }
      return result;
    };
    await assert.rejects(adapter.create("materialized_view", {}, external), /catchup failed/);
    assert.ok(adapter.statements.includes(definition));
    assert.ok(drops >= 2);
  }
});

test("checks external view catchup columns against the target and contract", async () => {
  const external = { sql: "-- materialization_target_table: sales.destination\nSELECT id, status FROM source_orders" };
  for (const contractMismatch of [false, true]) {
    const adapter = new ClickHouse();
    adapter.relations.set("destination", { type: "table" });
    adapter.getColumnsInRelation = async () => columns.slice(0, 1);
    const contract = { aliasTypes: true, columns: [{ name: "id", dataType: "UInt64" }] };
    await assert.rejects(
      adapter.create("materialized_view", {}, { ...external, ...(contractMismatch ? { contractEnforced: true, contract } : {}) }),
      code(contractMismatch ? "MODEL_CONTRACT_MISMATCH" : "INVALID_MATERIALIZATION_STATE"),
    );
    assert.ok(!adapter.statements.some((statement) => statement.startsWith("INSERT INTO")));
  }
});

test("rechecks the contract before writing external view catchup rows", async () => {
  const contract = { aliasTypes: true, columns: columns.map(({ name, type }) => ({ name, dataType: type })) };
  for (const refreshable of [undefined, { interval: "EVERY 1 HOUR" }]) {
    const adapter = new ClickHouse();
    adapter.relations.set("destination", { type: "table" });
    let inspections = 0;
    adapter.getColumnsInQuery = async () => (++inspections === 1 ? columns : [...columns].reverse());
    await assert.rejects(
      adapter.create(
        "materialized_view",
        { refreshable },
        {
          sql: "-- materialization_target_table: sales.destination\nSELECT id, status FROM source_orders",
          contractEnforced: true,
          contract,
        },
      ),
      code("MODEL_CONTRACT_MISMATCH"),
    );
    assert.equal(inspections, 2);
    assert.ok(!adapter.statements.some((statement) => statement.startsWith("INSERT INTO")));
  }
});

test("parses quoted ClickHouse materialized view targets and rejects malformed names", async () => {
  const adapter = new ClickHouse();
  adapter.relations.set('dest"ination', { type: "table" });
  await adapter.create("materialized_view", {}, { sql: '-- materialization_target_table: `sales``west` . "dest""ination";\nSELECT id FROM events' });
  assert.ok(adapter.statements.some((sql) => sql.includes('"dest""ination"') || sql.includes('`dest"ination`')));
  for (const target of ["`unterminated", '"sales"oops.table', "sales..table", "sales.", "a.b.c.d"]) {
    await assert.rejects(
      new ClickHouse().create("materialized_view", {}, { sql: `-- materialization_target_table: ${target}\nSELECT 1` }),
      code("INVALID_MODEL_CONFIG"),
      target,
    );
  }
});

test("rejects invalid materialized view markers and refresh configuration", async () => {
  for (const config of [
    { catchup: "yes" },
    { refreshable: true },
    { refreshable: {} },
    { refreshable: { interval: "EVERY 1 HOUR", randomize: 3 } },
    { refreshable: { interval: "EVERY 1 HOUR", depends_on: [3] } },
    { refreshable: { interval: "EVERY 1 HOUR", depends_on: [""] } },
    { refreshable: { interval: "EVERY 1 HOUR", append: "yes" } },
    { refreshable: { interval: "EVERY 1 HOUR", depends_on: "sales.missing", depends_on_validation: true } },
  ]) {
    await assert.rejects(new ClickHouse().create("materialized_view", config), code("INVALID_MODEL_CONFIG"));
  }
  for (const query of ["--a:begin\nSELECT 1", "--a:begin\nSELECT 1\n--b:end", "--a:begin\nSELECT 1\n--a:end\n--a:begin\nSELECT 2\n--a:end"]) {
    await assert.rejects(new ClickHouse().create("materialized_view", {}, { sql: query }), code("INVALID_MODEL_SQL"));
  }
  await assert.rejects(
    new ClickHouse().create("materialized_view", {}, { sql: "-- materialization_target_table: orders\nSELECT 1" }),
    code("INVALID_MODEL_CONFIG"),
  );
});

test("restores the previous target when materialized view refresh fails", async () => {
  const adapter = new ClickHouse();
  adapter.metadata = { type: "table" };
  const old = "CREATE MATERIALIZED VIEW orders_mv TO sales.orders AS SELECT id FROM old";
  adapter.definitions.set("orders_mv", old);
  adapter.failure = "CREATE MATERIALIZED VIEW IF NOT EXISTS";
  await assert.rejects(adapter.create("materialized_view", {}, { fullRefresh: true }), /database failed/);
  assert.ok(adapter.operations.some(([op, from, to]) => op === "rename" && from.includes("mv_backup") && to === "orders"));
  assert.ok(adapter.statements.includes(old));
});

test("keeps live materialized views when staging fails", async () => {
  const adapter = new ClickHouse();
  adapter.metadata = { type: "table" };
  const old = "CREATE MATERIALIZED VIEW orders_mv TO sales.orders AS SELECT id FROM old";
  adapter.definitions.set("orders_mv", old);
  adapter.failure = "CREATE TABLE";
  await assert.rejects(adapter.create("materialized_view", {}, { fullRefresh: true }), /database failed/);
  assert.ok(!adapter.statements.some((statement) => /^(DROP VIEW|DROP TABLE).*orders_mv/.test(statement)));
  assert.ok(!adapter.statements.includes(old));
});

test("restores only views already dropped when a later drop fails", async () => {
  const adapter = new ClickHouse();
  adapter.metadata = { type: "table" };
  const first = "CREATE MATERIALIZED VIEW orders_first TO sales.orders AS SELECT id FROM old_first";
  const second = "CREATE MATERIALIZED VIEW orders_second TO sales.orders AS SELECT id FROM old_second";
  adapter.definitions.set("orders_first", first);
  adapter.definitions.set("orders_second", second);
  const execute = adapter.execute.bind(adapter);
  adapter.execute = async (statement) => {
    const result = await execute(statement);
    if (/^(DROP VIEW|DROP TABLE).*orders_second/.test(statement)) throw new Error("drop failed");
    return result;
  };
  await assert.rejects(
    adapter.create(
      "materialized_view",
      {},
      { fullRefresh: true, sql: "--first:begin\nSELECT id FROM a\n--first:end\n--second:begin\nSELECT id FROM b\n--second:end" },
    ),
    /drop failed/,
  );
  assert.ok(adapter.statements.includes(first));
  assert.ok(!adapter.statements.includes(second));
  assert.ok(!adapter.operations.some(([operation]) => operation === "rename"));
});

test("preserves materialized view failures when recovery also fails", async () => {
  for (const existing of [false, true]) {
    const adapter = new ClickHouse();
    if (existing) {
      adapter.metadata = { type: "table" };
      adapter.definitions.set("orders_mv", "CREATE MATERIALIZED VIEW orders_mv TO sales.orders AS SELECT id FROM old");
    }
    const execute = adapter.execute.bind(adapter);
    let failed = false;
    let cleanupAttempts = 0;
    adapter.execute = async (statement) => {
      if (failed) {
        cleanupAttempts++;
        throw new Error("cleanup failed");
      }
      const result = await execute(statement);
      if (statement.startsWith("CREATE MATERIALIZED VIEW")) {
        failed = true;
        throw new Error("view creation failed");
      }
      return result;
    };
    await assert.rejects(adapter.create("materialized_view", {}, { fullRefresh: true }), /view creation failed/);
    assert.ok(cleanupAttempts > 0);
    assert.ok(adapter.operations.some(([operation]) => operation === "drop"));
    if (existing) assert.ok(adapter.operations.some(([operation, from]) => operation === "rename" && from.includes("mv_backup")));
  }
});

test("checks materialized view contracts before creating the target", async () => {
  const contract = { aliasTypes: true, columns: columns.map(({ name, type }) => ({ name, dataType: type })) };
  const adapter = new ClickHouse();
  await adapter.create("materialized_view", {}, { contractEnforced: true, contract });
  assert.ok(adapter.statements.some((statement) => /^CREATE TABLE .*\(`id` UInt64,\s*`status` String\)/.test(statement)));

  for (const expected of [contract.columns.slice(0, 1), [...contract.columns].reverse()]) {
    const mismatch = new ClickHouse();
    await assert.rejects(
      mismatch.create("materialized_view", {}, { contractEnforced: true, contract: { ...contract, columns: expected } }),
      code("MODEL_CONTRACT_MISMATCH"),
    );
    assert.deepEqual(mismatch.statements, []);
  }
});

test("validates refreshable materialized view dependencies against their definitions", async () => {
  const config = { refreshable: { interval: "EVERY 1 HOUR", depends_on: ["sales.upstream"], depends_on_validation: true } };
  const adapter = new ClickHouse();
  adapter.definitions.set("upstream", "CREATE MATERIALIZED VIEW sales.upstream REFRESH EVERY 2 HOUR TO sales.target AS SELECT id FROM events");
  await adapter.create("materialized_view", config);
  assert.ok(adapter.statements.some((statement) => /REFRESH EVERY 1 HOUR DEPENDS ON sales.upstream/.test(statement)));

  const regular = new ClickHouse();
  regular.definitions.set("upstream", "CREATE MATERIALIZED VIEW sales.upstream TO sales.target AS SELECT id FROM events");
  await assert.rejects(regular.create("materialized_view", config), code("INVALID_MODEL_CONFIG"));
  await assert.rejects(
    new ClickHouse().create("materialized_view", { refreshable: { ...config.refreshable, depends_on: "upstream" } }),
    code("INVALID_MODEL_CONFIG"),
  );
});

test("filters managed views by target and recovers their SELECT from definitions", async () => {
  const adapter = new ManagedClickHouse();
  adapter.viewRows = [
    ["orders_mv", "", "CREATE MATERIALIZED VIEW sales.orders_mv TO sales.orders AS SELECT id, status FROM events"],
    ["other_mv", "SELECT id FROM other", "CREATE MATERIALIZED VIEW sales.other_mv TO sales.other AS SELECT id FROM other"],
    ["unmanaged_mv", "SELECT id FROM ignored", "CREATE MATERIALIZED VIEW sales.unmanaged_mv TO sales.orders AS SELECT id FROM ignored"],
    ["broken_mv", "", ""],
  ];
  await adapter.create(
    "table",
    { repopulateFromMvsOnFullRefresh: true },
    {
      fullRefresh: true,
      clickhouseManagedMaterializedViews: [
        { schema: "sales", name: "orders_mv" },
        { schema: "sales", name: "other_mv" },
        { schema: "sales", name: "broken_mv" },
        { schema: "elsewhere", name: "unmanaged_mv" },
      ],
    },
  );
  const inserts = adapter.statements.filter((statement) => /^INSERT INTO .*mv_repopulate/.test(statement) && statement.includes("FROM events"));
  assert.equal(inserts.length, 1);
  assert.match(inserts[0], /SELECT id, status FROM events/);
});

test("cleans staged tables when managed view validation or promotion fails", async () => {
  const managed = [{ schema: "sales", name: "orders_mv" }];
  for (const failure of ["empty", "promotion"]) {
    const adapter = new ManagedClickHouse();
    adapter.engine = "Ordinary";
    if (failure === "empty") adapter.getColumnsInQuery = async (query) => (query.includes("FROM events") ? [] : columns);
    else {
      let renames = 0;
      adapter.renameRelation = async (from, to) => {
        adapter.operations.push(["rename", from.identifier, to.identifier]);
        if (++renames === 2) throw new Error("promotion failed");
      };
    }
    await assert.rejects(
      adapter.create(
        "table",
        { repopulate_from_mvs_on_full_refresh: true },
        {
          fullRefresh: true,
          clickhouseManagedMaterializedViews: managed,
        },
      ),
      failure === "empty" ? code("EMPTY_MODEL") : /promotion failed/,
    );
    assert.ok(adapter.statements.some((statement) => /DROP TABLE IF EXISTS .*mv_repopulate/.test(statement)));
    if (failure === "promotion") {
      assert.ok(adapter.operations.some(([op, from, to]) => op === "rename" && from.includes("mv_backup") && to === "orders"));
    }
  }
});

test("keeps the managed view backup when restoring the target fails", async () => {
  const adapter = new ManagedClickHouse();
  adapter.engine = "Ordinary";
  const promotionError = new Error("promotion failed");
  let renames = 0;
  adapter.renameRelation = async (from, to) => {
    adapter.operations.push(["rename", from.identifier, to.identifier]);
    if (++renames === 2) throw promotionError;
    if (renames === 3) throw new Error("restoration failed");
  };
  await assert.rejects(
    adapter.create(
      "table",
      { repopulate_from_mvs_on_full_refresh: true },
      { fullRefresh: true, clickhouseManagedMaterializedViews: [{ schema: "sales", name: "orders_mv" }] },
    ),
    (error) => error === promotionError,
  );
  assert.equal(renames, 3);
  assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*mv_repopulate/.test(statement)));
  assert.ok(!adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*mv_backup/.test(statement)));
});

test("validates managed view refresh options and reconciles schema changes", async () => {
  const managed = [{ schema: "sales", name: "orders_mv" }];
  for (const [config, extra, expected] of [
    [{ repopulate_from_mvs_on_full_refresh: "yes" }, { fullRefresh: true }, "INVALID_MODEL_CONFIG"],
    [{ mv_on_schema_change: true }, {}, "INVALID_MODEL_CONFIG"],
    [{ mv_on_schema_change: "unknown" }, {}, "UNSUPPORTED_SCHEMA_CHANGE_MODE"],
  ]) {
    await assert.rejects(
      new ManagedClickHouse().create("table", config, {
        clickhouseManagedMaterializedViews: managed,
        ...extra,
      }),
      code(expected),
    );
  }
  const adapter = new ManagedClickHouse();
  adapter.metadata = { type: "table" };
  adapter.getColumnsInQuery = async () => [...columns, { name: "total", type: "UInt64" }];
  await adapter.create("table", { mv_on_schema_change: "append_new_columns" }, { clickhouseManagedMaterializedViews: managed });
  assert.ok(adapter.statements.some((statement) => /ADD COLUMN .*total/.test(statement)));
});

test("preserves distributed incremental failures when staging cleanup also fails", async () => {
  for (const [strategy, marker] of [
    ["delete+insert", "DELETE FROM"],
    ["insert_overwrite", "ALTER TABLE"],
    ["legacy", "NOT IN (SELECT"],
  ]) {
    const adapter = new ClickHouse({ cluster: "east", custom_settings: { insert_distributed_sync: 1 } });
    adapter.metadata = { type: "table" };
    adapter.clickhouseHasLightweightDeletes = true;
    const execute = adapter.execute.bind(adapter);
    let cleanupAttempts = 0;
    adapter.execute = async (statement) => {
      const result = await execute(statement);
      if (statement.startsWith("DROP TABLE IF EXISTS")) {
        cleanupAttempts++;
        throw new Error("cleanup failed");
      }
      if (statement.includes(marker)) throw new Error("incremental failed");
      return result;
    };
    const config = strategy === "insert_overwrite" ? { partition_by: "toYYYYMM(created_at)" } : {};
    const extra = { incrementalStrategy: strategy, ...(strategy === "insert_overwrite" ? {} : { uniqueKey: "id" }) };
    await assert.rejects(adapter.create("distributed_incremental", config, extra), /incremental failed/, strategy);
    assert.ok(cleanupAttempts >= 2, strategy);
  }
});

test("cleans distributed staging after a failed local rename and restoration", async () => {
  for (const failRestoration of [false, true]) {
    const adapter = new ClickHouse({ cluster: "east", custom_settings: { insert_distributed_sync: 1 } });
    adapter.getRelationMetadata = async (target) => (target.identifier === "orders_local" ? { type: "table" } : null);
    const execute = adapter.execute.bind(adapter);
    let renames = 0;
    adapter.execute = async (statement) => {
      const result = await execute(statement);
      if (statement.startsWith("RENAME TABLE")) {
        renames++;
        if (renames === 2 || (failRestoration && renames === 3)) throw new Error("rename failed");
      }
      return result;
    };
    await assert.rejects(adapter.create("distributed_table", {}), /rename failed/);
    assert.equal(renames, 3);
    assert.ok(adapter.statements.filter((statement) => statement.startsWith("DROP TABLE IF EXISTS")).length >= 2);
  }
});

test("preserves distributed creation errors when both staging drops fail", async () => {
  for (const failedStatement of ["CREATE TABLE", "CREATE OR REPLACE TABLE", "INSERT INTO"]) {
    const adapter = new ClickHouse({ cluster: "east", custom_settings: { insert_distributed_sync: 1 } });
    const execute = adapter.execute.bind(adapter);
    const creationError = new Error("staging failed");
    const drops = [];
    adapter.execute = async (statement) => {
      const result = await execute(statement);
      if (statement.startsWith("DROP TABLE IF EXISTS")) {
        drops.push(statement);
        throw new Error("cleanup failed");
      }
      if (statement.startsWith(failedStatement)) throw creationError;
      return result;
    };
    await assert.rejects(adapter.create("distributed_table", {}), (error) => error === creationError);
    assert.equal(drops.length, 2, failedStatement);
    assert.ok(drops.some((statement) => statement.includes("orders_local")));
  }
});

test("finishes distributed publication and legacy writes when cleanup fails", async () => {
  for (const strategy of [undefined, "legacy", "delete+insert"]) {
    const adapter = new ClickHouse({ cluster: "east", custom_settings: { insert_distributed_sync: 1 } });
    adapter.metadata = { type: "table" };
    adapter.clickhouseHasLightweightDeletes = true;
    const execute = adapter.execute.bind(adapter);
    const drops = [];
    adapter.execute = async (statement) => {
      const result = await execute(statement);
      if (statement.startsWith("DROP TABLE IF EXISTS")) {
        drops.push(statement);
        throw new Error("cleanup failed");
      }
      return result;
    };
    if (strategy) {
      await adapter.create("distributed_incremental", strategy === "delete+insert" ? { incremental_predicates: ["status = 'open'", "id > 0"] } : {}, {
        incrementalStrategy: strategy,
        uniqueKey: "id",
      });
    } else {
      await adapter.create("distributed_table", {});
    }
    assert.ok(drops.length >= 2);
    assert.ok(adapter.statements.some((statement) => statement.startsWith("RENAME TABLE")) || strategy === "delete+insert");
    if (strategy === "delete+insert") {
      assert.ok(adapter.statements.some((statement) => /AND \(status = 'open'\) AND \(id > 0\)/.test(statement)));
    }
  }
});

test("cleans regular incremental staging after write and cleanup failures", async () => {
  for (const failure of ["DELETE FROM", "INSERT INTO"]) {
    const adapter = new ClickHouse();
    adapter.metadata = { type: "table" };
    adapter.clickhouseHasLightweightDeletes = true;
    const execute = adapter.execute.bind(adapter);
    adapter.execute = async (statement) => {
      const result = await execute(statement);
      if (statement.startsWith("DROP TABLE IF EXISTS")) throw new Error("cleanup failed");
      if (statement.startsWith(failure) && (failure === "DELETE FROM" || statement.startsWith("INSERT INTO `sales`.`orders` ")))
        throw new Error("write failed");
      return result;
    };
    await assert.rejects(
      adapter.create("incremental", { incremental_predicates: ["status = 'open'"] }, { incrementalStrategy: "delete+insert", uniqueKey: "id" }),
      /write failed/,
    );
    assert.ok(
      adapter.statements.some((statement) => /^DELETE FROM .*AND \(status = 'open'\)/.test(statement)),
      JSON.stringify(adapter.statements),
    );
    assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*__dbt_new_data/.test(statement)));
  }
});

test("skips ClickHouse partition replacement when the staging query is empty", async () => {
  const adapter = new ClickHouse();
  adapter.metadata = { type: "table" };
  const execute = adapter.execute.bind(adapter);
  adapter.execute = async (statement) => {
    if (statement.startsWith("SELECT _partition_id")) {
      adapter.statements.push(statement);
      return { columns: ["_partition_id"], rows: [], rowCount: 0 };
    }
    return execute(statement);
  };
  await adapter.create("incremental", { partition_by: "toYYYYMM(created_at)" }, { incrementalStrategy: "insert_overwrite" });
  assert.ok(adapter.statements.some((statement) => statement.startsWith("SELECT _partition_id")));
  assert.ok(!adapter.statements.some((statement) => statement.includes("REPLACE PARTITION ID")));
  assert.ok(adapter.statements.some((statement) => statement.startsWith("DROP TABLE IF EXISTS")));
});
