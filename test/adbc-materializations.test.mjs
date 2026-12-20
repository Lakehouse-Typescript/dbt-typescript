import assert from "node:assert/strict";
import test from "node:test";
import { GlueClient, GetTableCommand, UpdateTableCommand } from "@aws-sdk/client-glue";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

const relation = { database: "analytics", schema: "sales", identifier: "orders" };
const sql = "SELECT id, status, created_at FROM source_orders;";
const empty = { columns: [], columnTypes: [], rows: [], rowCount: 0 };
const result = (columns, rows) => ({ columns, columnTypes: columns.map(() => "VARCHAR"), rows, rowCount: rows.length });
const errorCode = (code) => (error) => error?.code === code;

const snapshot = (config) => ({ relation, sql, config });
const snapshotMetadata = ["dbt_scd_id", "dbt_updated_at", "dbt_valid_from", "dbt_valid_to"].map((name) => ({ name, type: "TIMESTAMP" }));

test("generates incremental merge, append, and delete insert statements", async () => {
  for (const [strategy, first, last] of [
    ["merge", /^MERGE INTO /, /WHEN NOT MATCHED/],
    ["append", /^INSERT INTO /, /SELECT /],
    ["delete+insert", /^DELETE FROM /, /^INSERT INTO /],
  ]) {
    const adapter = new RecordingAdapter("snowflake");
    adapter.metadata = { type: "table" };
    await adapter.createModel({
      ...model("incremental", { incremental_predicates: ["DBT_INTERNAL_DEST.id > 0"] }),
      incrementalStrategy: strategy,
      uniqueKey: "id",
      nullSafeKeyEquality: true,
    });
    assert.match(adapter.statements[0], first);
    assert.match(adapter.statements.at(-1), last);
    if (strategy === "merge") assert.match(adapter.statements[0], /DBT_INTERNAL_DEST\.id > 0/);
  }
});

test("reconciles incremental schemas and rejects incompatible changes", async () => {
  const adapter = new RecordingAdapter("snowflake");
  adapter.metadata = { type: "table" };
  adapter.targetColumns = [adapter.sourceColumns[0], adapter.sourceColumns[1], { name: "old", type: "VARCHAR" }];
  await adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "append", onSchemaChange: "sync_all_columns" });
  assert.ok(adapter.statements.some((statement) => /ADD COLUMN .*created_at/.test(statement)));
  assert.ok(adapter.statements.some((statement) => /DROP COLUMN .*old/.test(statement)));
  const fail = new RecordingAdapter("snowflake");
  fail.metadata = { type: "table" };
  fail.targetColumns = [fail.sourceColumns[0]];
  await assert.rejects(
    fail.createModel({ ...model("incremental", {}), incrementalStrategy: "append", onSchemaChange: "fail" }),
    errorCode("INCREMENTAL_SCHEMA_CHANGED"),
  );
});

test("adds columns together on Spark and Databricks while preserving existing columns", async () => {
  for (const type of ["spark", "databricks"]) {
    const adapter = new RecordingAdapter(type);
    adapter.metadata = { type: "table" };
    adapter.targetColumns = [adapter.sourceColumns[0], { name: "old", type: "STRING" }];
    await adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "append", onSchemaChange: "append_new_columns" });
    const ddl = adapter.statements.filter((statement) => statement.startsWith("ALTER TABLE"));
    assert.equal(ddl.length, 1, type);
    assert.match(ddl[0], /ADD COLUMNS \(`status` VARCHAR, `created_at` TIMESTAMP\)/, type);
    const insert = adapter.statements.find((statement) => statement.startsWith("INSERT INTO"));
    assert.ok(insert, type);
  }
});

test("applies ClickHouse contract types and column options during schema synchronization", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.metadata = { type: "table" };
  adapter.targetColumns = [
    { name: "id", type: "INTEGER" },
    { name: "old", type: "VARCHAR" },
  ];
  const contract = {
    aliasTypes: true,
    columns: [
      { name: "id", dataType: "UInt64", codec: "Delta, ZSTD" },
      { name: "status", dataType: "String", codec: "ZSTD" },
      { name: "created_at", dataType: "DateTime", ttl: "created_at + INTERVAL 1 DAY" },
    ],
  };
  await adapter.createModel({
    ...model("incremental", {}),
    incrementalStrategy: "append",
    onSchemaChange: "sync_all_columns",
    contractEnforced: true,
    contract,
  });
  assert.ok(adapter.statements.some((statement) => /ADD COLUMN `status` String CODEC\(ZSTD\)/.test(statement)));
  assert.ok(adapter.statements.some((statement) => /ADD COLUMN `created_at` DateTime TTL created_at \+ INTERVAL 1 DAY/.test(statement)));
  assert.ok(adapter.statements.some((statement) => /MODIFY COLUMN `id` UInt64 CODEC\(Delta, ZSTD\)/.test(statement)));
  assert.ok(adapter.statements.some((statement) => /DROP COLUMN `old`/.test(statement)));
});

test("rejects blank ClickHouse column options when reconciling incremental schemas", async () => {
  for (const option of ["codec", "ttl"]) {
    for (const existingStatus of [false, true]) {
      const adapter = new RecordingAdapter("clickhouse");
      adapter.metadata = { type: "table" };
      adapter.sourceColumns = [
        { name: "id", type: "UInt64" },
        { name: "status", type: "String" },
      ];
      adapter.targetColumns = existingStatus ? [adapter.sourceColumns[0], { name: "status", type: "Nullable(String)" }] : [adapter.sourceColumns[0]];
      await assert.rejects(
        adapter.createModel({
          ...model("incremental", {}),
          incrementalStrategy: "append",
          onSchemaChange: "sync_all_columns",
          contractEnforced: true,
          contract: {
            columns: [
              { name: "id", dataType: "UInt64" },
              { name: "status", dataType: "String", [option]: " " },
            ],
          },
        }),
        (error) => error.code === "INVALID_MODEL_CONTRACT" && error.message.includes(`column ${option} must be a non-empty expression`),
      );
      assert.deepEqual(adapter.statements, []);
    }
  }
});

test("writes BigQuery partition overwrites with dynamic and explicit partitions", async () => {
  for (const partitions of [undefined, ["DATE '2025-01-01'", "DATE '2025-01-02'"]]) {
    const adapter = new RecordingAdapter("bigquery");
    adapter.metadata = { type: "table" };
    await adapter.createModel({
      ...model("incremental", { partition_by: { field: "created_at", data_type: "timestamp" }, partitions }),
      incrementalStrategy: "insert_overwrite",
    });
    const script = adapter.statements.find((statement) => statement.startsWith("CREATE TEMP TABLE"));
    assert.match(script, /WHEN NOT MATCHED BY SOURCE AND TIMESTAMP_TRUNC/);
    assert.match(script, /DROP TABLE IF EXISTS/);
    if (partitions) assert.match(script, /IN \(DATE '2025-01-01', DATE '2025-01-02'\)/);
    else assert.match(script, /IN \(SELECT DISTINCT TIMESTAMP_TRUNC/);
  }
  const invalid = new RecordingAdapter("bigquery");
  invalid.metadata = { type: "table" };
  await assert.rejects(
    invalid.createModel({ ...model("incremental", { partition_by: "created_at", partitions: [null] }), incrementalStrategy: "insert_overwrite" }),
    errorCode("INVALID_INCREMENTAL_CONFIG"),
  );
});

test("stores BigQuery ingestion partitions separately from model columns", async () => {
  const config = { partition_by: { field: "created_at", data_type: "timestamp", time_ingestion_partitioning: true } };
  const initial = new RecordingAdapter("bigquery");
  await initial.createModel(model("table", config));
  assert.match(initial.statements[0], /^CREATE TABLE .*PARTITION BY TIMESTAMP_TRUNC\(`_PARTITIONTIME`, DAY\)/);
  assert.match(initial.statements[1], /INSERT INTO .*_PARTITIONTIME[\s\S]*SELECT .*created_at.*AS _PARTITIONTIME/);

  const incremental = new RecordingAdapter("bigquery");
  incremental.metadata = { type: "table" };
  incremental.targetColumns = incremental.sourceColumns.filter((column) => column.name !== "created_at");
  await incremental.createModel({ ...model("incremental", config), incrementalStrategy: "insert_overwrite" });
  const script = incremental.statements.find((statement) => statement.startsWith("CREATE TEMP TABLE"));
  assert.match(script, /AS _PARTITIONTIME/);
  assert.match(script, /INSERT \(`_PARTITIONTIME`, `id`, `status`\)/);
  assert.match(script, /dbt_source\._PARTITIONTIME/);

  const invalid = new RecordingAdapter("bigquery");
  invalid.sourceColumns = [{ name: "id", type: "INT64" }];
  await assert.rejects(invalid.createModel(model("table", config)), errorCode("INVALID_INCREMENTAL_CONFIG"));
});

test("creates or refreshes incremental tables before applying an incremental strategy", async () => {
  for (const [existing, fullRefresh] of [
    [null, false],
    [{ type: "view" }, false],
    [{ type: "table" }, true],
  ]) {
    const adapter = new RecordingAdapter("snowflake");
    adapter.metadata = existing;
    await adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "merge", uniqueKey: "id", fullRefresh });
    assert.ok(adapter.statements.some((statement) => /^CREATE (?:OR REPLACE )?TABLE/.test(statement)));
    assert.ok(adapter.statements.every((statement) => !/^MERGE INTO/.test(statement)));
  }
});

test("resolves Athena default strategies for partitioned and unpartitioned Hive tables", async () => {
  for (const partitioned of [false, true]) {
    const adapter = new RecordingAdapter("athena");
    adapter.profile = { database: "AwsDataCatalog", schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
    adapter.metadata = { type: "table" };
    const deleted = [];
    adapter.modelMaterialization.athenaAws = () => ({ deletePartition: async (_target, values) => deleted.push(values) });
    adapter.responses.set("SELECT DISTINCT CAST", result(["status"], [["open"]]));
    await adapter.createModel({
      ...model("incremental", partitioned ? { table_type: "hive", partitioned_by: ["status"] } : { table_type: "hive" }),
      incrementalStrategy: "default",
    });
    assert.ok(adapter.statements.some((statement) => statement.startsWith("INSERT INTO")));
    assert.deepEqual(deleted, partitioned ? [["open"]] : []);
  }
  const hive = new RecordingAdapter("athena");
  await assert.rejects(
    hive.createModel({ ...model("incremental", { table_type: "hive" }), incrementalStrategy: "merge", renderIncrementalStrategySql: async () => "SELECT 1" }),
    (error) => error.code === "UNSUPPORTED_INCREMENTAL_STRATEGY" && /requires table_type iceberg/.test(error.message),
  );
});

test("uses Exasol delete aliases and honors ClickHouse insert-only models", async () => {
  const exasol = new RecordingAdapter("exasol");
  exasol.metadata = { type: "table" };
  await exasol.createModel({ ...model("incremental", {}), incrementalStrategy: "delete+insert", uniqueKey: "id" });
  assert.match(exasol.statements[0], /^DELETE FROM .* DBT_INTERNAL_DEST WHERE EXISTS/);
  assert.match(exasol.statements[1], /^INSERT INTO /);

  const clickhouse = new RecordingAdapter("clickhouse");
  clickhouse.metadata = { type: "table" };
  await clickhouse.createModel({ ...model("incremental", { inserts_only: true }), incrementalStrategy: "default", uniqueKey: "id" });
  assert.equal(clickhouse.statements.length, 1);
  assert.match(clickhouse.statements[0], /^INSERT INTO /);
});

test("merges BigQuery ingestion partitions using the pseudocolumn", async () => {
  const adapter = new RecordingAdapter("bigquery");
  adapter.metadata = { type: "table" };
  adapter.targetColumns = adapter.sourceColumns.filter((column) => column.name !== "created_at");
  await adapter.createModel({
    ...model("incremental", { partition_by: { field: "created_at", data_type: "timestamp", time_ingestion_partitioning: true } }),
    incrementalStrategy: "merge",
    uniqueKey: "id",
  });
  const merge = adapter.statements.find((statement) => statement.startsWith("MERGE INTO"));
  assert.match(merge, /dbt_source\.`created_at` AS _PARTITIONTIME/);
  assert.match(merge, /INSERT \(`_PARTITIONTIME`, `id`, `status`\)/);
  assert.match(merge, /DBT_INTERNAL_SOURCE\._PARTITIONTIME/);
  assert.doesNotMatch(merge, /DBT_INTERNAL_DEST\.`created_at`/);
});

test("alters changed incremental column types when synchronizing schemas", async () => {
  for (const type of ["bigquery", "snowflake", "clickhouse", "exasol"]) {
    const adapter = new RecordingAdapter(type);
    adapter.metadata = { type: "table" };
    adapter.clickhouseHasLightweightDeletes = true;
    adapter.targetColumns = [
      { name: "id", type: "INTEGER" },
      { name: "status", type: "VARCHAR" },
      { name: "old", type: "VARCHAR" },
    ];
    await adapter.createModel({
      ...model("incremental", {}),
      incrementalStrategy: type === "clickhouse" ? "delete+insert" : "merge",
      uniqueKey: "id",
      onSchemaChange: "sync_all_columns",
    });
    assert.ok(
      adapter.statements.some((statement) => /ALTER TABLE .* (SET DATA TYPE|MODIFY COLUMN|ALTER COLUMN)/.test(statement)),
      type,
    );
    assert.ok(
      adapter.statements.some((statement) => /DROP COLUMN .*old/.test(statement)),
      type,
    );
  }
});

test("cleans up custom incremental staging after a renderer failure", async () => {
  const adapter = new RecordingAdapter("databricks");
  adapter.metadata = { type: "table" };
  let context;
  await assert.rejects(
    adapter.createModel({
      ...model("incremental", {}),
      incrementalStrategy: "custom",
      uniqueKey: ["id"],
      renderIncrementalStrategySql: async (value) => {
        context = value;
        throw new Error("render failed");
      },
    }),
    /render failed/,
  );
  assert.deepEqual(context.uniqueKey, ["id"]);
  assert.deepEqual(context.destColumns, adapter.sourceColumns);
  assert.match(adapter.statements[0], /^CREATE TEMP VIEW /);
  assert.match(adapter.statements.at(-1), /^DROP VIEW IF EXISTS /);
});

test("validates incremental keys, strategies, and microbatch columns", async () => {
  const adapter = new RecordingAdapter("snowflake");
  adapter.metadata = { type: "table" };
  await assert.rejects(
    adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "merge", uniqueKey: "missing" }),
    errorCode("INVALID_INCREMENTAL_CONFIG"),
  );
  await assert.rejects(adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "unknown" }), errorCode("UNSUPPORTED_INCREMENTAL_STRATEGY"));
  const microbatch = { id: "batch", index: 0, total: 1, eventTime: "missing", eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" };
  await assert.rejects(
    adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "microbatch", microbatch }),
    errorCode("INVALID_INCREMENTAL_CONFIG"),
  );
  await assert.rejects(adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "append", microbatch }), errorCode("INVALID_MICROBATCH_CONFIG"));
  adapter.targetColumns = [{ name: "id", type: "BIGINT" }];
  await assert.rejects(
    adapter.createModel({
      ...model("incremental", {}),
      incrementalStrategy: "microbatch",
      microbatch: { ...microbatch, eventTime: "created_at" },
    }),
    (error) => error.code === "INVALID_INCREMENTAL_CONFIG" && error.message.includes("target table"),
  );
});

test("validates warehouse specific incremental strategies before writing", async () => {
  const microbatch = { id: "batch", index: 0, total: 1, eventTime: "created_at", eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" };
  for (const [type, config, strategy, extra, code] of [
    ["athena", { table_type: "hive" }, "merge", {}, "UNSUPPORTED_INCREMENTAL_STRATEGY"],
    ["athena", { table_type: "iceberg" }, "insert_overwrite", {}, "UNSUPPORTED_INCREMENTAL_STRATEGY"],
    ["clickhouse", {}, "legacy", {}, "INVALID_INCREMENTAL_CONFIG"],
    ["clickhouse", {}, "delete+insert", { uniqueKey: "id" }, "UNSUPPORTED_INCREMENTAL_STRATEGY"],
    ["clickhouse", {}, "insert_overwrite", {}, "INVALID_INCREMENTAL_CONFIG"],
    ["clickhouse", { partition_by: "status" }, "insert_overwrite", { uniqueKey: "id" }, "INVALID_INCREMENTAL_CONFIG"],
    ["clickhouse", { incremental_predicates: ["id > 0"] }, "append", {}, "INVALID_INCREMENTAL_CONFIG"],
    ["bigquery", {}, "append", {}, "UNSUPPORTED_INCREMENTAL_STRATEGY"],
    ["bigquery", {}, "microbatch", { microbatch }, "INVALID_INCREMENTAL_CONFIG"],
    ["bigquery", { partition_by: { field: "created_at", granularity: "month" }, batchSize: "day" }, "microbatch", { microbatch }, "INVALID_INCREMENTAL_CONFIG"],
    ["spark", {}, "microbatch", { microbatch }, "INVALID_INCREMENTAL_CONFIG"],
    ["lakecompute", {}, "microbatch", { microbatch }, "UNSUPPORTED_INCREMENTAL_STRATEGY"],
    ["snowflake", {}, "microbatch", {}, "INVALID_MICROBATCH_CONFIG"],
  ]) {
    const adapter = new RecordingAdapter(type);
    adapter.metadata = { type: "table" };
    await assert.rejects(
      adapter.createModel({ ...model("incremental", config), incrementalStrategy: strategy, ...extra }),
      errorCode(code),
      type + ": " + strategy,
    );
    assert.equal(adapter.statements.length, 0);
  }
});

test("renders incremental fallbacks and merge column policies", async () => {
  for (const strategy of ["merge", "delete+insert"]) {
    const adapter = new RecordingAdapter("snowflake");
    adapter.metadata = { type: "table" };
    await adapter.createModel({ ...model("incremental", {}), incrementalStrategy: strategy, sqlHeader: "-- header" });
    assert.match(adapter.statements[0], /^-- header\nINSERT INTO /);
  }
  const adapter = new RecordingAdapter("snowflake");
  adapter.metadata = { type: "table" };
  await adapter.createModel({
    ...model("incremental", { merge_exclude_columns: ["id", "status", "created_at"] }),
    uniqueKey: "id",
    incrementalStrategy: "merge",
  });
  assert.match(adapter.statements[0], /^MERGE INTO /);
  assert.doesNotMatch(adapter.statements[0], /WHEN MATCHED THEN UPDATE/);
  assert.match(adapter.statements[0], /WHEN NOT MATCHED THEN INSERT/);
});

test("writes microbatches within the requested time range and rolls back failures", async () => {
  const microbatch = { id: "batch", index: 0, total: 1, eventTime: "created_at", eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" };
  const adapter = new RecordingAdapter("snowflake");
  adapter.metadata = { type: "table" };
  adapter.responses.set("INSERT INTO", new Error("insert failed"));
  await assert.rejects(adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "microbatch", microbatch }), /insert failed/);
  assert.equal(adapter.statements[0], "BEGIN TRANSACTION");
  assert.match(adapter.statements[1], /created_at.*>= '2025-01-01'.*< '2025-01-02'/);
  assert.equal(adapter.statements.at(-1), "ROLLBACK");
  const databricks = new RecordingAdapter("databricks");
  databricks.metadata = { type: "table" };
  await databricks.createModel({ ...model("incremental", {}), incrementalStrategy: "microbatch", microbatch });
  assert.match(databricks.statements[0], /BY NAME REPLACE WHERE/);
});

test("creates timestamp and check snapshots with custom metadata and deletion records", async () => {
  const timestamp = new RecordingAdapter("snowflake");
  await timestamp.createSnapshot(snapshot({ strategy: "timestamp", unique_key: "id", updated_at: "created_at" }));
  assert.match(timestamp.statements[0], /^CREATE TABLE /);
  assert.match(timestamp.statements[0], /created_at/);
  assert.match(timestamp.statements[0], /dbt_valid_from/);
  assert.deepEqual(timestamp.schemas, ["sales"]);

  const check = new RecordingAdapter("bigquery");
  await check.createSnapshot(
    snapshot({
      strategy: "check",
      unique_key: ["id"],
      check_cols: ["STATUS"],
      hard_deletes: "new_record",
      snapshot_meta_column_names: { dbt_valid_from: "start_at", dbt_valid_to: "end_at" },
      dbt_valid_to_current: "TIMESTAMP('9999-12-31')",
    }),
  );
  assert.match(check.statements[0], /start_at/);
  assert.match(check.statements[0], /end_at/);
  assert.match(check.statements[0], /FALSE AS .*dbt_is_deleted/);
  assert.match(check.statements[0], /9999-12-31/);
});

test("merges snapshot changes and adds missing columns and deletion flags", async () => {
  const adapter = new RecordingAdapter("snowflake");
  adapter.metadata = { type: "table" };
  adapter.targetColumns = [adapter.sourceColumns[0], ...snapshotMetadata];
  await adapter.createSnapshot(snapshot({ strategy: "check", unique_key: "id", check_cols: ["status"], hard_deletes: "new_record" }));
  assert.equal(adapter.statements.filter((statement) => statement.startsWith("ALTER TABLE")).length, 3);
  assert.ok(adapter.statements.some((statement) => /^UPDATE .*dbt_is_deleted/.test(statement)));
  const merge = adapter.statements.at(-1);
  assert.match(merge, /^MERGE INTO /);
  assert.match(merge, /NOT EXISTS/);
  assert.match(merge, /TRUE AS .*dbt_is_deleted/);
  assert.match(merge, /WHEN MATCHED/);
  assert.match(merge, /WHEN NOT MATCHED/);
});

test("rolls back Redshift snapshot writes and drops the staging table", async () => {
  const adapter = new RecordingAdapter("redshift");
  adapter.metadata = { type: "table" };
  adapter.targetColumns = [...adapter.sourceColumns, ...snapshotMetadata];
  adapter.responses.set("INSERT INTO", new Error("insert failed"));
  await assert.rejects(
    adapter.createSnapshot(snapshot({ strategy: "timestamp", unique_key: "id", updated_at: "created_at", hard_deletes: "invalidate" })),
    /insert failed/,
  );
  assert.ok(adapter.statements.some((statement) => statement === "BEGIN TRANSACTION"));
  assert.ok(adapter.statements.some((statement) => statement === "ROLLBACK"));
  assert.match(adapter.statements.at(-1), /^DROP TABLE IF EXISTS /);
});

test("cleans up Spark snapshot staging views when merge fails", async () => {
  const adapter = new RecordingAdapter("databricks");
  adapter.metadata = { type: "table" };
  adapter.targetColumns = [...adapter.sourceColumns, ...snapshotMetadata];
  adapter.responses.set("DESCRIBE TABLE EXTENDED", result(["col_name", "data_type"], [["Provider", "delta"]]));
  adapter.responses.set("MERGE INTO", new Error("merge failed"));
  await assert.rejects(adapter.createSnapshot(snapshot({ strategy: "timestamp", unique_key: "id", updated_at: "created_at" })), /merge failed/);
  assert.ok(adapter.statements.some((statement) => /^CREATE OR REPLACE TEMP VIEW/.test(statement)));
  assert.match(adapter.statements.at(-1), /^DROP VIEW IF EXISTS /);
});

test("rejects invalid snapshot inputs and incompatible targets", async () => {
  const configs = [
    [{ strategy: "timestamp" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "other", unique_key: "id" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "timestamp", unique_key: "id" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "timestamp", unique_key: "id", updated_at: "missing" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "check", unique_key: "missing", check_cols: ["status"] }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "check", unique_key: "id", check_cols: [] }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "check", unique_key: "id", check_cols: ["missing"] }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "check", unique_key: "id", hard_deletes: "bad" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "check", unique_key: "id", snapshot_meta_column_names: { dbt_valid_from: "dbt_valid_to" } }, "INVALID_SNAPSHOT_CONFIG"],
  ];
  for (const [config, code] of configs) {
    await assert.rejects(new RecordingAdapter("snowflake").createSnapshot(snapshot(config)), errorCode(code));
  }
  const emptyQuery = new RecordingAdapter("snowflake");
  await assert.rejects(emptyQuery.createSnapshot({ ...snapshot({}), sql: ";" }), errorCode("EMPTY_SNAPSHOT"));
  const missingMetadata = new RecordingAdapter("snowflake");
  missingMetadata.metadata = { type: "table" };
  await assert.rejects(missingMetadata.createSnapshot(snapshot({ strategy: "check", unique_key: "id" })), errorCode("INVALID_SNAPSHOT_TARGET"));
  const badFormat = new RecordingAdapter("spark");
  await assert.rejects(
    badFormat.createSnapshot(snapshot({ strategy: "check", unique_key: "id", file_format: "parquet" })),
    errorCode("UNSUPPORTED_SNAPSHOT_FORMAT"),
  );
});

class RecordingAdapter extends AdbcAdapter {
  statements = [];
  schemas = [];
  drops = [];
  metadata = null;
  responses = new Map();
  bqTable = {};
  apiCalls = [];
  targetColumns;
  sourceColumns = [
    { name: "id", type: "BIGINT" },
    { name: "status", type: "VARCHAR" },
    { name: "created_at", type: "TIMESTAMP" },
  ];

  async execute(statement, options = {}) {
    this.statements.push(statement);
    for (const [prefix, response] of this.responses) {
      if (statement.startsWith(prefix)) {
        if (response instanceof Error) throw response;
        return typeof response === "function" ? response(statement, options) : response;
      }
    }
    return empty;
  }

  async createSchema(schema) {
    this.schemas.push(schema);
  }

  async dropRelation(target) {
    this.drops.push(target);
    this.metadata = null;
  }

  async getRelationMetadata() {
    return this.metadata;
  }

  async relationExists() {
    return this.metadata !== null;
  }

  async getColumnsInQuery() {
    return this.sourceColumns;
  }

  async getColumnsInRelation() {
    return this.targetColumns ?? this.sourceColumns;
  }

  async bigQueryApiRequest(url) {
    this.apiCalls.push(url);
    return this.bqTable;
  }
}

function model(materialized, modelConfig, extra = {}) {
  return { relation, sql, materialized, modelConfig, ...extra };
}

test("resolves schemas for unqualified warehouse materializations", async () => {
  const dictionary = { fields: [["id", "UInt64"]], primary_key: ["id"], layout: "HASHED()", lifetime: 60 };
  const cases = [
    ["trino", "table", {}],
    ["trino", "view", {}],
    ["snowflake", "dynamic_table", { snowflake_warehouse: "WH" }],
    ["snowflake", "interactive_table", { cluster_by: ["id"] }],
    ["databricks", "metric_view", {}, "version: 1\nsource: orders\n"],
    ["databricks", "streaming_table", {}],
    ["databricks", "materialized_view", {}],
    ["clickhouse", "dictionary", dictionary],
    ["clickhouse", "distributed_table", {}],
    ["clickhouse", "distributed_incremental", {}],
  ];
  for (const [type, materialized, config, source] of cases) {
    for (const profileSchema of ["sales", undefined]) {
      if (materialized.startsWith("distributed") && !profileSchema) continue;
      const adapter = new RecordingAdapter(type);
      if (profileSchema) {
        adapter.profile = { database: "analytics", schema: profileSchema, target: { cluster: "cluster_a", custom_settings: { insert_distributed_sync: 1 } } };
      }
      await adapter.createModel({ ...model(materialized, config), relation: { identifier: "orders" }, sql: source ?? sql });
      assert.equal(adapter.schemas[0], profileSchema ?? "default", `${type} ${materialized}`);
      assert.ok(
        adapter.statements.some((statement) => /\bCREATE\b/.test(statement)),
        `${type} ${materialized}`,
      );
      if (materialized.startsWith("distributed")) assert.deepEqual(adapter.schemas, ["sales", "sales"]);
    }
  }
});

