import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";

test("handles incomplete DuckDB metadata rows", async (t) => {
  const adapter = new DuckDbAdapter();
  const connection = {
    async runAndReadAll(sql) {
      let rows;
      if (sql.includes("information_schema.tables")) {
        rows = [
          [null, "orphan", "BASE TABLE"],
          ["main", null, "BASE TABLE"],
          ["main", "orders", null],
          ["main", "recent", "VIEW"],
        ];
      } else if (sql.includes("duckdb_functions()")) {
        rows = [
          [null, "orphan"],
          ["main", null],
          ["main", "series"],
        ];
      } else if (sql.includes("information_schema.columns") || sql.startsWith("DESCRIBE")) {
        rows = [["id", null], [null, "INTEGER"], []];
      } else {
        assert.fail(`Unexpected metadata query: ${sql}`);
      }
      return { getRowsJS: () => rows };
    },
  };
  t.mock.method(adapter, "requireConnection", () => connection);
  assert.deepEqual(await adapter.listRelationsInSchema({ schema: "main" }), [
    { database: null, schema: "main", identifier: "orders", type: "table" },
    { database: null, schema: "main", identifier: "recent", type: "view" },
    { database: null, schema: "main", identifier: "series", type: "table_function" },
  ]);
  const columns = [
    { name: "id", type: "" },
    { name: "", type: "INTEGER" },
    { name: "", type: "" },
  ];
  assert.deepEqual(await adapter.getColumnsInRelation({ schema: "main", identifier: "orders" }), columns);
  assert.deepEqual(await adapter.getColumnsInQuery("select 1"), columns);
});

function duckdbProfile() {
  return {
    profileName: "test",
    targetName: "dev",
    adapterType: "duckdb",
    database: "memory",
    path: ":memory:",
    schema: "main",
    threads: 1,
    credentials: {},
    target: { type: "duckdb", path: ":memory:", schema: "main" },
  };
}

test("interrupts queries and resets the adapter after closing", async () => {
  const adapter = new DuckDbAdapter();
  assert.equal(await adapter.cancelActiveQuery(), false);
  await adapter.close();
  try {
    await adapter.connect(duckdbProfile());
    assert.equal(await adapter.cancelActiveQuery(), true);
    await assert.rejects(adapter.execute("select 1", { fetch: true }), { code: "COMMAND_INTERRUPTED" });
    await adapter.close();
    await adapter.connect(duckdbProfile());
    assert.deepEqual((await adapter.execute("select 1", { fetch: true })).rows, [[1]]);
  } finally {
    await adapter.close();
  }
});

test("exposes transaction and constraint capabilities for the active catalog", async () => {
  for (const [settings, transactions, foreignKey] of [
    [{}, true, "enforced"],
    [{ disable_transactions: true }, false, "enforced"],
    [{ capabilities: { supports_transactions: false, supports_foreign_keys: false } }, false, "unsupported"],
  ]) {
    const adapter = new DuckDbAdapter();
    const profile = duckdbProfile();
    Object.assign(profile.target, settings);
    try {
      await adapter.connect(profile);
      assert.equal(adapter.autoBeginTransactions, transactions);
      assert.equal(adapter.autoBeginTransactionsForRelation({ database: "memory", identifier: "orders" }), transactions);
      assert.equal(adapter.getModelConstraintSupport("not_null"), "enforced");
      assert.equal(adapter.getModelConstraintSupport("foreign_key"), foreignKey);
    } finally {
      await adapter.close();
    }
  }
});

test("enforces DuckLake nullability while skipping unsupported constraints and transactions", async () => {
  const adapter = new DuckDbAdapter();
  const profile = duckdbProfile();
  Object.assign(profile.target, { is_ducklake: true, capabilities: { supports_transactions: false } });
  const relation = { database: "memory", schema: "main", identifier: "lake_orders" };
  try {
    await adapter.connect(profile);
    assert.equal(adapter.getModelConstraintSupport("not_null"), "enforced");
    assert.equal(adapter.getModelConstraintSupport("primary_key"), "unsupported");
    await adapter.beginTransaction();
    await adapter.commitTransaction();
    await adapter.rollbackTransaction();
    await adapter.beginTransactionForRelation(relation);
    await adapter.commitTransactionForRelation(relation);
    await adapter.rollbackTransactionForRelation(relation);
    await adapter.createModel({
      relation,
      materialized: "table",
      sql: "select 1 as id",
      contract: {
        aliasTypes: true,
        columns: [{ name: "id", dataType: "integer", constraints: [{ type: "not_null" }, { type: "primary_key", warn_unsupported: false }] }],
      },
    });
    assert.deepEqual((await adapter.execute("select id from lake_orders", { fetch: true })).rows, [[1]]);
    await assert.rejects(adapter.execute("insert into lake_orders values (null)"), /NOT NULL/i);
  } finally {
    await adapter.close();
  }
});

test("limits Iceberg models to tables and skips unsupported contract constraints", async (t) => {
  const adapter = new DuckDbAdapter();
  const profile = duckdbProfile();
  profile.target.attach = [{ path: "warehouse", alias: "lake", type: "iceberg" }];
  const relation = { database: "lake", schema: "main", identifier: "orders" };
  const statements = [];
  t.mock.method(adapter, "configureProfile", async () => {});
  try {
    await adapter.connect(profile);
    t.mock.method(adapter, "requireConnection", () => ({ run: async (sql) => statements.push(sql) }));
    t.mock.method(adapter, "createSchema", async () => {});
    t.mock.method(adapter, "dropRelation", async () => {});
    t.mock.method(adapter, "ensureDuckDbIndexes", async () => {});
    await assert.rejects(adapter.createModel({ relation, materialized: "view", sql: "select 1 as id" }), { code: "UNSUPPORTED_MATERIALIZATION" });
    await adapter.createModel({
      relation,
      materialized: "table",
      sql: "select 1 as id",
      contract: { aliasTypes: true, columns: [{ name: "id", dataType: "integer", constraints: [{ type: "not_null", warn_unsupported: false }] }] },
    });
    const create = statements.find((sql) => sql.startsWith("CREATE TABLE"));
    assert.ok(create);
    assert.doesNotMatch(create, /NOT NULL/);
  } finally {
    await adapter.close();
  }
});

test("adds contracted columns during delete and insert without losing indexes", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "contract_incremental" };
  const profile = duckdbProfile();
  profile.target.capabilities = { rebuild_indexes_on_alter: true };
  const options = {
    relation,
    materialized: "incremental",
    incrementalStrategy: "delete+insert",
    uniqueKey: "id",
    modelConfig: { indexes: [{ columns: ["id"] }] },
  };
  try {
    await adapter.connect(profile);
    await adapter.createModel({ ...options, sql: "select 1 as id, 'open' as status" });
    await adapter.createModel({
      ...options,
      sql: "select 1 as id, 'closed' as status, 20 as amount",
      contractEnforced: true,
      onSchemaChange: "append_new_columns",
    });
    assert.deepEqual((await adapter.execute("select id, status, amount from contract_incremental", { fetch: true })).rows, [[1, "closed", 20]]);
    assert.deepEqual((await adapter.execute("select count(*) from duckdb_indexes() where table_name = 'contract_incremental'", { fetch: true })).rows, [[1n]]);
  } finally {
    await adapter.close();
  }
});

for (const materialized of ["table", "view", "table_function"]) {
  test(`preserves the previous DuckDB ${materialized} after a failed replacement and supports retry`, async (t) => {
    const adapter = new DuckDbAdapter();
    t.after(() => adapter.close());
    await adapter.connect(duckdbProfile());
    const relation = { schema: "main", identifier: "orders" };
    const create = (sql) => adapter.createModel({ relation, materialized, sql });
    const rows = async () => (await adapter.execute(`select * from orders${materialized === "table_function" ? "()" : ""}`, { fetch: true })).rows;
    await create("select 1 as id");
    await assert.rejects(create("select * from missing_orders_source"), /missing_orders_source/);
    assert.deepEqual(await rows(), [[1]]);
    await create("select 2 as id");
    assert.deepEqual(await rows(), [[2]]);
    await adapter.beginTransaction();
    await create("select 3 as id");
    assert.deepEqual(await rows(), [[3]]);
    await adapter.rollbackTransaction();
    assert.deepEqual(await rows(), [[2]]);
  });
}

