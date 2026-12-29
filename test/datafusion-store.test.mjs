import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SessionContext } from "datafusion-typescript";
import { DataFusionStore } from "../dist/adapter/datafusion/store.js";

const base = '"warehouse"."main"."a.b"';
const view = '"warehouse"."main"."consumer"';
const other = '"warehouse"."main"."a""b"';

async function catalog(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-datafusion-"));
  const file = path.join(root, "state", "models.sqlite");
  const connections = [];
  t.after(async () => {
    for (const { store, session } of connections) {
      store.close();
      await session.close();
    }
    await rm(root, { recursive: true, force: true });
  });
  return {
    file,
    async open(database = "warehouse", schema = "main") {
      const session = new SessionContext({ settings: { "execution.batch_size": 2, "catalog.default_catalog": database, "catalog.default_schema": schema } });
      try {
        const store = await DataFusionStore.open(file, session);
        connections.push({ store, session });
        return { store, session };
      } catch (error) {
        await session.close();
        throw error;
      }
    },
  };
}

test("DataFusion keeps unqualified view references bound to the original database and schema", async (t) => {
  const db = await catalog(t);
  const { store } = await db.open();
  await store.save(view, 'SELECT * FROM "a.b"');
  store.close();
  for (const [database, schema] of [
    ["elsewhere", "main"],
    ["warehouse", "other"],
  ]) {
    await assert.rejects(db.open(database, schema), { code: "INVALID_PROFILE", message: /original database "warehouse" and schema "main"/ });
  }
  const reopened = await db.open();
  assert.deepEqual(await reopened.store.load(), [{ name: view, sql: 'SELECT * FROM "a.b"' }]);
});

test("DataFusion stores typed Arrow batches, empty tables and view SQL together in creation order", async (t) => {
  const db = await catalog(t);
  const { store, session } = await db.open();
  const sql = `SELECT * FROM ${base}`;
  const query = await session.sql(`SELECT value + 9007199254740993 AS id, cast(value AS decimal(20, 4)) AS amount,
    timestamp '2026-01-01 00:00:00.123456789' AS observed, [value, null] AS items FROM range(5)`);
  const options = { integers: "bigint", dates: "string" };
  const rows = await query.toRows(options);
  assert.equal(rows[0].id, 9007199254740993n);
  await store.save(base, query);
  assert.equal(await store.save(view, sql), undefined);
  await store.save(other, query.limit(0));
  await store.rename(other, '"warehouse"."main"."empty"');
  store.close();
  assert.deepEqual(await readdir(path.dirname(db.file)), ["models.sqlite"]);
  const reopened = (await db.open()).store;
  const entries = await reopened.load();
  assert.deepEqual(
    entries.map((entry) => entry.name),
    [base, view, '"warehouse"."main"."empty"'],
  );
  assert.deepEqual(entries[1], { name: view, sql });
  assert.deepEqual(await entries[0].frame.toRows(options), rows);
  assert.deepEqual(entries[2].frame.schema.fields, query.schema.fields);
  assert.deepEqual(await entries[2].frame.toRows(), []);
});

test("DataFusion preserves earlier reads across replacement, drop and another writer's commit", async (t) => {
  const db = await catalog(t);
  const { store, session } = await db.open();
  const note = Array.from({ length: 60000 }, (_, i) => Math.imul(i, 2654435761).toString(36)).join(",");
  const first = await store.save(base, session.fromRows([{ note }]));
  session.register("original", first);
  const captured = await session.sql("SELECT * FROM original");
  const concurrent = (await db.open()).store;
  const [{ frame: previous }] = await concurrent.load();
  const replacement = await store.save(base, await session.sql("SELECT 2 AS id"));
  await store.rename(base, other);
  await store.save(view, `SELECT * FROM ${other}`);
  await store.drop([view, other]);
  assert.ok((await captured.first()).note === note);
  assert.ok((await previous.first()).note === note);
  assert.deepEqual(await replacement.toRows(), [{ id: 2 }]);
  for (const change of [() => concurrent.save(base, "SELECT 0 AS id"), () => concurrent.rename(base, other), () => concurrent.drop([base])]) {
    await assert.rejects(change, { code: "DATAFUSION_WRITE_CONFLICT" });
  }
  assert.deepEqual(await (await db.open()).store.load(), []);
  const inspector = new DatabaseSync(db.file, { readOnly: true });
  try {
    assert.equal(inspector.prepare("SELECT count(*) AS n FROM dbt_chunks").get().n, 0);
  } finally {
    inspector.close();
  }
});

test("DataFusion keeps the last complete model after evaluation or publication fails", async (t) => {
  const db = await catalog(t);
  const { store, session } = await db.open();
  const original = await session.sql("SELECT 1 AS id");
  await store.save(base, original);
  const invalid = await session.sql("SELECT CAST(CASE WHEN value=4 THEN 'bad' ELSE '1' END AS INTEGER) AS id FROM range(5)");
  const failed = store.save(base, invalid);
  await assert.rejects(store.drop([base]), { code: "DATAFUSION_WRITE_CONFLICT" });
  await assert.rejects(failed, /cast/i);
  const writer = new DatabaseSync(db.file);
  try {
    writer.exec("CREATE TRIGGER stop_publish BEFORE INSERT ON dbt_chunks BEGIN SELECT RAISE(ABORT, 'publish failed'); END");
    await assert.rejects(store.save(base, await session.sql("SELECT 2 AS id")), /publish failed/);
    writer.exec("DROP TRIGGER stop_publish");
  } finally {
    writer.close();
  }
  assert.deepEqual(await (await store.load())[0].frame.toRows(), [{ id: 1 }]);
  const { store: reader } = await db.open();
  assert.deepEqual(await (await reader.load())[0].frame.toRows(), [{ id: 1 }]);
  await store.save(base, await session.sql("SELECT 3 AS id"));
  const { store: reopened } = await db.open();
  const [updated] = await reopened.load();
  assert.deepEqual(await updated.frame.toRows(), [{ id: 3 }]);
});