test("renders equivalent warehouse DDL for snake case and camel case settings", async () => {
  const cases = [
    {
      adapter: "snowflake",
      materialized: "table",
      snake: {
        table_format: "iceberg",
        external_volume: "volume",
        base_location_root: "/models/",
        base_location_subpath: "v1",
        iceberg_version: 3,
        change_tracking: false,
        data_retention_time_in_days: 0,
        max_data_extension_time_in_days: 2,
        storage_serialization_policy: "optimized",
        target_file_size: "64mb",
        table_properties: { owner: "sales" },
      },
      camel: {
        tableFormat: "iceberg",
        externalVolume: "volume",
        baseLocationRoot: "/models/",
        baseLocationSubpath: "v1",
        icebergVersion: 3,
        changeTracking: false,
        dataRetentionTimeInDays: 0,
        maxDataExtensionTimeInDays: 2,
        storageSerializationPolicy: "optimized",
        targetFileSize: "64mb",
        tableProperties: { owner: "sales" },
      },
      expected: /BASE_LOCATION = 'models\/sales\/orders\/v1'/,
    },
    {
      adapter: "snowflake",
      materialized: "dynamic_table",
      snake: {
        snowflake_warehouse: "MODEL_WH",
        refresh_warehouse: "REFRESH_WH",
        snowflake_initialization_warehouse: "INIT_WH",
        target_lag: "2 minutes",
        refresh_mode: "incremental",
        cluster_by: ["id"],
        immutable_where: "id > 0",
        copy_grants: true,
        on_configuration_change: "apply",
      },
      camel: {
        snowflakeWarehouse: "MODEL_WH",
        refreshWarehouse: "REFRESH_WH",
        snowflakeInitializationWarehouse: "INIT_WH",
        targetLag: "2 minutes",
        refreshMode: "incremental",
        clusterBy: ["id"],
        immutableWhere: "id > 0",
        copyGrants: true,
        onConfigurationChange: "apply",
      },
      expected: /INITIALIZATION_WAREHOUSE = INIT_WH/,
    },
    {
      adapter: "bigquery",
      materialized: "table",
      snake: {
        table_format: "iceberg",
        storage_uri: "gs://bucket/orders",
        connection_id: "project.region.connection",
        partition_by: { field: "created_at", data_type: "timestamp", granularity: "day" },
        cluster_by: ["id"],
        require_partition_filter: false,
        partition_expiration_days: 0,
        hours_to_expiration: 2,
        kms_key_name: "key",
      },
      camel: {
        tableFormat: "iceberg",
        storageUri: "gs://bucket/orders",
        connectionId: "project.region.connection",
        partitionBy: { field: "created_at", dataType: "timestamp", granularity: "day" },
        clusterBy: ["id"],
        requirePartitionFilter: false,
        partitionExpirationDays: 0,
        hoursToExpiration: 2,
        kmsKeyName: "key",
      },
      expected: /require_partition_filter=FALSE/,
    },
    {
      adapter: "databricks",
      materialized: "table",
      snake: { table_format: "iceberg", use_uniform: true, location_root: "s3://bucket/", include_full_name_in_path: true },
      camel: { tableFormat: "iceberg", useUniform: true, locationRoot: "s3://bucket/", includeFullNameInPath: true },
      expected: /LOCATION 's3:\/\/bucket\/analytics\/sales\/orders'/,
    },
    {
      adapter: "clickhouse",
      materialized: "table",
      snake: { order_by: ["id", "status"], primary_key: ["id"], partition_by: ["toYYYYMM(created_at)"], ttl: "created_at + INTERVAL 1 DAY" },
      camel: { orderBy: ["id", "status"], primaryKey: ["id"], partitionBy: ["toYYYYMM(created_at)"], ttl: "created_at + INTERVAL 1 DAY" },
      expected: /PARTITION BY \(toYYYYMM\(created_at\)\)/,
    },
  ];
  for (const { adapter: type, materialized, snake, camel, expected } of cases) {
    const statements = [];
    for (const config of [snake, camel]) {
      const adapter = new RecordingAdapter(type);
      if (type === "databricks") adapter.responses.set("SELECT current_version()", result(["dbr_version", "dbsql_version"], [["14.3", null]]));
      await adapter.createModel(model(materialized, config));
      const ddl = adapter.statements.find((statement) => statement.startsWith("CREATE"));
      assert.match(ddl, expected, type);
      statements.push(ddl);
    }
    assert.equal(statements[0], statements[1], type);
  }
});

test("creates functions in the appropriate catalog and schema", async (t) => {
  t.mock.method(console, "warn", () => {});
  const metadata = { language: "sql", type: "scalar", arguments: [{ name: "x", dataType: "INTEGER" }], returns: { dataType: "INTEGER" } };
  for (const [type, target, expectedSchema] of [
    ["trino", relation, /^CREATE SCHEMA IF NOT EXISTS "analytics"\."sales"/],
    ["starburst", { database: "galaxy", schema: "functions", identifier: "double_value" }, undefined],
    ["snowflake", relation, "sales"],
  ]) {
    const adapter = new RecordingAdapter(type);
    adapter.profile = { database: "default_db", schema: "main", target: {} };
    await adapter.createFunction({ relation: target, body: "x * 2", metadata, config: { grants: { select: ["reader"] } } });
    if (expectedSchema instanceof RegExp) assert.match(adapter.statements[0], expectedSchema);
    else if (expectedSchema) assert.deepEqual(adapter.schemas, [expectedSchema]);
    else {
      assert.equal(adapter.statements.length, 1);
      assert.deepEqual(adapter.schemas, []);
    }
    assert.match(adapter.statements.at(-1), /^CREATE OR REPLACE FUNCTION/);
    assert.match(adapter.statements.at(-1), /x \* 2/);
  }
});

test("passes Athena documentation and Lake Formation tags to the catalog", async () => {
  const adapter = new RecordingAdapter("athena");
  adapter.profile = { schema: "sales", target: { catalog: "AwsDataCatalog" } };
  const calls = [];
  adapter.athenaAwsResources = {
    async persistTableDocs(target, docs) {
      calls.push(["docs", target, docs]);
      return ["updated"];
    },
    async applyLakeFormationTags(target, config, file) {
      calls.push(["tags", target, config, file]);
    },
  };
  const node = {
    uniqueId: "model.analytics.orders",
    description: "Orders",
    config: { materialized: "table", persistDocs: { relation: true, columns: true }, meta: { owner: "finance" } },
    columns: [{ name: "id", quote: true, description: "Identifier", meta: { key: "primary" } }],
  };
  assert.deepEqual(await adapter.persistResourceDocs({ node, relation, project: { name: "analytics", version: "1.0" } }), ["updated"]);
  await adapter.applyResourceLakeFormationTags({ relation, config: { classification: "public" }, filePath: "models/orders.yml" });
  assert.equal(calls[0][1].tableName, "orders");
  assert.equal(calls[0][2].description, "Orders");
  assert.deepEqual(calls[0][2].columns, node.columns);
  assert.equal(calls[0][2].tableMetadata.owner, "finance");
  assert.deepEqual(calls[1].slice(2), [{ classification: "public" }, "models/orders.yml"]);
});

test("resolves Athena credentials from profile options and reuses the catalog client", async (t) => {
  const clients = [];
  t.mock.method(Object.getPrototypeOf(GlueClient.prototype), "send", async function (command) {
    clients.push(this);
    if (command instanceof GetTableCommand) return { Table: { Name: "orders", StorageDescriptor: { Columns: [] } } };
    if (command instanceof UpdateTableCommand) return {};
    throw new Error(`Unexpected command ${command.constructor.name}`);
  });
  const node = {
    uniqueId: "model.analytics.orders",
    description: "Orders",
    config: { materialized: "table", persistDocs: { relation: true } },
    columns: [],
  };
  for (const target of [
    {
      adbc_options: {
        "athena.auth.type": "access_key",
        "athena.auth.access_key.access_key_id": "example-key",
        "athena.auth.access_key.secret_access_key": "example-secret",
        "athena.auth.access_key.session_token": "example-token",
        "athena.aws.region": "us-east-1",
      },
    },
    { aws_access_key_id: "example-key", aws_secret_access_key: "example-secret", aws_session_token: "example-token", region: "us-east-1" },
  ]) {
    const adapter = new RecordingAdapter("athena");
    adapter.profile = { schema: "sales", target };
    clients.length = 0;
    try {
      for (let i = 0; i < 2; i++) {
        await adapter.persistResourceDocs({ node, relation, project: { name: "analytics", version: "1.0" } });
      }
      assert.ok(clients.length >= 2);
      assert.ok(clients.every((client) => client === clients[0]));
      assert.equal(await clients[0].config.region(), "us-east-1");
      const credentials = await clients[0].config.credentials();
      assert.equal(credentials.accessKeyId, "example-key");
      assert.equal(credentials.secretAccessKey, "example-secret");
      assert.equal(credentials.sessionToken, "example-token");
    } finally {
      await adapter.close();
    }
  }
});

test("reports Athena catalog operations without a connected profile", async () => {
  const options = { relation, config: { enabled: false }, filePath: "models/orders.yml" };
  await assert.rejects(new RecordingAdapter("athena").applyResourceLakeFormationTags(options), errorCode("ADAPTER_NOT_CONNECTED"));
  await assert.rejects(new RecordingAdapter("snowflake").applyResourceLakeFormationTags(options), errorCode("INVALID_ADAPTER_OPERATION"));
  const incomplete = new RecordingAdapter("athena");
  incomplete.profile = { target: { aws_access_key_id: "example-key" } };
  await assert.rejects(incomplete.applyResourceLakeFormationTags(options), errorCode("INVALID_PROFILE"));
});

test("creates Athena contract tables with Hive columns and Iceberg transforms", async () => {
  const contract = {
    aliasTypes: false,
    columns: [
      { name: "id", dataType: "BIGINT" },
      { name: "status", dataType: "VARCHAR" },
      { name: "created_at", dataType: "TIMESTAMP" },
    ],
  };
  for (const [config, ddl] of [
    [
      { table_type: "hive", partitioned_by: ["status"] },
      /^CREATE EXTERNAL TABLE .*\("id" BIGINT, "created_at" TIMESTAMP\) PARTITIONED BY \("status" VARCHAR\) STORED AS PARQUET/,
    ],
    [
      { table_type: "iceberg", partitioned_by: ["day(created_at)", "status"] },
      /^CREATE TABLE [\s\S]*PARTITIONED BY \(day\(created_at\), "status"\) LOCATION .*TBLPROPERTIES/,
    ],
  ]) {
    const adapter = new RecordingAdapter("athena");
    adapter.profile = { schema: "sales", target: { s3_staging_dir: "s3://bucket/stage" } };
    await adapter.createModel({ ...model("table", config), contractEnforced: true, contract });
    assert.match(adapter.statements[0], ddl);
    assert.match(adapter.statements[1], /^INSERT INTO [\s\S]*SELECT id, status, created_at/);
    assert.deepEqual(adapter.drops, [relation]);
  }
  const mismatch = new RecordingAdapter("athena");
  mismatch.sourceColumns = [{ name: "other", type: "BIGINT" }];
  await assert.rejects(mismatch.createModel({ ...model("table", {}), contractEnforced: true, contract }), errorCode("MODEL_CONTRACT_MISMATCH"));
  assert.deepEqual(mismatch.drops, []);
});

test("stores enforced BigQuery ingestion contracts without the virtual partition column", async () => {
  const adapter = new RecordingAdapter("bigquery");
  const contract = {
    aliasTypes: false,
    columns: adapter.sourceColumns.map(({ name, type }) => ({ name, dataType: type })),
  };
  const config = { partition_by: { field: "created_at", data_type: "timestamp", time_ingestion_partitioning: true } };
  await adapter.createModel({ ...model("table", config), contractEnforced: true, contract });
  assert.match(adapter.statements[0], /^CREATE TABLE .*\(`id` BIGINT,\n`status` VARCHAR\) PARTITION BY TIMESTAMP_TRUNC\(`_PARTITIONTIME`, DAY\)/);
  assert.match(adapter.statements[1], /INSERT INTO .*\(`_PARTITIONTIME`, `id`, `status`\)/);

  const invalid = new RecordingAdapter("bigquery");
  invalid.sourceColumns = [{ name: "created_at", type: "TIMESTAMP" }];
  await assert.rejects(
    invalid.createModel({ ...model("table", config), contractEnforced: true, contract: { ...contract, columns: contract.columns.slice(2) } }),
    errorCode("INVALID_INCREMENTAL_CONFIG"),
  );
  assert.deepEqual(invalid.drops, []);
});

test("creates enforced tables with warehouse-specific storage settings", async () => {
  for (const [type, config, ddl] of [
    ["snowflake", {}, /^CREATE TABLE /],
    ["snowflake", { table_format: "iceberg" }, /^CREATE ICEBERG TABLE [\s\S]*EXTERNAL_VOLUME/],
    ["bigquery", { partition_by: { field: "created_at", data_type: "timestamp" } }, /^CREATE TABLE [\s\S]*PARTITION BY TIMESTAMP_TRUNC/],
    ["clickhouse", { order_by: ["id"] }, /^CREATE TABLE [\s\S]*ORDER BY/],
    ["databricks", { table_format: "iceberg", use_uniform: false }, /^CREATE TABLE [\s\S]*USING ICEBERG/],
  ]) {
    const adapter = new RecordingAdapter(type);
    adapter.responses.set("SELECT current_version()", result(["dbr_version", "dbsql_version"], [["14.3", null]]));
    const contract = { columns: adapter.sourceColumns.map(({ name, type: dataType }) => ({ name, dataType })) };
    await adapter.createModel({ ...model("table", config), contractEnforced: true, contract });
    const create = adapter.statements.find((statement) => statement.startsWith("CREATE "));
    const insert = adapter.statements.find((statement) => statement.startsWith("INSERT INTO "));
    assert.match(create, ddl, type);
    assert.ok(create.includes(adapter.quote("id") + " BIGINT"), type);
    assert.match(insert, /SELECT id, status, created_at/, type);
    assert.deepEqual(adapter.drops, [relation], type);
  }
});

test("renders Athena CTAS properties and validates incompatible options", async () => {
  const adapter = new RecordingAdapter("athena");
  adapter.profile = { schema: "sales", target: { s3_data_dir: "s3://bucket/data", s3_data_naming: "schema_table" } };
  const materialization = adapter.modelMaterialization;
  const hive = await materialization.athenaCtasOptions(relation, {
    partitioned_by: ["status"],
    bucketed_by: "id",
    bucket_count: 4,
    format: "textfile",
    field_delimiter: "|",
    write_compression: "GZIP",
  });
  assert.match(hive, /external_location = 's3:\/\/bucket\/data\/sales\/orders\/'/);
  assert.match(hive, /partitioned_by = ARRAY\['status'\]/);
  assert.match(hive, /bucketed_by = ARRAY\['id'\], bucket_count = 4/);
  assert.match(hive, /field_delimiter = '\|'/);
  const iceberg = await materialization.athenaCtasOptions(relation, {
    table_type: "iceberg",
    partitioned_by: ["day(created_at)"],
    table_properties: { enabled: true, retries: "3", owner: "finance" },
  });
  assert.match(iceberg, /partitioning = ARRAY\['day\(created_at\)'\]/);
  assert.match(iceberg, /enabled = true, retries = 3, owner = 'finance'/);
  for (const config of [
    { table_type: "other" },
    { format: "csv" },
    { table_type: "iceberg", format: "json" },
    { table_type: "iceberg", external_location: "s3://bucket/path" },
    { external_location: "file:///tmp" },
    { partitioned_by: [] },
    { partitioned_by: ["id", "ID"] },
    { bucketed_by: [] },
    { bucketed_by: ["id", "ID"], bucket_count: 2 },
    { bucket_count: 0 },
    { bucketed_by: "id" },
    { format: "parquet", field_delimiter: "," },
    { format: "textfile", field_delimiter: "||" },
    { format: "avro", write_compression: "gzip" },
    { table_properties: [] },
    { table_properties: { owner: "x" } },
    { table_type: "iceberg", table_properties: { format: "json" } },
    { table_type: "iceberg", table_properties: { bad: [] } },
  ]) {
    await assert.rejects(materialization.athenaCtasOptions(relation, config), { code: "INVALID_MODEL_CONFIG" }, JSON.stringify(config));
  }
  assert.match(await materialization.athenaCtasQuery(sql, { partitioned_by: ["status"] }), /"status" FROM/);
  await assert.rejects(materialization.athenaCtasQuery(sql, { partitioned_by: ["missing"] }), { code: "INVALID_MODEL_CONFIG" });
});

