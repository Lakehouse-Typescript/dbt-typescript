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
}