test("keeps the previous DuckDB table and index when replacement rows violate a unique index", async (t) => {
  const adapter = new DuckDbAdapter();
  t.after(() => adapter.close());
  await adapter.connect(duckdbProfile());
  const relation = { schema: "main", identifier: "orders" };
  const modelConfig = { indexes: [{ columns: ["id"], unique: true }] };
  const create = (sql) => adapter.createModel({ relation, materialized: "table", sql, modelConfig });
  await create("select 1 as id");
  await assert.rejects(create("select 2 as id union all select 2"), /duplicate/i);
  assert.deepEqual((await adapter.execute("select * from orders", { fetch: true })).rows, [[1]]);
  await assert.rejects(adapter.execute("insert into orders values (1)"), /duplicate/i);
  await create("select 3 as id");
  assert.deepEqual((await adapter.execute("select * from orders", { fetch: true })).rows, [[3]]);
});

test("applies DuckLake layouts and native partition expressions when configured", async (t) => {
  for (const duckLake of [false, true]) {
    const adapter = new DuckDbAdapter();
    const profile = duckdbProfile();
    profile.target = { ...profile.target, is_ducklake: duckLake, disable_transactions: true, capabilities: { native_partitioned_by: true } };
    const statements = [];
    try {
      await adapter.connect(profile);
      const connection = { run: async (sql) => statements.push(sql) };
      t.mock.method(adapter, "requireConnection", () => connection);
      t.mock.method(adapter, "createSchema", async () => {});
      t.mock.method(adapter, "dropRelation", async () => {});
      t.mock.method(adapter, "ensureDuckDbIndexes", async () => {});
      const create = (modelConfig) =>
        adapter.createModel({
          relation: { database: "memory", schema: "main", identifier: "orders" },
          materialized: "table",
          sqlHeader: "set threads = 2;",
          sql: "select 1 as id;",
          modelConfig,
        });
      await create({ partitioned_by: [" id ", "year(created_at)"], sorted_by: "id desc" });
      assert.equal(statements.filter((sql) => sql.includes("set threads = 2;")).length, 1);
      if (duckLake) {
        assert.match(statements[0], /WHERE FALSE/);
        assert.match(statements[1], /SET PARTITIONED BY \(id, year\(created_at\)\)/);
        assert.match(statements[2], /SET SORTED BY \(id desc\)/);
        assert.match(statements[3], /INSERT INTO .* BY NAME\nselect 1 as id$/);
      } else {
        assert.match(statements[0], /PARTITIONED BY \(id, year\(created_at\)\) AS/);
        assert.equal(statements.length, 1);
      }
      for (const invalid of [[], ["id", ""], 12]) {
        await assert.rejects(create({ partitioned_by: invalid }), { code: "INVALID_MODEL_CONFIG" });
      }
      if (duckLake) await assert.rejects(create({ sorted_by: [null] }), { code: "INVALID_MODEL_CONFIG" });
    } finally {
      t.mock.restoreAll();
      await adapter.close();
    }
  }
});

test("merges, appends, and deletes incremental rows in DuckDB", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "orders" };
  const read = async () => (await adapter.execute('select * from "main"."orders" order by id', { fetch: true })).rows;
  try {
    await adapter.connect(duckdbProfile());
    const create = (sql, extra = {}) => adapter.createModel({ relation, sql, materialized: "incremental", uniqueKey: "id", ...extra });
    await create("select 1 as id, 'new' as status union all select 2, 'open'");
    await create("select 1 as id, 'paid' as status union all select 3, 'new'", { incrementalStrategy: "merge" });
    assert.deepEqual(await read(), [
      [1, "paid"],
      [2, "open"],
      [3, "new"],
    ]);
    await create("select 2 as id, 'closed' as status", { incrementalStrategy: "delete+insert" });
    await create("select 4 as id, 'new' as status", { incrementalStrategy: "append" });
    assert.deepEqual(await read(), [
      [1, "paid"],
      [2, "closed"],
      [3, "new"],
      [4, "new"],
    ]);
    await create("select 5 as id, 'reset' as status", { fullRefresh: true });
    assert.deepEqual(await read(), [[5, "reset"]]);
  } finally {
    await adapter.close();
  }
});

test("synchronizes incremental columns and removes staging after failures", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "orders" };
  try {
    await adapter.connect(duckdbProfile());
    const create = (sql, extra = {}) =>
      adapter.createModel({ relation, sql, materialized: "incremental", uniqueKey: "id", incrementalStrategy: "merge", ...extra });
    await create("select 1::integer as id, 'old' as obsolete, 1::integer as quantity");
    const changed = "select 1::integer as id, 2::bigint as quantity, 'new' as status";
    await assert.rejects(create(changed, { onSchemaChange: "fail" }), (error) => error.code === "INCREMENTAL_SCHEMA_CHANGED");
    await create(changed, { onSchemaChange: "sync_all_columns" });
    assert.deepEqual(await adapter.getColumnsInRelation(relation), [
      { name: "id", type: "INTEGER" },
      { name: "quantity", type: "BIGINT" },
      { name: "status", type: "VARCHAR" },
    ]);
    await assert.rejects(
      create("select 2 as id", {
        incrementalStrategy: "custom",
        renderIncrementalStrategySql: async () => {
          throw new Error("render failed");
        },
      }),
      /render failed/,
    );
    const tempTables = await adapter.execute("select table_name from duckdb_tables() where table_name like '__dbt_incremental_%'", { fetch: true });
    assert.deepEqual(tempTables.rows, []);
  } finally {
    await adapter.close();
  }
});

test("keeps composite snapshot identities distinct through changes, deletes, restores and retries", async () => {
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(duckdbProfile());
    await adapter.execute("create table events (tenant varchar, id varchar, amount integer, changed_at timestamp)");
    const populate = () =>
      adapter.execute(`insert into events select *, 1, timestamp '2020-01-01' from (values
        ('east|42', '7'), ('east', '42|7'), ('', '7'), (null, '7'), ('east', ''), ('east', null),
        ('🌊|', '|北'), ('🌊', '||北'), ('ordinary', '7')) as keys(tenant, id)`);
    for (const strategy of ["check", "timestamp"]) {
      const name = `identity_${strategy}`;
      const snapshot = () =>
        adapter.createSnapshot({
          relation: { identifier: name },
          sql: "select * from events",
          nullSafeKeyEquality: true,
          config: {
            strategy,
            unique_key: ["tenant", "id"],
            updated_at: "changed_at",
            check_cols: ["amount"],
            hard_deletes: "new_record",
            snapshot_meta_column_names: { dbt_scd_id: "version_id" },
          },
        });
      const check = async (count) => {
        await snapshot();
        await snapshot();
        const result = await adapter.execute(
          `select count(*), count(distinct version_id), count(*) filter (where dbt_valid_to is null)
            from ${name}`,
          { fetch: true },
        );
        assert.deepEqual(result.rows, [[count, count, 9n]]);
      };
      await adapter.execute("delete from events");
      await populate();
      await check(9n);
      const legacy = await adapter.execute(`select version_id = md5('ordinary|7|' || cast(dbt_valid_from as varchar)) from ${name} where tenant = 'ordinary'`, {
        fetch: true,
      });
      assert.deepEqual(legacy.rows, [[true]]);
      await adapter.execute("update events set amount = 2, changed_at = '2020-01-02'");
      await check(18n);
      await adapter.execute("delete from events");
      await check(27n);
      await populate();
      await check(36n);
    }
  } finally {
    await adapter.close();
  }
});