test("writes Athena partitions in batches and removes overwritten Glue partitions", async () => {
  const adapter = new RecordingAdapter("athena");
  adapter.profile = { database: "AwsDataCatalog", schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
  adapter.metadata = { type: "table" };
  const deleted = [];
  adapter.modelMaterialization.athenaAws = () => ({ deletePartition: async (target, values) => deleted.push([target, values]) });
  adapter.responses.set("SELECT DISTINCT CAST", result(["status"], [["open"], [null], ["open"], ["paid"]]));
  await adapter.createModel({ ...model("incremental", { partitioned_by: ["status"], partitions_limit: 2 }), incrementalStrategy: "insert_overwrite" });
  assert.deepEqual(
    deleted.map(([, values]) => values),
    [["open"], ["__HIVE_DEFAULT_PARTITION__"], ["paid"]],
  );
  const inserts = adapter.statements.filter((statement) => statement.startsWith("INSERT INTO"));
  assert.equal(inserts.length, 2);
  assert.match(inserts[0], /IS NULL/);
  assert.match(inserts[1], /paid/);
});

test("appends Athena rows with and without partitions without deleting data", async () => {
  for (const partitioned of [false, true]) {
    const adapter = new RecordingAdapter("athena");
    adapter.profile = { database: "AwsDataCatalog", schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
    adapter.metadata = { type: "table" };
    adapter.responses.set("-- header\nSELECT DISTINCT CAST", result(["status"], [["open"], ["paid"]]));
    adapter.modelMaterialization.athenaAws = () => {
      throw new Error("Append must not delete partitions");
    };
    await adapter.createModel({
      ...model("incremental", partitioned ? { partitioned_by: ["status"] } : {}),
      incrementalStrategy: "append",
      sqlHeader: "-- header",
    });
    const insert = adapter.statements.find((statement) => statement.includes("INSERT INTO"));
    assert.ok(insert, JSON.stringify(adapter.statements));
    assert.match(insert, /-- header\nINSERT INTO/);
    assert.match(insert, partitioned ? /WHERE .*status.*'open'.* OR .*status.*'paid'/ : /SELECT dbt_athena_source/);
  }
  const missing = new RecordingAdapter("athena");
  missing.metadata = { type: "table" };
  await assert.rejects(missing.createModel({ ...model("incremental", { partitioned_by: ["unknown"] }), incrementalStrategy: "append" }), {
    code: "INVALID_MODEL_CONFIG",
  });
});

test("casts Athena partition values and skips empty incremental batches", async () => {
  for (const rows of [
    [],
    [
      ["2025-01-01", "2"],
      [null, "3"],
    ],
  ]) {
    const adapter = new RecordingAdapter("athena");
    adapter.profile = { database: "AwsDataCatalog", schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
    adapter.metadata = { type: "table" };
    adapter.sourceColumns = [
      { name: "id", type: "BIGINT" },
      { name: "day", type: "DATE" },
      { name: "region_id", type: "INTEGER" },
    ];
    adapter.responses.set("SELECT DISTINCT CAST", result(["day", "region_id"], rows));
    await adapter.createModel({ ...model("incremental", { partitioned_by: ["day", "region_id"] }), incrementalStrategy: "append" });
    const inserts = adapter.statements.filter((statement) => statement.startsWith("INSERT INTO"));
    if (rows.length === 0) assert.deepEqual(inserts, []);
    else {
      assert.equal(inserts.length, 1);
      assert.match(inserts[0], /"day" = CAST\('2025-01-01' AS DATE\)/);
      assert.match(inserts[0], /"region_id" = CAST\('2' AS INTEGER\)/);
      assert.match(inserts[0], /"day" IS NULL/);
    }
  }
});

test("resolves Athena storage locations and workgroup settings", async () => {
  const adapter = new RecordingAdapter("athena");
  adapter.profile = { schema: "sales", database: "AwsDataCatalog", target: { s3_staging_dir: "s3://bucket/stage/", work_group: "primary" } };
  const materialization = adapter.modelMaterialization;
  const checked = [];
  materialization.athenaAws = () => ({
    isWorkGroupOutputLocationEnforced: async (name) => {
      checked.push(name);
      return true;
    },
  });
  assert.equal(materialization.athenaTableLocation(relation, { s3_data_naming: "schema_table" }), "s3://bucket/stage/tables/sales/orders/");
  assert.equal(materialization.athenaTableLocation(relation, { s3_tmp_table_dir: "s3://tmp/", s3_data_naming: "table" }, true), "s3://tmp/orders/");
  assert.equal(materialization.athenaTableLocation(relation, { external_location: "s3://other/path" }), "s3://other/path/");
  assert.match(materialization.athenaTableLocation(relation, { s3_data_naming: "table_unique" }), /^s3:\/\/bucket\/stage\/tables\/orders\/[0-9a-f-]+\/$/);
  assert.match(materialization.athenaTableLocation(relation, { s3_data_naming: "unique" }), /^s3:\/\/bucket\/stage\/tables\/[0-9a-f-]+\/$/);
  assert.throws(() => materialization.athenaTableLocation(relation, { s3_data_naming: "unknown" }), { code: "INVALID_MODEL_CONFIG" });
  const ctas = await materialization.athenaCtasOptions(relation);
  assert.deepEqual(checked, ["primary"]);
  assert.doesNotMatch(ctas, /external_location/);
  adapter.profile.target = { catalog: "custom", s3_data_dir: "file:///tmp", skip_workgroup_check: true };
  assert.equal(materialization.athenaUsesGlueCatalog(), false);
  assert.throws(() => materialization.athenaGlueRelation(relation), { code: "UNSUPPORTED_ATHENA_CATALOG_OPERATION" });
  assert.throws(() => materialization.athenaTableLocation(relation), { code: "INVALID_PROFILE" });
  adapter.profile.target.glue_catalog_id = "123";
  assert.deepEqual(materialization.athenaGlueRelation(relation), { databaseName: "sales", tableName: "orders", catalogId: "123" });
});

test("applies Exasol distribution, partition and primary key settings", async () => {
  const adapter = new RecordingAdapter("exasol");
  await adapter.createModel(model("table", { distribute_by_config: ["ID"], partition_by_config: ["status"], primary_key_config: ["id"] }));
  assert.ok(adapter.statements.some((statement) => /DISTRIBUTE BY .*id.*PARTITION BY .*status/i.test(statement)));
  assert.ok(adapter.statements.some((statement) => /ADD PRIMARY KEY \(.*id/i.test(statement)));
  const invalid = new RecordingAdapter("exasol");
  await assert.rejects(invalid.createModel(model("table", { distribute_by_config: ["missing"] })), errorCode("INVALID_MODEL_CONFIG"));
  await assert.rejects(invalid.createModel(model("table", { primary_key_config: [1] })), errorCode("INVALID_MODEL_CONFIG"));
});

function snowflakeDynamicState(adapter, overrides = {}) {
  adapter.metadata = { type: "dynamic_table", isIceberg: false, isTransient: false };
  const fields = {
    name: "orders",
    target_lag: "1 minute",
    warehouse: "OLD_WH",
    initialization_warehouse: "OLD_INIT",
    scheduler: "ENABLE",
    refresh_mode: "AUTO",
    cluster_by: "(old_id)",
    immutable_where: "old_id > 0",
    is_transient: "false",
    ...overrides,
  };
  adapter.responses.set("SHOW DYNAMIC TABLES", result(Object.keys(fields), [Object.values(fields)]));
}

test("creates Snowflake dynamic tables with scheduling, clustering, and Iceberg settings", async () => {
  const adapter = new RecordingAdapter("snowflake");
  await adapter.createModel(
    model("dynamic_table", {
      snowflake_warehouse: "MODEL_WH",
      refresh_warehouse: "REFRESH_WH",
      snowflake_initialization_warehouse: "INIT_WH",
      target_lag: "2 minutes",
      refresh_mode: "incremental",
      initialize: "on_schedule",
      cluster_by: ["id", "DATE(created_at)"],
      immutable_where: "id > 0",
      transient: true,
      copy_grants: true,
    }),
  );
  assert.match(adapter.statements[0], /^CREATE TRANSIENT DYNAMIC TABLE analytics\.sales\.orders/);
  assert.match(adapter.statements[0], /TARGET_LAG = '2 minutes'/);
  assert.match(adapter.statements[0], /WAREHOUSE = REFRESH_WH/);
  assert.match(adapter.statements[0], /INITIALIZATION_WAREHOUSE = INIT_WH/);
  assert.match(adapter.statements[0], /REFRESH_MODE = INCREMENTAL/);
  assert.match(adapter.statements[0], /INITIALIZE = ON_SCHEDULE/);
  assert.match(adapter.statements[0], /CLUSTER BY \(id, DATE\(created_at\)\)/);
  assert.match(adapter.statements[0], /IMMUTABLE WHERE \(id > 0\)/);
  assert.deepEqual(adapter.schemas, ["sales"]);

  const manual = new RecordingAdapter("snowflake");
  await manual.createModel(model("dynamic_table", { snowflake_warehouse: "WH" }));
  assert.match(manual.statements[0], /^CREATE DYNAMIC TABLE/);
  assert.match(manual.statements[0], /SCHEDULER = 'DISABLE'/);
  assert.match(manual.statements[1], /^ALTER DYNAMIC TABLE .* REFRESH$/);

  const iceberg = new RecordingAdapter("snowflake");
  await iceberg.createModel(
    model("dynamic_table", {
      table_format: "iceberg",
      catalog_type: "horizon",
      snowflake_warehouse: "WH",
      target_lag: "downstream",
      external_volume: "MY_VOLUME",
      base_location_root: "/root/",
      base_location_subpath: "/v1/",
      iceberg_version: 3,
    }),
  );
  assert.match(iceberg.statements[0], /^CREATE DYNAMIC ICEBERG TABLE/);
  assert.match(iceberg.statements[0], /TARGET_LAG = DOWNSTREAM/);
  assert.match(iceberg.statements[0], /EXTERNAL_VOLUME = 'MY_VOLUME'/);
  assert.match(iceberg.statements[0], /BASE_LOCATION = 'root\/sales\/orders\/v1'/);
  assert.match(iceberg.statements[0], /ICEBERG_VERSION = 3/);
});

test("applies, rejects, and replaces changed Snowflake dynamic table configurations", async () => {
  const config = {
    refresh_warehouse: "NEW_WH",
    snowflake_initialization_warehouse: "NEW_INIT",
    target_lag: "2 minutes",
    cluster_by: ["new_id"],
    immutable_where: "new_id > 0",
  };
  const apply = new RecordingAdapter("snowflake");
  snowflakeDynamicState(apply);
  await apply.createModel(model("dynamic_table", config));
  assert.ok(apply.statements.some((statement) => /SET TARGET_LAG = '2 minutes'.*WAREHOUSE = NEW_WH/.test(statement)));
  assert.ok(apply.statements.some((statement) => /SET IMMUTABLE WHERE \(new_id > 0\)/.test(statement)));
  assert.ok(apply.statements.some((statement) => /CLUSTER BY \(new_id\)/.test(statement)));

  const fail = new RecordingAdapter("snowflake");
  snowflakeDynamicState(fail);
  await assert.rejects(
    fail.createModel(model("dynamic_table", { ...config, on_configuration_change: "fail" })),
    errorCode("DYNAMIC_TABLE_CONFIGURATION_CHANGED"),
  );

  const replace = new RecordingAdapter("snowflake");
  snowflakeDynamicState(replace);
  await replace.createModel(model("dynamic_table", { ...config, refresh_mode: "full", copy_grants: true }));
  assert.ok(replace.statements.some((statement) => /^CREATE OR REPLACE DYNAMIC TABLE .* COPY GRANTS/.test(statement)));

  const different = new RecordingAdapter("snowflake");
  different.metadata = { type: "view" };
  await different.createModel(model("dynamic_table", { snowflake_warehouse: "WH", target_lag: "1 minute" }));
  assert.deepEqual(different.drops, [relation]);
  assert.match(different.statements[0], /^CREATE DYNAMIC TABLE/);
});

test("replaces Snowflake dynamic tables when storage or transient settings change", async () => {
  const base = {
    snowflake_warehouse: "OLD_WH",
    target_lag: "1 minute",
    snowflake_initialization_warehouse: "OLD_INIT",
    cluster_by: ["old_id"],
    immutable_where: "old_id > 0",
  };
  const transient = new RecordingAdapter("snowflake");
  snowflakeDynamicState(transient);
  await assert.rejects(
    transient.createModel(model("dynamic_table", { ...base, transient: true, on_configuration_change: "fail" })),
    (error) => error.code === "DYNAMIC_TABLE_CONFIGURATION_CHANGED" && error.message.includes("transient"),
  );
  await transient.createModel(model("dynamic_table", { ...base, transient: true }));
  assert.ok(transient.statements.some((statement) => /^CREATE OR REPLACE TRANSIENT DYNAMIC TABLE/.test(statement)));

  const iceberg = new RecordingAdapter("snowflake");
  snowflakeDynamicState(iceberg, { external_volume: "OLD_VOLUME", base_location: "old/path", iceberg_version: "2" });
  iceberg.metadata.isIceberg = true;
  const config = { ...base, table_format: "iceberg", external_volume: "NEW_VOLUME", base_location_root: "new", iceberg_version: 3 };
  await assert.rejects(
    iceberg.createModel(model("dynamic_table", { ...config, on_configuration_change: "fail" })),
    (error) =>
      error.code === "DYNAMIC_TABLE_CONFIGURATION_CHANGED" &&
      ["external_volume", "base_location", "iceberg_version"].every((key) => error.message.includes(key)),
  );
  await iceberg.createModel(model("dynamic_table", config));
  assert.ok(iceberg.statements.some((statement) => /^CREATE OR REPLACE DYNAMIC ICEBERG TABLE/.test(statement) && /ICEBERG_VERSION = 3/.test(statement)));
});

test("validates Snowflake dynamic table configuration and metadata", async () => {
  const invalid = [
    [{ table_format: "parquet" }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", catalog_type: "glue" }, "UNSUPPORTED_CATALOG_TYPE"],
    [{ target_lag: 3 }, "INVALID_MODEL_CONFIG"],
    [{ scheduler: "other" }, "INVALID_MODEL_CONFIG"],
    [{ scheduler: "enable" }, "INVALID_MODEL_CONFIG"],
    [{ scheduler: "disable", target_lag: "1 minute" }, "INVALID_MODEL_CONFIG"],
    [{ snowflake_warehouse: "bad-name" }, "INVALID_MODEL_CONFIG"],
    [{ refresh_mode: "other" }, "INVALID_MODEL_CONFIG"],
    [{ initialize: "other" }, "INVALID_MODEL_CONFIG"],
    [{ cluster_by: 42 }, "INVALID_MODEL_CONFIG"],
    [{ cluster_by: ["id", 1] }, "INVALID_MODEL_CONFIG"],
    [{ cluster_by: [" "] }, "INVALID_MODEL_CONFIG"],
    [{ immutable_where: " " }, "INVALID_MODEL_CONFIG"],
    [{ transient: "yes" }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", transient: true }, "INVALID_MODEL_CONFIG"],
    [{ copy_grants: "yes" }, "INVALID_MODEL_CONFIG"],
    [{ on_configuration_change: "other" }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", iceberg_version: 1 }, "INVALID_MODEL_CONFIG"],
  ];
  for (const [config, code] of invalid) {
    const adapter = new RecordingAdapter("snowflake");
    await assert.rejects(adapter.createModel(model("dynamic_table", { snowflake_warehouse: "WH", ...config })), errorCode(code), JSON.stringify(config));
  }
  const missingWarehouse = new RecordingAdapter("snowflake");
  await assert.rejects(missingWarehouse.createModel(model("dynamic_table", {})), errorCode("INVALID_MODEL_CONFIG"));
  const missingMetadata = new RecordingAdapter("snowflake");
  missingMetadata.metadata = { type: "dynamic_table" };
  await assert.rejects(missingMetadata.createModel(model("dynamic_table", { snowflake_warehouse: "WH" })), errorCode("DYNAMIC_TABLE_METADATA_NOT_FOUND"));
});

test("creates and alters Snowflake interactive tables", async () => {
  const create = new RecordingAdapter("snowflake");
  await create.createModel(
    model("interactive_table", {
      cluster_by: ["id"],
      target_lag: "2 minutes",
      refresh_warehouse: "WH",
      snowflake_initialization_warehouse: "INIT",
    }),
  );
  assert.match(create.statements[0], /^CREATE INTERACTIVE TABLE analytics\.sales\.orders/);
  assert.match(create.statements[0], /CLUSTER BY \(id\)/);
  assert.match(create.statements[0], /TARGET_LAG = '2 minutes'/);
  assert.match(create.statements[0], /WAREHOUSE = WH/);

  const existing = new RecordingAdapter("snowflake");
  existing.metadata = { type: "interactive_table" };
  existing.responses.set(
    "SHOW INTERACTIVE TABLES",
    result(["name", "target_lag", "refresh_warehouse", "initialization_warehouse", "cluster_by"], [["orders", "1 minute", "OLD_WH", "OLD_INIT", "(id)"]]),
  );
  await existing.createModel(
    model("interactive_table", {
      cluster_by: ["id"],
      target_lag: "2 minutes",
      refresh_warehouse: "WH",
      snowflake_initialization_warehouse: "INIT",
    }),
  );
  assert.ok(existing.statements.some((statement) => /ALTER INTERACTIVE TABLE .* SET TARGET_LAG = '2 minutes'/.test(statement)));
  assert.ok(existing.statements.some((statement) => /WAREHOUSE = WH/.test(statement)));

  const replace = new RecordingAdapter("snowflake");
  replace.metadata = { type: "interactive_table" };
  replace.responses.set("SHOW INTERACTIVE TABLES", result(["name", "cluster_by"], [["orders", "(old_id)"]]));
  await replace.createModel(model("interactive_table", { cluster_by: ["id"] }));
  assert.ok(replace.statements.some((statement) => /^CREATE OR REPLACE INTERACTIVE TABLE/.test(statement)));
});

test("validates Snowflake interactive table settings", async () => {
  const invalid = [
    {},
    { table_format: "iceberg", cluster_by: ["id"] },
    { table_format: "other", cluster_by: ["id"] },
    { transient: true, cluster_by: ["id"] },
    { transient: "yes", cluster_by: ["id"] },
    { cluster_by: 3 },
    { cluster_by: ["id", 3] },
    { cluster_by: [" "] },
    { cluster_by: ["id"], target_lag: 3 },
    { cluster_by: ["id"], target_lag: "1 minute" },
    { cluster_by: ["id"], target_lag: "1 minute", refresh_warehouse: "bad-name" },
    { cluster_by: ["id"], on_configuration_change: "other" },
  ];
  for (const config of invalid) {
    const adapter = new RecordingAdapter("snowflake");
    await assert.rejects(adapter.createModel(model("interactive_table", config)), errorCode("INVALID_MODEL_CONFIG"), JSON.stringify(config));
  }
  const missing = new RecordingAdapter("snowflake");
  missing.metadata = { type: "interactive_table" };
  await assert.rejects(missing.createModel(model("interactive_table", { cluster_by: ["id"] })), errorCode("INTERACTIVE_TABLE_METADATA_NOT_FOUND"));
});

test("creates and refreshes BigQuery materialized views with options", async () => {
  const adapter = new RecordingAdapter("bigquery");
  await adapter.createModel(
    model("materialized_view", {
      enable_refresh: false,
      partition_by: { field: "created_at", data_type: "date", granularity: "month" },
      cluster_by: ["status"],
      description: "Orders' summary",
      labels: { team: "data" },
      resource_tags: { "123/team": "sales" },
      hours_to_expiration: 2,
      kms_key_name: "projects/key",
    }),
  );
  assert.match(adapter.statements[0], /^CREATE MATERIALIZED VIEW/);
  assert.match(adapter.statements[0], /PARTITION BY DATE_TRUNC\(`created_at`, MONTH\)/);
  assert.match(adapter.statements[0], /CLUSTER BY `status`/);
  assert.match(adapter.statements[0], /enable_refresh=FALSE/);
  assert.match(adapter.statements[0], /description='Orders'' summary'/);
  assert.match(adapter.statements[0], /labels=\[\('team', 'data'\)\]/);
  assert.match(adapter.statements[0], /tags=\[\('123\/team', 'sales'\)\]/);
  assert.match(adapter.statements[0], /expiration_timestamp=TIMESTAMP_ADD/);
  assert.match(adapter.statements[0], /kms_key_name='projects\/key'/);
  assert.match(adapter.statements[1], /CALL BQ\.REFRESH_MATERIALIZED_VIEW\('analytics.sales.orders'\)/);
});

test("compares and changes BigQuery materialized view metadata", async () => {
  const existing = new RecordingAdapter("bigquery");
  existing.metadata = { type: "materialized_view" };
  existing.bqTable = {
    materializedView: { enableRefresh: true, refreshIntervalMs: "1800000" },
    description: "old",
    timePartitioning: { field: "created_at", type: "DAY" },
    clustering: { fields: ["status"] },
  };
  const config = { partition_by: { field: "created_at", data_type: "date" }, cluster_by: ["status"], description: "new" };
  await existing.createModel(model("materialized_view", config));
  assert.match(existing.apiCalls[0], /projects\/analytics\/datasets\/sales\/tables\/orders$/);
  assert.match(existing.statements[0], /^ALTER MATERIALIZED VIEW .* SET OPTIONS/);
  assert.match(existing.statements[0], /description='new'/);

  const fail = new RecordingAdapter("bigquery");
  fail.metadata = { type: "materialized_view" };
  fail.bqTable = existing.bqTable;
  await assert.rejects(
    fail.createModel(model("materialized_view", { ...config, on_configuration_change: "fail" })),
    errorCode("MATERIALIZED_VIEW_CONFIGURATION_CHANGED"),
  );

  const replace = new RecordingAdapter("bigquery");
  replace.metadata = { type: "materialized_view" };
  replace.bqTable = existing.bqTable;
  await replace.createModel(model("materialized_view", { ...config, partition_by: { field: "created_at", data_type: "date", granularity: "month" } }));
  assert.deepEqual(replace.drops, [relation]);
  assert.match(replace.statements[0], /^CREATE MATERIALIZED VIEW/);

  const manual = new RecordingAdapter("bigquery");
  manual.metadata = { type: "materialized_view" };
  manual.bqTable = { materializedView: { enableRefresh: false } };
  await manual.createModel(model("materialized_view", { enable_refresh: false }));
  assert.match(manual.statements[0], /^CALL BQ\.REFRESH_MATERIALIZED_VIEW/);
});

test("refreshes a BigQuery materialized view after disabling automatic refresh", async () => {
  const adapter = new RecordingAdapter("bigquery");
  adapter.metadata = { type: "materialized_view" };
  adapter.bqTable = { materializedView: { enableRefresh: true }, description: "Orders" };
  await adapter.createModel(model("materialized_view", { enable_refresh: false, description: "Orders" }));
  assert.equal(adapter.drops.length, 0);
  assert.match(adapter.statements[0], /^ALTER MATERIALIZED VIEW .* SET OPTIONS \(.*enable_refresh=FALSE/);
  assert.match(adapter.statements[1], /^CALL BQ\.REFRESH_MATERIALIZED_VIEW\('analytics\.sales\.orders'\)/);
});

test("compares range partitions and updates BigQuery view options independently", async () => {
  const config = {
    partition_by: { field: "id", data_type: "int64", range: { start: 0, end: 100, interval: 10 } },
    cluster_by: ["status"],
    refresh_interval_minutes: 15,
    max_staleness: "INTERVAL 1 HOUR",
    description: "Orders",
    labels: { team: "data" },
    resource_tags: { "123/team": "sales" },
    kms_key_name: "projects/key",
    hours_to_expiration: 2,
  };
  const state = {
    materializedView: { enableRefresh: true, refreshIntervalMs: "900000" },
    rangePartitioning: { field: "ID", range: { start: "0", end: "100", interval: "10" } },
    clustering: { fields: ["STATUS"] },
    maxStaleness: "0-0 0 1:0:0",
    description: "Orders",
    labels: { team: "data" },
    resourceTags: { "123/team": "sales" },
    encryptionConfiguration: { kmsKeyName: "projects/key" },
    expirationTime: String(Date.now() + 60 * 60 * 1000),
  };
  const existing = () => {
    const adapter = new RecordingAdapter("bigquery");
    adapter.metadata = { type: "materialized_view" };
    adapter.bqTable = state;
    return adapter;
  };
  const unchanged = existing();
  await unchanged.createModel(model("materialized_view", config));
  assert.deepEqual(unchanged.statements, []);
  assert.deepEqual(unchanged.drops, []);

  const options = existing();
  await options.createModel(
    model("materialized_view", { ...config, labels: { team: "finance" }, kms_key_name: "projects/new", hours_to_expiration: undefined }),
  );
  assert.match(options.statements[0], /^ALTER MATERIALIZED VIEW .* SET OPTIONS/);
  assert.match(options.statements[0], /labels=\[\('team', 'finance'\)\]/);
  assert.match(options.statements[0], /kms_key_name='projects\/new'/);
  assert.match(options.statements[0], /expiration_timestamp=NULL/);
  assert.deepEqual(options.drops, []);

  const repartition = existing();
  await repartition.createModel(
    model("materialized_view", { ...config, partition_by: { ...config.partition_by, range: { start: 0, end: 200, interval: 10 } } }),
  );
  assert.deepEqual(repartition.drops, [relation]);
  assert.match(repartition.statements[0], /GENERATE_ARRAY\(0, 200, 10\)/);
});

test("detects individual BigQuery materialized view configuration changes", async () => {
  const config = {
    partition_by: { field: "created_at", data_type: "date" },
    cluster_by: ["status"],
    refresh_interval_minutes: 15,
    max_staleness: "INTERVAL 1 HOUR",
    resource_tags: { "123/team": "sales" },
    hours_to_expiration: 2,
    on_configuration_change: "fail",
  };
  const state = {
    materializedView: { enableRefresh: true, refreshIntervalMs: "900000" },
    timePartitioning: { field: "created_at", type: "DAY" },
    clustering: { fields: ["status"] },
    maxStaleness: "0-0 0 1:0:0",
    resourceTags: { "123/team": "sales" },
    expirationTime: String(Date.now() + 60 * 60 * 1000),
  };
  const existing = (table = state) => {
    const adapter = new RecordingAdapter("bigquery");
    adapter.metadata = { type: "materialized_view" };
    adapter.bqTable = table;
    return adapter;
  };
  await existing().createModel(model("materialized_view", config));
  for (const [changes, table, expected] of [
    [{ enable_refresh: false }, state, "enable_refresh"],
    [{ refresh_interval_minutes: 30 }, state, "refresh_interval_minutes"],
    [{ max_staleness: "INTERVAL 2 HOUR" }, state, "max_staleness"],
    [{ resource_tags: { "123/team": "finance" } }, state, "resource_tags"],
    [{ cluster_by: ["id"] }, state, "cluster_by"],
    [{ hours_to_expiration: undefined }, state, "hours_to_expiration"],
    [{}, { ...state, expirationTime: "invalid" }, "hours_to_expiration"],
    [{}, { ...state, expirationTime: String(Date.now() - 1000) }, "hours_to_expiration"],
    [{}, { ...state, expirationTime: String(Date.now() + 24 * 60 * 60 * 1000) }, "hours_to_expiration"],
  ]) {
    const adapter = existing(table);
    await assert.rejects(adapter.createModel(model("materialized_view", { ...config, ...changes })), (error) => {
      assert.equal(error.code, "MATERIALIZED_VIEW_CONFIGURATION_CHANGED");
      assert.match(error.message, new RegExp(expected));
      return true;
    });
    assert.deepEqual(adapter.statements, []);
    assert.deepEqual(adapter.drops, []);
  }
  const replacement = existing();
  await replacement.createModel(model("materialized_view", { ...config, cluster_by: ["id"], on_configuration_change: "apply" }));
  assert.deepEqual(replacement.drops, [relation]);
  assert.match(replacement.statements[0], /CLUSTER BY `id`/);
});

test("validates BigQuery materialized view settings", async () => {
  const invalid = [
    { on_configuration_change: "ignore" },
    { enable_refresh: "false" },
    { refresh_interval_minutes: 0 },
    { refresh_interval_minutes: 10081 },
    { max_staleness: 3 },
    { max_staleness: "" },
    { partition_by: { field: "day", time_ingestion_partitioning: true } },
    { partition_by: {} },
    { partition_by: { field: "id", data_type: "int64", range: { start: 5, end: 1, interval: 1 } } },
    { cluster_by: 3 },
    { cluster_by: ["x", 3] },
    { cluster_by: [" "] },
    { cluster_by: ["a", "b", "c", "d", "e"] },
    { description: 3 },
    { hours_to_expiration: -1 },
    { kms_key_name: 3 },
    { labels: { team: 3 } },
    { resource_tags: [] },
  ];
  for (const config of invalid) {
    const adapter = new RecordingAdapter("bigquery");
    await assert.rejects(adapter.createModel(model("materialized_view", config)), errorCode("INVALID_MODEL_CONFIG"), JSON.stringify(config));
  }
});

function databricksState(
  adapter,
  { type = "streaming_table", query = sql.slice(0, -1), partitions = [], properties = [], tags = [], schedule = "MANUAL" } = {},
) {
  adapter.metadata = { type };
  const rows = [["View Text", query]];
  if (partitions.length > 0)
    rows.push(["# Partition Information", ""], ["# col_name", ""], ...partitions.map((name) => [name, "STRING"]), ["# Detailed Table Information", ""]);
  rows.push(["Refresh Schedule", schedule]);
  adapter.responses.set("DESCRIBE TABLE EXTENDED", result(["col_name", "data_type"], rows));
  adapter.responses.set("SHOW TBLPROPERTIES", result(["key", "value"], properties));
  adapter.responses.set("SELECT tag_name", result(["tag_name", "tag_value"], tags));
}

test("creates Databricks streaming tables and materialized views with Lakeflow settings", async () => {
  const config = {
    partition_by: ["status"],
    tblproperties: { owner: "analytics" },
    databricks_tags: { team: "data" },
    schedule: { cron: "0 0 * * *", time_zone_value: "UTC" },
  };
  for (const [materialized, createPrefix, tagPrefix] of [
    ["streaming_table", "CREATE STREAMING TABLE", "ALTER TABLE"],
    ["materialized_view", "CREATE OR REPLACE MATERIALIZED VIEW", "ALTER MATERIALIZED VIEW"],
  ]) {
    const adapter = new RecordingAdapter("databricks");
    await adapter.createModel(model(materialized, config));
    assert.ok(adapter.statements[0].startsWith(createPrefix));
    assert.match(adapter.statements[0], /PARTITIONED BY \(status\)/);
    assert.match(adapter.statements[0], /TBLPROPERTIES \('owner' = 'analytics'\)/);
    assert.match(adapter.statements[0], /SCHEDULE CRON '0 0 \* \* \*' AT TIME ZONE 'UTC'/);
    assert.ok(adapter.statements[1].startsWith(tagPrefix));
    assert.match(adapter.statements[1], /SET TAGS \('team' = 'data'\)/);
  }

  const auto = new RecordingAdapter("databricks");
  await auto.createModel(model("streaming_table", { auto_liquid_cluster: true, schedule: { on_update: true, at_most_every: "5 minutes" } }));
  assert.match(auto.statements[0], /CLUSTER BY AUTO/);
  assert.match(auto.statements[0], /TRIGGER ON UPDATE AT MOST EVERY INTERVAL 5 MINUTES/);
  const clustered = new RecordingAdapter("databricks");
  await clustered.createModel(model("materialized_view", { liquid_clustered_by: ["id"], schedule: { every: "1 day" } }));
  assert.match(clustered.statements[0], /CLUSTER BY \(id\)/);
  assert.match(clustered.statements[0], /SCHEDULE EVERY 1 DAYS/);
});

test("applies explicit clustering to new and refreshed Databricks streaming tables", async () => {
  const created = new RecordingAdapter("databricks");
  await created.createModel(model("streaming_table", { liquid_clustered_by: ["id", "status"] }));
  assert.match(created.statements[0], /^CREATE STREAMING TABLE .*CLUSTER BY \(id, status\)/s);

  const changed = new RecordingAdapter("databricks");
  databricksState(changed, { properties: [["clusteringColumns", '["id"]']] });
  await changed.createModel(model("streaming_table", { liquid_clustered_by: ["status"] }));
  assert.ok(changed.statements.some((statement) => /^CREATE OR REFRESH STREAMING TABLE .*CLUSTER BY \(status\)/s.test(statement)));
});

test("compares and updates Databricks streaming table definitions and metadata", async () => {
  const unchanged = new RecordingAdapter("databricks");
  databricksState(unchanged, { partitions: ["status"], properties: [["owner", "analytics"]], tags: [["team", "data"]], schedule: "EVERY 1 DAY" });
  const config = { partition_by: ["status"], tblproperties: { owner: "analytics" }, databricks_tags: { team: "data" }, schedule: { every: "1 day" } };
  await unchanged.createModel(model("streaming_table", config));
  assert.equal(unchanged.statements.length, 3);
  assert.ok(unchanged.statements.every((statement) => /^(DESCRIBE|SHOW|SELECT)/.test(statement)));

  const tagsAndSchedule = new RecordingAdapter("databricks");
  databricksState(tagsAndSchedule, { partitions: ["status"], tags: [["team", "old"]] });
  await tagsAndSchedule.createModel(model("streaming_table", { partition_by: ["status"], databricks_tags: { team: "data" }, schedule: { every: "2 hours" } }));
  assert.ok(tagsAndSchedule.statements.some((statement) => /^ALTER STREAMING TABLE .* ADD SCHEDULE EVERY 2 HOURS/.test(statement)));
  assert.ok(tagsAndSchedule.statements.some((statement) => /^ALTER TABLE .* SET TAGS/.test(statement)));

  const queryChange = new RecordingAdapter("databricks");
  databricksState(queryChange, { query: "SELECT id FROM old_orders" });
  await queryChange.createModel(model("streaming_table", {}));
  assert.ok(queryChange.statements.some((statement) => /^CREATE OR REFRESH STREAMING TABLE/.test(statement)));

  const fail = new RecordingAdapter("databricks");
  databricksState(fail, { query: "SELECT id FROM old_orders" });
  await assert.rejects(fail.createModel(model("streaming_table", { on_configuration_change: "fail" })), errorCode("STREAMING_TABLE_CONFIGURATION_CHANGED"));

  const replace = new RecordingAdapter("databricks");
  databricksState(replace, { partitions: ["id"] });
  await replace.createModel(model("streaming_table", { partition_by: ["status"] }));
  assert.ok(replace.statements.some((statement) => /^ALTER TABLE .* RENAME TO .*__dbt_streaming_table_backup_/.test(statement)));
  assert.ok(replace.statements.some((statement) => /^CREATE STREAMING TABLE/.test(statement)));
  assert.equal(replace.drops.length, 1);
});

test("rebuilds streaming tables when enforced contract columns change", async () => {
  const contract = {
    columns: [
      { name: "id", dataType: "BIGINT" },
      { name: "status", dataType: "VARCHAR" },
    ],
  };
  for (const [targetColumns, changed] of [
    [
      [
        { name: "ID", type: "BIGINT" },
        { name: "status", type: "VARCHAR" },
      ],
      false,
    ],
    [
      [
        { name: "id", type: "INT" },
        { name: "status", type: "VARCHAR" },
      ],
      true,
    ],
    [[{ name: "id", type: "BIGINT" }], true],
  ]) {
    const adapter = new RecordingAdapter("databricks");
    databricksState(adapter);
    adapter.targetColumns = targetColumns;
    await adapter.createModel({ ...model("streaming_table", {}), contractEnforced: true, contract });
    assert.equal(
      adapter.statements.some((statement) => /^CREATE STREAMING TABLE/.test(statement)),
      changed,
    );
    assert.equal(
      adapter.statements.some((statement) => /^REFRESH STREAMING TABLE/.test(statement)),
      !changed,
    );
    if (changed) assert.ok(adapter.statements.some((statement) => /__dbt_streaming_table_backup_/.test(statement)));
  }
});

test("includes enforced contract columns in Databricks materialized views", async () => {
  const contract = {
    columns: [
      { name: "id", dataType: "BIGINT" },
      { name: "status", dataType: "VARCHAR" },
      { name: "created_at", dataType: "TIMESTAMP" },
    ],
  };
  for (const metadata of [null, { type: "view" }]) {
    const adapter = new RecordingAdapter("databricks");
    adapter.metadata = metadata;
    await adapter.createModel({ ...model("materialized_view", { partition_by: ["status"] }), contractEnforced: true, contract });
    const create = adapter.statements.find((statement) => statement.startsWith("CREATE OR REPLACE MATERIALIZED VIEW"));
    assert.ok(create);
    assert.match(create, /`id` BIGINT/);
    assert.match(create, /`status` VARCHAR/);
    assert.match(create, /`created_at` TIMESTAMP/);
    assert.match(create, /PARTITIONED BY \(status\)/);
    assert.match(create, /AS\nSELECT id, status, created_at FROM source_orders/);
  }
});

test("compares Exasol primary key configuration with table and column contracts", async () => {
  for (const constraints of [
    { constraints: [{ type: "primary_key", columns: ["id"] }], columns: [{ name: "id", dataType: "BIGINT" }] },
    { columns: [{ name: "id", dataType: "BIGINT", constraints: [{ type: "primary_key" }] }] },
  ]) {
    const contract = { aliasTypes: false, ...constraints };
    const valid = new RecordingAdapter("exasol");
    valid.sourceColumns = [{ name: "id", type: "BIGINT" }];
    await valid.createModel({ ...model("table", { primary_key_config: ["ID"] }), contractEnforced: true, contract });
    assert.ok(!valid.statements.some((statement) => /ADD PRIMARY KEY/.test(statement)));
    const invalid = new RecordingAdapter("exasol");
    invalid.sourceColumns = valid.sourceColumns;
    invalid.targetColumns = [...valid.sourceColumns, { name: "status", type: "VARCHAR" }];
    await assert.rejects(invalid.createModel({ ...model("table", { primary_key_config: ["status"] }), contractEnforced: true, contract }), {
      code: "INVALID_MODEL_CONFIG",
      message: /must match the primary key/,
    });
  }
});

test("requires Unity Catalog for managed Databricks Iceberg tables", async () => {
  for (const [database, config, message] of [
    ["hive_metastore", {}, /require Unity Catalog/],
    ["analytics", { materialized: "view" }, /do not support "view" models/],
    ["analytics", { location_root: "s3://bucket" }, /location_root requires use_uniform true/],
  ]) {
    const adapter = new RecordingAdapter("databricks");
    await assert.rejects(
      adapter.createModel({ ...model("table", { table_format: "iceberg", use_uniform: false, ...config }), relation: { ...relation, database } }),
      { code: "INVALID_MODEL_CONFIG", message },
    );
  }
});

test("handles Databricks materialized view refresh, changes, and rebuild validation", async () => {
  const refresh = new RecordingAdapter("databricks");
  databricksState(refresh, { type: "materialized_view" });
  await refresh.createModel(model("materialized_view", {}));
  assert.ok(refresh.statements.some((statement) => /^REFRESH MATERIALIZED VIEW/.test(statement)));

  const schedule = new RecordingAdapter("databricks");
  databricksState(schedule, { type: "materialized_view", tags: [["team", "old"]] });
  await schedule.createModel(model("materialized_view", { schedule: { every: "1 day" }, databricks_tags: { team: "data" } }));
  assert.ok(schedule.statements.some((statement) => /^ALTER MATERIALIZED VIEW .* ADD SCHEDULE EVERY 1 DAYS/.test(statement)));
  assert.ok(schedule.statements.some((statement) => /^ALTER MATERIALIZED VIEW .* SET TAGS/.test(statement)));

  const rebuild = new RecordingAdapter("databricks");
  databricksState(rebuild, { type: "materialized_view", query: "SELECT id FROM old_orders" });
  await rebuild.createModel(model("materialized_view", {}));
  assert.ok(rebuild.statements.some((statement) => /^CREATE OR REPLACE MATERIALIZED VIEW/.test(statement)));

  const invalidLocation = new RecordingAdapter("databricks");
  databricksState(invalidLocation, {
    type: "materialized_view",
    query: "SELECT id FROM old_orders",
    properties: [["delta.universalformat.compatibility.location", "s3://old"]],
  });
  await assert.rejects(
    invalidLocation.createModel(model("materialized_view", { tblproperties: { "delta.universalformat.compatibility.location": "s3://new" } })),
    errorCode("MATERIALIZED_VIEW_CONFIGURATION_CHANGED"),
  );
  const invalidPartitions = new RecordingAdapter("databricks");
  databricksState(invalidPartitions, { type: "materialized_view", partitions: ["id"] });
  await assert.rejects(
    invalidPartitions.createModel(
      model("materialized_view", {
        partition_by: ["status"],
        tblproperties: { "delta.universalformat.compatibility.location": "s3://location" },
      }),
    ),
    errorCode("MATERIALIZED_VIEW_CONFIGURATION_CHANGED"),
  );
});

test("reads Databricks definitions from SHOW CREATE and reports missing metadata", async () => {
  const fallback = new RecordingAdapter("databricks");
  fallback.metadata = { type: "streaming_table" };
  fallback.responses.set("DESCRIBE TABLE EXTENDED", result(["name", "value"], []));
  fallback.responses.set("SHOW CREATE TABLE", result(["ddl"], [[`CREATE STREAMING TABLE t AS ${sql}`]]));
  fallback.responses.set("SHOW TBLPROPERTIES", result(["key", "value"], []));
  await fallback.createModel(model("streaming_table", {}));
  assert.ok(fallback.statements.some((statement) => /^SHOW CREATE TABLE/.test(statement)));
  assert.ok(fallback.statements.some((statement) => /^REFRESH STREAMING TABLE/.test(statement)));

  const missing = new RecordingAdapter("databricks");
  missing.metadata = { type: "streaming_table" };
  await assert.rejects(missing.createModel(model("streaming_table", {})), errorCode("STREAMING_TABLE_METADATA_UNAVAILABLE"));
});

test("restores Databricks relations when Lakeflow replacement fails", async () => {
  for (const [materialized, existingType, ddl, relationKind, failureCode] of [
    ["streaming_table", "view", "CREATE STREAMING TABLE", "VIEW", "STREAMING_TABLE_REPLACEMENT_FAILED"],
    ["streaming_table", "dynamic_table", "CREATE STREAMING TABLE", "DYNAMIC TABLE", "STREAMING_TABLE_REPLACEMENT_FAILED"],
    ["materialized_view", "table", "CREATE OR REPLACE MATERIALIZED VIEW", "TABLE", "MATERIALIZED_VIEW_REPLACEMENT_FAILED"],
    ["materialized_view", "view", "CREATE OR REPLACE MATERIALIZED VIEW", "VIEW", "MATERIALIZED_VIEW_REPLACEMENT_FAILED"],
  ]) {
    for (const restoreFails of [false, true]) {
      const adapter = new RecordingAdapter("databricks");
      adapter.metadata = { type: existingType };
      adapter.responses.set(ddl, new Error("creation failed"));
      adapter.responses.set(`ALTER ${relationKind} `, (statement) => {
        if (restoreFails && statement.split(" RENAME TO ")[0].includes("__dbt_")) throw new Error("restore failed");
        return empty;
      });
      await assert.rejects(adapter.createModel(model(materialized, {})), (error) => {
        if (!restoreFails) return error.message === "creation failed";
        return error.code === failureCode && error.cause instanceof AggregateError && error.cause.errors.length === 2;
      });
      assert.equal(adapter.drops.length, 1);
      assert.equal(adapter.statements.filter((statement) => statement.startsWith(`ALTER ${relationKind} `)).length, 2);
    }
  }
});

test("creates and updates Databricks metric views and restores replaced relations on failure", async () => {
  const yaml = "version: 1\nsource: orders\n";
  const create = new RecordingAdapter("databricks");
  await create.createModel({ ...model("metric_view", { databricks_tags: { team: "data" }, tblproperties: { owner: "analytics" } }), sql: yaml });
  assert.match(create.statements[0], /^CREATE OR REPLACE VIEW .* WITH METRICS LANGUAGE YAML AS \$\$/);
  assert.ok(create.statements.some((statement) => /SET TAGS \('team' = 'data'\)/.test(statement)));
  assert.ok(create.statements.some((statement) => /SET TBLPROPERTIES \('owner' = 'analytics'\)/.test(statement)));

  const alter = new RecordingAdapter("databricks");
  alter.metadata = { type: "metric_view" };
  alter.responses.set("DESCRIBE TABLE EXTENDED", result(["key", "value"], [["View Text", "CREATE VIEW v AS $$\nversion: 2\nsource: orders\n$$"]]));
  await alter.createModel({ ...model("metric_view", { view_update_via_alter: true }), sql: yaml });
  assert.ok(alter.statements.some((statement) => /^ALTER VIEW .* AS \$\$/.test(statement)));

  const unchanged = new RecordingAdapter("databricks");
  unchanged.metadata = { type: "metric_view" };
  unchanged.responses.set("DESCRIBE TABLE EXTENDED", result(["key", "value"], [["View Text", yaml]]));
  await unchanged.createModel({ ...model("metric_view", { view_update_via_alter: true }), sql: yaml });
  assert.equal(unchanged.statements.length, 1);

  const failure = new RecordingAdapter("databricks");
  failure.metadata = { type: "table" };
  failure.responses.set("CREATE OR REPLACE VIEW", new Error("create failed"));
  await assert.rejects(failure.createModel({ ...model("metric_view", {}), sql: yaml }), /create failed/);
  assert.ok(failure.statements.some((statement) => /^ALTER TABLE .* RENAME TO/.test(statement)));
  assert.equal(failure.drops.length, 1);
  await assert.rejects(create.createModel({ ...model("metric_view", { view_update_via_alter: "true" }), sql: yaml }), errorCode("INVALID_MODEL_CONFIG"));
});

test("renders BigQuery Iceberg table locations and partition options", async () => {
  const adapter = new RecordingAdapter("bigquery");
  await adapter.createModel(
    model("table", {
      table_format: "iceberg",
      external_volume: "gs://warehouse/",
      base_location_root: "/models/",
      base_location_subpath: "v1",
      connection_id: "project.region.connection",
      partition_by: { field: "created_at", data_type: "timestamp", granularity: "day" },
      cluster_by: ["id", "status"],
      require_partition_filter: true,
      partition_expiration_days: 5,
      hours_to_expiration: 2,
      labels: { team: "sales" },
    }),
  );
  const statement = adapter.statements.find((value) => value.startsWith("CREATE"));
  assert.match(statement, /PARTITION BY TIMESTAMP_TRUNC/);
  assert.match(statement, /CLUSTER BY/);
  assert.match(statement, /WITH CONNECTION/);
  assert.match(statement, /storage_uri='gs:\/\/warehouse\/models\/sales\/orders\/v1'/);
  assert.match(statement, /require_partition_filter=TRUE/);
  assert.match(statement, /partition_expiration_days=5/);
  assert.match(statement, /INTERVAL 2 HOUR/);
  assert.match(statement, /labels=\[\('team', 'sales'\)\]/);
});

test("validates BigQuery table configuration before issuing DDL", async () => {
  for (const config of [
    { table_format: "delta" },
    { lakehouse_catalog: "catalog" },
    { table_format: "iceberg", file_format: "avro" },
    { table_format: "iceberg" },
    { table_format: "iceberg", storage_uri: "s3://bucket/path" },
    { table_format: "iceberg", lakehouse_catalog: "catalog", storage_uri: "gs://bucket/path" },
    { cluster_by: 12 },
    { cluster_by: ["a", "b", "c", "d", "e"] },
    { require_partition_filter: true },
    { partition_expiration_days: 3 },
    { hours_to_expiration: -1 },
    { labels: { team: 1 } },
  ]) {
    const adapter = new RecordingAdapter("bigquery");
    await assert.rejects(adapter.createModel(model("table", config)), errorCode("INVALID_MODEL_CONFIG"), JSON.stringify(config));
    assert.equal(adapter.statements.length, 0);
  }
});

test("renders and validates Snowflake Iceberg table configurations", async () => {
  const adapter = new RecordingAdapter("snowflake");
  await adapter.createModel(
    model("table", {
      table_format: "iceberg",
      external_volume: "my_volume",
      base_location_root: "/models/",
      base_location_subpath: "v1",
      iceberg_version: 3,
      change_tracking: true,
      data_retention_time_in_days: 7,
      max_data_extension_time_in_days: 10,
      storage_serialization_policy: "optimized",
      target_file_size: "64mb",
      table_properties: { owner: "analytics" },
    }),
  );
  const statement = adapter.statements.find((value) => value.startsWith("CREATE"));
  assert.match(statement, /EXTERNAL_VOLUME = 'my_volume'/);
  assert.match(statement, /BASE_LOCATION = 'models\/sales\/orders\/v1'/);
  assert.match(statement, /ICEBERG_VERSION = 3/);
  assert.match(statement, /CHANGE_TRACKING = TRUE/);
  assert.match(statement, /STORAGE_SERIALIZATION_POLICY = OPTIMIZED/);
  assert.match(statement, /TARGET_FILE_SIZE = '64MB'/);
  assert.match(statement, /TABLE_PROPERTIES = \('owner' = 'analytics'\)/);

  const linked = new RecordingAdapter("snowflake");
  await linked.createModel(
    model("table", {
      table_format: "iceberg",
      catalog_type: "glue",
      catalog_database: "linked",
      auto_refresh: false,
      base_location_root: "root",
      iceberg_version: 2,
    }),
  );
  assert.match(
    linked.statements.find((value) => value.startsWith("CREATE")),
    /AUTO_REFRESH = FALSE/,
  );
  for (const [config, code] of [
    [{ table_format: "delta" }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", catalog_type: "unknown" }, "UNSUPPORTED_CATALOG_TYPE"],
    [{ table_format: "iceberg", catalog_type: "glue" }, "INVALID_CATALOG_CONFIG"],
    [{ table_format: "iceberg", catalog_type: "glue", catalog_database: "linked", external_volume: "v" }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", iceberg_version: 1 }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", change_tracking: "yes" }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", data_retention_time_in_days: 91 }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", storage_serialization_policy: "bad" }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", target_file_size: "bad" }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", table_properties: { bad: [] } }, "INVALID_MODEL_CONFIG"],
  ]) {
    const invalid = new RecordingAdapter("snowflake");
    await assert.rejects(invalid.createModel(model("table", config)), errorCode(code), JSON.stringify(config));
  }
});

test("renders and validates linked Snowflake Iceberg catalog settings", async () => {
  const base = { table_format: "iceberg", catalog_type: "iceberg_rest", catalog_database: "linked" };
  const adapter = new RecordingAdapter("snowflake");
  await adapter.createModel(
    model("table", {
      ...base,
      catalog_linked_database_type: "iceberg_rest",
      auto_refresh: true,
      max_data_extension_time_in_days: 12,
      base_location_subpath: "/v2/",
      iceberg_version: 3,
      storage_serialization_policy: "compatible",
      target_file_size: "128mb",
      table_properties: { enabled: false, retries: 3 },
    }),
  );
  const statement = adapter.statements.find((value) => value.startsWith("CREATE"));
  for (const clause of [
    "AUTO_REFRESH = TRUE",
    "MAX_DATA_EXTENSION_TIME_IN_DAYS = 12",
    "BASE_LOCATION = '_dbt/sales/orders/v2'",
    "ICEBERG_VERSION = 3",
    "STORAGE_SERIALIZATION_POLICY = COMPATIBLE",
    "TARGET_FILE_SIZE = '128MB'",
    "TABLE_PROPERTIES = ('enabled' = 'false', 'retries' = '3')",
  ]) {
    assert.ok(statement.includes(clause), clause);
  }
  for (const [settings, code] of [
    [{ catalog_linked_database_type: "unity" }, "INVALID_CATALOG_CONFIG"],
    [{ change_tracking: false }, "INVALID_MODEL_CONFIG"],
    [{ data_retention_time_in_days: 0 }, "INVALID_MODEL_CONFIG"],
    [{ auto_refresh: "true" }, "INVALID_MODEL_CONFIG"],
    [{ max_data_extension_time_in_days: -1 }, "INVALID_MODEL_CONFIG"],
    [{ target_file_size: "1GB" }, "INVALID_MODEL_CONFIG"],
    [{ iceberg_version: 4 }, "INVALID_MODEL_CONFIG"],
    [{ storage_serialization_policy: "other" }, "INVALID_MODEL_CONFIG"],
    [{ table_properties: { "": "value" } }, "INVALID_MODEL_CONFIG"],
  ]) {
    const invalid = new RecordingAdapter("snowflake");
    await assert.rejects(invalid.createModel(model("table", { ...base, ...settings })), errorCode(code), JSON.stringify(settings));
    assert.deepEqual(invalid.statements, []);
  }
});

test("checks Databricks Iceberg runtime support and retries failed capability checks", async () => {
  const adapter = new RecordingAdapter("databricks");
  const versionQuery = "SELECT current_version()";
  const config = { table_format: "iceberg", location_root: "s3://bucket/root/", include_full_name_in_path: true };
  adapter.responses.set(versionQuery, result(["dbr_version", "dbsql_version"], [["14.2", null]]));
  await assert.rejects(adapter.createModel(model("table", config)), errorCode("UNSUPPORTED_DATABRICKS_CAPABILITY"));
  adapter.responses.set(versionQuery, new Error("unavailable"));
  await assert.rejects(adapter.createModel(model("table", config)), errorCode("DATABRICKS_CAPABILITY_CHECK_FAILED"));
  adapter.responses.set(versionQuery, result(["dbr_version", "dbsql_version"], [["14.3", null]]));
  await adapter.createModel(model("table", config));
  const statement = adapter.statements.find((value) => value.startsWith("CREATE"));
  assert.match(statement, /USING DELTA/);
  assert.match(statement, /delta\.enableIcebergCompatV2/);
  assert.match(statement, /LOCATION 's3:\/\/bucket\/root\/analytics\/sales\/orders'/);
  const queries = adapter.statements.filter((value) => value.startsWith(versionQuery)).length;
  await adapter.createModel(model("table", { table_format: "iceberg", use_uniform: false }));
  assert.match(adapter.statements.at(-1), /USING ICEBERG/);
  assert.equal(adapter.statements.filter((value) => value.startsWith(versionQuery)).length, queries);
  for (const invalid of [
    { table_format: "parquet" },
    { table_format: "iceberg", use_uniform: "false" },
    { table_format: "iceberg", use_uniform: false, location_root: "s3://bucket" },
    { table_format: "iceberg", location_root: "s3://bucket", include_full_name_in_path: "yes" },
    { table_format: "iceberg", tblproperties: { bad: [] } },
  ]) {
    await assert.rejects(new RecordingAdapter("databricks").createModel(model("table", invalid)), errorCode("INVALID_MODEL_CONFIG"));
  }
});

test("resolves managed Databricks Iceberg flags with model and project precedence", async () => {
  for (const [projectFlags, userFlags, modelFlags, expected] of [
    [{ use_managed_iceberg: true }, { use_managed_iceberg: false }, {}, "ICEBERG"],
    [{ use_managed_iceberg: false }, { use_managed_iceberg: true }, {}, "DELTA"],
    [{}, { use_managed_iceberg: true }, {}, "ICEBERG"],
    [{ use_managed_iceberg: true }, {}, { use_uniform: true }, "DELTA"],
    [{ use_managed_iceberg: false }, {}, { use_uniform: false }, "ICEBERG"],
  ]) {
    const adapter = new RecordingAdapter("databricks");
    adapter.setProjectFlags(projectFlags, userFlags);
    adapter.responses.set("SELECT current_version()", result(["dbr_version", "dbsql_version"], [["14.3", null]]));
    await adapter.createModel(model("table", { table_format: "iceberg", ...modelFlags }));
    const ddl = adapter.statements.find((statement) => statement.startsWith("CREATE"));
    assert.match(ddl, new RegExp(`USING ${expected}\\b`));
  }
});

test("renders and validates linked Snowflake Iceberg storage options", async () => {
  const config = {
    table_format: "iceberg",
    catalog_type: "iceberg_rest",
    catalog_database: "linked",
    catalog_linked_database_type: "iceberg_rest",
    auto_refresh: true,
    max_data_extension_time_in_days: 12,
    target_file_size: "32mb",
    base_location_root: "/tables/",
    base_location_subpath: "/v2/",
    iceberg_version: 3,
    storage_serialization_policy: "compatible",
    table_properties: { owner: "analytics", enabled: true, version: 2 },
  };
  const adapter = new RecordingAdapter("snowflake");
  await adapter.createModel(model("table", config));
  const statement = adapter.statements.find((value) => value.startsWith("CREATE"));
  for (const expected of [
    "AUTO_REFRESH = TRUE",
    "MAX_DATA_EXTENSION_TIME_IN_DAYS = 12",
    "TARGET_FILE_SIZE = '32MB'",
    "BASE_LOCATION = 'tables/sales/orders/v2'",
    "ICEBERG_VERSION = 3",
    "STORAGE_SERIALIZATION_POLICY = COMPATIBLE",
    "'enabled' = 'true'",
  ])
    assert.ok(statement.includes(expected), expected);
  for (const [changes, code] of [
    [{ catalog_linked_database_type: "other" }, "INVALID_CATALOG_CONFIG"],
    [{ change_tracking: true }, "INVALID_MODEL_CONFIG"],
    [{ data_retention_time_in_days: 2 }, "INVALID_MODEL_CONFIG"],
    [{ auto_refresh: "yes" }, "INVALID_MODEL_CONFIG"],
    [{ max_data_extension_time_in_days: -1 }, "INVALID_MODEL_CONFIG"],
    [{ target_file_size: "1mb" }, "INVALID_MODEL_CONFIG"],
    [{ iceberg_version: 4 }, "INVALID_MODEL_CONFIG"],
    [{ storage_serialization_policy: "unknown" }, "INVALID_MODEL_CONFIG"],
    [{ table_properties: { " ": "value" } }, "INVALID_MODEL_CONFIG"],
  ]) {
    const invalid = new RecordingAdapter("snowflake");
    await assert.rejects(invalid.createModel(model("table", { ...config, ...changes })), errorCode(code));
  }
});

test("renders Snowflake Iceberg defaults and camel case storage settings", async () => {
  for (const [config, fragments] of [
    [{ tableFormat: "iceberg" }, ["EXTERNAL_VOLUME = 'SNOWFLAKE_MANAGED'", "ICEBERG_VERSION = 2"]],
    [
      { tableFormat: "iceberg", externalVolume: "volume", baseLocationSubpath: "v2", changeTracking: false, dataRetentionTimeInDays: 0 },
      ["BASE_LOCATION = '_dbt/sales/orders/v2'", "CHANGE_TRACKING = FALSE", "DATA_RETENTION_TIME_IN_DAYS = 0"],
    ],
    [
      { tableFormat: "iceberg", catalogType: "unity", catalogLinkedDatabase: "linked", baseLocationSubpath: "v3" },
      ["BASE_LOCATION = '_dbt/sales/orders/v3'", "ICEBERG_VERSION = 2"],
    ],
    [{ table_format: "default" }, []],
  ]) {
    const adapter = new RecordingAdapter("snowflake");
    await adapter.createModel(model("table", config));
    const statement = adapter.statements.find((value) => value.startsWith("CREATE"));
    assert.ok(statement);
    for (const fragment of fragments) assert.ok(statement.includes(fragment), fragment);
  }
  const linked = new RecordingAdapter("snowflake");
  await assert.rejects(
    linked.createModel(model("table", { table_format: "iceberg", catalog_type: "unity", catalog_database: "linked", data_retention_time_in_days: 1 })),
    errorCode("INVALID_MODEL_CONFIG"),
  );
});

test("renders BigQuery partition types and Iceberg storage variants", async () => {
  for (const [config, expected] of [
    [{ partition_by: { field: "id", data_type: "int64", range: { start: 0, end: 100, interval: 10 } } }, /RANGE_BUCKET\(`id`, GENERATE_ARRAY\(0, 100, 10\)\)/],
    [
      { partitionBy: { field: "created_at", dataType: "datetime", granularity: "hour" }, clusterBy: "status" },
      /DATETIME_TRUNC\(`created_at`, HOUR\) CLUSTER BY `status`/,
    ],
    [
      { tableFormat: "iceberg", storageUri: "gs://bucket/path", connectionId: "DEFAULT" },
      /WITH CONNECTION DEFAULT OPTIONS\(file_format='PARQUET', table_format='ICEBERG', storage_uri='gs:\/\/bucket\/path'\)/,
    ],
    [{ table_format: "iceberg", lakehouse_catalog: "catalog" }, /OPTIONS\(\)/],
    [{ description: "Owner's table", kmsKeyName: "key", resourceTags: { "123/team": "sales" } }, /description='Owner''s table'.*kms_key_name='key'.*tags=/],
  ]) {
    const adapter = new RecordingAdapter("bigquery");
    await adapter.createModel(model("table", config));
    assert.match(
      adapter.statements.find((statement) => statement.startsWith("CREATE")),
      expected,
      JSON.stringify(config),
    );
  }
});

test("validates BigQuery partition ranges and granularity before writing", async () => {
  for (const partition of [
    { field: "id", data_type: "int64", range: { start: 0, end: 10, interval: 0 } },
    { field: "id", data_type: "int64", range: { start: 5, end: 1, interval: 1 } },
    { field: "id", data_type: "float" },
    { field: "created_at", data_type: "date", granularity: "hour" },
    { field: "created_at", data_type: "date", time_ingestion_partitioning: true },
  ]) {
    const adapter = new RecordingAdapter("bigquery");
    await assert.rejects(adapter.createModel(model("table", { partition_by: partition })), errorCode("INVALID_INCREMENTAL_CONFIG"));
    assert.equal(adapter.statements.length, 0);
  }
});

test("restores the Snowflake warehouse after interactive table creation and failure", async () => {
  for (const fail of [false, true]) {
    const adapter = new RecordingAdapter("snowflake");
    adapter.responses.set("SELECT CURRENT_WAREHOUSE()", result(["warehouse"], [["OLD_WH"]]));
    if (fail) adapter.responses.set("CREATE INTERACTIVE TABLE", new Error("creation failed"));
    const create = () => adapter.createModel(model("interactive_table", { cluster_by: ["id"], snowflake_warehouse: "NEW_WH" }));
    if (fail) await assert.rejects(create(), /creation failed/);
    else await create();
    assert.equal(adapter.statements[0], "SELECT CURRENT_WAREHOUSE()");
    assert.equal(adapter.statements[1], "USE WAREHOUSE NEW_WH");
    assert.equal(adapter.statements.at(-1), 'USE WAREHOUSE "OLD_WH"');
  }

  const unchanged = new RecordingAdapter("snowflake");
  unchanged.responses.set("SELECT CURRENT_WAREHOUSE()", result(["warehouse"], [["NEW_WH"]]));
  await unchanged.createModel(model("interactive_table", { cluster_by: ["id"], snowflake_warehouse: "NEW_WH" }));
  assert.equal(unchanged.statements.filter((statement) => statement.startsWith("USE WAREHOUSE")).length, 0);
});

test("removes Snowflake dynamic table settings and continues when changes are deferred", async () => {
  const apply = new RecordingAdapter("snowflake");
  snowflakeDynamicState(apply);
  await apply.createModel(model("dynamic_table", { snowflake_warehouse: "OLD_WH" }));
  assert.ok(apply.statements.some((statement) => /SET SCHEDULER = DISABLE/.test(statement)));
  assert.ok(apply.statements.some((statement) => /UNSET INITIALIZATION_WAREHOUSE/.test(statement)));
  assert.ok(apply.statements.some((statement) => /UNSET IMMUTABLE WHERE/.test(statement)));
  assert.ok(apply.statements.some((statement) => /DROP CLUSTERING KEY/.test(statement)));
  assert.match(apply.statements.at(-1), /REFRESH$/);

  const deferred = new RecordingAdapter("snowflake");
  snowflakeDynamicState(deferred);
  await deferred.createModel(model("dynamic_table", { snowflake_warehouse: "NEW_WH", target_lag: "2 minutes", on_configuration_change: "continue" }));
  assert.ok(deferred.statements.every((statement) => statement.startsWith("SHOW DYNAMIC TABLES")));
});

test("falls back to SHOW CREATE for Databricks metric view definitions", async () => {
  const yaml = "version: 1\nsource: orders\n";
  const create = (adapter) => adapter.createModel({ ...model("metric_view", { view_update_via_alter: true }), sql: yaml });
  for (const describe of [new Error("describe unavailable"), result(["key", "value"], [["other", "value"]])]) {
    const adapter = new RecordingAdapter("databricks");
    adapter.metadata = { type: "metric_view" };
    adapter.responses.set("DESCRIBE TABLE EXTENDED", describe);
    adapter.responses.set("SHOW CREATE TABLE", result(["definition"], [["CREATE VIEW v AS $$\n" + yaml + "$$"]]));
    await create(adapter);
    assert.equal(adapter.statements.length, 2);
    assert.match(adapter.statements[1], /^SHOW CREATE TABLE/);
  }
  const missing = new RecordingAdapter("databricks");
  missing.metadata = { type: "metric_view" };
  missing.responses.set("DESCRIBE TABLE EXTENDED", new Error("describe unavailable"));
  missing.responses.set("SHOW CREATE TABLE", new Error("show unavailable"));
  await assert.rejects(
    create(missing),
    (error) => error.code === "METRIC_VIEW_METADATA_UNAVAILABLE" && error.cause instanceof AggregateError && error.cause.errors.length === 2,
  );
  const emptyDefinition = new RecordingAdapter("databricks");
  emptyDefinition.metadata = { type: "metric_view" };
  await assert.rejects(create(emptyDefinition), { code: "METRIC_VIEW_METADATA_UNAVAILABLE" });
});

test("renders Exasol view and column documentation with quoted names", async () => {
  const adapter = new RecordingAdapter("exasol");
  await adapter.createModel({
    ...model("view", {}),
    documentation: {
      description: "Order's view",
      columns: [
        { name: "ID", description: "Identifier" },
        { name: "status", quote: true, description: "Order status" },
      ],
    },
  });
  const ddl = adapter.statements.find((statement) => statement.startsWith("CREATE OR REPLACE VIEW"));
  assert.match(ddl, /"id" COMMENT IS 'Identifier'/);
  assert.match(ddl, /"status" COMMENT IS 'Order status'/);
  assert.match(ddl, /"created_at" COMMENT IS ''/);
  assert.match(ddl, /COMMENT IS 'Order''s view'/);
});

test("preserves write errors when rollback and staging cleanup also fail", async () => {
  const snapshotAdapter = new RecordingAdapter("redshift");
  snapshotAdapter.metadata = { type: "table" };
  snapshotAdapter.targetColumns = [...snapshotAdapter.sourceColumns, ...snapshotMetadata];
  const writeError = new Error("snapshot write failed");
  snapshotAdapter.responses.set("INSERT INTO", writeError);
  snapshotAdapter.responses.set("ROLLBACK", new Error("rollback failed"));
  snapshotAdapter.responses.set("DROP TABLE IF EXISTS", new Error("cleanup failed"));
  await assert.rejects(
    snapshotAdapter.createSnapshot(snapshot({ strategy: "timestamp", unique_key: "id", updated_at: "created_at" })),
    (error) => error === writeError,
  );
  assert.ok(snapshotAdapter.statements.includes("ROLLBACK"));
  assert.match(snapshotAdapter.statements.at(-1), /^DROP TABLE IF EXISTS/);

  const incremental = new RecordingAdapter("snowflake");
  incremental.metadata = { type: "table" };
  const insertError = new Error("batch insert failed");
  incremental.responses.set("INSERT INTO", insertError);
  incremental.responses.set("ROLLBACK", new Error("rollback failed"));
  const microbatch = { id: "batch", index: 0, total: 1, eventTime: "created_at", eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" };
  await assert.rejects(
    incremental.createModel({ ...model("incremental", {}), incrementalStrategy: "microbatch", microbatch }),
    (error) => error === insertError,
  );
  assert.equal(incremental.statements.at(-1), "ROLLBACK");
});

test("propagates failures at each warehouse write step", async () => {
  const scenarios = [
    ["snowflake", model("dynamic_table", { snowflake_warehouse: "WH" }), false],
    ["snowflake", { ...model("incremental", {}), incrementalStrategy: "merge", uniqueKey: "id" }, true],
    ["bigquery", model("materialized_view", { enable_refresh: false }), false],
    ["bigquery", { ...model("incremental", { partition_by: "created_at" }), incrementalStrategy: "insert_overwrite" }, true],
    ["databricks", model("streaming_table", { databricks_tags: { team: "data" }, schedule: { every: "1 day" } }), false],
    ["athena", model("table", { table_type: "iceberg", partitioned_by: ["status"] }), false],
  ];
  for (const [type, options, existing] of scenarios) {
    const baseline = new RecordingAdapter(type);
    baseline.profile = { database: "analytics", schema: "sales", target: { s3_staging_dir: "s3://bucket/stage" } };
    if (existing) baseline.metadata = { type: "table" };
    await baseline.createModel(options);
    const writeSteps = baseline.statements.flatMap((statement, index) =>
      /^(CREATE|ALTER|INSERT|MERGE|DELETE|CALL)\b/.test(statement) ? [{ statement, index }] : [],
    );
    assert.ok(writeSteps.length > 0, type);
    for (const { statement, index } of writeSteps) {
      const adapter = new RecordingAdapter(type);
      adapter.profile = baseline.profile;
      if (existing) adapter.metadata = { type: "table" };
      const execute = adapter.execute.bind(adapter);
      const failure = new Error(`write step ${index} failed`);
      let calls = 0;
      adapter.execute = async (...args) => {
        const result = await execute(...args);
        if (calls++ === index) throw failure;
        return result;
      };
      await assert.rejects(
        adapter.createModel(options),
        (error) => error === failure || error.cause === failure || (error.cause instanceof AggregateError && error.cause.errors.includes(failure)),
        `${type}: ${statement.slice(0, 60)}`,
      );
    }
  }
});

test("preserves custom strategy errors when temporary relations cannot be dropped", async () => {
  for (const type of ["snowflake", "databricks"]) {
    const adapter = new RecordingAdapter(type);
    adapter.metadata = { type: "table" };
    adapter.responses.set(type === "databricks" ? "DROP VIEW IF EXISTS" : "DROP TABLE IF EXISTS", new Error("cleanup failed"));
    const renderError = new Error("strategy failed");
    await assert.rejects(
      adapter.createModel({
        ...model("incremental", {}),
        incrementalStrategy: "custom",
        uniqueKey: "id",
        renderIncrementalStrategySql: async () => {
          throw renderError;
        },
      }),
      (error) => error === renderError,
    );
    assert.match(adapter.statements.at(-1), /^DROP (TABLE|VIEW) IF EXISTS/);
  }
});

test("creates ClickHouse materialized views from named queries with shared CTEs", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  await adapter.createModel({
    ...model("materialized_view", { catchup: false, refreshable: { interval: "EVERY 1 HOUR", append: true } }),
    sql: "WITH base AS (SELECT 1 AS id)\n--first:begin\nSELECT id FROM base\n--first:end\n--second:begin\nSELECT id FROM base\n--second:end",
  });
  const views = adapter.statements.filter((statement) => statement.startsWith("CREATE MATERIALIZED VIEW"));
  assert.equal(views.length, 2);
  for (const [index, name] of ["orders_first", "orders_second"].entries()) {
    assert.ok(views[index].includes(name));
    assert.match(views[index], /REFRESH EVERY 1 HOUR APPEND TO .* AS/);
    assert.match(views[index], /WITH base AS \(SELECT 1 AS id\)\nSELECT id FROM base/);
  }
  assert.equal(
    adapter.statements.some((statement) => statement.startsWith("INSERT INTO")),
    false,
  );
});

test("updates ClickHouse materialized views and validates their target and refresh mode", async () => {
  const definition = "CREATE MATERIALIZED VIEW sales.orders_mv REFRESH EVERY 1 HOUR TO sales.orders AS SELECT id FROM old";
  const adapter = new RecordingAdapter("clickhouse");
  adapter.metadata = { type: "table" };
  adapter.responses.set("SELECT create_table_query FROM system.tables", result(["create_table_query"], [[definition]]));
  await adapter.createModel(model("materialized_view", { refreshable: { interval: "EVERY 2 HOURS" } }));
  assert.ok(adapter.statements.some((statement) => /ALTER TABLE .* MODIFY REFRESH EVERY 2 HOURS/.test(statement)));
  assert.ok(adapter.statements.some((statement) => /MODIFY QUERY\nSELECT id, status/.test(statement)));

  for (const [existing, config] of [
    [definition, {}],
    [definition, { refreshable: { interval: "EVERY 2 HOURS", append: true } }],
    ["CREATE MATERIALIZED VIEW sales.orders_mv TO sales.other AS SELECT 1", {}],
  ]) {
    adapter.responses.set("SELECT create_table_query FROM system.tables", result(["create_table_query"], [[existing]]));
    await assert.rejects(adapter.createModel(model("materialized_view", config)), errorCode("INVALID_MATERIALIZATION_STATE"));
  }
});

test("resolves ClickHouse materialized view lookups through relation and profile schemas", async () => {
  const cases = [
    [{ schema: "relation_schema", identifier: "orders" }, undefined, undefined, "relation_schema"],
    [{ database: "database_schema", identifier: "orders" }, undefined, undefined, "database_schema"],
    [{ identifier: "orders" }, "profile_schema", undefined, "profile_schema"],
    [{ identifier: "orders" }, undefined, "profile_database", "profile_database"],
    [{ identifier: "orders" }, undefined, undefined, "default"],
  ];

  for (const [targetRelation, profileSchema, profileDatabase, expectedSchema] of cases) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.metadata = { type: "table" };
    if (profileSchema !== undefined || profileDatabase !== undefined) {
      adapter.profile = { schema: profileSchema, database: profileDatabase, target: {} };
    }
    const definition = `CREATE MATERIALIZED VIEW ${expectedSchema}.orders_mv TO ${expectedSchema}.orders AS SELECT id FROM old`;
    adapter.responses.set("SELECT create_table_query FROM system.tables", result(["create_table_query"], [[definition]]));

    await adapter.createModel({
      ...model("materialized_view", { catchup: false }),
      relation: targetRelation,
      sql: "SELECT id FROM source_orders",
    });

    assert.ok(
      adapter.statements.some((statement) => statement.includes(`database = '${expectedSchema}'`)),
      expectedSchema,
    );
    assert.ok(
      adapter.statements.some((statement) => statement.includes("MODIFY QUERY")),
      expectedSchema,
    );
  }
});

test("validates ClickHouse materialized view markers and refresh settings", async () => {
  for (const [source, config, code] of [
    ["-- materialization_target_table: sales.target\n", {}, "EMPTY_MODEL"],
    ["-- materialization_target_table: sales.target\n;", {}, "EMPTY_MODEL"],
    ["--first:begin\nSELECT 1", {}, "INVALID_MODEL_SQL"],
    ["--first:begin\nSELECT 1\n--second:end", {}, "INVALID_MODEL_SQL"],
    ["--first:begin\nSELECT 1\n--first:end\n--first:begin\nSELECT 2\n--first:end", {}, "INVALID_MODEL_SQL"],
    ["--first:begin\n--first:end", {}, "EMPTY_MODEL"],
    ["WITH base AS (SELECT 1)\n--first:begin\nWITH other AS (SELECT 2) SELECT 2\n--first:end", {}, "INVALID_MODEL_SQL"],
    ["SELECT 1", { catchup: "yes" }, "INVALID_MODEL_CONFIG"],
    ["SELECT 1", { refreshable: true }, "INVALID_MODEL_CONFIG"],
    ["SELECT 1", { refreshable: { interval: "" } }, "INVALID_MODEL_CONFIG"],
    ["SELECT 1", { refreshable: { interval: "EVERY 1 HOUR", randomize: 3 } }, "INVALID_MODEL_CONFIG"],
    ["SELECT 1", { refreshable: { interval: "EVERY 1 HOUR", depends_on: [3] } }, "INVALID_MODEL_CONFIG"],
    ["SELECT 1", { refreshable: { interval: "EVERY 1 HOUR", depends_on: [""] } }, "INVALID_MODEL_CONFIG"],
    ["SELECT 1", { refreshable: { interval: "EVERY 1 HOUR", append: "yes" } }, "INVALID_MODEL_CONFIG"],
    ["SELECT 1", { refreshable: { interval: "EVERY 1 HOUR", depends_on: "missing", depends_on_validation: true } }, "INVALID_MODEL_CONFIG"],
  ]) {
    const adapter = new RecordingAdapter("clickhouse");
    await assert.rejects(adapter.createModel({ ...model("materialized_view", config), sql: source }), errorCode(code), source);
  }
});

test("creates external ClickHouse views and cleans up after catchup fails", async () => {
  const source = "-- materialization_target_table: `sales`.`target`\nSELECT id, status, created_at FROM source_orders";
  for (const fail of [false, true]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.getRelationMetadata = async (target) => (target.identifier === "target" ? { type: "table" } : null);
    const failure = new Error("catchup failed");
    if (fail) adapter.responses.set("INSERT INTO", failure);
    const create = adapter.createModel({ ...model("materialized_view", {}), sql: source });
    if (fail) {
      await assert.rejects(create, (error) => error === failure);
      assert.ok(adapter.statements.some((statement) => /^DROP (?:TABLE|VIEW) IF EXISTS/.test(statement)));
    } else {
      await create;
      assert.match(
        adapter.statements.find((statement) => statement.startsWith("CREATE MATERIALIZED VIEW")),
        /TO `sales`\.`target` AS/,
      );
      assert.match(adapter.statements.at(-1), /^INSERT INTO `sales`\.`target`/);
    }
  }
});

test("restores ClickHouse views and target after a failed full refresh", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.metadata = { type: "table" };
  const definitions = ["first", "second"].map((name) => `CREATE MATERIALIZED VIEW sales.orders_${name} TO sales.orders AS SELECT 1 AS id`);
  adapter.responses.set("SELECT create_table_query FROM system.tables", (statement) => {
    const index = statement.includes("orders_first") ? 0 : 1;
    return result(["create_table_query"], [[definitions[index]]]);
  });
  const execute = adapter.execute.bind(adapter);
  const failure = new Error("second view failed");
  adapter.execute = async (statement, options) => {
    const response = await execute(statement, options);
    if (statement.startsWith("CREATE MATERIALIZED VIEW IF NOT EXISTS") && statement.includes("orders_second")) throw failure;
    return response;
  };
  await assert.rejects(
    adapter.createModel({
      ...model("materialized_view", { catchup: false }),
      fullRefresh: true,
      sql: "--first:begin\nSELECT 1 AS id\n--first:end\n--second:begin\nSELECT 2 AS id\n--second:end",
    }),
    (error) => error === failure,
  );
  for (const definition of definitions) assert.ok(adapter.statements.includes(definition));
  assert.ok(adapter.drops.some((target) => target.identifier === "orders"));
  assert.ok(adapter.statements.filter((statement) => statement.startsWith("RENAME TABLE")).length >= 3);
});

test("restores only dropped ClickHouse views when a later drop fails", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.metadata = { type: "table" };
  const definitions = ["first", "second"].map((name) => `CREATE MATERIALIZED VIEW sales.orders_${name} TO sales.orders AS SELECT 1 AS id`);
  adapter.responses.set("SELECT create_table_query FROM system.tables", (statement) => {
    return result(["create_table_query"], [[definitions[statement.includes("orders_first") ? 0 : 1]]]);
  });
  const execute = adapter.execute.bind(adapter);
  const failure = new Error("second drop failed");
  let firstDrops = 0;
  adapter.execute = async (statement, options) => {
    const response = await execute(statement, options);
    if (/^DROP (VIEW|TABLE) IF EXISTS/.test(statement) && statement.includes("orders_second")) throw failure;
    if (/^DROP (VIEW|TABLE) IF EXISTS/.test(statement) && statement.includes("orders_first") && ++firstDrops > 1) throw new Error("cleanup failed");
    if (statement === definitions[0]) throw new Error("restore failed");
    return response;
  };
  await assert.rejects(
    adapter.createModel({
      ...model("materialized_view", { catchup: false }),
      fullRefresh: true,
      sql: "--first:begin\nSELECT 1 AS id\n--first:end\n--second:begin\nSELECT 2 AS id\n--second:end",
    }),
    (error) => error === failure,
  );
  assert.ok(adapter.statements.includes(definitions[0]));
  assert.equal(adapter.statements.includes(definitions[1]), false);
  assert.ok(firstDrops > 1);
});

test("promotes ClickHouse legacy incrementals using the database engine", async () => {
  for (const [engine, atomic] of [
    ["Atomic", true],
    ["Ordinary", false],
    [new Error("metadata unavailable"), false],
  ]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.metadata = { type: "table" };
    adapter.responses.set("SELECT engine FROM system.databases", engine instanceof Error ? engine : result(["engine"], [[engine]]));
    await adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "legacy", uniqueKey: "id" });
    assert.ok(adapter.statements.some((statement) => /INSERT INTO .*intermediate[\s\S]*NOT IN/.test(statement)));
    assert.ok(adapter.statements.some((statement) => /INSERT INTO .*intermediate[\s\S]*SELECT .*new_data/.test(statement)));
    assert.equal(
      adapter.statements.some((statement) => statement.startsWith("EXCHANGE TABLES")),
      atomic,
    );
    assert.equal(adapter.statements.filter((statement) => statement.startsWith("RENAME TABLE")).length, atomic ? 0 : 2);
    assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*new_data/.test(statement)));
  }
});

