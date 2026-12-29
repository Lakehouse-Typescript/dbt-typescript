import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionContext } from "datafusion-typescript";
import { DataFusionAdapter, withDataFusion } from "dbt-typescript/adapter/datafusion";
import { DbtRunner } from "dbt-typescript";
import { createAdapterForProfile } from "../dist/adapter/registry.js";

const profile = { adapterType: "datafusion", database: "datafusion", schema: "public", target: { type: "datafusion" }, threads: 4 };
const relation = (identifier) => ({ identifier });
const model = (identifier, sql, materialized = "table", config = {}) => ({ relation: relation(identifier), materialized, sql, ...config });
const rows = async (adapter, sql) => (await adapter.execute(sql, { fetch: true })).rows;
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "dbt-datafusion-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function open(t, path) {
  const adapter = await createAdapterForProfile(profile);
  t.after(() => adapter.close());
  await adapter.connect({ ...profile, path });
  return adapter;
}

for (const durable of [false, true]) {
  test(`refreshes view chains and preserves the last good publication (${durable ? "catalog" : "memory"})`, async (t) => {
    const dir = await temp(t);
    const path = durable ? join(dir, "shop.db") : ":memory:";
    let db = await open(t, path);
    await db.createModel(model("sales", "select 1 as amount"));
    await db.createModel(model("tax", "select amount * 2 as value from sales", "view"));
    await db.createModel(model("detail", "select value * 3 as total from tax", "view"));
    await db.createModel(model("also", "select (select max(amount) from sales) as amount", "view"));
    await db.createModel(model("sales", "select 2 as amount"));
    assert.deepEqual(await rows(db, "select * from detail cross join also"), [[12n, 2n]]);
    await assert.rejects(db.createModel(model("sales", "select 4 as gone")), /amount/);
    await assert.rejects(db.createModel(model("sales", "select cast('bad' as bigint) as amount")), /bad|cast/i);
    await assert.rejects(db.createModel(model("sales", "select total as amount from detail", "view")), /Circular/);
    await assert.rejects(db.dropRelation(relation("sales")), /dependent/);
    await assert.rejects(db.dropRelation(relation("tax")), /dependent/);
    await assert.rejects(db.renameRelation(relation("tax"), relation("levy")), /dependent/);
    await assert.rejects(db.createModel(model("tax", "select total as value from detail", "view")), /Circular/);
    await db.createModel(model("tax", "select amount * 4 as value from sales", "view"));
    if (durable) {
      await db.close();
      db = await open(t, path);
      await assert.rejects(db.execute("delete from sales"), /materializations/);
    }
    assert.deepEqual(await rows(db, "select * from detail cross join also"), [[24n, 2n]]);
    assert.deepEqual(await db.getRelationMetadata(relation("sales")), { type: "table" });
    assert.deepEqual(await db.getRelationMetadata(relation("detail")), { type: "view" });
  });

  test(`applies append and composite-key replacements with schema changes (${durable ? "catalog" : "memory"})`, async (t) => {
    const path = durable ? join(await temp(t), "shop.db") : ":memory:";
    let db = await open(t, path);
    const apply = (sql, config) => db.createModel(model("sales", sql, "incremental", config));
    await apply("select 1 as id, 'a' as shop, 15 as price");
    await apply("select 'b' as shop, 1 as id, 2 as price");
    const config = { incrementalStrategy: "delete+insert", uniqueKey: ["shop", "id"], onSchemaChange: "append_new_columns" };
    await apply("select 1 as id, 'a' as shop, 16 as price, 'paid' as note", config);
    await apply("select 1 as id, 'a' as shop, 18 as price, 'paid' as note", { ...config, incrementalStrategy: "merge" });
    await assert.rejects(apply("select 1 as id", { onSchemaChange: "fail" }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    if (durable) {
      await db.close();
      db = await open(t, path);
    }
    assert.deepEqual(await rows(db, "select * from sales order by shop"), [
      [1n, "a", 18n, "paid"],
      [1n, "b", 2n, null],
    ]);
    await apply("select id, price::double as price from sales where id=0", { onSchemaChange: "sync_all_columns" });
    assert.deepEqual(await rows(db, "select * from sales order by price"), [
      [1n, 2],
      [1n, 18],
    ]);
    await apply("select 3 as id", { fullRefresh: true });
    assert.deepEqual(await rows(db, "select * from sales"), [[3n]]);
  });
}

test("supports quoted names, seed types, empty tables and exact values after reopening", async (t) => {
  const dir = await temp(t);
  const path = join(dir, "nested", "shop.db");
  const csv = join(dir, "seed.csv");
  await writeFile(csv, 'code|name|amount\n00001|"a\nb"|9223372036854775807\n00999|x|\n');
  const db = await open(t, path);
  const from = { schema: "order.data", identifier: 'sales "1"' };
  const options = { relation: from, filePath: csv, config: { column_types: { code: "varchar" }, delimiter: "|" } };
  await db.loadSeed(options);
  const to = { ...from, identifier: "sales.v1" };
  await db.renameRelation(from, to);
  await db.loadSeed({ ...options, empty: true });
  await db.createModel(model("dates", "select cast('1234567890.1234' as decimal(18,4)) as price, timestamp '2026-01-01 12:34:56.123456' as placed"));
  await db.close();
  const reopened = await open(t, path);
  assert.deepEqual(await rows(reopened, `select * from ${reopened.renderRelation(to)} order by code`), [
    ["00001", "a\nb", 9223372036854775807n],
    ["00999", "x", null],
  ]);
  assert.deepEqual(await rows(reopened, `select * from ${reopened.renderRelation(from)}`), []);
  assert.equal((await reopened.getColumnsInRelation(from)).length, 3);
  const [[price, placed]] = await rows(reopened, "select * from dates");
  assert.equal(price, "1234567890.1234");
  assert.match(placed, /12:34:56\.123456/);
  await reopened.dropSchema(from.schema);
  assert.deepEqual(await reopened.listRelationsInSchema(from), []);
  await reopened.close();
  assert.equal(await (await open(t, path)).relationExists(to), false);
});

test("isolates concurrent caller sessions and keeps shared tables usable after close", async (t) => {
  await Promise.all(
    [11, 42].map(async (id) => {
      const session = new SessionContext();
      t.after(() => session.close());
      await withDataFusion(session, async () => {
        session.register("source_data", session.fromRows([{ id }]));
        const db = await open(t, ":memory:");
        await db.createModel(model("result", "select * from source_data"));
        await db.createModel(model("report", "select id from result", "view"));
        await db.close();
        const next = await open(t, ":memory:");
        await next.createModel(model("result", "select id+1 as id from result"));
        await next.close();
        assert.deepEqual(await session.table("report").toRows(), [{ id: id + 1 }]);
      });
    }),
  );
});

test("rejects unsupported writes and invalid models explicitly", async (t) => {
  const db = await open(t, ":memory:");
  await assert.rejects(db.createModel(model("x", "select 1 as a, 2 as a")), /unique|duplicate/i);
  await assert.rejects(db.createModel(model("x", "create table y as select 1 as id")), /SELECT/);
  await assert.rejects(db.createModel(model("x", "select 1", "incremental", { incrementalStrategy: "microbatch" })), {
    code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
  });
  await assert.rejects(db.createModel(model("x", "select 1", "incremental", { incrementalStrategy: "merge" })), { code: "INVALID_INCREMENTAL_CONFIG" });
  await assert.rejects(db.createSnapshot({}), { code: "UNSUPPORTED_MATERIALIZATION" });
  await assert.rejects(db.createModel(model("x", "select 1 as id into y")), /SELECT/);
  assert.equal(await db.relationExists(relation("y")), false);
  assert.equal(await db.relationExists(relation("x")), false);
  const session = new SessionContext();
  t.after(() => session.close());
  await assert.rejects(new DataFusionAdapter(session).connect({ ...profile, path: "store.sqlite" }), { code: "INVALID_PROFILE" });
});

test("builds a seed, source, ephemeral ref, table, view and test in the caller's session", async (t) => {
  const dir = await temp(t);
  for (const path of ["models", "seeds", "tests"]) await mkdir(join(dir, path));
  const files = {
    "dbt_project.yml": "name: shop\nversion: '1.0'\nconfig-version: 2\nprofile: shop\n",
    "profiles.yml": "shop:\n  target: dev\n  outputs:\n    dev:\n      type: datafusion\n      threads: 4\n",
    "models/sources.yml": "version: 2\nsources:\n  - name: raw\n    schema: public\n    tables:\n      - name: orders\n",
    "seeds/prices.csv": "id,amount\n1,10\n2,20\n",
    "models/positive.sql": "{{ config(materialized='ephemeral') }} select * from {{ ref('prices') }} where amount>0",
    "models/total.sql":
      "{{ config(alias='order_totals',materialized='table') }} select sum(amount) as gross from {{ ref('positive') }} join {{ source('raw','orders') }} using(id)",
    "models/summary.sql": "select gross from {{ ref('total') }}",
    "tests/positive_total.sql": "select * from {{ ref('total') }} where gross <= 0",
  };
  for (const [path, data] of Object.entries(files)) await writeFile(join(dir, path), data);
  const session = new SessionContext();
  t.after(() => session.close());
  session.register("orders", session.fromRows([{ id: 2n }]));
  const result = await withDataFusion(session, () => new DbtRunner().invoke(["build", "--quiet"], { projectDirectory: dir, profilesDirectory: dir }));
  assert.equal(result.success, true, result.exception?.message);
  assert.deepEqual(await session.table("summary").toRows(), [{ gross: 20 }]);
  const artifact = JSON.parse(await readFile(join(dir, "target/run_results.json"), "utf8"));
  assert.equal(artifact.results.find((r) => r.unique_id.startsWith("test.")).status, "pass");
});

test("retains historical columns, rejects lossy keys and keeps a failed merge atomic", async (t) => {
  const path = join(await temp(t), "catalog.db");
  const db = await open(t, path);
  const apply = (sql, options = {}) =>
    db.createModel(model("sales", sql, "incremental", { incrementalStrategy: "merge", uniqueKey: "id", onSchemaChange: "append_new_columns", ...options }));
  await assert.rejects(apply("select 1 as id union all select 1 as id"), { code: "INVALID_INCREMENTAL_CONFIG" });
  await apply("select 1 as id, 'first' as note");
  await apply("select 2 as id, 42 as qty");
  await apply("select 1 as id, 7 as qty");
  await assert.rejects(apply("select 1.2 as id, 99 as qty"), { code: "INCREMENTAL_SCHEMA_CHANGED" });
  await assert.rejects(apply("select 1 as id, 99 as qty union all select 1 as id, 98 as qty"), { code: "INVALID_INCREMENTAL_CONFIG" });
  await db.close();
  const reopened = await open(t, path);
  assert.deepEqual(await rows(reopened, "select * from sales order by id"), [
    [1n, "first", 7n],
    [2n, null, 42n],
  ]);
});

test("distinguishes SQL aliases from managed views and supports null-safe keys", async (t) => {
  const db = await open(t, ":memory:");
  const apply = (value, nullSafeKeyEquality) =>
    db.createModel(
      model("sales", `select cast(null as int) as id, ${value} as value`, "incremental", {
        incrementalStrategy: "merge",
        uniqueKey: "id",
        nullSafeKeyEquality,
      }),
    );
  await apply(1, false);
  await apply(2, false);
  assert.deepEqual(await rows(db, "select value from sales order by value"), [[1n], [2n]]);
  await apply(3, true);
  assert.deepEqual(await rows(db, "select value from sales"), [[3n]]);
  await db.createModel(model("v", "select * from sales", "view"));
  await db.createModel(model("independent", "with v as (select 42 as n) select * from v", "view"));
  await db.dropRelation(relation("v"));
  assert.deepEqual(await rows(db, "select * from independent"), [[42n]]);
});

test("a stale publisher keeps its starting snapshot and restores every dependent view", async (t) => {
  const path = join(await temp(t), "shop.db");
  const original = await open(t, path);
  await original.createModel(model("sales", "select 1 as id"));
  await original.createModel(model("current_sales", "select * from sales", "view"));
  const stale = await open(t, path);
  await original.createModel(model("sales", "select 2 as id"));
  await assert.rejects(stale.createModel(model("sales", "select 3 as id")), { code: "DATAFUSION_WRITE_CONFLICT" });
  assert.deepEqual(await rows(stale, "select * from current_sales"), [[1n]]);
  assert.deepEqual(await rows(stale, "select * from sales"), [[1n]]);
  assert.deepEqual(await rows(await open(t, path), "select * from current_sales"), [[2n]]);
});