test("updates snapshots and records deletions in DuckDB", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { identifier: "orders_snapshot" };
  try {
    await adapter.connect(duckdbProfile());
    await adapter.execute(
      "create table source_orders as select 1 as id, 'new' as status, timestamp '2025-01-01' as updated_at union all select 2, 'open', timestamp '2025-01-01'",
    );
    const snapshot = () =>
      adapter.createSnapshot({
        relation,
        sql: "select * from source_orders",
        config: { strategy: "timestamp", unique_key: "id", updated_at: "updated_at", hard_deletes: "new_record" },
      });
    await snapshot();
    await adapter.execute("update source_orders set status = 'paid', updated_at = timestamp '2025-01-02' where id = 1");
    await adapter.execute("delete from source_orders where id = 2");
    await adapter.execute("insert into source_orders values (3, 'new', timestamp '2025-01-03')");
    await snapshot();
    const active = await adapter.execute("select id, status, dbt_is_deleted from orders_snapshot where dbt_valid_to is null order by id", { fetch: true });
    assert.deepEqual(active.rows, [
      [1, "paid", false],
      [2, "open", true],
      [3, "new", false],
    ]);
    const history = await adapter.execute("select count(*) from orders_snapshot", { fetch: true });
    assert.deepEqual(history.rows, [[5n]]);
    await assert.rejects(adapter.createSnapshot({ relation, sql: "select * from source_orders", config: { strategy: "timestamp", unique_key: "id" } }));
  } finally {
    await adapter.close();
  }
});

test("keeps one continuous history when deleted keys return with an old timestamp", async () => {
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(duckdbProfile());
    await adapter.execute("create table events (id integer, tenant varchar, status varchar, changed_at timestamp)");
    for (const strategy of ["timestamp", "check"]) {
      const name = `history_${strategy}`;
      const snapshot = () =>
        adapter.createSnapshot({
          relation: { identifier: name },
          sql: "select * from events",
          nullSafeKeyEquality: true,
          config: {
            strategy,
            unique_key: ["id", "tenant"],
            check_cols: ["status"],
            updated_at: "changed_at",
            hard_deletes: "new_record",
            dbt_valid_to_current: "timestamp '9999-01-01'",
            snapshot_meta_column_names: { dbt_valid_from: "starts_at", dbt_valid_to: "ends_at", dbt_is_deleted: "removed" },
          },
        });
      await adapter.execute("delete from events");
      await adapter.execute("insert into events values (1, null, 'open', '2020-01-01'), (1, 'other', 'stable', '2020-01-01')");
      await snapshot();
      await adapter.execute("delete from events where tenant is null");
      await snapshot();
      await snapshot();
      await adapter.execute("insert into events values (1, null, 'restored', '2020-01-01')");
      await snapshot();
      await snapshot();
      await adapter.execute("update events set changed_at = '2020-01-02', status = 'paid' where tenant is null");
      await snapshot();
      await snapshot();
      const history = await adapter.execute(
        `select status, removed, starts_at < ends_at,
            ends_at = lead(starts_at, 1, timestamp '9999-01-01') over (partition by tenant order by starts_at),
            removed or dbt_updated_at = changed_at, count(*) over (partition by dbt_scd_id)
          from ${name} order by tenant nulls first, starts_at`,
        { fetch: true },
      );
      assert.deepEqual(history.rows, [
        ["open", false, true, true, true, 1n],
        ["open", true, true, true, true, 1n],
        ["restored", false, true, true, true, 1n],
        ["paid", false, true, true, true, 1n],
        ["stable", false, true, true, true, 1n],
      ]);
    }
  } finally {
    await adapter.close();
  }
});

test("orders DuckDB snapshot changes at nanosecond precision and keeps one continuous history on replay", async () => {
  for (const transactions of [true, false]) {
    const adapter = new DuckDbAdapter();
    const profile = duckdbProfile();
    profile.target.capabilities = { supports_transactions: transactions };
    try {
      await adapter.connect(profile);
      await adapter.execute("SET TimeZone='UTC'");
      const snapshot = (nanos, status) =>
        adapter.createSnapshot({
          relation: { identifier: "history" },
          sql: `select 1 as id, '${status}' as status, make_timestamp_ns(${nanos}) as "event time"`,
          config: {
            strategy: "timestamp",
            unique_key: "id",
            updated_at: "event time",
            dbt_valid_to_current: "timestamptz '9999-01-01 00:00:00+00'",
          },
        });
      await snapshot(-2, "open");
      await snapshot(-1, "paid");
      await snapshot(-1, "duplicate");
      await snapshot(-2, "older");
      await adapter.execute("SET TimeZone='America/Los_Angeles'");
      await snapshot(-1, "replay");
      await snapshot(1, "shipped");
      await snapshot(1, "duplicate");
      const history = await adapter.execute(
        `select status, epoch_ns("event time"), dbt_valid_from < dbt_valid_to,
            dbt_valid_to = lead(dbt_valid_from, 1, timestamptz '9999-01-01 00:00:00+00') over (order by dbt_valid_from),
            count(*) over (partition by dbt_scd_id)
          from history order by dbt_valid_from`,
        { fetch: true },
      );
      assert.deepEqual(history.rows, [
        ["open", -2n, true, true, 1n],
        ["paid", -1n, true, true, 1n],
        ["shipped", 1n, true, true, 1n],
      ]);
    } finally {
      await adapter.close();
    }
  }
});

test("replays nanosecond updates at the last available validity boundary and protects the open end", async () => {
  const adapter = new DuckDbAdapter();
  const profile = duckdbProfile();
  profile.target.capabilities = { supports_transactions: false };
  try {
    await adapter.connect(profile);
    await adapter.execute("SET TimeZone='UTC'");
    for (const mode of ["ignore", "invalidate", "new_record"]) {
      const name = `history_${mode}`;
      const snapshot = (nanos, marker = 2, empty = false) =>
        adapter.createSnapshot({
          relation: { identifier: name },
          sql: `select 1 as id, timestamp_ns '2090-01-01 00:00:00.00000000${nanos}' as ts${empty ? " where false" : ""}`,
          config: {
            strategy: "timestamp",
            unique_key: "id",
            updated_at: "ts",
            hard_deletes: mode,
            dbt_valid_to_current: `timestamptz '2090-01-01 00:00:00.00000${marker}+00'`,
          },
        });
      const history = async () =>
        (await adapter.execute(`select epoch_ns(ts), epoch_us(dbt_valid_from), epoch_us(dbt_valid_to), dbt_scd_id from ${name} order by ts`, { fetch: true }))
          .rows;
      await snapshot(1);
      await snapshot(2);
      const before = await history();
      assert.equal(before.length, 2);
      assert.equal(before[0][2], before[1][1]);
      assert.equal(before[1][2] - before[1][1], 1n);
      await snapshot(2);
      await snapshot(1);
      const invalid = { code: "INVALID_SNAPSHOT_TARGET" };
      await assert.rejects(snapshot(3), invalid);
      await assert.rejects(snapshot(2, 1), invalid);
      if (mode !== "invalidate") await assert.rejects(snapshot(2, 3), invalid);
      if (mode === "ignore") await snapshot(2, 2, true);
      else await assert.rejects(snapshot(2, 2, true), invalid);
      assert.deepEqual(await history(), before);
    }
  } finally {
    await adapter.close();
  }
});

test("checks the precision of an existing DuckDB snapshot clock before changing its schema or history", async () => {
  const adapter = new DuckDbAdapter();
  const profile = duckdbProfile();
  profile.target.capabilities = { supports_transactions: false };
  try {
    await adapter.connect(profile);
    for (const type of ["timestamp", "timestamp_ms", "timestamp_s", "timestamptz", "date"]) {
      const name = `history_${type}`;
      const snapshot = (sql) =>
        adapter.createSnapshot({ relation: { identifier: name }, sql, config: { strategy: "timestamp", unique_key: "id", updated_at: "ts" } });
      await snapshot(`select 1 as id, ${type} '2025-01-01' as ts`);
      const input = (fraction) => `select 1 as id, timestamp_ns '2025-01-02 00:00:00.${fraction}' as ts, true as added`;
      await assert.rejects(snapshot(input("000000001")), { code: "INVALID_SNAPSHOT_TARGET" });
      assert.equal(
        (await adapter.getColumnsInRelation({ identifier: name })).some((column) => column.name === "added"),
        false,
      );
      assert.deepEqual((await adapter.execute(`select id, dbt_valid_to is null from ${name}`, { fetch: true })).rows, [[1, true]]);
      await snapshot(input("000000000"));
      await snapshot(input("000000000"));
      assert.deepEqual((await adapter.execute(`select added, dbt_valid_to is null from ${name} order by ts`, { fetch: true })).rows, [
        [null, false],
        [true, true],
      ]);
    }
  } finally {
    await adapter.close();
  }
});

