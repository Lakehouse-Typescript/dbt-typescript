import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { PostgresAdapter } from "../dist/adapter/postgres/postgres-adapter.js";

async function connect(t, type) {
  const profile = { profileName: "test", targetName: "dev", adapterType: type, schema: type === "duckdb" ? "main" : "public", threads: 1, credentials: {} };
  if (type === "duckdb") {
    const adapter = new DuckDbAdapter();
    t.after(() => adapter.close());
    await adapter.connect({ ...profile, database: "memory", path: ":memory:", target: { type } });
    return adapter;
  }
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 4 });
  const adapter = new PostgresAdapter();
  t.after(async () => {
    await adapter.close();
    await server.stop();
    await db.close();
  });
  await server.start();
  const [host, port] = server.getServerConn().split(":");
  await adapter.connect({
    ...profile,
    target: { type, host, port: Number(port), user: "postgres", password: "postgres", dbname: "postgres", sslmode: "disable", retries: 0 },
  });
  return adapter;
}

for (const engine of ["postgres", "duckdb"]) {
  test(`${engine} preserves incremental rows and schemas across retries and outer transactions`, async (t) => {
    const adapter = await connect(t, engine);
    const relation = { schema: engine === "duckdb" ? "main" : "public", identifier: "orders" };
    const model = { relation, materialized: "incremental", incrementalStrategy: "append" };
    const create = (sql, options = {}) => adapter.createModel({ ...model, sql, ...options });
    const rows = async () => (await adapter.execute("select * from orders order by id", { fetch: true })).rows;
    await create('select 1 as id, 100 as "paid amount"');
    await create('select 200 as "paid amount", 2 as id, 11 as other', { sqlHeader: "CREATE TEMP TABLE one_header AS SELECT 1 AS id;" });
    await assert.rejects(create("select 300 as renamed, 3 as id", { onSchemaChange: "fail" }), {
      code: "INCREMENTAL_SCHEMA_CHANGED",
      message: /on_schema_change=fail.*"paid amount".*"renamed"/,
    });
    await assert.rejects(create("select 3 as id"), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    await assert.rejects(create('select 3 as id, 300::bigint as "paid amount"', { onSchemaChange: "fail" }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    const original = [
      [1, 100],
      [2, 200],
    ];
    assert.deepEqual(await rows(), original);

    await adapter.beginTransaction();
    try {
      await create('select 1 as id, 150 as "paid amount"', { incrementalStrategy: "delete+insert", uniqueKey: "id" });
      await create('select 300 as "paid amount", 3 as id');
      assert.deepEqual(await rows(), [
        [1, 150],
        [2, 200],
        [3, 300],
      ]);
    } finally {
      await adapter.rollbackTransaction();
    }
    assert.deepEqual(await rows(), original);

    for (const incrementalStrategy of ["append", "delete+insert"]) {
      await assert.rejects(
        create(`select 1 as id, 'bad' as "paid amount", 1 as added`, {
          incrementalStrategy,
          uniqueKey: "id",
          onSchemaChange: "append_new_columns",
        }),
        /integer|conversion|type/i,
      );
      assert.deepEqual(await rows(), original);
    }
    await assert.rejects(
      create('select 1 as id, 150 as "paid amount"', { modelConfig: { indexes: [{ columns: ["id"], unique: true }] } }),
      /unique|duplicate/i,
    );
    assert.deepEqual(await rows(), original);
    await assert.rejects(create("select * from missing_input", { fullRefresh: true }));
    assert.deepEqual(await rows(), original);
    await create('select id + 1 as id, "paid amount", 7 as bonus from orders where id = 2', { onSchemaChange: "append_new_columns" });
    assert.deepEqual(await rows(), [
      [1, 100, null],
      [2, 200, null],
      [3, 200, 7],
    ]);
    await create("select 400 as amount, 4 as id", { onSchemaChange: "sync_all_columns" });
    assert.deepEqual(await rows(), [
      [1, null],
      [2, null],
      [3, null],
      [4, 400],
    ]);
    if (engine === "postgres") {
      const options = { incrementalStrategy: "merge", uniqueKey: "id" };
      await create('select 1 as id, 10 as "Rate", 20 as rate', { ...options, fullRefresh: true });
      await create('select 22 as rate, 1 as id, 11 as "Rate"', { ...options, modelConfig: { merge_update_columns: ["Rate"] } });
      assert.deepEqual(await rows(), [[1, 11, 20]]);
      await create('select 1 as id, 12 as "Rate", 23 as rate', { ...options, modelConfig: { merge_exclude_columns: ["Rate"] } });
      assert.deepEqual(await rows(), [[1, 11, 23]]);
    }
    const staging =
      engine === "duckdb"
        ? "select table_name from duckdb_tables() where table_name like '__dbt_incremental_%'"
        : "select relname from pg_class where relnamespace = pg_my_temp_schema() and relname like '__dbt_incremental_%'";
    assert.deepEqual((await adapter.execute(staging, { fetch: true })).rows, []);
  });

  test(`${engine} validates staged snapshot keys before creating or changing history`, async (t) => {
    const adapter = await connect(t, engine);
    const relation = { schema: engine === "duckdb" ? "main" : "public", identifier: "order_history" };
    const config = { strategy: "check", unique_key: ["order id", "tenant"], check_cols: ["status"], hard_deletes: "new_record" };
    const snapshot = (sql, nullSafeKeyEquality = true) => adapter.createSnapshot({ relation, config, sql, nullSafeKeyEquality });
    const original = `select 1 as "order id", null::integer as tenant, 'open' as status`;
    const changed = `select 1 as "order id", null::integer as tenant, 'paid' as status, 23 as quantity`;
    const duplicate = { code: "INVALID_SNAPSHOT_CONFIG", message: /duplicate unique_key/ };
    await assert.rejects(snapshot(`${original} union all ${original}`), duplicate);
    await assert.rejects(snapshot(original, false), { code: "INVALID_SNAPSHOT_CONFIG", message: /null unique_key/ });
    assert.equal(await adapter.relationExists(relation), false);
    await snapshot(`${original} union all select 1, 3, 'other'`);
    await assert.rejects(snapshot(`${changed} union all select 1, null, 'cancelled', 99`), duplicate);
    assert.equal(
      (await adapter.getColumnsInRelation(relation)).some((column) => column.name === "quantity"),
      false,
    );
    const rows = async () =>
      (await adapter.execute("select status, dbt_is_deleted, dbt_valid_to is null from order_history order by status, dbt_is_deleted", { fetch: true })).rows;
    assert.deepEqual(await rows(), [
      ["open", false, true],
      ["other", false, true],
    ]);
    await snapshot(changed);
    await snapshot(changed);
    assert.deepEqual(await rows(), [
      ["open", false, false],
      ["other", false, false],
      ["other", true, true],
      ["paid", false, true],
    ]);
  });

  test(`${engine} keeps source times stable across writer zones and rejects a shifted open end`, async (t) => {
    const adapter = await connect(t, engine);
    const schema = engine === "duckdb" ? "main" : "public";
    const run = (identifier, timestamp, marker) =>
      adapter.createSnapshot({
        relation: { schema, identifier },
        config: { strategy: "timestamp", unique_key: "id", updated_at: "changed_at", dbt_valid_to_current: marker },
        sql: `select 1 as id, ${timestamp} as changed_at`,
      });
    const count = async (identifier) => (await adapter.execute(`select count(*)::int from ${identifier}`, { fetch: true })).rows[0][0];
    const timestamp = "timestamp '2025-01-01 13:00:00'";
    const naive = "date '9999-12-31'";
    const explicit = "timestamptz '9999-12-31 00:00:00+00'";
    const invalid = { code: "INVALID_SNAPSHOT_TARGET", message: /dbt_valid_to_current/ };
    await adapter.execute("set time zone 'UTC'");
    await assert.rejects(run("invalid_marker", timestamp, timestamp), invalid);
    await run("timed", timestamp);
    await run("local_end", timestamp, naive);
    await run("fixed_end", "timestamptz '2025-01-01 13:00:00+00'", explicit);
    await adapter.execute("set time zone 'America/Los_Angeles'");
    await run("timed", timestamp);
    assert.equal(await count("timed"), 1);
    await run("timed", "timestamp '2025-01-01 14:00:00'");
    assert.equal(await count("timed"), 2);
    await assert.rejects(run("local_end", timestamp, naive), invalid);
    assert.equal(await count("local_end"), 1);
    await run("local_end", timestamp, explicit);
    assert.equal(await count("local_end"), 1);
    await run("fixed_end", "timestamptz '2025-01-01 05:00:00-08'", explicit);
    assert.equal(await count("fixed_end"), 1);
    await run("west_end", timestamp, naive);
    await adapter.execute("set time zone 'UTC'");
    await assert.rejects(run("west_end", timestamp, naive), invalid);
    assert.equal(await count("west_end"), 1);
    await run("west_end", "timestamp '2025-01-01 14:00:00'", "timestamptz '9999-12-31 00:00:00-08'");
    assert.equal(await count("west_end"), 2);
    assert.deepEqual((await adapter.execute("select bool_and(dbt_valid_from < dbt_valid_to) from west_end", { fetch: true })).rows, [[true]]);

    const history = (name, mode, marker, day) =>
      adapter.createSnapshot({
        relation: { schema, identifier: name },
        config: { strategy: "timestamp", unique_key: "id", updated_at: "ts", hard_deletes: mode, dbt_valid_to_current: marker },
        sql: `select 1 as id, timestamp '${day ?? "2000-01-01"}' as ts${day ? "" : " where false"}`,
      });
    for (const day of ["2090-01-01", "2090-01-02", null, "2090-01-03"]) {
      await history("scheduled", "invalidate", explicit, day);
    }
    assert.equal(await count("scheduled"), 3);
    const past = "timestamptz '2001-01-01 00:00:00+00'";
    await history("exhausted", "new_record", past, "2000-01-01");
    await assert.rejects(history("exhausted", "new_record", past, null), invalid);
    assert.equal(await count("exhausted"), 1);
  });
}