test("keeps the legacy ClickHouse backup when promotion and restoration fail", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.metadata = { type: "table" };
  adapter.responses.set("SELECT engine FROM system.databases", result(["engine"], [["Ordinary"]]));
  const failure = new Error("promotion failed");
  const renames = [];
  adapter.renameRelation = async (from, to) => {
    renames.push([from.identifier, to.identifier]);
    if (from.identifier.includes("intermediate")) throw failure;
    if (from.identifier.includes("backup")) throw new Error("restoration failed");
  };
  await assert.rejects(adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "legacy", uniqueKey: "id" }), (error) => error === failure);
  assert.equal(renames.length, 3);
  assert.ok(renames[2][0].includes("backup"));
  assert.equal(
    adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*backup/.test(statement)),
    false,
  );
  assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*intermediate/.test(statement)));
});

test("preserves ClickHouse incremental results and errors when staging cleanup fails", async () => {
  for (const strategy of ["delete+insert", "insert_overwrite", "legacy"]) {
    for (const failWrite of [false, true]) {
      const adapter = new RecordingAdapter("clickhouse");
      adapter.metadata = { type: "table" };
      adapter.clickhouseHasLightweightDeletes = true;
      adapter.responses.set("SELECT engine FROM system.databases", result(["engine"], [["Ordinary"]]));
      const execute = adapter.execute.bind(adapter);
      const writeError = new Error("write failed");
      let cleanupAttempts = 0;
      adapter.execute = async (statement, options) => {
        const response = await execute(statement, options);
        if (statement.startsWith("DROP TABLE IF EXISTS")) {
          cleanupAttempts++;
          throw new Error("cleanup failed");
        }
        if (failWrite && statement.startsWith("CREATE TABLE ") && statement.includes("new_data")) throw writeError;
        return response;
      };
      const creation = adapter.createModel({
        ...model("incremental", { partition_by: "created_at" }),
        incrementalStrategy: strategy,
        ...(strategy === "insert_overwrite" ? {} : { uniqueKey: "id" }),
      });
      if (failWrite) await assert.rejects(creation, (error) => error === writeError);
      else await creation;
      assert.ok(cleanupAttempts > 0, strategy);
    }
  }
});

