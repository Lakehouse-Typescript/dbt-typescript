import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";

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
