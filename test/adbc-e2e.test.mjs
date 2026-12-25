import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";

const driverPath = process.env.DBT_TEST_ADBC_DRIVER;

test("initializes warehouse sessions and closes the database when initialization fails", {
  skip: driverPath ? false : "Set DBT_TEST_ADBC_DRIVER to the SQLite ADBC shared library",
}, async (t) => {
  const { AdbcDatabase } = await import("@apache-arrow/adbc-driver-manager");
  const { tableFromArrays } = await import("arrow-typescript");
  const { AdbcAdapter } = await import("../dist/adapter/adbc/adbc-adapter.js");
  let calls = [];
  let fail = "";
  t.mock.method(AdbcDatabase.prototype, "connect", async () => ({
    async query(sql) {
      calls.push(sql);
      if (fail && sql.includes(fail)) throw new Error("query failed");
      return tableFromArrays({ value: sql.includes("keywords") ? ["SELECT"] : ["1"] });
    },
    async execute(sql) {
      calls.push(sql);
      return 0;
    },
    async close() {
      calls.push("closed");
    },
  }));
  for (const [type, target, expected] of [
    ["exasol", { dsn: "exasol://localhost" }, ["SELECT 1", "ALTER SESSION SET NLS_DATE_FORMAT", "ALTER SESSION SET NLS_TIMESTAMP_FORMAT", "SELECT keyword"]],
    ["clickhouse", { use_lw_deletes: true }, ["SELECT 1", "SET allow_experimental_lightweight_delete"]],
    ["clickhouse", {}, ["SELECT 1", "SELECT value FROM system.settings"]],
  ]) {
    calls = [];
    const adapter = new AdbcAdapter(type);
    const profile = {
      profileName: "test",
      targetName: "dev",
      adapterType: type,
      schema: "main",
      threads: 1,
      credentials: {},
      target: { ...target, adbc_driver: driverPath, adbc_uri: ":memory:" },
    };
    try {
      await adapter.connect(profile);
      await adapter.connect(profile);
      assert.equal(calls.length, expected.length);
      for (const [index, sql] of expected.entries()) assert.ok(calls[index].startsWith(sql), calls[index]);
      if (type === "clickhouse") assert.equal(adapter.clickhouseHasLightweightDeletes, true);
      if (type === "exasol") assert.equal(adapter.quoteRelationPart("select", "identifier"), '"select"');
    } finally {
      await adapter.close();
    }
    assert.equal(calls.at(-1), "closed");
  }
  const adapter = new AdbcAdapter("clickhouse");
  const profile = {
    profileName: "test",
    targetName: "dev",
    adapterType: "clickhouse",
    schema: "main",
    threads: 1,
    credentials: {},
    target: { adbc_driver: driverPath, adbc_uri: ":memory:" },
  };
  fail = "system.settings";
  await adapter.connect(profile);
  assert.equal(adapter.clickhouseHasLightweightDeletes, false);
  await adapter.close();
  fail = "SELECT 1";
  await assert.rejects(adapter.connect(profile), { code: "ADBC_CONNECTION_FAILED" });
  const close = AdbcDatabase.prototype.close;
  const closeMock = t.mock.method(AdbcDatabase.prototype, "close", async function () {
    await close.call(this);
    throw new Error("database cleanup failed");
  });
  await assert.rejects(adapter.connect(profile), (error) => error.code === "ADBC_CONNECTION_FAILED" && error.cause?.message === "query failed");
  assert.equal(closeMock.mock.callCount(), 1);
});

test("runs metadata, seeds, and SQL errors through the ADBC driver manager", {
  skip: driverPath ? false : "Set DBT_TEST_ADBC_DRIVER to the SQLite ADBC shared library",
}, async () => {
  const { AdbcAdapter } = await import("../dist/adapter/adbc/adbc-adapter.js");
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-adbc-e2e-"));
  const seedPath = path.join(root, "people.csv");
  await writeFile(seedPath, "id,name\n1,User01\n2,User14\n");
  const adapter = new AdbcAdapter("trino");
  const tracked = [];
  adapter.setQueryCommentRuntime({
    decorate: (sql) => sql + " /* trace */",
    trackAdapterQuery: async (sql, execute) => {
      tracked.push(sql);
      return execute();
    },
  });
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
      [1n, "User01"],
      [2n, "User14"],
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
    assert.ok(tracked.includes("CREATE TABLE orders (id BIGINT, label VARCHAR)"));
    assert.ok(tracked.includes("BEGIN TRANSACTION"));
    assert.equal(await adapter.cancelActiveQuery(), false);
    await assert.rejects(adapter.execute("SELECT 1", { fetch: true }), { code: "COMMAND_INTERRUPTED" });
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});