test("preserves the ClickHouse materialized view error when staged cleanup fails", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.metadata = { type: "table" };
  const failure = new Error("view creation failed");
  adapter.responses.set("CREATE MATERIALIZED VIEW", failure);
  const drop = adapter.dropRelation.bind(adapter);
  let cleanupAttempts = 0;
  adapter.dropRelation = async (target) => {
    await drop(target);
    if (target.identifier.includes("mv_target")) {
      cleanupAttempts++;
      throw new Error("cleanup failed");
    }
  };
  await assert.rejects(adapter.createModel({ ...model("materialized_view", { catchup: false }), fullRefresh: true }), (error) => error === failure);
  assert.equal(cleanupAttempts, 1);
});

test("runs ClickHouse distributed incremental strategies and cleans staging tables", async () => {
  for (const [strategy, config, uniqueKey, expected] of [
    ["append", {}, undefined, /^INSERT INTO `sales`\.`orders`/],
    ["legacy", {}, "id", /^INSERT INTO .*distributed_intermediate[\s\S]*NOT IN/],
    ["delete+insert", { incremental_predicates: ["id > 0"] }, "id", /^DELETE FROM .* WHERE .*id.*AND \(id > 0\)/],
    ["insert_overwrite", { partition_by: "created_at" }, undefined, /^ALTER TABLE .* REPLACE PARTITION ID 'p1'/],
  ]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { schema: "sales", database: "analytics", target: { cluster: "cluster_a", custom_settings: { insert_distributed_sync: 1 } } };
    adapter.metadata = { type: "table" };
    adapter.clickhouseHasLightweightDeletes = true;
    adapter.responses.set("SELECT DISTINCT partition_id FROM cluster", result(["partition_id"], [["p1"], ["p1"], [null]]));
    await adapter.createModel({ ...model("distributed_incremental", config), incrementalStrategy: strategy, ...(uniqueKey ? { uniqueKey } : {}) });
    assert.ok(
      adapter.statements.some((statement) => expected.test(statement)),
      strategy,
    );
    if (strategy !== "append")
      assert.ok(
        adapter.statements.some((statement) => /^DROP TABLE IF EXISTS/.test(statement)),
        strategy,
      );
    if (strategy === "insert_overwrite") assert.equal(adapter.statements.filter((statement) => expected.test(statement)).length, 1);
  }
});

test("refreshes the distributed table after synchronizing local columns", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.profile = { schema: "sales", target: { cluster: "cluster_a", custom_settings: { insert_distributed_sync: 1 } } };
  adapter.metadata = { type: "table" };
  adapter.getColumnsInRelation = async () =>
    adapter.statements.some((statement) => statement.includes("ADD COLUMN")) ? adapter.sourceColumns : [adapter.sourceColumns[0]];
  await adapter.createModel({ ...model("distributed_incremental", {}), incrementalStrategy: "append", onSchemaChange: "append_new_columns" });
  const alter = adapter.statements.findIndex((statement) => statement.includes("ADD COLUMN"));
  const refresh = adapter.statements.findIndex((statement) => /^CREATE OR REPLACE TABLE .* ENGINE = Distributed\(/.test(statement));
  const insert = adapter.statements.findIndex((statement) => statement.startsWith("INSERT INTO"));
  assert.ok(alter >= 0 && refresh > alter && insert > refresh, adapter.statements.join("\n"));
});

test("chooses ClickHouse distributed defaults from keys and delete capabilities", async () => {
  for (const [uniqueKey, lightweight, config, expected] of [
    [undefined, false, {}, /^INSERT INTO `sales`\.`orders`/],
    ["id", false, {}, /NOT IN \(SELECT `id`/],
    ["id", true, {}, /^DELETE FROM /],
    ["id", true, { inserts_only: true }, /^INSERT INTO `sales`\.`orders`/],
  ]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { schema: "sales", target: { cluster: "cluster_a", custom_settings: { insert_distributed_sync: 1 } } };
    adapter.metadata = { type: "table" };
    adapter.clickhouseHasLightweightDeletes = lightweight;
    adapter.clickhouseUsesLightweightDeletes = lightweight;
    await adapter.createModel({ ...model("distributed_incremental", config), incrementalStrategy: "default", ...(uniqueKey ? { uniqueKey } : {}) });
    assert.ok(
      adapter.statements.some((statement) => expected.test(statement)),
      `${uniqueKey}, ${lightweight}, ${JSON.stringify(config)}`,
    );
  }
});

test("restores distributed local tables when publishing the proxy fails", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.profile = { schema: "sales", target: { cluster: "cluster_a", custom_settings: { insert_distributed_sync: 1 } } };
  adapter.metadata = { type: "table" };
  const failure = new Error("proxy creation failed");
  const execute = adapter.execute.bind(adapter);
  adapter.execute = async (statement, options) => {
    const response = await execute(statement, options);
    if (/^CREATE OR REPLACE TABLE.*`orders`.*ENGINE = Distributed/.test(statement)) throw failure;
    if (/^DROP TABLE IF EXISTS/.test(statement)) throw new Error("cleanup failed");
    return response;
  };
  await assert.rejects(adapter.createModel(model("distributed_table", {})), (error) => error === failure);
  const renames = adapter.statements.filter((statement) => statement.startsWith("RENAME TABLE"));
  assert.equal(renames.length, 4);
  assert.match(renames[0], /orders_local.*distributed_backup/);
  assert.match(renames[1], /distributed_new_data.*orders_local/);
  assert.match(renames[2], /orders_local.*distributed_new_data/);
  assert.match(renames[3], /distributed_backup.*orders_local/);
});

test("preserves the proxy error when distributed table restoration also fails", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.profile = { schema: "sales", target: { cluster: "cluster_a", custom_settings: { insert_distributed_sync: 1 } } };
  adapter.metadata = { type: "table" };
  const failure = new Error("proxy creation failed");
  const execute = adapter.execute.bind(adapter);
  let restoring = false;
  const failedRenames = [];
  adapter.execute = async (statement, options) => {
    const response = await execute(statement, options);
    if (/^CREATE OR REPLACE TABLE.*`orders`.*ENGINE = Distributed/.test(statement)) {
      restoring = true;
      throw failure;
    }
    if (restoring && statement.startsWith("RENAME TABLE")) {
      failedRenames.push(statement);
      throw new Error("restore failed");
    }
    return response;
  };
  await assert.rejects(adapter.createModel(model("distributed_table", {})), (error) => error === failure);
  assert.equal(failedRenames.length, 2);
  assert.match(failedRenames[0], /orders_local.*distributed_new_data/);
  assert.match(failedRenames[1], /distributed_backup.*orders_local/);
});

test("propagates distributed write failures while cleaning temporary tables", async () => {
  const scenarios = [
    model("distributed_table", {}),
    { ...model("distributed_incremental", {}), incrementalStrategy: "legacy", uniqueKey: "id" },
    { ...model("distributed_incremental", { incremental_predicates: ["id > 0"] }), incrementalStrategy: "delete+insert", uniqueKey: "id" },
    { ...model("distributed_incremental", { partition_by: "created_at" }), incrementalStrategy: "insert_overwrite" },
  ];
  function createAdapter() {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { schema: "sales", target: { cluster: "cluster_a", custom_settings: { insert_distributed_sync: 1 } } };
    adapter.metadata = { type: "table" };
    adapter.clickhouseHasLightweightDeletes = true;
    adapter.responses.set("SELECT DISTINCT partition_id FROM cluster", result(["partition_id"], [["p1"]]));
    return adapter;
  }
  for (const options of scenarios) {
    const baseline = createAdapter();
    await baseline.createModel(options);
    const writes = baseline.statements.flatMap((statement, index) => (/^(CREATE|INSERT|DELETE|ALTER|RENAME)\b/.test(statement) ? [index] : []));
    assert.ok(writes.length > 0);
    for (const index of writes) {
      const adapter = createAdapter();
      const execute = adapter.execute.bind(adapter);
      const failure = new Error(`distributed write ${index} failed`);
      let calls = 0;
      adapter.execute = async (...args) => {
        const response = await execute(...args);
        if (calls++ === index) throw failure;
        return response;
      };
      await assert.rejects(adapter.createModel(options), (error) => error === failure, `${options.materialized}: ${index}`);
      assert.ok(adapter.statements.some((statement) => statement.startsWith("DROP TABLE IF EXISTS")));
    }
  }
});

test("validates ClickHouse distributed settings before writing", async () => {
  for (const [profile, config, options, code] of [
    [{}, {}, {}, "INVALID_DISTRIBUTED_MATERIALIZATION"],
    [{ cluster: "c", custom_settings: { insert_distributed_sync: 1 } }, { disable_on_cluster: true }, {}, "INVALID_DISTRIBUTED_MATERIALIZATION"],
    [{ cluster: "c" }, {}, {}, "INVALID_DISTRIBUTED_MATERIALIZATION"],
    [{ cluster: "c", custom_settings: { insert_distributed_sync: 1 } }, {}, { incrementalStrategy: "merge" }, "UNSUPPORTED_INCREMENTAL_STRATEGY"],
    [{ cluster: "c", custom_settings: { insert_distributed_sync: 1 } }, {}, { incrementalStrategy: "legacy" }, "INVALID_INCREMENTAL_CONFIG"],
    [
      { cluster: "c", custom_settings: { insert_distributed_sync: 1 } },
      {},
      { incrementalStrategy: "delete+insert", uniqueKey: "id" },
      "UNSUPPORTED_INCREMENTAL_STRATEGY",
    ],
    [{ cluster: "c", custom_settings: { insert_distributed_sync: 1 } }, {}, { incrementalStrategy: "insert_overwrite" }, "INVALID_INCREMENTAL_CONFIG"],
    [{ cluster: "c", custom_settings: { insert_distributed_sync: 1 } }, {}, { onSchemaChange: "unknown" }, "UNSUPPORTED_SCHEMA_CHANGE_MODE"],
  ]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { schema: "sales", target: profile };
    await assert.rejects(adapter.createModel({ ...model("distributed_incremental", config), ...options }), errorCode(code));
    assert.equal(
      adapter.statements.some((statement) => /^(CREATE|ALTER|INSERT|DELETE)/.test(statement)),
      false,
    );
  }
});

test("rejects custom strategies and missing keys for ClickHouse distributed incrementals", async () => {
  for (const [options, expected] of [
    [{ renderIncrementalStrategySql: async () => "SELECT 1" }, /custom incremental strategy macros/],
    [{ incrementalStrategy: "legacy", uniqueKey: "missing" }, /must exist in the model query and target table/],
    [{ incrementalStrategy: "insert_overwrite", uniqueKey: "id" }, /does not support unique_key/],
    [{ incrementalStrategy: "append", modelConfig: { incremental_predicates: ["id > 1"] } }, /only supported with delete\+insert/],
  ]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { schema: "sales", target: { cluster: "c", custom_settings: { insert_distributed_sync: 1 } } };
    adapter.metadata = { type: "table" };
    await assert.rejects(adapter.createModel({ ...model("distributed_incremental", { partition_by: "created_at" }), ...options }), expected);
    assert.equal(
      adapter.statements.some((statement) => /^(INSERT|ALTER|DELETE|CREATE)/.test(statement)),
      false,
    );
  }
});

test("warns when an interactive table has an initialization warehouse without a target lag", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  const adapter = new RecordingAdapter("snowflake");
  await adapter.createModel(model("interactive_table", { cluster_by: ["id"], snowflake_initialization_warehouse: "INIT_WH" }));
  assert.ok(warnings.some((message) => message.includes("snowflake_initialization_warehouse is ignored")));
  const ddl = adapter.statements.find((statement) => statement.startsWith("CREATE INTERACTIVE TABLE"));
  assert.ok(ddl);
  assert.doesNotMatch(ddl, /INIT_WH/);
});

test("removes a newly created ClickHouse view when its catchup query has no columns", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.sourceColumns = [];
  adapter.getRelationMetadata = async (target) => (target.identifier === "target" ? { type: "table" } : null);
  await assert.rejects(
    adapter.createModel({
      ...model("materialized_view", {}),
      sql: "-- materialization_target_table: sales.target\nSELECT * FROM source_orders",
    }),
    errorCode("EMPTY_MODEL"),
  );
  assert.ok(adapter.statements.some((statement) => statement.startsWith("CREATE MATERIALIZED VIEW")));
  assert.ok(adapter.statements.some((statement) => /^DROP (?:VIEW|TABLE) IF EXISTS/.test(statement)));
  assert.equal(
    adapter.statements.some((statement) => statement.startsWith("INSERT INTO")),
    false,
  );
});

test("repopulates ClickHouse tables from managed views during full refresh", async () => {
  for (const engine of ["Atomic", "Ordinary"]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { schema: "sales", target: { database_engine: engine } };
    adapter.responses.set(
      "SELECT name, as_select, create_table_query",
      result(
        ["name", "as_select", "create_table_query"],
        [
          ["orders_mv", "SELECT id FROM source_orders", "CREATE MATERIALIZED VIEW sales.orders_mv TO sales.orders AS SELECT id FROM source_orders"],
          ["unmanaged", "SELECT 1", "CREATE MATERIALIZED VIEW sales.unmanaged TO sales.orders AS SELECT 1"],
        ],
      ),
    );
    await adapter.createModel({
      ...model("table", { repopulate_from_mvs_on_full_refresh: true }),
      fullRefresh: true,
      clickhouseManagedMaterializedViews: [{ schema: "sales", name: "orders_mv" }],
    });
    assert.ok(adapter.statements.some((statement) => /INSERT INTO .*mv_repopulate[\s\S]*SELECT id FROM source_orders/.test(statement)));
    assert.equal(
      adapter.statements.some((statement) => statement.startsWith("EXCHANGE TABLES")),
      engine === "Atomic",
    );
    assert.equal(
      adapter.statements.some((statement) => statement.startsWith("RENAME TABLE")),
      engine === "Ordinary",
    );
    assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*mv_repopulate/.test(statement)));
  }
});

test("uses relation, profile, and default database fallbacks for managed ClickHouse views", async () => {
  const cases = [
    [{ schema: "relation_schema", identifier: "orders" }, undefined, undefined, "relation_schema", true],
    [{ database: "database_schema", identifier: "orders" }, undefined, undefined, "database_schema", true],
    [{ identifier: "orders" }, "profile_schema", undefined, "profile_schema", true],
    [{ identifier: "orders" }, undefined, "profile_database", "profile_database", true],
    [{ identifier: "orders" }, undefined, undefined, "default", false],
  ];

  for (const [targetRelation, profileSchema, profileDatabase, expectedDatabase, supportsExchange] of cases) {
    const adapter = new RecordingAdapter("clickhouse");
    if (supportsExchange) {
      adapter.profile = { schema: profileSchema, database: profileDatabase, target: { database_engine: "Atomic" } };
    }
    const definition = `CREATE MATERIALIZED VIEW ${expectedDatabase}.orders_mv TO ${expectedDatabase}.orders AS SELECT id FROM source_orders`;
    adapter.responses.set(
      "SELECT name, as_select, create_table_query",
      result(["name", "as_select", "create_table_query"], [["orders_mv", "SELECT id FROM source_orders", definition]]),
    );

    await adapter.createModel({
      ...model("table", { repopulate_from_mvs_on_full_refresh: true }),
      relation: targetRelation,
      fullRefresh: true,
      clickhouseManagedMaterializedViews: [{ schema: expectedDatabase, name: "orders_mv" }],
    });

    assert.ok(
      adapter.statements.some((statement) => statement.includes(`database = '${expectedDatabase}'`)),
      expectedDatabase,
    );
    assert.equal(
      adapter.statements.some((statement) => statement.startsWith("EXCHANGE TABLES")),
      supportsExchange,
      expectedDatabase,
    );
    assert.ok(adapter.statements.some((statement) => statement.startsWith("INSERT INTO") && statement.includes("SELECT id FROM source_orders")));
  }
});

