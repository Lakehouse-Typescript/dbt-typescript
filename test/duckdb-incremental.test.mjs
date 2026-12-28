import assert from "node:assert/strict";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";

async function fixture(run, capabilities = {}) {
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
    target: { type: "duckdb", capabilities },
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

test("bounds microbatch output on first load, replacement, replay and full refresh", () =>
  fixture(async (adapter) => {
    const options = {
      relation,
      materialized: "incremental",
      incrementalStrategy: "microbatch",
      microbatch: { ...batch, eventTime: 'Occurred "At"' },
      sql: `with raw(id, ts) as (values
        (1, timestamp '2024-12-31 23:59:59.999999'),
        (2, timestamp '2025-01-01'),
        (3, timestamp '2025-01-01 23:59:59.999999'),
        (4, timestamp '2025-01-02'),
        (5, null))
        select id, ts as "occurred ""at""" from raw order by id; `,
    };
    const ids = () => rows(adapter, "select id from events order by id");
    await adapter.createModel(options);
    assert.deepEqual(await ids(), [[2], [3]]);
    await adapter.createModel({ ...options, microbatch: { ...options.microbatch, eventTimeStart: "2025-01-02", eventTimeEnd: "2025-01-03" } });
    for (let attempt = 0; attempt < 2; attempt++) {
      await adapter.createModel(options);
      assert.deepEqual(await ids(), [[2], [3], [4]]);
    }
    await adapter.createModel({ ...options, sql: options.sql.replace("from raw", "from raw where id = 4") });
    assert.deepEqual(await ids(), [[4]]);
    await adapter.createModel({ ...options, fullRefresh: true });
    assert.deepEqual(await ids(), [[2], [3]]);
  }));

test("keeps UTC microbatch boundaries for zoned timestamps and sub-day windows on dates", () =>
  fixture(async (adapter) => {
    await adapter.execute("SET TimeZone='America/New_York'");
    const options = {
      relation,
      materialized: "incremental",
      incrementalStrategy: "microbatch",
      microbatch: { ...batch, eventTimeStart: "2025-01-01 00:00:00", eventTimeEnd: "2025-01-01 01:00:00" },
      sql: "select 1 as id, timestamptz '2024-12-31 19:00:00-05' as event_time union all select 2, timestamptz '2025-01-01 01:00:00+00'",
    };
    for (const sql of [options.sql, "select 1 as id, date '2025-01-01' as event_time union all select 2, date '2025-01-02'"]) {
      await adapter.createModel({ ...options, sql, fullRefresh: true });
      await adapter.createModel({ ...options, sql });
      assert.deepEqual(await rows(adapter, "select id from events"), [[1]]);
    }
  }));

test("replays sub-millisecond windows and protects the previous results on invalid boundaries", () =>
  fixture(async (adapter) => {
    await adapter.execute("SET TimeZone='UTC'");
    for (const [type, unit] of [
      ["timestamp", "000001"],
      ["timestamptz", "000001"],
      ["timestamp_ns", "000000001"],
    ]) {
      const microbatch = { ...batch, eventTimeStart: `2025-01-01T02:00:00.${unit}+02:00`, eventTimeEnd: `2025-01-01T00:00:00.${unit.slice(0, -1)}2Z` };
      const options = {
        relation,
        materialized: "incremental",
        incrementalStrategy: "microbatch",
        microbatch,
        sql: `select 0 as id, ${type} '2025-01-01' as event_time union all select 1, ${type} '2025-01-01 00:00:00.${unit}'
              union all select 2, ${type} '2025-01-01 00:00:00.${unit.slice(0, -1)}2'`,
      };
      await adapter.createModel({ ...options, fullRefresh: true });
      await adapter.createModel(options);
      for (const eventTimeEnd of [microbatch.eventTimeStart, "2024-12-31", "2025-02-30", "2025-01-02T00:00:00.0000000001Z"]) {
        await assert.rejects(adapter.createModel({ ...options, fullRefresh: true, microbatch: { ...microbatch, eventTimeEnd } }), {
          code: "INVALID_MICROBATCH_CONFIG",
        });
      }
      assert.deepEqual(await rows(adapter, "select id from events"), [[1]]);
    }
  }));

test("bounds contract inserts and keeps custom batch staging under macro control", () =>
  fixture(async (adapter) => {
    const options = {
      relation,
      materialized: "incremental",
      incrementalStrategy: "microbatch",
      microbatch: batch,
      sql: "select 1 as id, date '2025-01-01' as event_time union all select 2, date '2025-01-02'",
      contract: {
        aliasTypes: true,
        columns: [
          { name: "id", dataType: "integer" },
          { name: "event_time", dataType: "date" },
        ],
      },
    };
    await adapter.createModel(options);
    assert.deepEqual(await rows(adapter, "select id from events"), [[1]]);
    await adapter.createModel({
      ...options,
      renderIncrementalStrategySql: async ({ tempRelation }) => `insert into events select * from ${adapter.renderRelation(tempRelation)} where id = 2`,
    });
    assert.deepEqual(await rows(adapter, "select id from events order by id"), [[1], [2]]);
  }));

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

test("appends reordered columns by name, evaluating the SQL header once", () =>
  fixture(async (adapter) => {
    await adapter.execute('create table events ("Id" integer, "order amount" integer)');
    const options = { relation, materialized: "incremental", sql: 'select 100 as "order amount", 2 as id' };
    await adapter.createModel({ ...options, sqlHeader: "create temp table header_ran as select 1;" });
    await adapter.createModel({ ...options, incrementalStrategy: "append", onSchemaChange: "fail" });
    assert.deepEqual(await rows(adapter, "select * from events"), [
      [2, 100],
      [2, 100],
    ]);
  }));

for (const incrementalStrategy of ["append", "delete+insert"]) {
  test(`${incrementalStrategy} honors each schema change mode and matches column names across case changes`, () =>
    fixture(async (adapter) => {
      const create = (sql, onSchemaChange) =>
        adapter.createModel({ relation, materialized: "incremental", incrementalStrategy, uniqueKey: "ID", sql, onSchemaChange });
      await create("select 1 as id, 50 as amount");
      const changed = "select 'open' as status, 100 as amount, 2 as ID";
      await assert.rejects(create(changed, "invalid"), { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
      await assert.rejects(create(changed, "fail"), { code: "INCREMENTAL_SCHEMA_CHANGED" });
      await assert.rejects(create("select 2 as id, 100::bigint as amount", "fail"), { code: "INCREMENTAL_SCHEMA_CHANGED" });
      await assert.rejects(create("select 2 as id"), { code: "INCREMENTAL_SCHEMA_CHANGED" });
      await create(changed);
      assert.deepEqual(await rows(adapter, "select * from events order by id"), [
        [1, 50],
        [2, 100],
      ]);
      await create("select 'pending' as status, 3 as id", "append_new_columns");
      assert.deepEqual(await rows(adapter, "select * from events order by id"), [
        [1, 50, null],
        [2, 100, null],
        [3, null, "pending"],
      ]);
      await create("select 4::bigint as id, 20 as total", "sync_all_columns");
      assert.deepEqual(await rows(adapter, "select * from events order by id"), [
        [1n, null],
        [2n, null],
        [3n, null],
        [4n, 20],
      ]);
    }));
}

for (const incrementalStrategy of ["append", "merge", "delete+insert", "microbatch"]) {
  test(`${incrementalStrategy} rolls back schema changes and preserves rows on conversion failure`, () =>
    fixture(async (adapter) => {
      await adapter.execute("create table events as select 1 as id, date '2025-01-01' as event_time, 50 as amount");
      const options = {
        relation,
        materialized: "incremental",
        incrementalStrategy,
        uniqueKey: "id",
        onSchemaChange: "append_new_columns",
        ...(incrementalStrategy === "microbatch" ? { microbatch: batch } : {}),
      };
      await assert.rejects(
        adapter.createModel({ ...options, sql: "select 1 as id, date '2025-01-01' as event_time, 'bad' as amount, 1 as extra" }),
        /conversion/i,
      );
      assert.deepEqual(await rows(adapter, "select id, amount from events"), [[1, 50]]);
      assert.deepEqual(
        (await adapter.getColumnsInRelation(relation)).map((column) => column.name),
        ["id", "event_time", "amount"],
      );
      assert.deepEqual(await rows(adapter, "select table_name from duckdb_tables() where table_name like '__dbt_incremental_%'"), []);
      await adapter.createModel({ ...options, sql: "select 1 as id, date '2025-01-01' as event_time, 90 as amount, 1 as extra" });
      assert.deepEqual(await rows(adapter, "select amount from events order by amount"), incrementalStrategy === "append" ? [[50], [90]] : [[90]]);
    }));
}

test("keeps delete+insert inside a caller-owned transaction and validates composite keys before schema changes", () =>
  fixture(async (adapter) => {
    await adapter.execute("create table events as select 1 as id, 2 as part, 50 as amount union all select 1, 3, 60");
    const options = { relation, materialized: "incremental", incrementalStrategy: "delete+insert", uniqueKey: ["id", "part"] };
    await assert.rejects(adapter.createModel({ ...options, sql: "select 1 as id, 90 as amount", onSchemaChange: "sync_all_columns" }), {
      code: "INVALID_INCREMENTAL_CONFIG",
    });
    await adapter.beginTransaction();
    await adapter.createModel({ ...options, sql: "select 90 as amount, 2 as part, 1 as id" });
    assert.deepEqual(await rows(adapter, "select amount from events order by part"), [[90], [60]]);
    await adapter.rollbackTransaction();
    assert.deepEqual(await rows(adapter, "select amount from events order by part"), [[50], [60]]);
  }));

test("runs a microbatch SQL header once during initialization, refresh and replacement", () =>
  fixture(async (adapter) => {
    for (const id of [1, 2, 3]) {
      await adapter.createModel({
        relation,
        materialized: "incremental",
        incrementalStrategy: "microbatch",
        microbatch: batch,
        fullRefresh: id === 2,
        sqlHeader: `create temporary table batch_${id} as select ${id} as id, date '2025-01-01' as event_time;`,
        sql: `select * from batch_${id}`,
      });
      assert.deepEqual(await rows(adapter, "select id from events"), [[id]]);
    }
  }));

test("reports the original type conversion error when an indexed table rolls back", () =>
  fixture(
    async (adapter) => {
      const options = { relation, materialized: "incremental", modelConfig: { indexes: [{ columns: ["id"] }] } };
      await adapter.createModel({ ...options, sql: "select 1 as id, 'open' as status" });
      await assert.rejects(adapter.createModel({ ...options, onSchemaChange: "sync_all_columns", sql: "select 2 as id, 3 as status" }), /conversion.*open/i);
      assert.deepEqual(await rows(adapter, "select * from events"), [[1, "open"]]);
      assert.deepEqual(await rows(adapter, "select count(*) from duckdb_indexes() where table_name = 'events'"), [[1n]]);
    },
    { rebuild_indexes_on_alter: true },
  ));

test("rejects ambiguous column names before creating, replacing or updating a table", () =>
  fixture(async (adapter) => {
    const options = { relation, materialized: "incremental", sql: "select 1 as id, 2 as ID, 100 as amount" };
    await assert.rejects(adapter.createModel(options), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    await adapter.execute("create table events as select 1 as id, 50 as amount");
    await assert.rejects(adapter.createModel({ ...options, fullRefresh: true }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    for (const incrementalStrategy of ["append", "delete+insert"]) {
      await assert.rejects(adapter.createModel({ ...options, incrementalStrategy, uniqueKey: "id" }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    }
    assert.deepEqual(await rows(adapter, "select * from events"), [[1, 50]]);
  }));

test("uses DuckDB identifier rules for merge inclusions and exclusions", () =>
  fixture(async (adapter) => {
    const options = { relation, materialized: "incremental", incrementalStrategy: "merge", uniqueKey: "ID" };
    await adapter.createModel({ ...options, sql: 'select 1 as id, 10 as "Å", 20 as "å"' });
    await adapter.createModel({ ...options, sql: 'select 1 as id, 11 as "Å", 22 as "å"', modelConfig: { merge_update_columns: ["Å"] } });
    assert.deepEqual(await rows(adapter, "select * from events"), [[1, 11, 20]]);
    await adapter.createModel({ ...options, sql: 'select 1 as id, 12 as "Å", 23 as "å"', modelConfig: { merge_exclude_columns: ["Å"] } });
    assert.deepEqual(await rows(adapter, "select * from events"), [[1, 11, 23]]);
  }));
