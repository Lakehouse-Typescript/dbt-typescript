import assert from "node:assert/strict";
import test from "node:test";

const driverPath = process.env.DBT_TEST_ADBC_DRIVER;

test("executes SQL through the ADBC driver manager and SQLite driver", {
  skip: driverPath ? false : "Set DBT_TEST_ADBC_DRIVER to the SQLite ADBC shared library",
}, async () => {
  const { AdbcAdapter } = await import("../dist/adapter/adbc/adbc-adapter.js");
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

    const result = await adapter.execute("SELECT id, label FROM orders", { fetch: true });
    assert.deepEqual(result.columns, ["id", "label"]);
    assert.deepEqual(result.columnTypes, ["BIGINT", "VARCHAR"]);
    assert.deepEqual(result.rows, [[1n, "ready"]]);
    assert.equal(result.rowCount, 1);
  } finally {
    await adapter.close();
  }
});