test("recovers managed ClickHouse view queries from definitions and ignores unrelated views", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.profile = { schema: "sales", target: { database_engine: "Atomic" } };
  adapter.responses.set("SELECT engine FROM system.databases", new Error("metadata unavailable"));
  adapter.responses.set(
    "SELECT name, as_select, create_table_query",
    result(
      ["name", "as_select", "create_table_query"],
      [
        ["orders_mv", "", "CREATE MATERIALIZED VIEW `sales`.`orders_mv` TO `sales`.`orders` AS SELECT id FROM source_orders"],
        ["other", "SELECT 1", "CREATE MATERIALIZED VIEW sales.other TO sales.orders AS SELECT 1"],
        ["wrong_target", "SELECT 2", "CREATE MATERIALIZED VIEW sales.wrong_target TO sales.other AS SELECT 2"],
        ["missing", "SELECT 3", ""],
      ],
    ),
  );
  await adapter.createModel({
    ...model("table", { repopulate_from_mvs_on_full_refresh: true }),
    fullRefresh: true,
    clickhouseManagedMaterializedViews: ["orders_mv", "wrong_target", "missing"].map((name) => ({ schema: "sales", name })),
  });
  const inserts = adapter.statements.filter((statement) => statement.startsWith("INSERT INTO") && statement.includes("SELECT id FROM source_orders"));
  assert.equal(inserts.length, 1);
  assert.match(inserts[0], /SELECT id FROM source_orders/);
  assert.ok(adapter.statements.some((statement) => statement.startsWith("EXCHANGE TABLES")));
});

test("rejects unreadable or incompatible managed ClickHouse view queries before promotion", async () => {
  for (const [definition, columns, code] of [
    ["CREATE MATERIALIZED VIEW sales.orders_mv TO sales.orders AS", undefined, "INVALID_MATERIALIZATION_STATE"],
    ["CREATE MATERIALIZED VIEW sales.orders_mv TO sales.orders AS SELECT id FROM src", [], "EMPTY_MODEL"],
    ["CREATE MATERIALIZED VIEW sales.orders_mv TO sales.orders AS SELECT id FROM src", [{ name: "unknown", type: "INT" }], "INVALID_MATERIALIZATION_STATE"],
  ]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.responses.set("SELECT name, as_select, create_table_query", result(["name", "as_select", "create_table_query"], [["orders_mv", "", definition]]));
    if (columns !== undefined) adapter.getColumnsInQuery = async () => columns;
    await assert.rejects(
      adapter.createModel({
        ...model("table", { repopulate_from_mvs_on_full_refresh: true }),
        fullRefresh: true,
        clickhouseManagedMaterializedViews: [{ schema: "sales", name: "orders_mv" }],
      }),
      errorCode(code),
    );
    assert.equal(
      adapter.statements.some((statement) => /^(EXCHANGE|RENAME) TABLE/.test(statement)),
      false,
    );
    assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*mv_repopulate/.test(statement)));
  }
});

test("keeps the ClickHouse backup when restoring a full refresh fails", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.profile = { schema: "sales", target: { database_engine: "Ordinary" } };
  adapter.responses.set(
    "SELECT name, as_select, create_table_query",
    result(
      ["name", "as_select", "create_table_query"],
      [["orders_mv", "SELECT id FROM source_orders", "CREATE MATERIALIZED VIEW sales.orders_mv TO sales.orders AS SELECT id FROM source_orders"]],
    ),
  );
  const failure = new Error("promotion failed");
  const renames = [];
  adapter.renameRelation = async (from, to) => {
    renames.push([from.identifier, to.identifier]);
    if (from.identifier.includes("mv_repopulate")) throw failure;
    if (from.identifier.includes("mv_backup")) throw new Error("restore failed");
  };
  await assert.rejects(
    adapter.createModel({
      ...model("table", { repopulate_from_mvs_on_full_refresh: true }),
      fullRefresh: true,
      clickhouseManagedMaterializedViews: [{ schema: "sales", name: "orders_mv" }],
    }),
    (error) => error === failure,
  );
  assert.equal(renames.length, 3);
  assert.ok(renames[2][0].includes("mv_backup"));
  assert.equal(
    adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*mv_backup/.test(statement)),
    false,
  );
  assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*mv_repopulate/.test(statement)));
});

test("preserves ClickHouse refresh outcomes when temporary table cleanup fails", async () => {
  for (const insertFails of [false, true]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { schema: "sales", target: { database_engine: "Ordinary" } };
    adapter.responses.set(
      "SELECT name, as_select, create_table_query",
      result(
        ["name", "as_select", "create_table_query"],
        [["orders_mv", "SELECT id FROM source_orders", "CREATE MATERIALIZED VIEW sales.orders_mv TO sales.orders AS SELECT id FROM source_orders"]],
      ),
    );
    const failure = new Error("repopulation failed");
    const execute = adapter.execute.bind(adapter);
    adapter.execute = async (statement, options) => {
      const response = await execute(statement, options);
      if (insertFails && /^INSERT INTO .*mv_repopulate/.test(statement)) throw failure;
      if (/^DROP TABLE IF EXISTS .*mv_(?:repopulate|backup)/.test(statement)) throw new Error("cleanup failed");
      return response;
    };
    const refresh = adapter.createModel({
      ...model("table", { repopulate_from_mvs_on_full_refresh: true }),
      fullRefresh: true,
      clickhouseManagedMaterializedViews: [{ schema: "sales", name: "orders_mv" }],
    });
    if (insertFails) await assert.rejects(refresh, (error) => error === failure);
    else await refresh;
    assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*mv_repopulate/.test(statement)));
    if (!insertFails) {
      assert.equal(adapter.statements.filter((statement) => /^DROP TABLE IF EXISTS .*mv_backup/.test(statement)).length, 2);
    }
  }
});

test("preserves the initial error when creating ClickHouse materialized views and cleanup fails", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  const failure = new Error("second view failed");
  const execute = adapter.execute.bind(adapter);
  adapter.execute = async (statement, options) => {
    const response = await execute(statement, options);
    if (statement.startsWith("CREATE MATERIALIZED VIEW") && statement.includes("orders_second")) throw failure;
    if (/^DROP (VIEW|TABLE) IF EXISTS/.test(statement)) throw new Error("view cleanup failed");
    return response;
  };
  adapter.dropRelation = async (target) => {
    adapter.drops.push(target);
    throw new Error("table cleanup failed");
  };
  await assert.rejects(
    adapter.createModel({
      ...model("materialized_view", { catchup: false }),
      sql: "--first:begin\nSELECT 1 AS id\n--first:end\n--second:begin\nSELECT 2 AS id\n--second:end",
    }),
    (error) => error === failure,
  );
  for (const name of ["orders_first", "orders_second"]) {
    assert.ok(adapter.statements.some((statement) => statement.startsWith("DROP VIEW") && statement.includes(name)));
    assert.ok(adapter.statements.some((statement) => statement.startsWith("DROP TABLE") && statement.includes(name)));
  }
  assert.deepEqual(adapter.drops, [relation]);
});

test("preserves ClickHouse promotion errors when restoring and cleaning up also fail", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.metadata = { type: "table" };
  const definition = "CREATE MATERIALIZED VIEW sales.orders_first TO sales.orders AS SELECT 1 AS id";
  adapter.responses.set("SELECT create_table_query FROM system.tables", result(["create_table_query"], [[definition]]));
  const failure = new Error("view creation failed");
  const execute = adapter.execute.bind(adapter);
  let droppingForCleanup = false;
  adapter.execute = async (statement, options) => {
    const response = await execute(statement, options);
    if (statement.startsWith("CREATE MATERIALIZED VIEW IF NOT EXISTS")) {
      droppingForCleanup = true;
      throw failure;
    }
    if (statement === definition || (droppingForCleanup && /^DROP (VIEW|TABLE) IF EXISTS/.test(statement))) throw new Error("cleanup failed");
    return response;
  };
  const renames = [];
  adapter.renameRelation = async (from, to) => {
    renames.push([from.identifier, to.identifier]);
    if (from.identifier.includes("mv_backup")) throw new Error("restore failed");
  };
  adapter.dropRelation = async (target) => {
    adapter.drops.push(target);
    throw new Error("drop failed");
  };
  await assert.rejects(
    adapter.createModel({
      ...model("materialized_view", { catchup: false }),
      fullRefresh: true,
      sql: "--first:begin\nSELECT 1 AS id\n--first:end",
    }),
    (error) => error === failure,
  );
  assert.equal(renames.length, 3);
  assert.ok(renames[2][0].includes("mv_backup"));
  assert.ok(adapter.drops.some((target) => target.identifier === "orders"));
  assert.ok(adapter.drops.some((target) => target.identifier.includes("mv_target")));
  assert.ok(adapter.statements.includes(definition));
});

test("restores the ClickHouse target when removing its backup fails", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.metadata = { type: "table" };
  const definition = "CREATE MATERIALIZED VIEW sales.orders_first TO sales.orders AS SELECT 1 AS id";
  adapter.responses.set("SELECT create_table_query FROM system.tables", result(["create_table_query"], [[definition]]));
  const failure = new Error("backup removal failed");
  const renames = [];
  adapter.renameRelation = async (from, to) => renames.push([from.identifier, to.identifier]);
  adapter.dropRelation = async (target) => {
    adapter.drops.push(target);
    if (target.identifier.includes("mv_backup")) throw failure;
  };
  await assert.rejects(
    adapter.createModel({
      ...model("materialized_view", { catchup: false }),
      fullRefresh: true,
      sql: "--first:begin\nSELECT 1 AS id\n--first:end",
    }),
    (error) => error === failure,
  );
  assert.equal(renames.length, 3);
  assert.ok(renames[2][0].includes("mv_backup"));
  assert.equal(renames[2][1], relation.identifier);
  assert.ok(adapter.drops.some((target) => target.identifier === relation.identifier));
  assert.ok(adapter.statements.includes(definition));
});

test("preserves ClickHouse legacy promotion errors while keeping an unrestored backup", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.metadata = { type: "table" };
  adapter.responses.set("SELECT engine FROM system.databases", result(["engine"], [["Ordinary"]]));
  adapter.responses.set("DROP TABLE IF EXISTS", new Error("cleanup failed"));
  const failure = new Error("promotion failed");
  const renames = [];
  adapter.renameRelation = async (from, to) => {
    renames.push([from.identifier, to.identifier]);
    if (from.identifier.includes("intermediate")) throw failure;
    if (from.identifier.includes("backup")) throw new Error("restore failed");
  };
  await assert.rejects(adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "legacy", uniqueKey: "id" }), (error) => error === failure);
  assert.equal(renames.length, 3);
  assert.ok(renames[2][0].includes("backup"));
  assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*new_data/.test(statement)));
  assert.ok(adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*intermediate/.test(statement)));
  assert.equal(
    adapter.statements.some((statement) => /^DROP TABLE IF EXISTS .*backup/.test(statement)),
    false,
  );
});

test("renders ClickHouse dictionaries and validates source options", async () => {
  const base = {
    fields: [
      ["id", "UInt64"],
      ["name", "String"],
    ],
    primary_key: ["id"],
    layout: "HASHED()",
    lifetime: 60,
  };
  for (const [config, source] of [
    [
      { ...base, source_type: "http", url: "https://example.test/data", format: "JSONEachRow" },
      /SOURCE\(HTTP\(URL 'https:\/\/example.test\/data' FORMAT 'JSONEachRow'\)\)/,
    ],
    [
      { ...base, table: "source_orders", connection_overrides: { host: "localhost", port: 9000 }, update_field: "updated_at", update_lag: 5 },
      /SOURCE\(CLICKHOUSE\(host 'localhost' port 9000 .*table 'source_orders' update_field 'updated_at' update_lag 5\)\)/,
    ],
    [base, /SOURCE\(CLICKHOUSE\(.*query /],
  ]) {
    const adapter = new RecordingAdapter("clickhouse");
    await adapter.createModel(model("dictionary", config));
    const ddl = adapter.statements.find((statement) => statement.startsWith("CREATE OR REPLACE DICTIONARY"));
    assert.match(ddl, source);
    assert.match(ddl, /PRIMARY KEY \(id\)/);
    assert.match(ddl, /LAYOUT\(HASHED\(\)\)/);
  }
  for (const override of [
    { fields: [] },
    { fields: [["id"]] },
    { primary_key: 3 },
    { layout: "" },
    { source_type: "other" },
    { source_type: "http" },
    { connection_overrides: [] },
    { connection_overrides: { unknown: "x" } },
    { connection_overrides: { port: 70000 } },
    { table: "" },
    { update_field: "" },
    { update_lag: -1 },
  ]) {
    await assert.rejects(new RecordingAdapter("clickhouse").createModel(model("dictionary", { ...base, ...override })), errorCode("INVALID_MODEL_CONFIG"));
  }
});

test("uses ClickHouse server versions for projection indexes and retries version lookup", async () => {
  const config = {
    order_by: ["id"],
    partition_by: "toYYYYMM(created_at)",
    indexes: [{ name: "status_idx", definition: "status TYPE set(100) GRANULARITY 1" }],
    projections: [
      { name: "by_id", index: ["id", "status"] },
      { name: "summary", query: "SELECT status, count() GROUP BY status" },
    ],
  };
  for (const [version, expected] of [
    ["26.1.1.1", /ADD PROJECTION `by_id` INDEX \(id, status\) TYPE basic/],
    ["25.8.1.1", /ADD PROJECTION `by_id` \(SELECT _part_offset ORDER BY id, status\)/],
  ]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.responses.set("SELECT version()", result(["version"], [[version]]));
    await adapter.createModel(model("table", config));
    const ddl = adapter.statements.find((statement) => statement.includes("ADD INDEX"));
    assert.match(ddl, expected);
    assert.match(ddl, /ADD PROJECTION `summary`/);
    assert.equal(adapter.statements.filter((statement) => statement === "SELECT version()").length, 1);
  }
  const adapter = new RecordingAdapter("clickhouse");
  adapter.responses.set("SELECT version()", result(["version"], []));
  await assert.rejects(adapter.createModel(model("table", config)), errorCode("CLICKHOUSE_VERSION_UNAVAILABLE"));
  adapter.responses.set("SELECT version()", result(["version"], [["26.1.1.1"]]));
  await adapter.createModel(model("table", config));
  assert.equal(adapter.statements.filter((statement) => statement === "SELECT version()").length, 2);
});

test("casts Athena partition predicates and validates batch limits", async () => {
  const config = { partitioned_by: ["created_at", "status"], partitions_limit: 1 };
  const makeAdapter = () => {
    const adapter = new RecordingAdapter("athena");
    adapter.profile = { schema: "sales", database: "AwsDataCatalog", target: {} };
    adapter.metadata = { type: "table" };
    adapter.modelMaterialization.athenaAws = () => ({ deletePartition: async () => {} });
    adapter.responses.set(
      "SELECT DISTINCT CAST",
      result(
        ["created_at", "status"],
        [
          ["2025-01-01", "open"],
          ["2025-01-02", null],
        ],
      ),
    );
    return adapter;
  };
  const adapter = makeAdapter();
  await adapter.createModel({ ...model("incremental", config), incrementalStrategy: "insert_overwrite" });
  const inserts = adapter.statements.filter((statement) => statement.startsWith("INSERT INTO"));
  assert.equal(inserts.length, 2);
  assert.match(inserts[0], /CAST\('2025-01-01' AS TIMESTAMP\).*status.*= 'open'/);
  assert.match(inserts[1], /status.*IS NULL/);
  for (const limit of [0, 101, 1.5, "invalid"]) {
    await assert.rejects(
      makeAdapter().createModel({ ...model("incremental", { ...config, partitions_limit: limit }), incrementalStrategy: "insert_overwrite" }),
      {
        code: "INVALID_MODEL_CONFIG",
      },
    );
  }
  const emptyPartitions = makeAdapter();
  emptyPartitions.responses.set("SELECT DISTINCT CAST", result(["created_at", "status"], []));
  await emptyPartitions.createModel({ ...model("incremental", config), incrementalStrategy: "insert_overwrite" });
  assert.equal(emptyPartitions.statements.filter((statement) => statement.startsWith("INSERT INTO")).length, 0);
});

test("applies, defers, and rejects Snowflake interactive table changes", async (t) => {
  t.mock.method(console, "warn", () => {});
  const makeAdapter = () => {
    const adapter = new RecordingAdapter("snowflake");
    adapter.metadata = { type: "interactive_table" };
    adapter.responses.set(
      "SHOW INTERACTIVE TABLES",
      result(["name", "target_lag", "refresh_warehouse", "initialization_warehouse", "cluster_by"], [["orders", "1 minute", "WH", "INIT", "(id)"]]),
    );
    return adapter;
  };
  const config = { cluster_by: ["id"], target_lag: "2 minutes", refresh_warehouse: "WH" };
  const apply = makeAdapter();
  await apply.createModel(model("interactive_table", config));
  assert.ok(apply.statements.some((sql) => /SET TARGET_LAG = '2 minutes'/.test(sql)));
  assert.ok(apply.statements.some((sql) => /UNSET INITIALIZATION_WAREHOUSE/.test(sql)));
  const deferred = makeAdapter();
  await deferred.createModel(model("interactive_table", { ...config, on_configuration_change: "continue" }));
  assert.ok(deferred.statements.every((sql) => sql.startsWith("SHOW INTERACTIVE TABLES")));
  const rejected = makeAdapter();
  await assert.rejects(rejected.createModel(model("interactive_table", { ...config, on_configuration_change: "fail" })), {
    code: "INTERACTIVE_TABLE_CONFIGURATION_CHANGED",
  });
  const replace = makeAdapter();
  replace.metadata = { type: "table" };
  await replace.createModel(model("interactive_table", config));
  assert.deepEqual(replace.drops, [relation]);
  assert.ok(replace.statements.some((sql) => sql.startsWith("CREATE INTERACTIVE TABLE")));
});

test("matches Snowflake interactive table names according to the quoting policy", async () => {
  const config = { cluster_by: ["id"], target_lag: "1 minute", refresh_warehouse: "WH" };
  const columns = ["NAME", "TARGET_LAG", "REFRESH_WAREHOUSE", "CLUSTER_BY"];
  const cases = [
    { rows: [["ORDERS", "1 minute", "WH", "(id)"]], quoted: false },
    {
      rows: [
        ["ORDERS", "2 minutes", "WH", "(id)"],
        ["orders", "1 minute", "WH", "(id)"],
      ],
      quoted: false,
    },
    { rows: [["orders", "1 minute", "WH", "(id)"]], quoted: true },
    { rows: [["ORDERS", "1 minute", "WH", "(id)"]], quoted: true, missing: true },
  ];
  for (const { rows, quoted, missing } of cases) {
    const adapter = new RecordingAdapter("snowflake");
    adapter.setProjectQuotingPolicy({ identifier: quoted });
    adapter.metadata = { type: "interactive_table" };
    adapter.responses.set("SHOW INTERACTIVE TABLES", result(columns, rows));
    const creation = adapter.createModel(model("interactive_table", config));
    if (missing) {
      await assert.rejects(creation, errorCode("INTERACTIVE_TABLE_METADATA_NOT_FOUND"));
    } else {
      await creation;
    }
    assert.equal(adapter.statements.length, 1);
  }
});

test("reports both failures when a Databricks metric view cannot be restored", async () => {
  const adapter = new RecordingAdapter("databricks");
  adapter.metadata = { type: "table" };
  const creation = new Error("creation failed");
  const restoration = new Error("restoration failed");
  adapter.responses.set("CREATE OR REPLACE VIEW", creation);
  adapter.responses.set("ALTER TABLE ", (statement) => {
    if (statement.split(" RENAME TO ")[0].includes("__dbt_")) throw restoration;
    return empty;
  });
  await assert.rejects(adapter.createModel({ ...model("metric_view", {}), sql: "version: 1\nsource: orders\n" }), (error) => {
    assert.equal(error.code, "METRIC_VIEW_REPLACEMENT_FAILED");
    assert.deepEqual(error.cause.errors, [creation, restoration]);
    return true;
  });
  assert.equal(adapter.drops.length, 1);
});

test("rejects missing BigQuery ingestion and microbatch fields before writing", async () => {
  for (const [config, extra] of [
    [{ partition_by: { field: "missing", time_ingestion_partitioning: true } }, { incrementalStrategy: "merge", uniqueKey: "id" }],
    [
      { partition_by: { field: "created_at", data_type: "timestamp" }, batchSize: "day" },
      {
        incrementalStrategy: "microbatch",
        microbatch: { id: "batch", index: 0, total: 1, eventTime: "missing", eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" },
      },
    ],
  ]) {
    const adapter = new RecordingAdapter("bigquery");
    adapter.metadata = { type: "table" };
    await assert.rejects(adapter.createModel({ ...model("incremental", config), ...extra }), errorCode("INVALID_INCREMENTAL_CONFIG"));
    assert.equal(adapter.statements.length, 0);
  }

  const adapter = new RecordingAdapter("bigquery");
  adapter.sourceColumns = [{ name: "id", type: "BIGINT" }];
  await assert.rejects(
    adapter.createModel({
      ...model("table", { partition_by: { field: "missing", time_ingestion_partitioning: true } }),
      contractEnforced: true,
      contract: { columns: [{ name: "id", dataType: "BIGINT" }] },
    }),
    errorCode("INVALID_INCREMENTAL_CONFIG"),
  );
  assert.equal(adapter.statements.length, 0);
});

test("validates Athena overwrite catalog and partition configuration", async () => {
  const adapter = new RecordingAdapter("athena");
  adapter.profile = { database: "other", schema: "sales", target: { catalog: "other" } };
  adapter.metadata = { type: "table" };
  adapter.responses.set("SELECT DISTINCT CAST", result(["status"], [["open"]]));
  await assert.rejects(
    adapter.createModel({ ...model("incremental", { partitioned_by: ["status"] }), incrementalStrategy: "insert_overwrite" }),
    errorCode("UNSUPPORTED_ATHENA_CATALOG_OPERATION"),
  );

  const materialization = adapter.modelMaterialization;
  for (const config of [{ table_type: "iceberg", external_location: "s3://bucket/table" }, { partitioned_by: [] }, { partitioned_by: ["status", "STATUS"] }]) {
    await assert.rejects(materialization.athenaCtasOptions(relation, config), errorCode("INVALID_MODEL_CONFIG"));
  }
});

test("renders ClickHouse setting values and validates distributed table profiles", async () => {
  const table = new RecordingAdapter("clickhouse");
  await table.createModel(model("table", { settings: { index_granularity: 8192, allow_nullable_key: true, tags: ["a", ["b", "c"]] } }));
  assert.match(table.statements[0], /SETTINGS index_granularity=8192, allow_nullable_key=true, tags=\['a', \['b', 'c'\]\]/);

  for (const settings of [{ invalid: {} }, { invalid: null }, { " ": 1 }]) {
    const adapter = new RecordingAdapter("clickhouse");
    await assert.rejects(adapter.createModel(model("table", { settings })), errorCode("INVALID_MODEL_CONFIG"));
  }
  for (const target of [{ local_suffix: 1 }, { local_db_prefix: 1 }, { local_suffix: "", local_db_prefix: "" }]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { schema: "sales", target: { cluster: "cluster_a", custom_settings: { insert_distributed_sync: 1 }, ...target } };
    await assert.rejects(adapter.createModel(model("distributed_table", {})), errorCode("INVALID_PROFILE"));
  }
});

test("applies Lakeflow schedule transitions and configuration change policies", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const [materialized, ddl] of [
    ["materialized_view", "MATERIALIZED VIEW"],
    ["streaming_table", "STREAMING TABLE"],
  ]) {
    for (const [schedule, desired, action] of [
      ["EVERY 1 DAY", { manual: true }, "DROP SCHEDULE"],
      ["EVERY 1 DAY", { every: "2 hours" }, "ALTER SCHEDULE EVERY 2 HOURS"],
      ["MANUAL", { every: "2 hours" }, "ADD SCHEDULE EVERY 2 HOURS"],
    ]) {
      const adapter = new RecordingAdapter("databricks");
      databricksState(adapter, { type: materialized, schedule });
      const config = desired.manual ? {} : { schedule: desired };
      await adapter.createModel(model(materialized, config));
      assert.ok(
        adapter.statements.some((statement) => statement.startsWith(`ALTER ${ddl} `) && statement.endsWith(action)),
        action,
      );
      if (desired.manual && materialized === "materialized_view") assert.ok(adapter.statements.some((statement) => statement.startsWith(`REFRESH ${ddl} `)));
    }
    for (const policy of ["fail", "continue", "apply"]) {
      const adapter = new RecordingAdapter("databricks");
      databricksState(adapter, { type: materialized, query: "SELECT id FROM old_orders" });
      const create = () => adapter.createModel(model(materialized, { on_configuration_change: policy, tblproperties: { owner: "finance" } }));
      if (policy === "fail") {
        await assert.rejects(
          create(),
          errorCode(materialized === "materialized_view" ? "MATERIALIZED_VIEW_CONFIGURATION_CHANGED" : "STREAMING_TABLE_CONFIGURATION_CHANGED"),
        );
      } else {
        await create();
        const ddlStatements = adapter.statements.filter((statement) => /^CREATE (OR REPLACE MATERIALIZED VIEW|OR REFRESH STREAMING TABLE)/.test(statement));
        assert.equal(ddlStatements.length, policy === "apply" ? 1 : 0, `${materialized} ${policy}`);
        if (policy === "apply") assert.match(ddlStatements[0], /TBLPROPERTIES \('owner' = 'finance'\)/);
      }
    }
  }
});

test("rebuilds a Databricks materialized view when its query schema or clustering changes", async () => {
  for (const change of ["schema", "clustering", "properties"]) {
    const adapter = new RecordingAdapter("databricks");
    databricksState(adapter, { type: "materialized_view" });
    if (change === "schema") adapter.targetColumns = [{ name: "id", type: "BIGINT" }];
    const config = change === "clustering" ? { liquid_clustered_by: ["id"] } : change === "properties" ? { tblproperties: { owner: "finance" } } : {};
    await adapter.createModel(model("materialized_view", config));
    assert.ok(
      adapter.statements.some((statement) => /^CREATE OR REPLACE MATERIALIZED VIEW/.test(statement)),
      change,
    );
  }
});

test("preserves Databricks compatibility locations and partitions on full refresh", async () => {
  const key = "delta.universalformat.compatibility.location";
  for (const [location, partitions, expected] of [
    [" ", ["id"], "INVALID_MODEL_CONFIG"],
    ["s3://new", ["id"], "MATERIALIZED_VIEW_CONFIGURATION_CHANGED"],
    ["s3://old", ["status"], "MATERIALIZED_VIEW_CONFIGURATION_CHANGED"],
  ]) {
    const adapter = new RecordingAdapter("databricks");
    databricksState(adapter, { type: "materialized_view", partitions: ["id"], properties: [[key, "s3://old"]] });
    await assert.rejects(
      adapter.createModel(model("materialized_view", { partition_by: partitions, tblproperties: { [key]: location } }, { fullRefresh: true })),
      errorCode(expected),
    );
    assert.equal(
      adapter.statements.some((statement) => /^CREATE OR REPLACE MATERIALIZED VIEW/.test(statement)),
      false,
    );
  }
  const unchanged = new RecordingAdapter("databricks");
  databricksState(unchanged, { type: "materialized_view", partitions: ["id"], properties: [[key, "s3://old"]] });
  await unchanged.createModel(model("materialized_view", { partition_by: ["id"], tblproperties: { [key]: "s3://old" } }, { fullRefresh: true }));
  assert.ok(unchanged.statements.some((statement) => /^CREATE OR REPLACE MATERIALIZED VIEW/.test(statement)));
});

test("handles incomplete Snowflake dynamic table metadata and case folding", async () => {
  const config = { snowflake_warehouse: "WH", target_lag: "1 minute", on_configuration_change: "fail" };
  const missing = new RecordingAdapter("snowflake");
  missing.metadata = { type: "dynamic_table" };
  await assert.rejects(missing.createModel(model("dynamic_table", config, { relation: { identifier: "orders" } })), errorCode("INVALID_MODEL_CONFIG"));

  const folded = new RecordingAdapter("snowflake");
  folded.metadata = { type: "dynamic_table" };
  folded.responses.set(
    "SHOW DYNAMIC TABLES",
    result(["NAME", "TARGET_LAG", "WAREHOUSE", "KIND", "SCHEDULER"], [["ORDERS", "1 minute", "WH", "TRANSIENT", "ENABLE"]]),
  );
  await folded.createModel(model("dynamic_table", config));
  assert.deepEqual(
    folded.statements.map((sql) => sql.split(" ").slice(0, 3).join(" ")),
    ["SHOW DYNAMIC TABLES"],
  );

  const invalid = new RecordingAdapter("snowflake");
  invalid.metadata = { type: "dynamic_table" };
  invalid.responses.set("SHOW DYNAMIC TABLES", result(["name", "target_lag"], [["other", "1 minute"]]));
  await assert.rejects(invalid.createModel(model("dynamic_table", config)), errorCode("DYNAMIC_TABLE_METADATA_NOT_FOUND"));
});

test("recreates BigQuery materialized views on full refresh or a relation type change", async () => {
  for (const [type, fullRefresh] of [
    ["materialized_view", true],
    ["table", false],
  ]) {
    const adapter = new RecordingAdapter("bigquery");
    adapter.metadata = { type };
    await adapter.createModel(model("materialized_view", { enable_refresh: false }, { fullRefresh }));
    assert.deepEqual(adapter.drops, [relation]);
    assert.equal(adapter.apiCalls.length, 0);
    assert.match(adapter.statements[0], /^CREATE MATERIALIZED VIEW/);
    assert.match(adapter.statements[1], /^CALL BQ\.REFRESH_MATERIALIZED_VIEW/);
  }

  const deferred = new RecordingAdapter("bigquery");
  deferred.metadata = { type: "materialized_view" };
  deferred.bqTable = { materializedView: { enableRefresh: false }, description: "old" };
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    await deferred.createModel(model("materialized_view", { enable_refresh: false, description: "new", on_configuration_change: "continue" }));
    assert.equal(deferred.drops.length, 0);
    assert.equal(deferred.statements.length, 1);
    assert.match(deferred.statements[0], /^CALL BQ\.REFRESH_MATERIALIZED_VIEW/);
  } finally {
    console.warn = warn;
  }
});