test("preserves sub-day snapshot boundaries across session zones and autocommit statements", async () => {
  const adapter = new DuckDbAdapter();
  const profile = duckdbProfile();
  profile.target.capabilities = { supports_transactions: false };
  try {
    await adapter.connect(profile);
    const markers = [undefined, "date '9999-12-31'", "'9999-12-31'"];
    for (const [index, marker] of markers.entries()) {
      const name = `history_${index}`;
      const snapshot = (sql) =>
        adapter.createSnapshot({
          relation: { identifier: name },
          sql,
          config: { strategy: "timestamp", unique_key: "id", updated_at: "ts", hard_deletes: "new_record", dbt_valid_to_current: marker },
        });
      await adapter.execute("set timezone='America/Los_Angeles'");
      const source = (hour) => `select 1 as id, timestamp '2020-02-03 ${hour}:00:00' as ts`;
      await snapshot(source(13));
      await snapshot(source(14));
      await snapshot(`${source(14)} where false`);
      await adapter.execute("set timezone='UTC'");
      const result = await adapter.execute(`select dbt_valid_from, dbt_valid_to from ${name} order by dbt_valid_from`, { fetch: true });
      const [first, second, deleted] = result.rows;
      assert.equal(result.rows.length, 3);
      assert.equal(first[1].getTime() - first[0].getTime(), 3_600_000);
      assert.deepEqual(first[1], second[0]);
      assert.deepEqual(second[1], deleted[0]);
    }
  } finally {
    await adapter.close();
  }
});

test("an autocommit retry completes the matching future snapshot boundary after a failed insert", async () => {
  const adapter = new DuckDbAdapter();
  const profile = duckdbProfile();
  profile.target.capabilities = { supports_transactions: false };
  try {
    await adapter.connect(profile);
    const marker = "timestamptz '9999-12-31 00:00:00+00'";
    for (const [name, end] of [
      ["pending_null", undefined],
      ["pending_marker", marker],
    ]) {
      const snapshot = (day, quantity, tenant = "null", openEnd = end) =>
        adapter.createSnapshot({
          relation: { identifier: name },
          config: { strategy: "timestamp", unique_key: ["id", "tenant"], updated_at: "ts", dbt_valid_to_current: openEnd },
          nullSafeKeyEquality: true,
          sql: `select 1 as id, ${tenant}::int as tenant, timestamptz '2090-01-0${day} 00:00:00+00' as ts, ${quantity} as quantity`,
        });
      await snapshot(1, 10);
      if (end) await assert.rejects(snapshot(1, 10, "null", null), { code: "INVALID_SNAPSHOT_TARGET" });
      await assert.rejects(snapshot(2, "'invalid'"), /conversion/i);
      const pending = await adapter.execute(`select dbt_valid_to = timestamptz '2090-01-02 00:00:00+00' from ${name}`, { fetch: true });
      assert.deepEqual(pending.rows, [[true]]);
      await assert.rejects(snapshot(2, 20, "3"), { code: "INVALID_SNAPSHOT_TARGET" });
      await assert.rejects(snapshot(3, 20), { code: "INVALID_SNAPSHOT_TARGET" });
      await snapshot(2, 20);
      await snapshot(2, 20);
      const result = await adapter.execute(`select quantity, dbt_valid_to is not distinct from ${end ?? "null"} from ${name} order by ts`, { fetch: true });
      assert.deepEqual(result.rows, [
        [10, false],
        [20, true],
      ]);
    }
  } finally {
    await adapter.close();
  }
});

test("keeps a missing timestamp stable and accepts the first known event time", async () => {
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(duckdbProfile());
    const snapshot = (updatedAt) =>
      adapter.createSnapshot({
        relation: { identifier: "history" },
        sql: `select 1 as id, cast(${updatedAt} as timestamp) as event_time`,
        config: { strategy: "timestamp", unique_key: "id", updated_at: "event_time" },
      });
    await snapshot("NULL");
    await snapshot("NULL");
    await snapshot("'2020-01-01'");
    await snapshot("'2020-01-01'");
    await snapshot("NULL");
    const result = await adapter.execute(
      "select event_time is null, dbt_valid_to is null, dbt_valid_from < dbt_valid_to from history order by dbt_valid_from",
      { fetch: true },
    );
    assert.deepEqual(result.rows, [
      [true, false, true],
      [false, true, null],
    ]);
  } finally {
    await adapter.close();
  }
});

test("replaces only the selected microbatch window", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "events" };
  try {
    await adapter.connect(duckdbProfile());
    await adapter.createModel({
      relation,
      materialized: "table",
      sql: "select 1 as id, timestamp '2025-01-01' as event_time union all select 2, timestamp '2025-01-02'",
    });
    await adapter.createModel({
      relation,
      materialized: "incremental",
      incrementalStrategy: "microbatch",
      sql: "select 3 as id, timestamp '2025-01-01' as event_time",
      microbatch: { id: "one", index: 0, total: 1, eventTime: "event_time", eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" },
    });
    const result = await adapter.execute("select id from events order by id", { fetch: true });
    assert.deepEqual(result.rows, [[2], [3]]);
  } finally {
    await adapter.close();
  }
});

test("validates DuckDB profile options before opening a connection", async () => {
  const cases = [
    { disable_transactions: "false" },
    { is_ducklake: "true" },
    { python_interpreter: "" },
    { capabilities: [] },
    { capabilities: { unknown: true } },
    { capabilities: { supportsRename: "yes" } },
    { retries: { connect_attempts: 0 } },
    { retries: { query_attempts: -1 } },
    { retries: { retryable_exceptions: [null] } },
    { config_options: { "": true } },
    { config_options: { foo: {} } },
    { extensions: "httpfs" },
    { extensions: [{ name: "" }] },
    { extension_repositories: [{ name: "custom", public_key: "key" }] },
    {
      extension_repositories: [
        { name: "x", prefix: "a" },
        { name: "x", prefix: "b" },
      ],
    },
    { attach: "file" },
    { attach: [{ path: "x", read_only: "yes" }] },
    { attach: [{ path: "x", type: "duckdb", options: { type: "sqlite" } }] },
    { attach: [{ path: "x", options: { "bad-key": true } }] },
    { settings: { "bad-key": true } },
    { settings: { threads: {} } },
    { filesystems: "s3" },
    { secrets: "secret" },
    { flights: "invalid" },
  ];
  for (const target of cases) {
    const adapter = new DuckDbAdapter();
    const profile = duckdbProfile();
    try {
      await assert.rejects(
        adapter.connect({ ...profile, target: { ...profile.target, ...target } }),
        (error) => error.code === "INVALID_PROFILE",
        JSON.stringify(target),
      );
    } finally {
      await adapter.close();
    }
  }
});

test("reports invalid extension repositories and secret settings", async () => {
  const cases = [
    [{ extension_repositories: "community" }, /extension_repositories must be a list/],
    [{ extension_repositories: [{ name: "private", publicKey: "key" }] }, /public_key requires prefix/],
    [{ use_credential_provider: "azure" }, /use_credential_provider only supports aws/],
    [{ secrets: [{ type: "s3 storage" }] }, /type must be a SQL keyword value/],
    [{ secrets: [{ type: "s3", persistent: "true" }] }, /persistent must be a boolean/],
    [{ secrets: [{ type: "s3", scope: ["s3://bucket", 1] }] }, /scope must be a string or list of strings/],
    [{ secrets: [{ type: "s3", provider: "credential chain" }] }, /provider must be a SQL keyword value/],
    [{ secrets: [{ type: "s3", "bad-key": "value" }] }, /invalid option name/],
    [{ secrets: [{ type: "s3", region_list: ["west", null] }] }, /must contain scalar values/],
  ];
  for (const [target, message] of cases) {
    const adapter = new DuckDbAdapter();
    const profile = duckdbProfile();
    try {
      await assert.rejects(adapter.connect({ ...profile, target: { ...profile.target, ...target } }), (error) => {
        assert.equal(error.code, "INVALID_PROFILE");
        assert.match(error.message, message);
        return true;
      });
    } finally {
      await adapter.close();
    }
  }
});

