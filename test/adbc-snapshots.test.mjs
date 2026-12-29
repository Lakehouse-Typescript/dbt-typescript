import assert from "node:assert/strict";
import test from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

const relation = { database: "warehouse", schema: "sales", identifier: "history" };
const columns = [
  { name: "id", type: "BIGINT" },
  { name: "status", type: "VARCHAR" },
  { name: "changed_at", type: "TIMESTAMP" },
];
const metadata = ["dbt_scd_id", "dbt_updated_at", "dbt_valid_from", "dbt_valid_to"].map((name) => ({ name, type: "TIMESTAMP" }));

class SnapshotAdapter extends AdbcAdapter {
  statements = [];
  exists = true;
  targetColumns = [...columns, ...metadata];
  sourceColumns = columns;
  failure;
  provider = "delta";
  atomic = false;

  async execute(sql) {
    this.statements.push(sql);
    if (this.failure?.test(sql)) throw new Error("warehouse rejected statement");
    let rows = [];
    if (sql.startsWith("DESCRIBE TABLE EXTENDED")) rows = [["Provider", this.provider]];
    if (sql.startsWith("SELECT engine FROM system.databases")) rows = [[this.atomic ? "Atomic" : "Ordinary"]];
    return { columns: [], columnTypes: [], rows, rowCount: rows.length };
  }

  async getColumnsInQuery() {
    return this.sourceColumns;
  }
  async getColumnsInRelation() {
    return this.targetColumns;
  }
  async relationExists() {
    return this.exists;
  }
}

const snapshot = (config = {}) => ({
  relation,
  sql: "select id, status, changed_at from source",
  config: { strategy: "timestamp", unique_key: "id", updated_at: "changed_at", ...config },
});

test("reports an unknown snapshot format when warehouse metadata omits it", async () => {
  for (const warehouse of ["spark", "databricks"]) {
    const adapter = new SnapshotAdapter(warehouse);
    adapter.provider = undefined;
    await assert.rejects(
      adapter.createSnapshot(snapshot({ file_format: "delta" })),
      (error) => error.code === "UNSUPPORTED_SNAPSHOT_FORMAT" && /unknown/.test(error.message),
    );
    assert.ok(adapter.statements.some((sql) => sql.startsWith("DESCRIBE TABLE EXTENDED")));
    assert.ok(!adapter.statements.some((sql) => sql.startsWith("MERGE")));
  }
});

test("creates snapshot schemas from the relation or profile when names are unqualified", async () => {
  for (const [schema, profileSchema, expected] of [
    ["archive", "sales", "archive"],
    [undefined, "sales", "sales"],
    [undefined, undefined, "default"],
  ]) {
    for (const exists of [false, true]) {
      const adapter = new SnapshotAdapter("trino");
      adapter.exists = exists;
      if (profileSchema) adapter.profile = { database: "warehouse", schema: profileSchema, target: {} };
      const schemas = [];
      adapter.createSchema = async (name) => schemas.push(name);
      const target = { identifier: "history", ...(schema ? { schema } : {}) };
      await adapter.createSnapshot({ ...snapshot(), relation: target });
      assert.deepEqual(schemas, [expected]);
      const renderedTarget = schema || profileSchema ? `"${expected}"."history"` : '"history"';
      assert.ok(adapter.statements.some((sql) => sql.includes(renderedTarget)));
    }
  }
});

test("creates initial snapshots with custom metadata and validates the source", async () => {
  const adapter = new SnapshotAdapter("trino");
  adapter.exists = false;
  await adapter.createSnapshot(snapshot({ hard_deletes: "new_record", snapshot_meta_column_names: { dbt_valid_from: "starts_at" } }));
  const create = adapter.statements.find((sql) => sql.startsWith("CREATE TABLE"));
  assert.match(create, /"starts_at"/);
  assert.match(create, /"dbt_is_deleted"/);
  assert.match(create, /changed_at/);
  for (const [config, code] of [
    [{ unique_key: [] }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "unknown" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ updated_at: "" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ updated_at: "missing" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ unique_key: "missing" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "check", check_cols: [] }, "INVALID_SNAPSHOT_CONFIG"],
    [{ strategy: "check", check_cols: ["missing"] }, "INVALID_SNAPSHOT_CONFIG"],
    [{ hard_deletes: "invalid" }, "INVALID_SNAPSHOT_CONFIG"],
    [{ snapshot_meta_column_names: { dbt_valid_to: "dbt_valid_from" } }, "INVALID_SNAPSHOT_CONFIG"],
  ]) {
    await assert.rejects(adapter.createSnapshot(snapshot(config)), { code });
  }
  await assert.rejects(adapter.createSnapshot({ ...snapshot(), sql: "" }), { code: "EMPTY_SNAPSHOT" });
  adapter.sourceColumns = [...columns, { name: "dbt_scd_id", type: "VARCHAR" }];
  await assert.rejects(adapter.createSnapshot(snapshot()), { code: "INVALID_SNAPSHOT_CONFIG" });
});