test("preserves the ClickHouse catchup error when view cleanup and restoration fail", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  const definition = "CREATE MATERIALIZED VIEW sales.orders TO sales.target AS SELECT id FROM source_orders";
  adapter.getRelationMetadata = async (target) => ({ type: target.identifier === "target" ? "table" : "materialized_view" });
  adapter.responses.set("SELECT create_table_query FROM system.tables", result(["create_table_query"], [[definition]]));
  const execute = adapter.execute.bind(adapter);
  const failure = new Error("catchup failed");
  let drops = 0;
  adapter.execute = async (statement, options) => {
    const response = await execute(statement, options);
    if (statement.startsWith("INSERT INTO")) throw failure;
    if (statement.startsWith("DROP VIEW") && ++drops > 1) throw new Error("drop view failed");
    if (statement.startsWith("DROP TABLE")) throw new Error("drop table failed");
    if (statement === definition) throw new Error("restore failed");
    return response;
  };
  await assert.rejects(
    adapter.createModel({
      ...model("materialized_view", {}),
      fullRefresh: true,
      sql: "-- materialization_target_table: sales.target\nSELECT id, status, created_at FROM source_orders",
    }),
    (error) => error === failure,
  );
  assert.ok(adapter.statements.includes(definition));
  assert.ok(adapter.statements.some((statement) => statement.startsWith("DROP TABLE")));
});

test("checks ClickHouse materialized view contracts and target columns", async () => {
  const source = "-- materialization_target_table: sales.target\nSELECT id, status, created_at FROM source_orders";
  const contract = { columns: [{ name: "id", dataType: "BIGINT" }] };
  const mismatch = new RecordingAdapter("clickhouse");
  await assert.rejects(mismatch.createModel({ ...model("materialized_view", {}), sql: source, contractEnforced: true, contract }), {
    code: "MODEL_CONTRACT_MISMATCH",
  });
  const missing = new RecordingAdapter("clickhouse");
  missing.getRelationMetadata = async (target) => (target.identifier === "target" ? { type: "table" } : null);
  missing.targetColumns = [missing.sourceColumns[0]];
  await assert.rejects(missing.createModel({ ...model("materialized_view", {}), sql: source }), {
    code: "INVALID_MATERIALIZATION_STATE",
  });
  assert.ok(missing.statements.some((statement) => /^DROP (?:VIEW|TABLE)/.test(statement)));
});

test("reconciles existing ClickHouse materialized view targets before updating views", async () => {
  const wrongType = new RecordingAdapter("clickhouse");
  wrongType.metadata = { type: "view" };
  await assert.rejects(wrongType.createModel(model("materialized_view", {})), errorCode("INVALID_MATERIALIZATION_STATE"));
  assert.equal(wrongType.statements.length, 0);

  const changed = new RecordingAdapter("clickhouse");
  changed.metadata = { type: "table" };
  changed.targetColumns = [
    { name: "id", type: "BIGINT" },
    { name: "old", type: "String" },
  ];
  await assert.rejects(changed.createModel({ ...model("materialized_view", {}), onSchemaChange: "fail" }), errorCode("INCREMENTAL_SCHEMA_CHANGED"));
  assert.equal(changed.statements.length, 0);

  const synced = new RecordingAdapter("clickhouse");
  synced.getRelationMetadata = async (target) => (target.identifier === "orders" ? { type: "table" } : null);
  synced.targetColumns = [
    { name: "id", type: "Int64" },
    { name: "old", type: "String" },
  ];
  await synced.createModel({ ...model("materialized_view", { catchup: false }), onSchemaChange: "sync_all_columns" });
  assert.ok(synced.statements.some((statement) => /ADD COLUMN `status` VARCHAR/.test(statement)));
  assert.ok(synced.statements.some((statement) => /MODIFY COLUMN `id` BIGINT/.test(statement)));
  assert.ok(synced.statements.some((statement) => /DROP COLUMN `old`/.test(statement)));
  assert.ok(synced.statements.some((statement) => /^CREATE MATERIALIZED VIEW/.test(statement)));

  const collision = new RecordingAdapter("clickhouse");
  collision.getRelationMetadata = async (target) => ({ type: target.identifier === "orders" ? "table" : "view" });
  await assert.rejects(collision.createModel(model("materialized_view", {})), errorCode("INVALID_MATERIALIZATION_STATE"));
  assert.equal(
    collision.statements.some((statement) => /^CREATE MATERIALIZED VIEW/.test(statement)),
    false,
  );
});

test("updates only changed Databricks metric view metadata", async () => {
  const adapter = new RecordingAdapter("databricks");
  const yaml = "version: 1\nsource: orders\n";
  adapter.metadata = { type: "metric_view" };
  adapter.responses.set("DESCRIBE TABLE EXTENDED", result(["key", "value"], [["View Text", yaml]]));
  adapter.responses.set(
    "SELECT tag_name",
    result(
      ["tag_name", "tag_value"],
      [
        ["team", "data"],
        ["owner", "old"],
      ],
    ),
  );
  adapter.responses.set(
    "SHOW TBLPROPERTIES",
    result(
      ["key", "value"],
      [
        ["owner", "analytics"],
        ["tier", "old"],
      ],
    ),
  );
  await adapter.createModel({
    ...model("metric_view", {
      view_update_via_alter: true,
      databricks_tags: { team: "data", owner: "finance", new_tag: "sales" },
      tblproperties: { owner: "analytics", tier: "gold", new_property: "value" },
    }),
    sql: yaml,
  });
  const changes = adapter.statements.filter((statement) => statement.startsWith("ALTER VIEW"));
  assert.equal(changes.length, 2);
  assert.match(changes[0], /SET TAGS \('owner' = 'finance', 'new_tag' = 'sales'\)/);
  assert.match(changes[1], /SET TBLPROPERTIES \('tier' = 'gold', 'new_property' = 'value'\)/);
});

test("restores Databricks relations when cleanup also fails", async () => {
  for (const [materialized, prefix] of [
    ["streaming_table", "CREATE STREAMING TABLE"],
    ["materialized_view", "CREATE OR REPLACE MATERIALIZED VIEW"],
    ["metric_view", "CREATE OR REPLACE VIEW"],
  ]) {
    const adapter = new RecordingAdapter("databricks");
    adapter.metadata = { type: "table" };
    const failure = new Error("creation failed");
    adapter.responses.set(prefix, failure);
    adapter.dropRelation = async (target) => {
      adapter.drops.push(target);
      throw new Error("cleanup failed");
    };
    await assert.rejects(
      adapter.createModel({ ...model(materialized, {}), sql: materialized === "metric_view" ? "version: 1\nsource: orders" : sql }),
      (error) => error === failure,
    );
    assert.equal(adapter.drops.length, 1);
    assert.equal(adapter.statements.filter((statement) => /^ALTER TABLE .* RENAME TO/.test(statement)).length, 2);
  }
});

test("replaces Databricks relations with materialized views and cleans up backups", async () => {
  for (const type of ["table", "view", "metric_view"]) {
    const adapter = new RecordingAdapter("databricks");
    adapter.metadata = { type };
    await adapter.createModel(model("materialized_view", { databricks_tags: { team: "data" } }));
    assert.ok(
      adapter.statements.some((statement) => /^CREATE OR REPLACE MATERIALIZED VIEW/.test(statement)),
      type,
    );
    assert.ok(
      adapter.statements.some((statement) => /^ALTER MATERIALIZED VIEW .* SET TAGS/.test(statement)),
      type,
    );
    if (type === "metric_view") {
      assert.deepEqual(adapter.drops, [relation]);
    } else {
      assert.ok(adapter.statements[0].startsWith(`ALTER ${type.toUpperCase()} `), type);
      assert.equal(adapter.drops.length, 1);
      assert.match(adapter.drops[0].identifier, /^__dbt_materialized_view_backup_/);
    }
  }
  const refresh = new RecordingAdapter("databricks");
  databricksState(refresh, { type: "materialized_view", partitions: ["id"] });
  await refresh.createModel(model("materialized_view", { partition_by: ["status"] }, { fullRefresh: true }));
  assert.deepEqual(refresh.drops, [relation]);
  assert.ok(refresh.statements.some((statement) => /^CREATE OR REPLACE MATERIALIZED VIEW/.test(statement)));
});

test("requires warehouse coordinates for existing managed relations", async () => {
  for (const [type, materialized, config, existingType] of [
    ["bigquery", "materialized_view", {}, "materialized_view"],
    ["snowflake", "interactive_table", { target_lag: "1 minute", snowflake_warehouse: "WH" }, "interactive_table"],
  ]) {
    for (const target of [{ identifier: "orders" }, { database: "analytics", identifier: "orders" }]) {
      const adapter = new RecordingAdapter(type);
      adapter.metadata = { type: existingType };
      await assert.rejects(adapter.createModel(model(materialized, config, { relation: target })), errorCode("INVALID_MODEL_CONFIG"), type);
      assert.equal(adapter.statements.length, 0);
    }
  }
});

test("rejects unsupported materializations and catalog settings before issuing SQL", async () => {
  for (const [type, materialized, config, code] of [
    ["exasol", "table", { catalog_name: "warehouse" }, "UNSUPPORTED_MODEL_CONFIG"],
    ["exasol", "table", { catalog: "warehouse" }, "UNSUPPORTED_MODEL_CONFIG"],
    ["snowflake", "metric_view", {}, "UNSUPPORTED_MATERIALIZATION"],
    ["trino", "unknown", {}, "UNSUPPORTED_MATERIALIZATION"],
  ]) {
    const adapter = new RecordingAdapter(type);
    await assert.rejects(adapter.createModel(model(materialized, config)), errorCode(code));
    assert.deepEqual(adapter.statements, []);
  }
});

test("uses Snowflake relation metadata when SHOW omits the transient flag", async () => {
  const adapter = new RecordingAdapter("snowflake");
  adapter.metadata = { type: "dynamic_table", isTransient: true };
  adapter.responses.set("SHOW DYNAMIC TABLES", result(["name", "target_lag", "warehouse"], [["orders", "1 minute", "WH"]]));
  const config = { snowflake_warehouse: "WH", target_lag: "1 minute", transient: false, on_configuration_change: "fail" };
  await assert.rejects(
    adapter.createModel(model("dynamic_table", config)),
    (error) => error.code === "DYNAMIC_TABLE_CONFIGURATION_CHANGED" && error.message.includes("transient"),
  );
  await adapter.createModel(model("dynamic_table", { ...config, transient: true }));
  assert.ok(adapter.statements.every((statement) => statement.startsWith("SHOW DYNAMIC TABLES")));
});

test("validates warehouse column options and partition-only contracts", async () => {
  for (const option of ["codec", "ttl"]) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.sourceColumns = [{ name: "id", type: "UInt64" }];
    await assert.rejects(
      adapter.createModel(model("table", {}, { contractEnforced: true, contract: { columns: [{ name: "id", dataType: "UInt64", [option]: " " }] } })),
      errorCode("INVALID_MODEL_CONTRACT"),
      option,
    );
  }

  const athena = new RecordingAdapter("athena");
  athena.sourceColumns = [{ name: "id", type: "BIGINT" }];
  athena.profile = { schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
  await assert.rejects(
    athena.createModel(model("table", { partitioned_by: ["id"] }, { contractEnforced: true, contract: { columns: [{ name: "id", dataType: "BIGINT" }] } })),
    (error) => error.code === "INVALID_MODEL_CONFIG" && error.message.includes("non-partition column"),
  );

  for (const name of ["distribute_by_config", "partition_by_config"]) {
    const adapter = new RecordingAdapter("exasol");
    await assert.rejects(
      adapter.createModel(model("table", { [name]: ["id", "ID"] })),
      (error) => error.code === "INVALID_MODEL_CONFIG" && error.message.includes("repeat a column"),
      name,
    );
  }
});

test("rejects empty warehouse schemas and invalid ingestion partitions", async () => {
  for (const partition of [{ time_ingestion_partitioning: true }, { field: "created_at", data_type: "date", time_ingestion_partitioning: true }]) {
    const adapter = new RecordingAdapter("bigquery");
    await assert.rejects(adapter.createModel(model("table", { partition_by: partition })), errorCode("INVALID_INCREMENTAL_CONFIG"));
    assert.deepEqual(adapter.statements, []);
  }

  const snowflake = new RecordingAdapter("snowflake");
  snowflake.sourceColumns = [];
  await assert.rejects(
    snowflake.createModel(model("table", { table_format: "iceberg", catalog_type: "glue", catalog_database: "linked" })),
    errorCode("EMPTY_MODEL"),
  );

  const clickhouse = new RecordingAdapter("clickhouse");
  clickhouse.targetColumns = [];
  await assert.rejects(clickhouse.createModel(model("table", {})), errorCode("EMPTY_MODEL"));

  const incremental = new RecordingAdapter("snowflake");
  incremental.metadata = { type: "table" };
  incremental.targetColumns = [{ name: "old_id", type: "BIGINT" }];
  await assert.rejects(
    incremental.createModel({ ...model("incremental", {}), incrementalStrategy: "append", onSchemaChange: "ignore" }),
    errorCode("INCREMENTAL_SCHEMA_CHANGED"),
  );
});

test("reports malformed ClickHouse versions and retries the lookup", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  const config = { projections: [{ name: "by_id", index: ["id"] }] };
  adapter.responses.set("SELECT version()", result(["version"], [["development"]]));
  await assert.rejects(adapter.createModel(model("table", config)), errorCode("CLICKHOUSE_VERSION_UNAVAILABLE"));
  adapter.responses.set("SELECT version()", result(["version"], [["26.1.1.1"]]));
  await adapter.createModel(model("table", config));
  assert.equal(adapter.statements.filter((statement) => statement === "SELECT version()").length, 2);
});