test("creates indexes and validates their configuration", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "indexed" };
  try {
    await adapter.connect(duckdbProfile());
    const create = (indexes) => adapter.createModel({ relation, materialized: "table", sql: "select 1 as id, 'open' as status", modelConfig: { indexes } });
    await create([{ columns: ["id"], unique: true }, { columns: ["status"] }]);
    const indexes = await adapter.execute("select count(*) from duckdb_indexes() where table_name = 'indexed'", { fetch: true });
    assert.deepEqual(indexes.rows, [[2n]]);
    for (const value of ["id", [null], [{ columns: [] }], [{ columns: ["id"], unique: "true" }]]) {
      await assert.rejects(create(value), (error) => error.code === "INVALID_INDEX_CONFIG");
    }
  } finally {
    await adapter.close();
  }
});

test("restores indexes after incremental schema changes and failed conversions", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "indexed_history" };
  const modelConfig = { indexes: [{ columns: ["status"] }] };
  const create = (sql, onSchemaChange) =>
    adapter.createModel({ relation, materialized: "incremental", incrementalStrategy: "merge", uniqueKey: "id", modelConfig, sql, onSchemaChange });
  const indexes = async () => (await adapter.execute("select count(*) from duckdb_indexes() where table_name = 'indexed_history'", { fetch: true })).rows;
  try {
    const profile = duckdbProfile();
    profile.target.capabilities = { rebuild_indexes_on_alter: true };
    await adapter.connect(profile);
    await create("select 1 as id, 'open' as status", "ignore");
    await assert.rejects(create("select 1 as id, 5 as status", "sync_all_columns"));
    assert.deepEqual(await indexes(), [[1n]]);
    assert.deepEqual((await adapter.execute("select * from indexed_history", { fetch: true })).rows, [[1, "open"]]);
    await create("select 1 as id, 'closed' as status, 20 as amount", "sync_all_columns");
    assert.deepEqual(await indexes(), [[1n]]);
    assert.deepEqual((await adapter.execute("select * from indexed_history", { fetch: true })).rows, [[1, "closed", 20]]);
  } finally {
    await adapter.close();
  }
});

test("preserves DuckDB write errors when transaction rollback also fails", async (t) => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "orders" };
  const failure = new Error("insert failed");
  const statements = [];
  try {
    await adapter.connect(duckdbProfile());
    await adapter.createModel({ relation, materialized: "table", sql: "select 1 as id" });
    const connection = adapter.requireConnection();
    const run = connection.run.bind(connection);
    t.mock.method(connection, "run", async (sql, ...args) => {
      statements.push(sql);
      if (sql.startsWith("INSERT INTO")) throw failure;
      const result = await run(sql, ...args);
      if (sql === "ROLLBACK") throw new Error("rollback response lost");
      return result;
    });
    await assert.rejects(
      adapter.createModel({
        relation,
        materialized: "table",
        sql: "select 2 as id",
        contract: { aliasTypes: true, columns: [{ name: "id", dataType: "integer" }] },
      }),
      (error) => error === failure,
    );
    assert.ok(statements.includes("ROLLBACK"));
    assert.deepEqual((await adapter.execute("select * from orders", { fetch: true })).rows, [[1]]);
  } finally {
    t.mock.restoreAll();
    await adapter.close();
  }
});

