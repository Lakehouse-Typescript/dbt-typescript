import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";

const driverPath = process.env.DBT_TEST_ADBC_DRIVER;

test("runs metadata, seeds, and SQL errors through the ADBC driver manager", {
  skip: driverPath ? false : "Set DBT_TEST_ADBC_DRIVER to the SQLite ADBC shared library",
}, async () => {
  const { AdbcAdapter } = await import("../dist/adapter/adbc/adbc-adapter.js");
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-adbc-e2e-"));
  const seedPath = path.join(root, "people.csv");
  await writeFile(seedPath, "id,name\n1,Ada\n2,Grace\n");
  const adapter = new AdbcAdapter("trino");
  try {
    await adapter.connect({
      profileName: "adbc_sqlite_e2e",
      targetName: "dev",
      adapterType: "trino",
      schema: "main",
      threads: 1,
      credentials: {},
      target: {
        type: "trino",
        adbc_driver: driverPath,
        adbc_uri: ":memory:",
      },
    });
    await adapter.execute("CREATE TABLE orders (id BIGINT, label VARCHAR)");
    await adapter.execute("INSERT INTO orders VALUES (1, 'ready')");
    const orders = { schema: "main", identifier: "orders" };
    assert.deepEqual(await adapter.getRelationMetadata(orders), { type: "table" });
    assert.equal(await adapter.relationExists(orders), true);
    assert.deepEqual(
      (await adapter.getColumnsInRelation(orders)).map((column) => column.name),
      ["id", "label"],
    );
    assert.deepEqual(
      (await adapter.getColumnsInQuery("SELECT 1 AS id, 'ready' AS label")).map((column) => column.name),
      ["id", "label"],
    );

    // SQLite's main schema already exists when the connection opens.
    adapter.createSchema = async () => {};
    await adapter.loadSeed({ relation: { schema: "main", identifier: "people" }, filePath: seedPath });

    const result = await adapter.execute("SELECT id, name FROM main.people ORDER BY id", { fetch: true });
    assert.deepEqual(result.columns, ["id", "name"]);
    assert.deepEqual(result.columnTypes, ["BIGINT", "VARCHAR"]);
    assert.deepEqual(result.rows, [
      [1n, "Ada"],
      [2n, "Grace"],
    ]);
    assert.equal(result.rowCount, 2);
    await assert.rejects(adapter.execute("SELECT missing FROM absent_table", { fetch: true }), /no such table: absent_table/);

    const renamedOrders = { schema: "main", identifier: "renamed_orders" };
    await adapter.renameRelation(orders, renamedOrders);
    assert.equal(await adapter.relationExists(renamedOrders), true);
    await adapter.beginTransaction();
    await adapter.execute("INSERT INTO renamed_orders VALUES (3, 'rolled back')");
    await adapter.rollbackTransaction();
    assert.equal((await adapter.execute("SELECT * FROM renamed_orders", { fetch: true })).rowCount, 1);
    await adapter.dropRelation(renamedOrders);
    assert.equal(await adapter.relationExists(renamedOrders), false);
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});
