import assert from "node:assert/strict";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";

async function fixture(run) {
  const adapter = new DuckDbAdapter();
  const profile = {
    profileName: "test",
    targetName: "dev",
    adapterType: "duckdb",
    database: "memory",
    path: ":memory:",
    schema: "main",
    threads: 1,
    credentials: {},
    target: { type: "duckdb" },
  };
  try {
    await adapter.connect(profile);
    await run(adapter);
  } finally {
    await adapter.close();
  }
}

const relation = { schema: "main", identifier: "events" };
const rows = async (adapter, sql) => (await adapter.execute(sql, { fetch: true })).rows;
const batch = { id: "day", index: 0, total: 1, eventTime: "event_time", eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" };

test("matches nullable merge keys only when null-safe equality is enabled", () =>
  fixture(async (adapter) => {
    const options = { relation, materialized: "incremental", incrementalStrategy: "merge", uniqueKey: "id" };
    const reset = () => adapter.createModel({ relation, materialized: "table", sql: "select null::integer as id, 'old' as status" });
    const update = (nullSafeKeyEquality) =>
      adapter.createModel({
        ...options,
        nullSafeKeyEquality,
        sql: "select null::integer as id, 'new' as status",
        modelConfig: { merge_update_columns: ["status"] },
      });
    await reset();
    await update(false);
    assert.deepEqual(await rows(adapter, "select status from events order by status"), [["new"], ["old"]]);
    await reset();
    await update(true);
    assert.deepEqual(await rows(adapter, "select id, status from events"), [[null, "new"]]);
  }));

test("applies custom incremental SQL with schema changes and cleans up staging", () =>
  fixture(async (adapter) => {
    await adapter.createModel({ relation, materialized: "table", sql: "select 1 as id, 'old' as status" });
    let context;
    const options = {
      relation,
      materialized: "incremental",
      incrementalStrategy: "custom",
      uniqueKey: "id",
      sql: "select 2 as id, 'new' as status, 3 as quantity",
      onSchemaChange: "append_new_columns",
      renderIncrementalStrategySql: async (value) => {
        context = value;
        const target = adapter.renderRelation(value.targetRelation);
        const staging = adapter.renderRelation(value.tempRelation);
        return `INSERT INTO ${target} BY NAME SELECT * FROM ${staging}`;
      },
    };
    await adapter.createModel(options);
    assert.equal(context.uniqueKey, "id");
    assert.deepEqual(
      context.destColumns.map((column) => column.name),
      ["id", "status", "quantity"],
    );
    assert.deepEqual(await rows(adapter, "select * from events order by id"), [
      [1, "old", null],
      [2, "new", 3],
    ]);
    await assert.rejects(adapter.createModel({ ...options, onSchemaChange: "fail", sql: "select 3 as id, 1 as extra" }), {
      code: "INCREMENTAL_SCHEMA_CHANGED",
    });
    await assert.rejects(adapter.createModel({ ...options, onSchemaChange: "invalid" }), { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
    await assert.rejects(adapter.createModel({ ...options, onSchemaChange: "ignore", sql: "select 1 as unrelated" }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    assert.deepEqual(await rows(adapter, "select table_name from duckdb_tables() where table_name like '__dbt_incremental_%'"), []);
  }));

test("validates and synchronizes microbatch schemas while preserving other windows", () =>
  fixture(async (adapter) => {
    await adapter.createModel({
      relation,
      materialized: "table",
      sql: "select 1 as id, date '2025-01-01' as event_time, 'old' as obsolete union all select 2, date '2025-01-02', 'keep'",
    });
    const options = {
      relation,
      materialized: "incremental",
      incrementalStrategy: "microbatch",
      microbatch: batch,
      sql: "select 3 as id, date '2025-01-01' as event_time, 4 as quantity",
    };
    await assert.rejects(adapter.createModel({ ...options, microbatch: undefined }), { code: "INVALID_MICROBATCH_CONFIG" });
    await assert.rejects(adapter.createModel({ ...options, incrementalStrategy: "append" }), { code: "INVALID_MICROBATCH_CONFIG" });
    await assert.rejects(adapter.createModel({ ...options, sql: "select 1 as id" }), { code: "INVALID_INCREMENTAL_CONFIG" });
    await assert.rejects(adapter.createModel({ ...options, onSchemaChange: "fail" }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    await assert.rejects(adapter.createModel({ ...options, onSchemaChange: "invalid" }), { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
    await adapter.createModel({ ...options, onSchemaChange: "sync_all_columns" });
    assert.deepEqual(await rows(adapter, "select id, quantity from events order by id"), [
      [2, null],
      [3, 4],
    ]);
    assert.deepEqual(
      (await adapter.getColumnsInRelation(relation)).map((column) => column.name),
      ["id", "event_time", "quantity"],
    );
  }));

test("validates materializations and incremental keys against real relations", () =>
  fixture(async (adapter) => {
    const create = (extra) => adapter.createModel({ relation, materialized: "table", sql: "select 1 as id", ...extra });
    await assert.rejects(create({ sql: "" }), { code: "EMPTY_MODEL" });
    await create({ materialized: "ephemeral" });
    await create({ materialized: "view" });
    await assert.rejects(create({ materialized: "materialized_view" }), { code: "UNSUPPORTED_MATERIALIZATION" });
    await assert.rejects(create({ materialized: "unknown" }), { code: "UNSUPPORTED_MATERIALIZATION" });
    await create({});
    for (const incrementalStrategy of ["merge", "delete+insert"]) {
      await assert.rejects(create({ materialized: "incremental", incrementalStrategy, uniqueKey: [""] }), { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    await assert.rejects(create({ materialized: "incremental", incrementalStrategy: "merge", uniqueKey: "missing" }), { code: "INVALID_INCREMENTAL_CONFIG" });
    await assert.rejects(create({ materialized: "incremental", incrementalStrategy: "unknown" }), { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
  }));

test("synchronizes custom incremental types and forwards predicates and batch context", () =>
  fixture(async (adapter) => {
    await adapter.createModel({ relation, materialized: "table", sql: "select 1::integer as id, 'old' as obsolete" });
    const contexts = [];
    await adapter.createModel({
      relation,
      materialized: "incremental",
      incrementalStrategy: "microbatch",
      sql: "select 2::bigint as id, date '2025-01-01' as event_time",
      onSchemaChange: "sync_all_columns",
      modelConfig: { incremental_predicates: [" DBT_INTERNAL_DEST.id > 0 "] },
      microbatch: batch,
      renderIncrementalStrategySql: async (context) => {
        contexts.push(context);
        return `INSERT INTO ${adapter.renderRelation(context.targetRelation)} BY NAME SELECT * FROM ${adapter.renderRelation(context.tempRelation)}`;
      },
    });
    assert.deepEqual(contexts[0].incrementalPredicates, ["DBT_INTERNAL_DEST.id > 0"]);
    assert.equal(contexts[0].microbatch.id, "day");
    assert.deepEqual(
      (await adapter.getColumnsInRelation(relation)).map((column) => [column.name, column.type]),
      [
        ["id", "BIGINT"],
        ["event_time", "DATE"],
      ],
    );
    assert.deepEqual(await rows(adapter, "select id from events order by id"), [[1n], [2n]]);
  }));

test("validates the target event time and appends microbatch columns without removing existing columns", () =>
  fixture(async (adapter) => {
    await adapter.createModel({ relation, materialized: "table", sql: "select 1 as id, 'old' as obsolete" });
    const options = {
      relation,
      materialized: "incremental",
      incrementalStrategy: "microbatch",
      microbatch: batch,
      sql: "select 2 as id, date '2025-01-01' as event_time, 4 as quantity",
    };
    await assert.rejects(adapter.createModel(options), { code: "INVALID_INCREMENTAL_CONFIG" });
    assert.deepEqual(await rows(adapter, "select * from events"), [[1, "old"]]);

    await adapter.createModel({
      relation,
      materialized: "table",
      sql: "select 1 as id, date '2025-01-02' as event_time, 'old' as obsolete",
    });
    await adapter.createModel({ ...options, onSchemaChange: "append_new_columns" });
    assert.deepEqual(await rows(adapter, "select id, obsolete, quantity from events order by id"), [
      [1, "old", null],
      [2, null, 4],
    ]);
    assert.deepEqual(
      (await adapter.getColumnsInRelation(relation)).map((column) => column.name),
      ["id", "event_time", "obsolete", "quantity"],
    );
  }));

test("enforces the target column set for append strategies", () =>
  fixture(async (adapter) => {
    await adapter.createModel({ relation, materialized: "table", sql: "select 1 as id, 'old' as status" });
    const options = {
      relation,
      materialized: "incremental",
      incrementalStrategy: "append",
      contractEnforced: true,
    };
    await assert.rejects(adapter.createModel({ ...options, sql: "select 2 as id" }), { code: "MODEL_CONTRACT_MISMATCH" });
    assert.deepEqual(await rows(adapter, "select * from events"), [[1, "old"]]);
    await adapter.createModel({
      ...options,
      sql: "select 2 as id, 'new' as status, 4 as quantity",
      onSchemaChange: "append_new_columns",
      sqlHeader: "-- append",
    });
    assert.deepEqual(await rows(adapter, "select * from events order by id"), [
      [1, "old", null],
      [2, "new", 4],
    ]);
  }));

test("applies incremental predicates to matching rows and microbatch deletes", () =>
  fixture(async (adapter) => {
    for (const incrementalStrategy of ["merge", "delete+insert", "microbatch"]) {
      await adapter.createModel({
        relation,
        materialized: "table",
        sql: "select 1 as id, date '2025-01-01' as event_time, 'old' as status union all select 2, date '2025-01-01', 'old'",
      });
      await adapter.createModel({
        relation,
        materialized: "incremental",
        incrementalStrategy,
        uniqueKey: "id",
        sql: "select 1 as id, date '2025-01-01' as event_time, 'new' as status union all select 2, date '2025-01-01', 'new'",
        modelConfig: { incremental_predicates: ["DBT_INTERNAL_DEST.id <> 1"] },
        ...(incrementalStrategy === "microbatch" ? { microbatch: batch } : {}),
      });
      assert.deepEqual(
        await rows(adapter, "select id, status from events order by id, status"),
        [
          [1, "new"],
          [1, "old"],
          [2, "new"],
        ],
        incrementalStrategy,
      );
    }
  }));