test("merges snapshots with checks, hard deletes and new columns across warehouses", async () => {
  for (const warehouse of ["trino", "exasol", "redshift", "spark", "databricks", "bigquery", "snowflake"]) {
    const adapter = new SnapshotAdapter(warehouse);
    adapter.targetColumns = [...metadata, columns[0], columns[2]];
    await adapter.createSnapshot(
      snapshot({
        strategy: "check",
        check_cols: ["status"],
        hard_deletes: "new_record",
        file_format: "delta",
        dbt_valid_to_current: "TIMESTAMP '9999-12-31 00:00:00'",
      }),
    );
    const sql = adapter.statements.join("\n");
    assert.match(sql, /ALTER TABLE/, warehouse);
    assert.match(sql, /NOT EXISTS/, warehouse);
    assert.match(sql, /__dbt_change_type/, warehouse);
    assert.match(sql, /dbt_is_deleted/, warehouse);
    const plain = sql.replaceAll(/["`]/g, "");
    assert.match(
      plain,
      /dbt_target\.dbt_scd_id = dbt_stage\.dbt_scd_id AND \(dbt_target\.id = dbt_stage\.id OR \(dbt_target\.id IS NULL AND dbt_stage\.id IS NULL\)\)/,
      warehouse,
    );
    if (warehouse === "redshift") {
      assert.match(sql, /BEGIN TRANSACTION/);
      assert.match(sql, /COMMIT/);
      assert.match(sql, /DROP TABLE IF EXISTS/);
    } else {
      assert.match(sql, /MERGE INTO/);
    }
    if (warehouse === "spark" || warehouse === "databricks") assert.match(sql, /DROP VIEW IF EXISTS/);
  }
});

test("executes the Redshift snapshot staging SQL locally through delete, restore and replay", async () => {
  const db = await DuckDBInstance.create(":memory:");
  const connection = await db.connect();
  try {
    for (const mode of ["new_record", "invalidate"]) {
      const adapter = new SnapshotAdapter("redshift");
      adapter.exists = false;
      adapter.execute = (sql) => connection.run(sql);
      adapter.targetColumns = [...columns, ...metadata, { name: "dbt_is_deleted", type: "BOOLEAN" }];
      const relation = { schema: "main", identifier: `orders_${mode}` };
      const step = async (status, time) => {
        const sql = `select 1 as id, '${status}' as status, timestamp '${time}' as changed_at${status ? "" : " where false"}`;
        await adapter.createSnapshot({ ...snapshot({ hard_deletes: mode }), relation, sql });
        adapter.exists = true;
      };
      await step("new", "2021-01-01");
      await step("", "2021-01-01");
      await step("restored", "2021-01-01");
      await step("paid", "2021-01-02");
      await step("paid", "2021-01-02");
      const result = await connection.runAndReadAll(
        `select count(*), count(distinct dbt_scd_id), count(*) filter (where dbt_valid_to is null and status = 'paid'),
          bool_and(dbt_valid_from < dbt_valid_to), bool_and(dbt_valid_from >= previous_end)
         from (select *, lag(dbt_valid_to) over (order by dbt_valid_from) as previous_end from ${relation.identifier})`,
      );
      const count = mode === "new_record" ? 4n : 3n;
      assert.deepEqual(result.getRowsJS(), [[count, count, 1n, true, true]]);
    }
  } finally {
    connection.closeSync();
    db.closeSync();
  }
});

test("Redshift snapshot staging updates only the matching composite key", async () => {
  const db = await DuckDBInstance.create(":memory:");
  const connection = await db.connect();
  try {
    const adapter = new SnapshotAdapter("redshift");
    adapter.execute = (sql) => connection.run(sql);
    adapter.exists = false;
    adapter.sourceColumns = [{ name: "tenant", type: "VARCHAR" }, { name: "id", type: "VARCHAR" }, ...columns.slice(1)];
    adapter.targetColumns = [...adapter.sourceColumns, ...metadata];
    const write = (status, day) =>
      adapter.createSnapshot({
        ...snapshot({ unique_key: ["tenant", "id"] }),
        relation: { schema: "main", identifier: "accounts" },
        sql: `select * from (values ('us|east', '7', '${status}', timestamp '2025-01-0${day}'),
                ('us', 'east|7', 'open', timestamp '2025-01-01')) as rows(tenant, id, status, changed_at)`,
      });
    await write("open", 1);
    const ids = await connection.runAndReadAll("select count(distinct dbt_scd_id) from accounts");
    assert.deepEqual(ids.getRowsJS(), [[2n]]);
    // Reproduce a pre-upgrade table with two open rows sharing the same old ID.
    await connection.run("update accounts set dbt_scd_id = md5(tenant || '|' || id || '|' || cast(dbt_valid_from as varchar))");
    const legacy = await connection.runAndReadAll("select count(distinct dbt_scd_id) from accounts");
    assert.deepEqual(legacy.getRowsJS(), [[1n]]);
    adapter.exists = true;
    for (let run = 0; run < 2; run++) {
      await write("paid", 2);
      const rows = await connection.runAndReadAll("select tenant, status, dbt_valid_to is null from accounts order by tenant, dbt_valid_from");
      assert.deepEqual(rows.getRowsJS(), [
        ["us", "open", true],
        ["us|east", "open", false],
        ["us|east", "paid", true],
      ]);
    }
  } finally {
    connection.closeSync();
    db.closeSync();
  }
});

test("rolls back failed Redshift snapshots and validates Spark table formats", async () => {
  const redshift = new SnapshotAdapter("redshift");
  redshift.failure = /^UPDATE /;
  await assert.rejects(redshift.createSnapshot(snapshot()), /warehouse rejected/);
  assert.ok(redshift.statements.some((sql) => sql === "ROLLBACK"));
  assert.ok(redshift.statements.some((sql) => sql.startsWith("DROP TABLE IF EXISTS")));
  const spark = new SnapshotAdapter("spark");
  await assert.rejects(spark.createSnapshot(snapshot()), { code: "UNSUPPORTED_SNAPSHOT_FORMAT" });
  spark.provider = "parquet";
  await assert.rejects(spark.createSnapshot(snapshot({ file_format: "delta" })), { code: "UNSUPPORTED_SNAPSHOT_FORMAT" });
  const missing = new SnapshotAdapter("trino");
  missing.targetColumns = columns;
  await assert.rejects(missing.createSnapshot(snapshot()), { code: "INVALID_SNAPSHOT_TARGET" });
});

test("validates Hudi snapshot primary keys and table options", async () => {
  for (const primaryKey of [undefined, " id ", ["id"]]) {
    const adapter = new SnapshotAdapter("spark");
    adapter.exists = false;
    await adapter.createSnapshot(snapshot({ file_format: "hudi", options: { ...(primaryKey === undefined ? {} : { primaryKey }), type: "cow" } }));
    const create = adapter.statements.find((sql) => sql.startsWith("CREATE TABLE"));
    assert.match(create, /USING hudi/i);
    assert.match(create, /primaryKey "id"/);
  }
  for (const options of [{ primaryKey: "status" }, { "invalid option": "x" }]) {
    const adapter = new SnapshotAdapter("databricks");
    adapter.exists = false;
    await assert.rejects(adapter.createSnapshot(snapshot({ file_format: "hudi", options })), { code: "INVALID_SNAPSHOT_CONFIG" });
  }
});

test("uses atomic and fallback table swaps for ClickHouse snapshots", async () => {
  for (const atomic of [true, false]) {
    const adapter = new SnapshotAdapter("clickhouse");
    adapter.atomic = atomic;
    await adapter.createSnapshot(snapshot({ strategy: "check", check_cols: "status", hard_deletes: "invalidate" }));
    const sql = adapter.statements.join("\n");
    assert.match(sql, /halfMD5/);
    assert.match(sql, /INSERT INTO/);
    const joins = adapter.statements.filter((statement) => /LEFT ANTI JOIN|INNER JOIN \(SELECT/.test(statement));
    assert.equal(joins.length, 2);
    for (const statement of joins) {
      assert.match(statement.replaceAll(/["`]/g, ""), /isNotDistinctFrom\(dbt_snapshot_target\.id, dbt_snapshot_changes\.id\)/);
    }
    assert.match(joins[1].replaceAll(/["`]/g, ""), /INNER JOIN \(SELECT dbt_scd_id, id, dbt_valid_to FROM/);
    assert.match(sql, atomic ? /EXCHANGE TABLES/ : /RENAME TABLE/);
    assert.match(sql, /DROP TABLE IF EXISTS/);
  }
});

test("preserves snapshot write errors when temporary table cleanup fails", async () => {
  for (const warehouse of ["clickhouse", "redshift", "spark"]) {
    const adapter = new SnapshotAdapter(warehouse);
    adapter.provider = "delta";
    const failure = new Error("snapshot write failed");
    const execute = adapter.execute.bind(adapter);
    adapter.execute = async (sql) => {
      const result = await execute(sql);
      if (/^(?:INSERT INTO|UPDATE |MERGE INTO)/.test(sql)) throw failure;
      if (/^DROP (?:TABLE|VIEW) IF EXISTS/.test(sql)) throw new Error("cleanup failed");
      return result;
    };
    await assert.rejects(adapter.createSnapshot(snapshot(warehouse === "spark" ? { file_format: "delta" } : {})), (error) => error === failure, warehouse);
    const drops = adapter.statements.filter((sql) => /^DROP (?:TABLE|VIEW) IF EXISTS/.test(sql));
    assert.equal(drops.length, warehouse === "clickhouse" ? 3 : 1, warehouse);
    if (warehouse === "redshift") assert.ok(adapter.statements.includes("ROLLBACK"));
  }
});

test("replaces Athena Hive snapshots and restores the target when the swap fails", async () => {
  for (const failSwap of [false, true]) {
    const adapter = new SnapshotAdapter("athena");
    adapter.profile = { database: "AwsDataCatalog", schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
    adapter.targetColumns = [...columns, ...metadata, { name: "dbt_is_deleted", type: "BOOLEAN" }];
    const operations = [];
    const execute = adapter.execute.bind(adapter);
    adapter.execute = async (sql) => {
      const result = await execute(sql);
      return sql.startsWith("SHOW CREATE TABLE") ? { ...result, rows: [["CREATE EXTERNAL TABLE history"]] } : result;
    };
    adapter.athenaAwsResources = {
      getTableLocation: async (table) => {
        operations.push(["location", table]);
        return "s3://bucket/old/";
      },
      deleteS3Prefix: async (location) => operations.push(["delete", location]),
    };
    adapter.renameRelation = async (from, to) => {
      operations.push(["rename", from.identifier, to.identifier]);
      if (failSwap && from.identifier.startsWith("__dbt_snapshot_") && !from.identifier.startsWith("__dbt_snapshot_backup_")) {
        throw new Error("swap failed");
      }
    };
    adapter.dropRelation = async (target, config) => operations.push(["drop", target.identifier, config]);
    const run = () => adapter.createSnapshot(snapshot({ s3_data_dir: "s3://bucket/data", hard_deletes: "new_record" }));
    if (failSwap) await assert.rejects(run(), /swap failed/);
    else await run();
    const create = adapter.statements.find((sql) => sql.startsWith("CREATE TABLE"));
    assert.match(create, /UNION ALL/);
    assert.match(create, /COALESCE\(dbt_snapshot_target/);
    assert.match(create, /NOT EXISTS/);
    assert.match(
      create.replaceAll(/["`]/g, ""),
      /dbt_snapshot_target\.dbt_scd_id = dbt_snapshot_updated\.dbt_scd_id AND \(dbt_snapshot_target\.id = dbt_snapshot_updated\.id/,
    );
    const renames = operations.filter(([kind]) => kind === "rename");
    assert.equal(renames.length, 3 - (failSwap ? 0 : 1));
    assert.equal(renames.at(-1)[2], "history");
    assert.equal(
      operations.some(([kind]) => kind === "delete"),
      !failSwap,
    );
    assert.ok(operations.some(([kind, name]) => kind === "drop" && name.startsWith("__dbt_snapshot_")));
  }
});

test("keeps the Athena snapshot backup when restoration fails", async () => {
  const adapter = new SnapshotAdapter("athena");
  adapter.profile = { database: "AwsDataCatalog", schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
  const execute = adapter.execute.bind(adapter);
  adapter.execute = async (sql) => {
    const result = await execute(sql);
    return sql.startsWith("SHOW CREATE TABLE") ? { ...result, rows: [["CREATE EXTERNAL TABLE history"]] } : result;
  };
  const operations = [];
  adapter.athenaAwsResources = {
    getTableLocation: async () => "s3://bucket/old/",
    deleteS3Prefix: async (location) => operations.push(["delete", location]),
  };
  const failure = new Error("promotion failed");
  adapter.renameRelation = async (from, to) => {
    operations.push(["rename", from.identifier, to.identifier]);
    if (from.identifier.startsWith("__dbt_snapshot_backup_")) throw new Error("restore failed");
    if (to.identifier === "history") throw failure;
  };
  adapter.dropRelation = async (target) => operations.push(["drop", target.identifier]);
  await assert.rejects(adapter.createSnapshot(snapshot({ s3_data_dir: "s3://bucket/data" })), (error) => error === failure);
  const renames = operations.filter(([kind]) => kind === "rename");
  assert.equal(renames.length, 3);
  assert.equal(renames[0][2], renames[2][1]);
  assert.ok(operations.some(([kind, name]) => kind === "drop" && name === renames[1][1]));
  assert.ok(!operations.some(([kind, name]) => kind === "drop" && name === renames[0][2]));
  assert.ok(!operations.some(([kind]) => kind === "delete"));
});

test("preserves Athena snapshot outcomes when staging cleanup fails", async () => {
  for (const failPromotion of [false, true]) {
    const adapter = new SnapshotAdapter("athena");
    adapter.profile = { database: "AwsDataCatalog", schema: "sales", target: { s3_data_dir: "s3://bucket/data", native_drop: true } };
    const execute = adapter.execute.bind(adapter);
    adapter.execute = async (sql) => {
      const result = await execute(sql);
      return sql.startsWith("SHOW CREATE TABLE") ? { ...result, rows: [["CREATE EXTERNAL TABLE history"]] } : result;
    };
    const failure = new Error("promotion failed");
    const renames = [];
    const drops = [];
    adapter.renameRelation = async (from, to) => {
      renames.push([from.identifier, to.identifier]);
      if (failPromotion && to.identifier === "history" && !from.identifier.startsWith("__dbt_snapshot_backup_")) throw failure;
    };
    adapter.dropRelation = async (target) => {
      drops.push(target.identifier);
      if (!target.identifier.startsWith("__dbt_snapshot_backup_")) throw new Error("cleanup failed");
    };
    const run = () => adapter.createSnapshot(snapshot({ s3_data_dir: "s3://bucket/data" }));
    if (failPromotion) await assert.rejects(run(), (error) => error === failure);
    else await run();
    assert.equal(renames.length, failPromotion ? 3 : 2);
    assert.ok(drops.some((name) => name.startsWith("__dbt_snapshot_") && !name.startsWith("__dbt_snapshot_backup_")));
  }
});

test("keeps the ClickHouse snapshot backup when promotion and restoration fail", async () => {
  const adapter = new SnapshotAdapter("clickhouse");
  const execute = adapter.execute.bind(adapter);
  adapter.execute = async (sql) => {
    if (sql.startsWith("SELECT engine FROM system.databases")) throw new Error("metadata unavailable");
    return execute(sql);
  };
  const renames = [];
  const failure = new Error("promotion failed");
  adapter.renameRelation = async (from, to) => {
    renames.push([from.identifier, to.identifier]);
    if (from.identifier.includes("snapshot_backup")) throw new Error("restore failed");
    if (from.identifier.includes("snapshot_upsert")) throw failure;
  };
  await assert.rejects(adapter.createSnapshot(snapshot()), (error) => error === failure);
  assert.equal(renames.length, 3);
  assert.equal(renames[0][1], renames[2][0]);
  const drops = adapter.statements.filter((sql) => sql.startsWith("DROP TABLE IF EXISTS"));
  assert.equal(drops.length, 2);
  assert.ok(drops.every((sql) => !sql.includes(renames[0][1])));
});

test("validates Athena snapshot table formats before replacement", async () => {
  const adapter = new SnapshotAdapter("athena");
  adapter.execute = async (sql) => ({
    columns: [],
    columnTypes: [],
    rows: sql.startsWith("SHOW CREATE TABLE") ? [["CREATE EXTERNAL TABLE history"]] : [],
    rowCount: 0,
  });
  await assert.rejects(adapter.createSnapshot(snapshot({ table_type: "iceberg" })), { code: "INVALID_SNAPSHOT_TARGET" });
  const iceberg = new SnapshotAdapter("athena");
  iceberg.execute = async (sql) => {
    iceberg.statements.push(sql);
    return { columns: [], columnTypes: [], rows: sql.startsWith("SHOW CREATE TABLE") ? [["TBLPROPERTIES ('table_type' = 'ICEBERG')"]] : [], rowCount: 0 };
  };
  await iceberg.createSnapshot(snapshot({ table_type: "iceberg" }));
  assert.ok(iceberg.statements.some((sql) => sql.startsWith("MERGE INTO")));
});

test("creates initial ClickHouse and Athena snapshots using warehouse table formats", async () => {
  for (const [warehouse, tableType] of [
    ["clickhouse", undefined],
    ["athena", "hive"],
    ["athena", "iceberg"],
  ]) {
    const adapter = new SnapshotAdapter(warehouse);
    adapter.exists = false;
    adapter.profile = { database: "warehouse", schema: "sales", target: { s3_data_dir: "s3://bucket/data" } };
    await adapter.createSnapshot(snapshot({ hard_deletes: "new_record", ...(tableType ? { table_type: tableType } : {}) }));
    const statements = adapter.statements.join("\n");
    assert.match(statements, /CREATE TABLE/);
    assert.match(statements, /dbt_is_deleted/);
    assert.match(statements, warehouse === "clickhouse" ? /halfMD5/ : new RegExp(`table_type = '${tableType}'`, "i"));
    assert.equal(
      adapter.statements.some((sql) => sql.startsWith("MERGE INTO")),
      false,
    );
  }
});

test("validates check snapshot timestamps and case-folds BigQuery check columns", async () => {
  const adapter = new SnapshotAdapter("bigquery");
  adapter.exists = false;
  await assert.rejects(adapter.createSnapshot(snapshot({ strategy: "check", updated_at: "missing", check_cols: "status" })), {
    code: "INVALID_SNAPSHOT_CONFIG",
  });
  await adapter.createSnapshot(snapshot({ strategy: "check", check_cols: ["STATUS"], updated_at: "" }));
  const create = adapter.statements.find((sql) => sql.startsWith("CREATE TABLE"));
  assert.match(create, /CURRENT_TIMESTAMP/);
  assert.match(create, /dbt_valid_from/);
});

test("restores a ClickHouse snapshot after a failed promotion", async () => {
  const adapter = new SnapshotAdapter("clickhouse");
  const execute = adapter.execute.bind(adapter);
  adapter.execute = async (sql) => {
    if (sql.startsWith("SELECT engine FROM system.databases")) throw new Error("metadata unavailable");
    return execute(sql);
  };
  const renames = [];
  const failure = new Error("promotion failed");
  adapter.renameRelation = async (from, to) => {
    renames.push([from.identifier, to.identifier]);
    if (to.identifier === "history" && !from.identifier.includes("backup")) throw failure;
  };
  await assert.rejects(adapter.createSnapshot(snapshot()), (error) => error === failure);
  assert.equal(renames.length, 3);
  assert.deepEqual(renames[2], [renames[0][1], "history"]);
  assert.ok(adapter.statements.some((sql) => sql.startsWith("DROP TABLE IF EXISTS")));
});