test("writes and replaces local external models including empty results", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-external-"));
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "exports" };
  try {
    await adapter.connect(duckdbProfile());
    const create = (sql, format) =>
      adapter.createModel({ relation, materialized: "external", sql, modelConfig: { format, location: path.join(root, "exports." + format) } });
    await create("select 1 as id, 'open' as status", "parquet");
    assert.deepEqual((await adapter.execute("select * from exports", { fetch: true })).rows, [[1, "open"]]);
    await create("select 2 as id, 'closed' as status where false", "csv");
    assert.deepEqual((await adapter.execute("select * from exports", { fetch: true })).rows, []);
    await create("select 3 as id, 'new' as status", "json");
    assert.deepEqual((await adapter.execute("select * from exports", { fetch: true })).rows, [[3n, "new"]]);
    assert.deepEqual(await adapter.getRelationMetadata(relation), { type: "view" });
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("cleans up an external model when DuckDB reports no columns", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-external-columns-"));
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "orders" };
  try {
    await adapter.connect(duckdbProfile());
    await adapter.createModel({ relation, materialized: "table", sql: "select 1 as id" });
    const connection = adapter.requireConnection();
    const read = connection.runAndReadAll.bind(connection);
    const run = connection.run.bind(connection);
    const dropped = [];
    t.mock.method(connection, "runAndReadAll", async (sql, ...args) =>
      sql.startsWith('DESCRIBE "__dbt_external_') ? { getRowsJS: () => [] } : read(sql, ...args),
    );
    t.mock.method(connection, "run", async (sql, ...args) => {
      if (sql.startsWith('DROP TABLE IF EXISTS "__dbt_external_')) dropped.push(sql);
      return run(sql, ...args);
    });
    await assert.rejects(
      adapter.createModel({ relation, materialized: "external", sql: "select 2 as id", modelConfig: { location: path.join(root, "orders.parquet") } }),
      { code: "EMPTY_MODEL_COLUMNS" },
    );
    assert.equal(dropped.length, 1);
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual((await adapter.execute("select * from orders", { fetch: true })).rows, [[1]]);
  } finally {
    t.mock.restoreAll();
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("replaces partitioned external models without retaining old files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-external-partitions-"));
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(duckdbProfile());
    for (const format of ["parquet", "csv", "json"]) {
      const relation = { identifier: `exports_${format}` };
      const location = path.join(root, format);
      const create = (sql) =>
        adapter.createModel({ relation, materialized: "external", sql, modelConfig: { format, location, options: { partition_by: ["region"] } } });
      const rows = async () =>
        (await adapter.execute(`select id, region from ${relation.identifier} order by id`, { fetch: true })).rows.map(([id, region]) => [Number(id), region]);

      await create("select 1 as id, 'us' as region union all select 2, 'eu'");
      assert.deepEqual(await rows(), [
        [1, "us"],
        [2, "eu"],
      ]);
      assert.deepEqual((await readdir(location)).sort(), ["region=eu", "region=us"]);

      await create("select 3 as id, 'uk' as region");
      assert.deepEqual(await rows(), [[3, "uk"]]);
      assert.deepEqual(await readdir(location), ["region=uk"]);

      await create("select 4 as id, 'us' as region where false");
      assert.deepEqual(await rows(), []);
      assert.equal((await readdir(location)).includes("region=uk"), false);
    }
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("replaces remote external views when the catalog cannot rename relations", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-external-remote-"));
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "exports" };
  const remote = "s3://warehouse/exports.csv";
  const local = path.join(root, "exports.csv");
  const statements = [];
  try {
    await adapter.connect(duckdbProfile());
    const connection = adapter.requireConnection();
    const run = connection.run.bind(connection);
    const capabilities = adapter.capabilitiesFor.bind(adapter);
    t.mock.method(adapter, "capabilitiesFor", (parts) => ({ ...capabilities(parts), supportsRename: false, supportsTransactions: false }));
    t.mock.method(connection, "run", (sql, ...args) => {
      statements.push(sql);
      return run(sql.replaceAll(remote, local), ...args);
    });
    const create = (sql) => adapter.createModel({ relation, materialized: "external", sql, modelConfig: { location: remote } });
    await create("select 1 as id, 'open' as status");
    assert.deepEqual((await adapter.execute("select * from exports", { fetch: true })).rows, [[1n, "open"]]);
    await create("select 2 as id, 'closed' as status where false");
    assert.deepEqual((await adapter.execute("select * from exports", { fetch: true })).rows, []);
    assert.equal(statements.filter((sql) => sql.startsWith("COPY ") && sql.includes(remote)).length, 2);
    assert.equal(statements.filter((sql) => sql.startsWith("CREATE VIEW ") && sql.includes(remote)).length, 2);
    assert.ok(statements.every((sql) => !sql.startsWith("ALTER VIEW ")));
  } finally {
    t.mock.restoreAll();
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("restores external model targets after promotion fails and retains unrecoverable backups", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-external-recovery-"));
  try {
    for (const restoreFails of [false, true]) {
      const adapter = new DuckDbAdapter();
      const relation = { schema: "main", identifier: "orders" };
      try {
        await adapter.connect(duckdbProfile());
        await adapter.createModel({ relation, materialized: "table", sql: "select 1 as id" });
        const capabilities = adapter.capabilitiesFor.bind(adapter);
        adapter.capabilitiesFor = (parts) => ({ ...capabilities(parts), supportsTransactions: false });
        const rename = adapter.renameRelation.bind(adapter);
        let backup;
        adapter.renameRelation = async (from, to) => {
          if (to.identifier.startsWith("__dbt_external_backup_")) backup = to;
          if (from.identifier.startsWith("__dbt_external_view_")) throw new Error("promotion failed");
          if (restoreFails && from.identifier.startsWith("__dbt_external_backup_")) throw new Error("restore failed");
          return rename(from, to);
        };
        await assert.rejects(
          adapter.createModel({
            relation,
            materialized: "external",
            sql: "select 2 as id",
            modelConfig: { format: "parquet", location: path.join(root, "orders.parquet") },
          }),
          /promotion failed/,
        );
        assert.ok(backup);
        const retained = restoreFails ? backup : relation;
        assert.equal(await adapter.relationExists(retained), true);
        assert.deepEqual((await adapter.execute(`select * from ${adapter.renderRelation(retained)}`, { fetch: true })).rows, [[1]]);
        assert.equal(await adapter.relationExists(restoreFails ? relation : backup), false);
      } finally {
        await adapter.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves DuckDB external promotion errors when both temporary drops fail", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-external-cleanup-"));
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "orders" };
  const failure = new Error("promotion failed");
  const cleanup = [];
  try {
    await adapter.connect(duckdbProfile());
    await adapter.createModel({ relation, materialized: "table", sql: "select 1 as id" });
    const connection = adapter.requireConnection();
    const run = connection.run.bind(connection);
    const rename = adapter.renameRelation.bind(adapter);
    const drop = adapter.dropRelation.bind(adapter);
    t.mock.method(connection, "run", async (sql, ...args) => {
      if (sql.startsWith('DROP TABLE IF EXISTS "__dbt_external_')) {
        cleanup.push("table");
        throw new Error("table cleanup failed");
      }
      return run(sql, ...args);
    });
    t.mock.method(adapter, "renameRelation", async (from, to) => {
      if (from.identifier.startsWith("__dbt_external_view_")) throw failure;
      return rename(from, to);
    });
    t.mock.method(adapter, "dropRelation", async (target) => {
      if (target.identifier.startsWith("__dbt_external_view_")) {
        cleanup.push("view");
        throw new Error("view cleanup failed");
      }
      return drop(target);
    });
    await assert.rejects(
      adapter.createModel({
        relation,
        materialized: "external",
        sql: "select 2 as id",
        modelConfig: { format: "parquet", location: path.join(root, "orders.parquet") },
      }),
      (error) => error === failure,
    );
    assert.deepEqual(cleanup, ["table", "view"]);
    assert.deepEqual((await adapter.execute("select * from orders", { fetch: true })).rows, [[1]]);
  } finally {
    t.mock.restoreAll();
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("runs DuckDB relation, metadata, query, and lifecycle operations against an in-memory instance", async () => {
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(duckdbProfile());
    await adapter.createSchema("analytics");
    await adapter.createModel({
      relation: { schema: "analytics", identifier: "orders" },
      sql: "select 1::BIGINT as id, 'new'::VARCHAR as status",
      materialized: "table",
    });
    await adapter.createModel({
      relation: { schema: "analytics", identifier: "orders_view" },
      sql: 'select id, status from "analytics"."orders"',
      materialized: "view",
    });

    assert.equal(await adapter.relationExists({ schema: "analytics", identifier: "orders" }), true);
    assert.deepEqual(await adapter.getRelationMetadata({ schema: "analytics", identifier: "orders" }), { type: "table" });
    assert.deepEqual(await adapter.getRelationMetadata({ schema: "analytics", identifier: "orders_view" }), { type: "view" });
    assert.deepEqual(await adapter.getColumnsInRelation({ schema: "analytics", identifier: "orders" }), [
      { name: "id", type: "BIGINT" },
      { name: "status", type: "VARCHAR" },
    ]);
    assert.deepEqual(await adapter.getColumnsInQuery("select 1::INTEGER as answer"), [{ name: "answer", type: "INTEGER" }]);

    const query = await adapter.execute('select id, status from "analytics"."orders_view"', { fetch: true });
    assert.deepEqual(query.columns, ["id", "status"]);
    assert.deepEqual(query.columnTypes, ["BIGINT", "VARCHAR"]);
    assert.deepEqual(query.rows, [[1n, "new"]]);
    const relations = await adapter.listRelationsInSchema({ schema: "analytics" });
    assert.ok(relations.some((relation) => relation.identifier === "orders" && relation.type === "table"));
    assert.ok(relations.some((relation) => relation.identifier === "orders_view" && relation.type === "view"));

    await adapter.renameRelation({ schema: "analytics", identifier: "orders_view" }, { schema: "analytics", identifier: "renamed_view" });
    assert.equal(await adapter.relationExists({ schema: "analytics", identifier: "orders_view" }), false);
    assert.deepEqual(await adapter.getRelationMetadata({ schema: "analytics", identifier: "renamed_view" }), { type: "view" });
    await adapter.dropRelation({ schema: "analytics", identifier: "renamed_view" });
    assert.equal(await adapter.relationExists({ schema: "analytics", identifier: "renamed_view" }), false);
    await adapter.dropSchema("analytics");
    assert.equal(await adapter.relationExists({ schema: "analytics", identifier: "orders" }), false);
  } finally {
    await adapter.close();
  }
});

test("uses the default schema for unqualified relations and table functions", async () => {
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(duckdbProfile());
    const orders = { identifier: "orders" };
    const renamed = { schema: "main", identifier: "renamed_orders" };
    const tableFunction = { identifier: "constant_rows" };
    await adapter.createModel({ relation: orders, materialized: "table", sql: "select 1::INTEGER as id" });
    await adapter.createModel({ relation: tableFunction, materialized: "table_function", sql: "select 2::VARCHAR as label" });
    for (const relation of [orders, { database: "memory", ...orders }]) {
      assert.deepEqual(await adapter.getRelationMetadata(relation), { type: "table" });
      assert.deepEqual(await adapter.getColumnsInRelation(relation), [{ name: "id", type: "INTEGER" }]);
    }
    assert.deepEqual(await adapter.getRelationMetadata(tableFunction), { type: "table_function" });
    assert.deepEqual(await adapter.getColumnsInRelation(tableFunction), [{ name: "label", type: "VARCHAR" }]);
    for (const schema of [{}, { database: "memory" }]) {
      const relations = await adapter.listRelationsInSchema(schema);
      assert.ok(relations.some((entry) => entry.identifier === "orders" && entry.schema === "main"));
      assert.ok(relations.some((entry) => entry.identifier === "constant_rows" && entry.type === "table_function"));
    }
    await adapter.renameRelation(orders, renamed);
    assert.equal(await adapter.relationExists(orders), false);
    assert.equal(await adapter.relationExists(renamed), true);
    await adapter.dropRelation(renamed);
    await adapter.dropRelation(tableFunction);
    assert.equal(await adapter.relationExists(tableFunction), false);
  } finally {
    await adapter.close();
  }
});

test("expands decimal columns and commits or rolls back relation transactions", async () => {
  const adapter = new DuckDbAdapter();
  const source = { schema: "main", identifier: "incoming" };
  const target = { schema: "main", identifier: "balances" };
  try {
    await adapter.connect(duckdbProfile());
    await adapter.execute("create table incoming(amount decimal(12, 4), extra integer)");
    await adapter.execute("create table balances(amount decimal(6, 2))");
    await adapter.expandTargetColumnTypes(source, target);
    assert.deepEqual(await adapter.getColumnsInRelation(target), [{ name: "amount", type: "DECIMAL(12,4)" }]);
    await adapter.expandTargetColumnTypes(source, target);

    await adapter.beginTransactionForRelation(target);
    await adapter.execute("insert into balances values (1.2345)");
    await adapter.rollbackTransactionForRelation(target);
    assert.deepEqual((await adapter.execute("select count(*) from balances", { fetch: true })).rows, [[0n]]);
    await adapter.beginTransactionForRelation(target);
    await adapter.execute("insert into balances values (2.3456)");
    await adapter.commitTransactionForRelation(target);
    assert.deepEqual((await adapter.execute("select count(*) from balances", { fetch: true })).rows, [[1n]]);
  } finally {
    await adapter.close();
  }
});

test("loads typed and empty CSV seeds through the DuckDB adapter", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-duckdb-adapter-"));
  const seedPath = path.join(root, "orders.csv");
  const adapter = new DuckDbAdapter();
  try {
    await writeFile(seedPath, "id,status\n1,new\n2,paid\n");
    await adapter.connect(duckdbProfile());
    await adapter.loadSeed({
      relation: { schema: "analytics", identifier: "seed_orders" },
      filePath: seedPath,
      config: { columnTypes: { id: "BIGINT" } },
    });

    const loaded = await adapter.execute('select * from "analytics"."seed_orders" order by id', { fetch: true });
    assert.deepEqual(loaded.columnTypes, ["BIGINT", "VARCHAR"]);
    assert.deepEqual(loaded.rows, [
      [1n, "new"],
      [2n, "paid"],
    ]);

    await adapter.loadSeed({ relation: { schema: "analytics", identifier: "empty_orders" }, filePath: seedPath, empty: true });
    const empty = await adapter.execute('select count(*) as row_count from "analytics"."empty_orders"', { fetch: true });
    assert.deepEqual(empty.rows, [[0n]]);
    assert.equal(await adapter.relationExists({ schema: "analytics", identifier: "empty_orders" }), true);
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("reloads seeds while preserving dependent views and rolls back failed loads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-seed-reload-"));
  const filePath = path.join(root, "orders.csv");
  const relation = { schema: "main", identifier: "seed_orders" };
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(duckdbProfile());
    await writeFile(filePath, "id,status\n1,new\n");
    await adapter.loadSeed({ relation, filePath });
    await adapter.execute("CREATE VIEW orders_view AS SELECT * FROM seed_orders");
    await writeFile(filePath, "id,status\n2,paid\n3,new\n");
    await adapter.loadSeed({ relation, filePath });
    await adapter.loadSeed({ relation, filePath, fullRefresh: true });
    assert.deepEqual((await adapter.execute("SELECT * FROM orders_view ORDER BY id", { fetch: true })).rows, [
      [2n, "paid"],
      [3n, "new"],
    ]);
    await writeFile(filePath, "id,status\ninvalid,bad\n");
    await assert.rejects(adapter.loadSeed({ relation, filePath, config: { columnTypes: { id: "INTEGER" } } }));
    assert.deepEqual((await adapter.execute("SELECT * FROM orders_view ORDER BY id", { fetch: true })).rows, [
      [2n, "paid"],
      [3n, "new"],
    ]);
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("loads custom-delimited seeds with trailing columns and without headers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-custom-seed-"));
  const adapter = new DuckDbAdapter();
  try {
    const withHeader = path.join(root, "with_header.csv");
    const withoutHeader = path.join(root, "without_header.csv");
    await writeFile(withHeader, "id;name;\r\n1;'User01; Lovelace';\r\n2;'O\\'Brien';\r\n");
    await writeFile(withoutHeader, "3;User14\n4;User17\n");
    await adapter.connect(duckdbProfile());
    await adapter.loadSeed({
      relation: { schema: "main", identifier: "custom_seed" },
      filePath: withHeader,
      config: { delimiter: ";", quote: "'", escape: "\\", column_types: { id: "BIGINT" } },
    });
    const loaded = await adapter.execute("select * from custom_seed order by id", { fetch: true });
    assert.deepEqual(loaded.rows, [
      [1n, "User01; Lovelace"],
      [2n, "O'Brien"],
    ]);
    await adapter.loadSeed({
      relation: { schema: "main", identifier: "headerless_seed" },
      filePath: withoutHeader,
      config: { header: false, delimiter: ";" },
    });
    const headerless = await adapter.execute("select * from headerless_seed order by 1", { fetch: true });
    assert.deepEqual(
      headerless.rows.map(([id, name]) => [Number(id), name]),
      [
        [3, "User14"],
        [4, "User17"],
      ],
    );
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("validates Python model targets and reports missing interpreters", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-python-model-"));
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "result" };
  const options = {
    relation,
    code: "def model(dbt, session): return None",
    config: { submission_method: "local" },
    refs: {},
    sources: {},
    isIncremental: false,
  };
  try {
    const profile = duckdbProfile();
    profile.target.python_interpreter = path.join(root, "missing-python");
    await adapter.connect(profile);
    await assert.rejects(adapter.createPythonModel(options), { code: "PYTHON_MODEL_PATH_MISSING" });
    await assert.rejects(adapter.createPythonModel({ ...options, modelPath: path.join(root, "model.py") }), {
      code: "PYTHON_MODEL_OUTPUT_MISSING",
    });
    await adapter.execute("CREATE TABLE input_orders AS SELECT 1 AS id");
    const input = adapter.renderRelation({ schema: "main", identifier: "input_orders" });
    await assert.rejects(
      adapter.createPythonModel({
        ...options,
        modelPath: path.join(root, "model.py"),
        outputRelation: relation,
        refs: { orders: input },
        sources: { duplicate: input },
      }),
      (error) => error.code === "PYTHON_MODEL_EXECUTION_FAILED" && error.message.includes("was not found"),
    );
    assert.equal(await adapter.relationExists(relation), false);
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("evolves snapshot columns and validates existing snapshot metadata", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "orders_history" };
  const config = { strategy: "timestamp", unique_key: "id", updated_at: "updated_at" };
  try {
    await adapter.connect(duckdbProfile());
    await adapter.execute("create table orders as select 1 as id, timestamp '2025-01-01' as updated_at");
    await adapter.createSnapshot({ relation, sql: "select * from orders", config });
    await adapter.execute("alter table orders add column status varchar default 'open'");
    await adapter.execute("update orders set updated_at = timestamp '2025-01-02', status = 'paid'");
    await adapter.createSnapshot({ relation, sql: "select * from orders", config: { ...config, hard_deletes: "new_record" } });
    const history = await adapter.execute("select status, dbt_is_deleted from orders_history order by dbt_valid_from", { fetch: true });
    assert.deepEqual(history.rows, [
      [null, false],
      ["paid", false],
    ]);

    await adapter.execute("create table broken_history as select 1 as id");
    await assert.rejects(adapter.createSnapshot({ relation: { schema: "main", identifier: "broken_history" }, sql: "select * from orders", config }), {
      code: "INVALID_SNAPSHOT_TARGET",
    });
    const stages = await adapter.execute("select table_name from information_schema.tables where table_name like '__dbt_snapshot_%'", { fetch: true });
    assert.deepEqual(stages.rows, []);
  } finally {
    await adapter.close();
  }
});

test("inspects table functions and rejects cross schema renames", async () => {
  const adapter = new DuckDbAdapter();
  const relation = (identifier) => ({ schema: "main", identifier });
  try {
    await adapter.connect(duckdbProfile());
    await adapter.createModel({ relation: relation("constant_rows"), materialized: "table_function", sql: "select 1::integer as id" });
    await adapter.createModel({
      relation: relation("parameter_rows"),
      materialized: "table_function",
      sql: "select value::integer as id",
      modelConfig: { parameters: ["value"] },
    });
    assert.deepEqual(await adapter.getRelationMetadata(relation("constant_rows")), { type: "table_function" });
    assert.deepEqual(await adapter.getColumnsInRelation(relation("constant_rows")), [{ name: "id", type: "INTEGER" }]);
    assert.deepEqual(await adapter.getColumnsInRelation(relation("parameter_rows")), []);
    assert.deepEqual(await adapter.getColumnsInRelation(relation("missing")), []);
    assert.ok((await adapter.listRelationsInSchema({ schema: "main" })).some((entry) => entry.identifier === "constant_rows"));
    await assert.rejects(adapter.renameRelation(relation("constant_rows"), { schema: "other", identifier: "renamed" }), {
      code: "UNSUPPORTED_RELATION_RENAME",
    });
    await adapter.renameRelation(relation("missing"), relation("unused"));
  } finally {
    await adapter.close();
  }
});

test("reconciles enforced append models by column name", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "contract_orders" };
  try {
    await adapter.connect(duckdbProfile());
    const create = (sql, options = {}) => adapter.createModel({ relation, materialized: "incremental", incrementalStrategy: "append", sql, ...options });
    await create("select 1::integer as id, 'open'::varchar as status");
    await create("select 'paid'::varchar as status, 2::integer as id, 7::integer as amount", {
      contractEnforced: true,
      onSchemaChange: "append_new_columns",
    });
    assert.deepEqual((await adapter.execute("select id, status, amount from contract_orders order by id", { fetch: true })).rows, [
      [1, "open", null],
      [2, "paid", 7],
    ]);
    await assert.rejects(create("select 3::integer as id", { contractEnforced: true }), { code: "MODEL_CONTRACT_MISMATCH" });
  } finally {
    await adapter.close();
  }
});