test("covers BigQuery partition fallbacks and ClickHouse table option variants", () => {
  const bigQuery = new RecordingAdapter("bigquery");
  const bigQueryConfig = bigQuery.modelMaterialization;
  assert.equal(bigQueryConfig.bigQueryIngestionPartitionField({ partition_by: { field: "event_at", time_ingestion_partitioning: true } }), "event_at");
  assert.equal(bigQueryConfig.bigQueryPartitionExpression("created_at"), "DATE_TRUNC(`created_at`, DAY)");
  assert.equal(
    bigQueryConfig.bigQueryPartitionExpression(
      { field: "event_at", dataType: "timestamp", granularity: "hour", timeIngestionPartitioning: true },
      "source",
      true,
    ),
    "TIMESTAMP_TRUNC(source.`_PARTITIONTIME`, HOUR)",
  );
  assert.equal(
    bigQueryConfig.bigQueryPartitionExpression({ field: "occurred_at", data_type: "datetime", granularity: "day" }),
    "DATETIME_TRUNC(`occurred_at`, DAY)",
  );
  assert.equal(
    bigQueryConfig.bigQueryPartitionExpression({ field: "id", data_type: "int64", range: { start: 0, end: 100, interval: 10 } }),
    "RANGE_BUCKET(`id`, GENERATE_ARRAY(0, 100, 10))",
  );
  assert.throws(() => bigQueryConfig.bigQueryPartitionExpression({}), errorCode("INVALID_INCREMENTAL_CONFIG"));
  assert.throws(
    () => bigQueryConfig.bigQueryPartitionExpression({ field: "id", data_type: "int64", range: { start: 0, end: 5, interval: 0 } }),
    errorCode("INVALID_INCREMENTAL_CONFIG"),
  );
  assert.throws(
    () => bigQueryConfig.bigQueryPartitionExpression({ field: "created_at", data_type: "date", granularity: "hour" }),
    errorCode("INVALID_INCREMENTAL_CONFIG"),
  );
  assert.throws(
    () => bigQueryConfig.bigQueryIngestionPartitionField({ partitionBy: { field: "event_at", timeIngestionPartitioning: true, dataType: "date" } }),
    errorCode("INVALID_INCREMENTAL_CONFIG"),
  );
  const disabledRefresh = bigQueryConfig.bigQueryMaterializedViewConfig({
    enableRefresh: false,
    maxStaleness: 3,
    clusterBy: [],
    description: "",
    hoursToExpiration: 0,
    kmsKeyName: "projects/p/locations/l/keyRings/r/cryptoKeys/k",
    labels: { env: "test" },
    resourceTags: { "project/tag": "value" },
  });
  assert.equal(disabledRefresh.refreshIntervalMinutes, undefined);
  assert.equal(disabledRefresh.maxStaleness, undefined);
  assert.equal(disabledRefresh.hoursToExpiration, 0);
  assert.equal(disabledRefresh.kmsKeyName, "projects/p/locations/l/keyRings/r/cryptoKeys/k");
  assert.deepEqual(bigQueryConfig.bigQueryMaterializedViewOptions(disabledRefresh, true), [
    "enable_refresh=FALSE",
    "refresh_interval_minutes=NULL",
    "max_staleness=NULL",
    "description=NULL",
    "labels=[('env', 'test')]",
    "tags=[('project/tag', 'value')]",
    "expiration_timestamp=TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 0 HOUR)",
    "kms_key_name='projects/p/locations/l/keyRings/r/cryptoKeys/k'",
  ]);
  assert.equal(
    bigQueryConfig.bigQueryTableConfig(
      { tableFormat: "iceberg", externalVolume: "gs://bucket/volume/", baseLocationRoot: "/root/", baseLocationSubpath: "/v1/" },
      { schema: "sales", identifier: "orders" },
    ),
    " WITH CONNECTION DEFAULT OPTIONS(file_format='PARQUET', table_format='ICEBERG', storage_uri='gs://bucket/volume/root/sales/orders/v1')",
  );
  assert.equal(
    bigQueryConfig.bigQueryTableConfig(
      {
        partitionBy: "created_at",
        clusterBy: ["id", "kind"],
        requirePartitionFilter: true,
        partitionExpirationDays: 3,
        hoursToExpiration: 24,
        description: "daily summary",
      },
      { schema: "sales", identifier: "orders" },
    ),
    " PARTITION BY DATE_TRUNC(`created_at`, DAY) CLUSTER BY `id`, `kind` OPTIONS(require_partition_filter=TRUE, partition_expiration_days=3, expiration_timestamp=TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 24 HOUR), description='daily summary')",
  );
  assert.throws(
    () => bigQueryConfig.bigQueryTableConfig({ tableFormat: "iceberg" }, { schema: "sales", identifier: "orders" }),
    errorCode("INVALID_MODEL_CONFIG"),
  );
  assert.throws(
    () => bigQueryConfig.bigQueryTableConfig({ tableFormat: "iceberg", externalVolume: "vol", fileFormat: "orc" }, { schema: "sales", identifier: "orders" }),
    errorCode("INVALID_MODEL_CONFIG"),
  );
  assert.throws(
    () => bigQueryConfig.bigQueryTableConfig({ tableFormat: "iceberg", lakehouseCatalog: "catalog", storageUri: "gs://bucket/table" }),
    errorCode("INVALID_MODEL_CONFIG"),
  );

  const clickhouse = new RecordingAdapter("clickhouse");
  const clickhouseConfig = clickhouse.modelMaterialization;
  assert.equal(clickhouseConfig.clickhouseTableConfig(), " ENGINE = MergeTree() ORDER BY (tuple())");
  assert.equal(
    clickhouseConfig.clickhouseTableConfig({ engine: "MergeTree()", orderBy: "created_at", primaryKey: "id", ttl: "  ", settings: {} }),
    " ENGINE = MergeTree() ORDER BY (created_at) PRIMARY KEY id",
  );
  assert.equal(
    clickhouseConfig.clickhouseTableConfig({
      engine: "Log",
      primary_key: ["id", "kind"],
      partitionBy: ["toYYYYMM(created_at)"],
      ttl: "created_at + INTERVAL 1 DAY",
      settings: { output_format_json_quote_64bit_integers: false, nested: ["a", 1], literal: "'already quoted'", ordinary: "text" },
    }),
    " ENGINE = Log PRIMARY KEY (id, kind) PARTITION BY (toYYYYMM(created_at)) TTL created_at + INTERVAL 1 DAY SETTINGS output_format_json_quote_64bit_integers=false, nested=['a', 1], literal='already quoted', ordinary='text'",
  );
  assert.equal(clickhouseConfig.clickhouseViewSecurityClause({ sql_security: " INVOKER " }), "SQL SECURITY INVOKER");
  assert.equal(
    clickhouseConfig.clickhouseViewSecurityClause({ sqlSecurity: "definer", definer: "service_user" }),
    "DEFINER = service_user SQL SECURITY DEFINER",
  );
  assert.equal(clickhouseConfig.clickhouseViewSecurityClause({}), "");
  assert.throws(() => clickhouseConfig.clickhouseSettingsClause({ "": 1 }, "settings"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => clickhouseConfig.clickhouseSettingsClause({ value: null }, "settings"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => clickhouseConfig.clickhouseViewSecurityClause({ sql_security: "unknown" }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => clickhouseConfig.clickhouseViewSecurityClause({ sql_security: "definer" }), errorCode("INVALID_MODEL_CONFIG"));
});

test("covers Snowflake Iceberg catalog defaults and external storage options", () => {
  const snowflake = new RecordingAdapter("snowflake");
  const config = snowflake.modelMaterialization;
  assert.equal(config.snowflakeIcebergConfig({ tableFormat: "default" }), undefined);
  assert.equal(config.snowflakeIcebergConfig({ tableFormat: "iceberg" }), " EXTERNAL_VOLUME = 'SNOWFLAKE_MANAGED' CATALOG = 'SNOWFLAKE' ICEBERG_VERSION = 2");
  const external = config.snowflakeIcebergConfig(
    {
      tableFormat: "iceberg",
      externalVolume: "lake_volume",
      baseLocationRoot: "/models/",
      baseLocationSubpath: "/daily/",
      icebergVersion: 3,
      changeTracking: false,
      dataRetentionTimeInDays: 0,
      maxDataExtensionTimeInDays: 7,
      storageSerializationPolicy: "optimized",
      targetFileSize: "16mb",
      tableProperties: { owner: "analytics", enabled: true },
    },
    { schema: "sales", identifier: "orders" },
  );
  assert.match(external, /BASE_LOCATION = 'models\/sales\/orders\/daily'/);
  assert.match(external, /ICEBERG_VERSION = 3/);
  assert.match(external, /CHANGE_TRACKING = FALSE/);
  assert.match(external, /DATA_RETENTION_TIME_IN_DAYS = 0/);
  assert.match(external, /MAX_DATA_EXTENSION_TIME_IN_DAYS = 7/);
  assert.match(external, /STORAGE_SERIALIZATION_POLICY = OPTIMIZED/);
  assert.match(external, /TARGET_FILE_SIZE = '16MB'/);
  assert.match(external, /TABLE_PROPERTIES = \('owner' = 'analytics', 'enabled' = 'true'\)/);

  const linked = config.snowflakeIcebergConfig(
    {
      tableFormat: "iceberg",
      catalogType: "glue",
      catalogDatabase: "linked_catalog",
      catalogLinkedDatabaseType: "iceberg_rest",
      autoRefresh: true,
      maxDataExtensionTimeInDays: 0,
      targetFileSize: "auto",
    },
    { schema: "sales", identifier: "orders" },
  );
  assert.match(linked, /ICEBERG_VERSION = 2/);
  assert.match(linked, /AUTO_REFRESH = TRUE/);
  assert.match(linked, /MAX_DATA_EXTENSION_TIME_IN_DAYS = 0/);
  assert.match(linked, /TARGET_FILE_SIZE = 'AUTO'/);
  assert.throws(() => config.snowflakeIcebergConfig({ tableFormat: "iceberg", externalVolume: "volume" }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => config.snowflakeIcebergConfig({ tableFormat: "iceberg", catalogType: "unknown" }), errorCode("UNSUPPORTED_CATALOG_TYPE"));
  assert.throws(
    () => config.snowflakeIcebergConfig({ tableFormat: "iceberg", catalogType: "glue", catalogDatabase: "linked_catalog", catalogLinkedDatabaseType: "unity" }),
    errorCode("INVALID_CATALOG_CONFIG"),
  );
  assert.throws(
    () => config.snowflakeIcebergConfig({ tableFormat: "iceberg", catalogType: "glue", catalogDatabase: "linked_catalog", changeTracking: true }),
    errorCode("INVALID_MODEL_CONFIG"),
  );
});

test("covers ClickHouse relation matching through schema and database defaults", () => {
  const cases = [
    [{ schema: "sales", identifier: "orders" }, { schema: "sales", identifier: "orders" }, undefined],
    [{ database: "sales", identifier: "orders" }, { database: "sales", identifier: "orders" }, undefined],
    [{ identifier: "orders" }, { schema: "sales", identifier: "orders" }, { schema: "sales" }],
    [{ identifier: "orders" }, { database: "sales", identifier: "orders" }, { database: "sales" }],
    [{ schema: "sales", identifier: "orders" }, { identifier: "orders" }, { database: "sales" }],
    [{ identifier: "orders" }, { schema: "default", identifier: "orders" }, undefined],
  ];
  for (const [left, right, profile] of cases) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { ...profile, target: {} };
    assert.equal(adapter.modelMaterialization.clickhouseSameRelation(left, right), true);
  }

  const materialization = new RecordingAdapter("clickhouse").modelMaterialization;
  assert.deepEqual(
    materialization.clickhouseMaterializedViewTargetFromDefinition(
      "CREATE MATERIALIZED VIEW `analytics`.`sales`.`orders_mv` TO `analytics`.`sales`.`orders` AS SELECT 1",
    ),
    { database: "analytics", schema: "sales", identifier: "orders" },
  );
  assert.deepEqual(materialization.clickhouseMaterializedViewTargetFromDefinition("CREATE MATERIALIZED VIEW sales.orders_mv TO sales.orders AS SELECT 1"), {
    schema: "sales",
    identifier: "orders",
  });
  assert.equal(materialization.clickhouseMaterializedViewTargetFromDefinition("CREATE MATERIALIZED VIEW sales.orders_mv AS SELECT 1"), undefined);
});

test("covers Athena location conventions and ClickHouse query settings", async () => {
  const athena = new RecordingAdapter("athena");
  athena.profile = {
    schema: "profile_schema",
    target: { s3_staging_dir: "s3://bucket/query-output", s3_tmp_table_dir: "s3://bucket/temp" },
  };
  const materialization = athena.modelMaterialization;
  const location = (naming, temporary = false, config = {}) => materialization.athenaTableLocation(relation, { s3_data_naming: naming, ...config }, temporary);
  assert.match(location("unique"), /^s3:\/\/bucket\/query-output\/tables\/[0-9a-f-]+\/$/);
  assert.equal(location("table"), "s3://bucket/query-output/tables/orders/");
  assert.match(location("table_unique"), /\/orders\//);
  assert.match(location("table_unique"), /[0-9a-f-]+\/$/);
  assert.equal(location("schema_table"), "s3://bucket/query-output/tables/sales/orders/");
  assert.match(location("schema_table_unique"), /sales\/orders\/[0-9a-f-]+\/$/);
  assert.equal(location("table", true), "s3://bucket/temp/orders/");
  assert.equal(location("table", false, { external_location: "s3://bucket/external" }), "s3://bucket/external/");
  assert.throws(() => location("unknown"), errorCode("INVALID_MODEL_CONFIG"));

  const hiveOptions = await materialization.athenaCtasOptions(relation, {
    format: "textfile",
    partitioned_by: ["status", "created_at"],
    bucketed_by: "status",
    bucket_count: 8,
  });
  assert.match(hiveOptions, /format = 'TEXTFILE'/);
  assert.match(hiveOptions, /partitioned_by = ARRAY\['status', 'created_at'\]/);
  assert.match(hiveOptions, /bucketed_by = ARRAY\['status'\]/);
  assert.match(hiveOptions, /bucket_count = 8/);
  const icebergOptions = await materialization.athenaCtasOptions(relation, { table_type: "iceberg", format: "orc" });
  assert.match(icebergOptions, /table_type = 'ICEBERG'/);
  assert.match(icebergOptions, /location = 's3:\/\/bucket/);
  await assert.rejects(materialization.athenaCtasOptions(relation, { table_type: "iceberg", format: "textfile" }), errorCode("INVALID_MODEL_CONFIG"));
  await assert.rejects(materialization.athenaCtasOptions(relation, { bucketed_by: ["status", "STATUS"] }), errorCode("INVALID_MODEL_CONFIG"));

  const clickhouse = new RecordingAdapter("clickhouse");
  clickhouse.profile = { schema: "sales", target: { cluster: "warehouse", custom_settings: { max_threads: 2, changed: "old" } } };
  const clickhouseMaterialization = clickhouse.modelMaterialization;
  assert.equal(
    clickhouseMaterialization.clickhouseQuerySettings({ query_settings: { MAX_THREADS: 4, enabled: true, modes: ["fast", 2] } }),
    " SETTINGS changed='old', MAX_THREADS=4, enabled=true, modes=['fast', 2]",
  );
  assert.equal(await clickhouseMaterialization.clickhouseOnClusterClause(relation), " ON CLUSTER 'warehouse'");
  assert.equal(await clickhouseMaterialization.clickhouseOnClusterClause(relation, { disable_on_cluster: true }), "");
  assert.equal(await clickhouseMaterialization.clickhouseOnClusterClause(relation, { engine: "Replicated MergeTree()" }), "");
  clickhouse.profile.target.database_engine = "Replicated";
  assert.equal(await clickhouseMaterialization.clickhouseOnClusterClause(relation), "");
  delete clickhouse.profile.target.database_engine;
  clickhouse.responses.set("SELECT engine FROM system.databases", new Error("permission denied"));
  assert.equal(await clickhouseMaterialization.clickhouseOnClusterClause({ ...relation, schema: "other" }), " ON CLUSTER 'warehouse'");
  assert.throws(() => clickhouseMaterialization.clickhouseQuerySettings({ query_settings: { invalid: {} } }), errorCode("INVALID_MODEL_CONFIG"));
});

test("covers ClickHouse distributed rename and legacy database fallback paths", async () => {
  const renameAdapter = new RecordingAdapter("clickhouse");
  renameAdapter.profile = { schema: "sales", target: {} };
  const renames = renameAdapter.modelMaterialization;
  await renames.clickhouseRenameDistributedTable({ identifier: "before" }, { schema: "sales", identifier: "after" });
  assert.match(renameAdapter.statements.at(-1), /RENAME TABLE .*before.* TO .*after/);
  await assert.rejects(
    renames.clickhouseRenameDistributedTable({ schema: "other", identifier: "before" }, { schema: "sales", identifier: "after" }),
    errorCode("UNSUPPORTED_RELATION_RENAME"),
  );

  const fallbacks = [
    [{ schema: "relation_schema" }, {}, "relation_schema"],
    [{}, { schema: "profile_schema" }, "profile_schema"],
    [{ database: "relation_database" }, {}, "relation_database"],
    [{}, { database: "profile_database" }, "profile_database"],
    [{}, {}, "default"],
  ];
  for (const [parts, profileParts, expectedDatabase] of fallbacks) {
    const adapter = new RecordingAdapter("clickhouse");
    adapter.profile = { ...profileParts, target: {} };
    adapter.responses.set("SELECT engine FROM system.databases", result(["engine"], [["Atomic"]]));
    const target = { ...parts, identifier: "orders" };
    await adapter.modelMaterialization.clickhouseLegacyIncremental(target, sql, adapter.sourceColumns, ["id"]);
    assert.ok(adapter.statements.includes(`SELECT engine FROM system.databases WHERE name = '${expectedDatabase}' LIMIT 1`));
    assert.ok(adapter.statements.some((statement) => statement.startsWith("EXCHANGE TABLES")));
  }
});

test("covers dynamic table settings and managed Iceberg configuration variants", async () => {
  const snowflake = new RecordingAdapter("snowflake");
  const config = snowflake.modelMaterialization;
  const defaults = config.snowflakeDynamicTableConfig({ snowflake_warehouse: "ANALYTICS" }, relation, true);
  assert.equal(defaults.scheduler, "DISABLE");
  assert.equal(defaults.transient, true);
  assert.equal(defaults.copyGrants, false);
  assert.equal(defaults.onConfigurationChange, "apply");

  const scheduled = config.snowflakeDynamicTableConfig(
    {
      snowflake_warehouse: "MODEL_WH",
      refresh_warehouse: "REFRESH_WH",
      target_lag: "5 minutes",
      refresh_mode: "full",
      initialize: "on_schedule",
      cluster_by: "created_at",
      immutable_where: "created_at >= '2025-01-01'",
      transient: false,
      copy_grants: true,
      on_configuration_change: "continue",
    },
    relation,
    true,
  );
  assert.equal(scheduled.warehouse, "MODEL_WH");
  assert.equal(scheduled.warehouseParameter, "REFRESH_WH");
  assert.equal(scheduled.scheduler, "ENABLE");
  assert.equal(scheduled.targetLag, "5 minutes");
  assert.deepEqual(scheduled.clusterBy, ["created_at"]);
  assert.equal(scheduled.transient, false);
  assert.equal(scheduled.copyGrants, true);
  assert.equal(scheduled.onConfigurationChange, "continue");

  const iceberg = config.snowflakeDynamicTableConfig(
    { table_format: "iceberg", refresh_warehouse: "REFRESH_WH", external_volume: "lake", base_location_root: "/", base_location_subpath: "/daily/" },
    { identifier: "orders" },
    true,
  );
  assert.equal(iceberg.iceberg, true);
  assert.equal(iceberg.transient, false);
  assert.equal(iceberg.icebergVersion, 2);
  assert.equal(iceberg.baseLocation, "main/orders/daily");

  for (const invalid of [
    [{ table_format: "delta", snowflake_warehouse: "WH" }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", catalog_type: "glue", snowflake_warehouse: "WH" }, "UNSUPPORTED_CATALOG_TYPE"],
    [{ snowflake_warehouse: "WH", target_lag: 5 }, "INVALID_MODEL_CONFIG"],
    [{ snowflake_warehouse: "WH", scheduler: "enable" }, "INVALID_MODEL_CONFIG"],
    [{ snowflake_warehouse: "WH", scheduler: "disable", target_lag: "1 minute" }, "INVALID_MODEL_CONFIG"],
    [{}, "INVALID_MODEL_CONFIG"],
    [{ snowflake_warehouse: "WH", cluster_by: ["id", 2] }, "INVALID_MODEL_CONFIG"],
    [{ snowflake_warehouse: "WH", immutable_where: "  " }, "INVALID_MODEL_CONFIG"],
    [{ table_format: "iceberg", snowflake_warehouse: "WH", transient: true }, "INVALID_MODEL_CONFIG"],
  ]) {
    assert.throws(() => config.snowflakeDynamicTableConfig(invalid[0], relation, false), errorCode(invalid[1]));
  }

  const databricks = new RecordingAdapter("databricks");
  databricks.responses.set("SELECT current_version()", result(["dbr_version", "dbsql_version"], [["15.4", null]]));
  const dbx = databricks.modelMaterialization;
  assert.equal(await dbx.databricksTableConfig({ table_format: "default" }, relation), "");
  assert.match(
    await dbx.databricksTableConfig(
      { table_format: "iceberg", location_root: "s3://bucket/root/", include_full_name_in_path: true, tblproperties: { owner: "finance" } },
      { identifier: "orders" },
    ),
    /USING DELTA TBLPROPERTIES[\s\S]*LOCATION 's3:\/\/bucket\/root\/orders'/,
  );
  databricks.setProjectFlags({}, { use_managed_iceberg: true });
  assert.match(await dbx.databricksTableConfig({ table_format: "iceberg", materialized: "incremental" }, relation), /USING ICEBERG/);
  await assert.rejects(
    dbx.databricksTableConfig({ table_format: "iceberg", use_uniform: false }, { database: "hive_metastore" }),
    errorCode("INVALID_MODEL_CONFIG"),
  );
  await assert.rejects(dbx.databricksTableConfig({ table_format: "delta" }, relation), errorCode("INVALID_MODEL_CONFIG"));
  await assert.rejects(
    dbx.databricksTableConfig({ table_format: "iceberg", use_uniform: false, location_root: "s3://bucket" }, relation),
    errorCode("INVALID_MODEL_CONFIG"),
  );
});

test("resolves warehouse storage paths when the profile has no default schema", async () => {
  const unqualified = { identifier: "orders" };
  const snowflake = new RecordingAdapter("snowflake").modelMaterialization;
  assert.equal(snowflake.snowflakeIcebergConfig(), undefined);
  assert.match(snowflake.snowflakeIcebergConfig({ table_format: "iceberg", external_volume: "lake" }, unqualified), /BASE_LOCATION = '_dbt\/main\/orders'/);
  assert.match(
    snowflake.snowflakeIcebergConfig(
      { table_format: "iceberg", catalog_type: "glue", catalog_database: "linked", base_location_subpath: "daily" },
      unqualified,
    ),
    /BASE_LOCATION = '_dbt\/main\/orders\/daily'/,
  );
  assert.throws(
    () => snowflake.snowflakeIcebergConfig({ table_format: "iceberg", catalog_type: "glue", catalog_database: "linked", base_location_root: "root" }),
    errorCode("INVALID_MODEL_CONFIG"),
  );

  const bigQuery = new RecordingAdapter("bigquery").modelMaterialization;
  assert.equal(bigQuery.bigQueryTableConfig(), "");
  assert.match(
    bigQuery.bigQueryTableConfig({ table_format: "iceberg", external_volume: "gs://bucket" }, unqualified),
    /storage_uri='gs:\/\/bucket\/_dbt\/main\/orders'/,
  );
  assert.throws(() => bigQuery.bigQueryTableConfig({ table_format: "iceberg", external_volume: "gs://bucket" }), errorCode("INVALID_MODEL_CONFIG"));

  const databricks = new RecordingAdapter("databricks");
  await assert.rejects(databricks.modelMaterialization.databricksRelationTags(unqualified), errorCode("INVALID_MODEL_CONFIG"));
  await assert.rejects(
    databricks.modelMaterialization.databricksTableConfig({ table_format: "iceberg", use_uniform: true, location_root: "s3://bucket" }),
    errorCode("INVALID_MODEL_CONFIG"),
  );
  await assert.rejects(
    databricks.modelMaterialization.databricksTableConfig({ table_format: "iceberg", use_uniform: false }),
    errorCode("INVALID_MODEL_CONFIG"),
  );
  databricks.responses.set(
    "SELECT tag_name",
    result(
      ["tag_name", "tag_value"],
      [
        ["owner", "finance"],
        ["empty", null],
        [null, "ignored"],
      ],
    ),
  );
  assert.deepEqual(
    await databricks.modelMaterialization.databricksRelationTags({ database: "catalog", schema: "sales", identifier: "orders" }),
    new Map([
      ["owner", "finance"],
      ["empty", ""],
    ]),
  );

  const athena = new RecordingAdapter("athena").modelMaterialization;
  assert.equal(athena.athenaTableLocation(unqualified, { s3_data_dir: "s3://bucket", s3_data_naming: "schema_table" }), "s3://bucket/default/orders/");
  assert.deepEqual(athena.athenaGlueRelation(unqualified), { databaseName: "default", tableName: "orders" });
});

test("validates BigQuery materialized view partitions and overwrite requirements", async () => {
  const adapter = new RecordingAdapter("bigquery");
  await adapter.createModel(model("materialized_view", { partition_by: "created_at" }));
  assert.match(
    adapter.statements.find((statement) => statement.startsWith("CREATE")),
    /PARTITION BY DATE_TRUNC\(`created_at`, DAY\)/,
  );

  adapter.metadata = { type: "table" };
  await assert.rejects(
    adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "insert_overwrite" }),
    (error) => error.code === "INVALID_INCREMENTAL_CONFIG" && /requires partition_by/.test(error.message),
  );
  for (const [partition_by, code] of [
    [{ field: "created_at", time_ingestion_partitioning: true }, "INVALID_MODEL_CONFIG"],
    [{ field: "created_at", copy_partitions: true }, "INVALID_MODEL_CONFIG"],
    [{ field: "created_at", data_type: "invalid" }, "INVALID_INCREMENTAL_CONFIG"],
  ]) {
    const invalid = new RecordingAdapter("bigquery");
    await assert.rejects(invalid.createModel(model("materialized_view", { partition_by })), errorCode(code));
  }
});

test("accepts Databricks SQL Warehouses for Iceberg and retries unknown runtimes", async () => {
  const adapter = new RecordingAdapter("databricks");
  const versionQuery = "SELECT current_version()";
  adapter.responses.set(versionQuery, result(["dbr_version", "dbsql_version"], [[null, null]]));
  const config = { table_format: "iceberg", use_uniform: true, location_root: "s3://bucket/root" };
  await assert.rejects(adapter.createModel(model("table", config)), errorCode("UNSUPPORTED_DATABRICKS_CAPABILITY"));
  adapter.responses.set(versionQuery, result(["dbr_version", "dbsql_version"], [[null, "2025.12"]]));
  await adapter.createModel(model("table", config));
  assert.match(
    adapter.statements.find((statement) => statement.startsWith("CREATE")),
    /LOCATION 's3:\/\/bucket\/root\/orders'/,
  );
  assert.equal(adapter.statements.filter((statement) => statement.startsWith(versionQuery)).length, 2);
});

test("rejects conflicting Athena Iceberg locations and overwrite writes", async () => {
  const adapter = new RecordingAdapter("athena");
  adapter.profile = { schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
  const materialization = adapter.modelMaterialization;
  assert.throws(
    () => materialization.athenaTableLocation(relation, { table_type: "iceberg", external_location: "s3://bucket/external" }),
    (error) => error.code === "INVALID_MODEL_CONFIG" && /external_location/.test(error.message),
  );
  await assert.rejects(
    materialization.athenaWriteIncremental({ relation, sql, columns: adapter.sourceColumns, config: { table_type: "iceberg" }, overwrite: true }),
    (error) => error.code === "UNSUPPORTED_INCREMENTAL_STRATEGY" && /Hive/.test(error.message),
  );
  assert.deepEqual(adapter.statements, []);
});

test("validates Athena partition specifications and missing column types", async () => {
  const adapter = new RecordingAdapter("athena");
  const materialization = adapter.modelMaterialization;
  assert.match(await materialization.athenaCtasQuery(sql, { partitionedBy: " status " }), /"status" FROM/);
  assert.equal(await materialization.athenaCtasQuery(sql, { partitioned_by: null }), sql.slice(0, -1));
  for (const partitioned_by of [42, {}, ["status", null], [" "]]) {
    await assert.rejects(materialization.athenaCtasQuery(sql, { partitioned_by }), errorCode("INVALID_MODEL_CONFIG"));
  }

  adapter.responses.set("SELECT DISTINCT CAST", result(["status"], [["open"]]));
  await assert.rejects(
    materialization.athenaWriteIncremental({ relation, sql, columns: [{ name: "status", type: "" }], config: { partitioned_by: "status" }, overwrite: false }),
    (error) => error.code === "INVALID_MODEL_CONFIG" && /status.*missing from the model query/.test(error.message),
  );
  assert.equal(
    adapter.statements.some((statement) => statement.startsWith("INSERT INTO")),
    false,
  );
});

test("requires a project and dataset to refresh a BigQuery materialized view", async () => {
  const adapter = new RecordingAdapter("bigquery");
  const materialization = adapter.modelMaterialization;
  for (const target of [{ identifier: "orders" }, { database: "warehouse", identifier: "orders" }, { schema: "sales", identifier: "orders" }]) {
    await assert.rejects(materialization.refreshBigQueryMaterializedView(target), errorCode("INVALID_MODEL_CONFIG"));
  }
  assert.deepEqual(adapter.statements, []);
  adapter.profile = { database: "warehouse", schema: "sales", target: {} };
  await materialization.refreshBigQueryMaterializedView({ identifier: "orders" });
  assert.deepEqual(adapter.statements, ["CALL BQ.REFRESH_MATERIALIZED_VIEW('warehouse.sales.orders')"]);
});

test("validates ingestion-time partition expressions before rendering SQL", () => {
  const materialization = new RecordingAdapter("bigquery").modelMaterialization;
  for (const dataType of ["date", "int64", "datetime"]) {
    assert.throws(
      () => materialization.bigQueryPartitionExpression({ field: "event_at", dataType, timeIngestionPartitioning: true }),
      (error) => error.code === "INVALID_INCREMENTAL_CONFIG" && /timestamp/.test(error.message),
    );
  }
  assert.equal(
    materialization.bigQueryPartitionExpression({ field: "event_at", timeIngestionPartitioning: true }, "source", true),
    "TIMESTAMP_TRUNC(source.`_PARTITIONTIME`, DAY)",
  );
});

test("replaces Databricks streaming tables and metric views across relation types", async () => {
  for (const [materialized, existingType, kind] of [
    ["streaming_table", "streaming_table", "TABLE"],
    ["streaming_table", "view", "VIEW"],
    ["metric_view", "table", "TABLE"],
    ["metric_view", "view", "VIEW"],
    ["metric_view", "materialized_view", "MATERIALIZED VIEW"],
  ]) {
    const adapter = new RecordingAdapter("databricks");
    adapter.metadata = { type: existingType };
    const body = materialized === "metric_view" ? "version: 1\nsource: orders" : sql;
    await adapter.createModel({ ...model(materialized, {}), sql: body, fullRefresh: true });
    assert.match(adapter.statements[0], new RegExp(`^ALTER ${kind} .* RENAME TO `), `${materialized}/${existingType}`);
    assert.ok(
      adapter.statements.some((statement) => statement.startsWith(materialized === "metric_view" ? "CREATE OR REPLACE VIEW" : "CREATE STREAMING TABLE")),
    );
    assert.equal(adapter.drops.length, 1);
    assert.match(adapter.drops[0].identifier, /^__dbt_(?:streaming_table|metric_view)_backup_/);
  }
  const metric = new RecordingAdapter("databricks");
  metric.metadata = { type: "metric_view" };
  await metric.createModel({ ...model("metric_view", {}), sql: "version: 1\nsource: orders" });
  assert.match(metric.statements[0], /^CREATE OR REPLACE VIEW/);
  assert.deepEqual(metric.drops, []);
});

test("reports unavailable ClickHouse distributed settings metadata", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  adapter.profile = { schema: "sales", target: { cluster: "warehouse" } };
  adapter.responses.set("SELECT value FROM system.settings", new Error("settings are restricted"));
  await assert.rejects(
    adapter.createModel(model("distributed_table", {})),
    (error) => error.code === "INVALID_DISTRIBUTED_MATERIALIZATION" && /insert_distributed_sync/.test(error.message),
  );
  assert.equal(adapter.statements.length, 1);
});

test("validates incremental schema modes before changing a table", async () => {
  const adapter = new RecordingAdapter("snowflake");
  adapter.metadata = { type: "table" };
  await assert.rejects(
    adapter.createModel({ ...model("incremental", {}), incrementalStrategy: "append", onSchemaChange: "unknown" }),
    errorCode("UNSUPPORTED_SCHEMA_CHANGE_MODE"),
  );
  assert.deepEqual(adapter.statements, []);
});

test("reads Databricks metric definitions through both metadata interfaces", async () => {
  const adapter = new RecordingAdapter("databricks");
  const materialization = adapter.modelMaterialization;
  const describeError = new Error("describe denied");
  const showError = new Error("show denied");
  adapter.responses.set("DESCRIBE TABLE EXTENDED", result(["name", "value"], [["View Text", "  version: 1\nsource: orders  "]]));
  assert.equal(await materialization.databricksMetricViewDefinition(relation), "version: 1\nsource: orders");
  assert.equal(adapter.statements.length, 1);

  adapter.responses.set("DESCRIBE TABLE EXTENDED", describeError);
  adapter.responses.set("SHOW CREATE TABLE", result(["statement"], [["CREATE VIEW v AS $$\nversion: 1\nsource: orders\n$$"]]));
  assert.equal(await materialization.databricksMetricViewDefinition(relation), "version: 1\nsource: orders");

  adapter.responses.set("SHOW CREATE TABLE", showError);
  await assert.rejects(materialization.databricksMetricViewDefinition(relation), (error) => {
    assert.equal(error.code, "METRIC_VIEW_METADATA_UNAVAILABLE");
    assert.deepEqual(error.cause.errors, [describeError, showError]);
    return true;
  });
  adapter.responses.set("DESCRIBE TABLE EXTENDED", result(["name", "value"], []));
  await assert.rejects(materialization.databricksMetricViewDefinition(relation), (error) => {
    assert.equal(error.code, "METRIC_VIEW_METADATA_UNAVAILABLE");
    assert.equal(error.cause, showError);
    return true;
  });
  adapter.responses.set("SHOW CREATE TABLE", result(["statement"], [["  "]]));
  await assert.rejects(materialization.databricksMetricViewDefinition(relation), errorCode("METRIC_VIEW_METADATA_UNAVAILABLE"));
});

test("renders Athena Iceberg table properties and validates their names and values", async () => {
  const adapter = new RecordingAdapter("athena");
  adapter.profile = { schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
  const materialization = adapter.modelMaterialization;
  const options = await materialization.athenaCtasOptions(relation, {
    table_type: "iceberg",
    table_properties: { enabled: " TRUE ", retention: "1.5e2", owner: "O'Brien", retries: 2, archived: false },
  });
  assert.match(options, /enabled = true, retention = 1\.5e2, owner = 'O''Brien', retries = 2, archived = false/);
  for (const properties of [{ location: "s3://other" }, { "bad key": 1 }, { value: {} }, { value: Infinity }, []]) {
    await assert.rejects(
      materialization.athenaCtasOptions(relation, { table_type: "iceberg", table_properties: properties }),
      errorCode("INVALID_MODEL_CONFIG"),
    );
  }
  await assert.rejects(materialization.athenaCtasOptions(relation, { table_properties: { owner: "sales" } }), errorCode("INVALID_MODEL_CONFIG"));
});

test("parses escaped ClickHouse relation names and compares server versions", () => {
  const materialization = new RecordingAdapter("clickhouse").modelMaterialization;
  assert.deepEqual(materialization.clickhouseMaterializedViewTarget('-- materialization_target_table: `sales``archive`."order.items";'), {
    schema: "sales`archive",
    identifier: "order.items",
  });
  for (const target of ['"unterminated', "`sales`suffix.orders", ".orders"]) {
    assert.throws(() => materialization.clickhouseMaterializedViewTarget("-- materialization_target_table: " + target), errorCode("INVALID_MODEL_CONFIG"));
  }
  assert.equal(materialization.clickhouseVersionAtLeast("26.1", "26.1.0"), true);
  assert.equal(materialization.clickhouseVersionAtLeast("26.1.2", "26.1"), true);
  assert.equal(materialization.clickhouseVersionAtLeast("25.12", "26.1"), false);
  assert.throws(() => materialization.clickhouseVersionAtLeast("development", "26.1"), errorCode("CLICKHOUSE_VERSION_UNAVAILABLE"));
});

test("uses the default Athena catalog and preserves optional documentation fields", async () => {
  const adapter = new RecordingAdapter("athena");
  adapter.profile = { schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
  const materialization = adapter.modelMaterialization;
  assert.equal(materialization.athenaUsesGlueCatalog(), true);
  assert.deepEqual(materialization.athenaGlueRelation({ identifier: "orders" }), { databaseName: "sales", tableName: "orders" });
  adapter.profile.target = { catalog: "external" };
  assert.equal(materialization.athenaUsesGlueCatalog(), false);
  assert.throws(() => materialization.athenaGlueRelation(relation), errorCode("UNSUPPORTED_ATHENA_CATALOG_OPERATION"));
  adapter.profile.target.glue_catalog_id = "123";
  assert.equal(materialization.athenaUsesGlueCatalog(), true);

  const calls = [];
  adapter.athenaAwsResources = {
    async persistTableDocs(target, docs) {
      calls.push([target, docs]);
      return [];
    },
  };
  const node = {
    uniqueId: "model.analytics.orders",
    description: "Orders",
    config: { materialized: "table" },
    columns: [
      { name: "id", quote: false },
      { name: "status", description: "Order status" },
    ],
  };
  const project = { name: "analytics", version: "1.0" };
  await adapter.persistResourceDocs({ node, relation, project });
  assert.deepEqual(calls[0][1].columns, []);
  assert.equal(Object.hasOwn(calls[0][1], "description"), false);
  node.config.persistDocs = { columns: true };
  await adapter.persistResourceDocs({ node, relation, project });
  assert.deepEqual(calls[1][1].columns, node.columns);
  assert.equal(Object.hasOwn(calls[1][1], "description"), false);
});

test("uses Snowflake Iceberg defaults for an external volume", async () => {
  const adapter = new RecordingAdapter("snowflake");
  await adapter.createModel(model("dynamic_table", { table_format: "iceberg", snowflake_warehouse: "WH", external_volume: "MY_VOLUME" }));
  assert.match(adapter.statements[0], /BASE_LOCATION = '_dbt\/sales\/orders'/);
  assert.match(adapter.statements[0], /ICEBERG_VERSION = 2/);
});

test("replaces an interactive table when its target lag is removed", async () => {
  const adapter = new RecordingAdapter("snowflake");
  adapter.metadata = { type: "interactive_table" };
  adapter.responses.set("SHOW INTERACTIVE TABLES", result(["name", "target_lag", "cluster_by"], [["orders", "2 minutes", "(id)"]]));
  await adapter.createModel(model("interactive_table", { cluster_by: ["id"] }));
  assert.ok(adapter.statements.some((statement) => /^CREATE OR REPLACE INTERACTIVE TABLE/.test(statement)));
});

test("replaces BigQuery views when partition metadata is incomplete", async () => {
  for (const [metadata, partition] of [
    [{ timePartitioning: { type: "DAY" } }, { field: "created_at", data_type: "date" }],
    [
      { rangePartitioning: { range: { start: "0", end: "100", interval: "10" } } },
      { field: "id", data_type: "int64", range: { start: 0, end: 100, interval: 10 } },
    ],
  ]) {
    const adapter = new RecordingAdapter("bigquery");
    adapter.metadata = { type: "materialized_view" };
    adapter.bqTable = metadata;
    await adapter.createModel(model("materialized_view", { partition_by: partition }));
    assert.deepEqual(adapter.drops, [relation]);
    assert.match(adapter.statements[0], /^CREATE MATERIALIZED VIEW/);
  }
});

test("renders Databricks schedules without optional intervals or time zones", async () => {
  for (const [schedule, expected] of [
    [{ cron: "0 0 * * *" }, /SCHEDULE CRON '0 0 \* \* \*'/],
    [{ on_update: true }, /TRIGGER ON UPDATE/],
  ]) {
    const adapter = new RecordingAdapter("databricks");
    await adapter.createModel(model("streaming_table", { schedule }));
    assert.match(adapter.statements[0], expected);
    assert.doesNotMatch(adapter.statements[0], /AT TIME ZONE|AT MOST EVERY/);
  }
});

test("validates snapshots with a missing strategy", async () => {
  const adapter = new RecordingAdapter("snowflake");
  await assert.rejects(adapter.createSnapshot(snapshot({ unique_key: "id" })), errorCode("INVALID_SNAPSHOT_CONFIG"));
  assert.deepEqual(adapter.statements, []);
});

test("changes a Snowflake dynamic table to downstream scheduling when metadata omits the scheduler", async () => {
  const adapter = new RecordingAdapter("snowflake");
  adapter.metadata = { type: "dynamic_table" };
  adapter.responses.set("SHOW DYNAMIC TABLES", result(["name", "target_lag", "warehouse"], [["orders", "1 minute", "WH"]]));
  await adapter.createModel(model("dynamic_table", { snowflake_warehouse: "WH", target_lag: "downstream" }));
  assert.ok(adapter.statements.some((statement) => /SET TARGET_LAG = DOWNSTREAM/.test(statement)));
  assert.ok(adapter.statements.every((statement) => !statement.startsWith("CREATE OR REPLACE")));
});

test("renders automatic clustering for a Databricks materialized view", async () => {
  const adapter = new RecordingAdapter("databricks");
  await adapter.createModel(model("materialized_view", { auto_liquid_cluster: true, schedule: { on_update: true } }));
  assert.match(adapter.statements[0], /^CREATE OR REPLACE MATERIALIZED VIEW [\s\S]*CLUSTER BY AUTO[\s\S]*TRIGGER ON UPDATE/);
});

test("updates a ClickHouse materialized view with a three-part target name", async () => {
  const adapter = new RecordingAdapter("clickhouse");
  const definition = "CREATE MATERIALIZED VIEW sales.orders TO analytics.sales.target AS SELECT id FROM source_orders";
  adapter.getRelationMetadata = async (target) => ({ type: target.identifier === "target" ? "table" : "materialized_view" });
  adapter.responses.set("SELECT create_table_query FROM system.tables", result(["create_table_query"], [[definition]]));
  await adapter.createModel({
    ...model("materialized_view", {}),
    sql: "-- materialization_target_table: `analytics`.`sales`.`target`\nSELECT id FROM source_orders",
  });
  assert.ok(adapter.statements.some((statement) => /MODIFY QUERY\nSELECT id FROM source_orders/.test(statement)));
  assert.ok(adapter.statements.every((statement) => !statement.startsWith("DROP ")));
});
