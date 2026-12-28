import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { PostgresAdapter } from "../dist/adapter/postgres/postgres-adapter.js";
import { DbtEventTimeRelation } from "../dist/core/relation.js";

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

test("PostgreSQL merges only the requested batch across first load, replay, contract refresh and custom staging", async (t) => {
  const adapter = await connect(t, "postgres");
  const relation = { schema: "public", identifier: "daily_orders" };
  const microbatch = { id: "day", index: 0, total: 1, eventTime: 'Occurred "At"', eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" };
  const model = { relation, materialized: "incremental", incrementalStrategy: "microbatch", uniqueKey: "id", microbatch };
  const create = (first, second, options = {}) =>
    adapter.createModel({
      ...model,
      sqlHeader: "CREATE TEMP TABLE one_header (n int) ON COMMIT DROP;",
      sql: `with raw(id, ts, amount) as (values
        (0, date '2024-12-31', 0), (1, date '2025-01-01', ${first}), (2, date '2025-01-02', ${second}), (3, null, 30))
        select id, ts as "Occurred ""At""", amount from raw;`,
      ...options,
    });
  const rows = async () => (await adapter.execute("select id, amount from daily_orders order by id", { fetch: true })).rows;
  await create(10, 20);
  assert.deepEqual(await rows(), [[1, 10]]);
  await create(999, 20, { microbatch: { ...microbatch, eventTimeStart: "2025-01-02", eventTimeEnd: "2025-01-03" } });
  for (let retry = 0; retry < 2; retry++) {
    await create(11, 999);
    assert.deepEqual(await rows(), [
      [1, 11],
      [2, 20],
    ]);
  }
  for (const eventTimeEnd of ["2024-12-31", "2025-01-01", "2025-02-30", "2025-01-02T00:00:00.0000001Z"]) {
    await assert.rejects(create(0, 0, { fullRefresh: true, microbatch: { ...microbatch, eventTimeEnd } }), { code: "INVALID_MICROBATCH_CONFIG" });
  }
  assert.deepEqual(await rows(), [
    [1, 11],
    [2, 20],
  ]);
  await create(12, 22, {
    fullRefresh: true,
    contract: {
      aliasTypes: true,
      columns: [
        { name: "id", dataType: "integer" },
        { name: microbatch.eventTime, dataType: "date" },
        { name: "amount", dataType: "integer" },
      ],
    },
  });
  assert.deepEqual(await rows(), [[1, 12]]);
  await create(13, 23, {
    renderIncrementalStrategySql: async ({ tempRelation }) => `INSERT INTO daily_orders SELECT * FROM ${adapter.renderRelation(tempRelation)} WHERE id = 2`,
  });
  assert.deepEqual(await rows(), [
    [1, 12],
    [2, 23],
  ]);
});

test("PostgreSQL keeps UTC rows in filtered upstream relations through a daylight saving transition", async (t) => {
  const adapter = await connect(t, "postgres");
  const source = { schema: "public", identifier: "incoming" };
  await adapter.execute("SET TIME ZONE 'America/New_York'");
  await adapter.execute(`CREATE TABLE incoming AS
    SELECT id, ts::timestamptz AS zoned, ts AS "time text", utc AS naive, utc::date AS day
    FROM (VALUES
      (1, '2024-03-09 19:01:00-05', timestamp '2024-03-10 00:01:00'),
      (2, '2024-03-10 05:00:00', timestamp '2024-03-10 05:00:00'),
      (3, '2024-03-10 03:00:00-04', timestamp '2024-03-10 07:00:00'),
      (4, NULL, NULL)) AS t(id, ts, utc)`);
  const hour = { eventTimeStart: "2024-03-10 00:00:00", eventTimeEnd: "2024-03-10 01:00:00" };
  const transition = { eventTimeStart: "2024-03-10 06:59:59", eventTimeEnd: "2024-03-10 07:00:01" };
  const rows = async (column, ...windows) => {
    const relation = new DbtEventTimeRelation(source, { adapter }, column, windows, (name) => adapter.quote(name));
    assert.equal(relation.render(), '"public"."incoming"');
    return (await adapter.execute(`select id from ${relation} as input order by id`, { fetch: true })).rows;
  };
  for (const column of ["zoned", "time text", "naive"]) {
    assert.deepEqual(await rows(column, hour), [[1]]);
    assert.deepEqual(await rows(column, transition), [[3]]);
    assert.deepEqual(await rows(column, hour, transition), []);
  }
  assert.deepEqual(await rows("day", hour), [[1], [2], [3]]);
  assert.deepEqual(await rows("day", transition), []);
});

test("PostgreSQL resolves microsecond windows in UTC with explicit offsets and a non-UTC session", async (t) => {
  const adapter = await connect(t, "postgres");
  await adapter.execute("SET TIME ZONE 'America/Los_Angeles'");
  const relation = { schema: "public", identifier: "timed_events" };
  const microbatch = {
    id: "instant",
    index: 0,
    total: 1,
    eventTime: "ts",
    eventTimeStart: "2025-01-01T02:00:00.000001+02:00",
    eventTimeEnd: "2025-01-01T00:00:00.000002Z",
  };
  const model = { relation, materialized: "incremental", incrementalStrategy: "microbatch", uniqueKey: "id", microbatch };
  const rows = async () => (await adapter.execute("select id from timed_events order by id", { fetch: true })).rows;
  for (const type of ["timestamp", "timestamp(6) with time zone", "text", "varchar(40)"]) {
    const suffix = type === "timestamp" ? "" : "+02:00";
    const hour = suffix ? "02" : "00";
    const sql = `select id, ts::${type} as ts from (values
       (0, '2025-01-01 ${hour}:00:00${suffix}'),
       (1, '2025-01-01 ${hour}:00:00.000001${suffix}'),
       (2, '2025-01-01 ${hour}:00:00.000002${suffix}')) as t(id,ts)`;
    await adapter.createModel({ ...model, sql, fullRefresh: true });
    await adapter.createModel({ ...model, sql });
    assert.deepEqual(await rows(), [[1]]);
  }
  const sql = "select 1 as id, date '2025-01-01' as ts union all select 2, date '2025-01-02'";
  await adapter.createModel({
    ...model,
    sql,
    fullRefresh: true,
    microbatch: { ...microbatch, eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-01T01:00Z" },
  });
  assert.deepEqual(await rows(), [[1]]);
});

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

  test(`${engine} protects snapshot history when switching from a future marker to NULL`, async (t) => {
    const adapter = await connect(t, engine);
    const relation = { schema: engine === "duckdb" ? "main" : "public", identifier: "customer_history" };
    const config = {
      strategy: "check",
      unique_key: ["id", "tenant"],
      check_cols: ["status"],
      snapshot_meta_column_names: { dbt_valid_from: "starts_at", dbt_valid_to: "ends_at" },
    };
    const marker = "timestamptz '9999-12-31 00:00:00+00'";
    const snapshot = (sql, end) => adapter.createSnapshot({ relation, config: { ...config, dbt_valid_to_current: end }, sql, nullSafeKeyEquality: true });
    const original = "select 1 as id, null::int as tenant, 'open' as status";
    const changed = "select 1 as id, null::int as tenant, 'paid' as status, 7 as quantity";
    const rows = async () => (await adapter.execute("select * from customer_history order by starts_at", { fetch: true })).rows;
    await snapshot(original, marker);
    const before = await rows();
    for (const sql of [original, changed, `${changed} where false`]) {
      await assert.rejects(snapshot(sql), { code: "INVALID_SNAPSHOT_TARGET", message: /dbt_valid_to_current/ });
      assert.deepEqual(await rows(), before);
    }
    await assert.rejects(snapshot(original, "NULL"), { code: "INVALID_SNAPSHOT_TARGET" });
    await snapshot(original, marker);
    assert.deepEqual(await rows(), before);
    await adapter.execute(`update customer_history set ends_at = null where ends_at = ${marker}`);
    await snapshot(original);
    await snapshot(changed);
    await snapshot(changed);
    const history = await adapter.execute("select status, quantity, ends_at is null from customer_history order by starts_at", { fetch: true });
    assert.deepEqual(history.rows, [
      ["open", null, false],
      ["paid", 7, true],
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
    for (const [name, marker] of [
      ["scheduled", explicit],
      ["scheduled_null", undefined],
    ]) {
      for (const day of ["2090-01-01", "2090-01-02", "2090-01-02", null, null, "2090-01-03", "2090-01-03"]) {
        await history(name, "invalidate", marker, day);
      }
      assert.equal(await count(name), 3);
    }
    const past = "timestamptz '2001-01-01 00:00:00+00'";
    await history("exhausted", "new_record", past, "2000-01-01");
    await assert.rejects(history("exhausted", "new_record", past, null), invalid);
    assert.equal(await count("exhausted"), 1);
  });
}