test("drops schemas without cascade, including scalar and table macros", async () => {
  const adapter = new DuckDbAdapter();
  const profile = duckdbProfile();
  profile.target.capabilities = { supports_drop_cascade: false };
  try {
    await adapter.connect(profile);
    await adapter.createSchema("scratch");
    await adapter.execute("CREATE TABLE scratch.orders AS SELECT 1 AS id");
    await adapter.execute("CREATE VIEW scratch.order_view AS SELECT * FROM scratch.orders");
    await adapter.execute("CREATE MACRO scratch.double_value(x) AS x * 2");
    await adapter.execute("CREATE MACRO scratch.order_rows() AS TABLE SELECT * FROM scratch.orders");
    await adapter.dropSchema("scratch");
    const result = await adapter.execute("SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'scratch'", { fetch: true });
    assert.deepEqual(result.rows, []);
    await adapter.dropSchema("scratch");
  } finally {
    await adapter.close();
  }
});

test("uses remote staging for incremental models and respects rename capabilities", async () => {
  const adapter = new DuckDbAdapter();
  const profile = duckdbProfile();
  profile.target.capabilities = { uses_remote_temp_schema: true, supports_rename: false };
  const relation = { schema: "main", identifier: "remote_orders" };
  try {
    await adapter.connect(profile);
    await adapter.createModel({ relation, materialized: "table", sql: "SELECT 1 AS id" });
    await adapter.createModel({ relation, materialized: "incremental", incrementalStrategy: "delete+insert", uniqueKey: "id", sql: "SELECT 2 AS id" });
    assert.deepEqual((await adapter.execute("SELECT id FROM remote_orders ORDER BY id", { fetch: true })).rows, [[1], [2]]);
    assert.deepEqual((await adapter.execute("SELECT table_name FROM information_schema.tables WHERE table_schema = 'dbt_temp'", { fetch: true })).rows, []);
    await assert.rejects(adapter.renameRelation(relation, { ...relation, identifier: "renamed" }), { code: "UNSUPPORTED_RELATION_RENAME" });
  } finally {
    await adapter.close();
  }
});

test("rejects empty snapshot and inspection queries", async () => {
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(duckdbProfile());
    const relation = { schema: "main", identifier: "orders" };
    await assert.rejects(adapter.createSnapshot({ relation, sql: ";", config: {} }), { code: "EMPTY_SNAPSHOT" });
    await assert.rejects(adapter.getColumnsInQuery(";"), { code: "EMPTY_MODEL" });
  } finally {
    await adapter.close();
  }
});

test("configures DuckDB extension repositories without replacing existing trust settings", async () => {
  const adapter = new DuckDbAdapter();
  const statements = [];
  const connection = {
    async run(sql) {
      statements.push(sql);
    },
    async runAndReadAll(sql) {
      assert.match(sql, /duckdb_extension_repositories/);
      return {
        columnNames: () => ["repository_name", "prefix", "type", "public_keys"],
        getRowsJS: () => [
          ["core", "https://extensions.example/core", "CORE", []],
          ["private", "https://extensions.example/private/", "USER_PROVIDED", ["-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----"]],
        ],
      };
    },
  };
  await adapter.configureProfile(
    connection,
    [
      { name: "core" },
      { name: "private", prefix: "https://extensions.example/private", publicKey: "abc" },
      { name: "mirror", prefix: "https://extensions.example/mirror", publicKey: "def" },
      { name: "local" },
    ],
    [{ name: "json" }, { name: "spatial", repo: "mirror" }],
    { threads: 2, enable_progress_bar: false },
    ["CREATE SECRET test_secret (TYPE S3)"],
    [{ sql: "ATTACH 'warehouse.duckdb' AS warehouse" }],
  );
  assert.deepEqual(statements, [
    "SET allow_extension_repositories = 'allowed'",
    "CREATE EXTENSION REPOSITORY \"mirror\" WITH PREFIX 'https://extensions.example/mirror' USING PUBLIC KEY 'def'",
    'CREATE EXTENSION REPOSITORY "local"',
    'INSTALL AND LOAD "json"',
    "INSTALL AND LOAD \"spatial\" FROM 'mirror'",
    'SET "threads" = 2',
    'SET "enable_progress_bar" = FALSE',
    "CREATE SECRET test_secret (TYPE S3)",
    "ATTACH 'warehouse.duckdb' AS warehouse",
  ]);
  await assert.rejects(
    adapter.configureProfile(connection, [{ name: "private", prefix: "https://other.example", publicKey: "abc" }], [], {}, [], []),
    (error) => error.code === "INVALID_PROFILE" && /different trust settings/.test(error.message),
  );
});

test("synchronizes microbatch schemas before replacing the selected window", async () => {
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "events" };
  const microbatch = { id: "one", index: 0, total: 1, eventTime: "event_time", eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" };
  try {
    await adapter.connect(duckdbProfile());
    await adapter.createModel({ relation, materialized: "table", sql: "select 1::integer as id, timestamp '2025-01-01' as event_time, 'old' as obsolete" });
    const options = {
      relation,
      materialized: "incremental",
      incrementalStrategy: "microbatch",
      microbatch,
      sql: "select 3::bigint as id, timestamp '2025-01-01' as event_time, 'new' as status",
    };
    await assert.rejects(adapter.createModel({ ...options, onSchemaChange: "unknown" }), { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
    await assert.rejects(adapter.createModel({ ...options, onSchemaChange: "fail" }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    await adapter.createModel({ ...options, onSchemaChange: "sync_all_columns" });
    assert.deepEqual(await adapter.getColumnsInRelation(relation), [
      { name: "id", type: "BIGINT" },
      { name: "event_time", type: "TIMESTAMP" },
      { name: "status", type: "VARCHAR" },
    ]);
    assert.deepEqual((await adapter.execute("select id, status from events", { fetch: true })).rows, [[3n, "new"]]);
  } finally {
    await adapter.close();
  }
});

test("preserves the final empty seed record during normalization and reload", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "dbt-seed-reload-"));
  const filePath = path.join(directory, "seed.csv");
  const relation = { schema: "main", identifier: "labels" };
  const adapter = new DuckDbAdapter();
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => adapter.close());
  await adapter.connect(duckdbProfile());
  await writeFile(filePath, "label,\nfirst,\n,\nlast,\n,");
  await adapter.loadSeed({ relation, filePath });
  const read = async () => (await adapter.execute("select * from labels order by rowid", { fetch: true })).rows;
  assert.deepEqual(await read(), [["first"], [null], ["last"], [null]]);
  await writeFile(filePath, 'label,\n"folder,one\\\\",\n,');
  await adapter.loadSeed({ relation, filePath, config: { escape: "\\" } });
  assert.deepEqual(await read(), [["folder,one\\"], [null]]);
});
