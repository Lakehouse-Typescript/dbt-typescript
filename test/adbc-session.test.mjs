import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { tableFromArrays } from "arrow-typescript";

test("initializes warehouse sessions and closes the database when initialization fails", async () => {
  let calls = [];
  let fail = "";
  let setting = "1";
  let connectionAttempts = 0;
  const database = class {
    constructor(options) {
      assert.equal(options.driver, "mock");
    }
    async connect() {
      if (fail === "connect") throw new Error("connect failed");
      if (fail === "retry" && ++connectionAttempts === 1) throw new Error("service unavailable 503");
      return {
        async query(sql) {
          calls.push(sql);
          if (fail && sql.includes(fail)) throw new Error("query failed");
          if (sql.includes("keywords")) return tableFromArrays({ keyword: ["SELECT", "FROM"] });
          if (sql.includes("system.settings")) return tableFromArrays({ value: setting === undefined ? [] : [setting] });
          return tableFromArrays({ value: [1] });
        },
        async execute(sql) {
          calls.push(sql);
          return 0;
        },
        async close() {
          calls.push("connection closed");
          if (fail === "connection close") throw new Error("connection close failed");
        },
      };
    }
    async close() {
      calls.push("database closed");
      if (fail === "close" || fail === "SELECT 1") throw new Error("database close failed");
    }
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "__testSessionDatabase");
  globalThis.__testSessionDatabase = database;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@apache-arrow/adbc-driver-manager" && context.parentURL?.includes("/adapter/adbc/adbc-adapter.js")) {
        return { url: `data:text/javascript,${encodeURIComponent("export const AdbcDatabase = globalThis.__testSessionDatabase;")}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { AdbcAdapter } = await import("../dist/adapter/adbc/adbc-adapter.js");
    const profileFor = (type, target = {}) => ({
      profileName: "test",
      targetName: "dev",
      adapterType: type,
      schema: "main",
      threads: 1,
      credentials: {},
      target: { ...target, adbc_driver: "mock", adbc_uri: ":memory:" },
    });
    for (const [type, target, expected] of [
      ["exasol", { dsn: "exasol://localhost" }, ["SELECT 1", "ALTER SESSION SET NLS_DATE_FORMAT", "ALTER SESSION SET NLS_TIMESTAMP_FORMAT", "SELECT keyword"]],
      ["clickhouse", { use_lw_deletes: true }, ["SELECT 1", "SET allow_experimental_lightweight_delete"]],
      ["clickhouse", {}, ["SELECT 1", "SELECT value FROM system.settings"]],
    ]) {
      calls = [];
      const adapter = new AdbcAdapter(type);
      const profile = profileFor(type, target);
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
      assert.deepEqual(calls.slice(-2), ["connection closed", "database closed"]);
    }
    fail = "keywords";
    const exasol = new AdbcAdapter("exasol");
    await exasol.connect(profileFor("exasol"));
    assert.equal(exasol.renderRelation({ identifier: "select" }), "main.select");
    await exasol.close();

    calls = [];
    fail = "";
    const tracked = [];
    const snowflake = new AdbcAdapter("snowflake");
    snowflake.setQueryCommentRuntime({
      decorate: (sql) => `/* session */ ${sql}`,
      trackAdapterQuery: async (sql, execute) => {
        tracked.push(sql);
        return execute();
      },
    });
    await snowflake.connect(profileFor("snowflake"));
    try {
      const results = await Promise.allSettled([
        snowflake.withExecutionContext(() => snowflake.execute("SELECT 2", { fetch: true })),
        snowflake.withExecutionContext(async () => {
          await snowflake.execute("SELECT 3");
          throw new Error("model failed");
        }),
      ]);
      assert.equal(results[0].status, "fulfilled");
      assert.deepEqual(results[0].value.rows, [[1]]);
      assert.equal(results[1].reason.message, "model failed");
      assert.deepEqual(tracked, ["SELECT 1", "SELECT 2", "SELECT 3"]);
      assert.ok(tracked.every((sql) => calls.includes(`/* session */ ${sql}`)));
      assert.equal(calls.filter((call) => call === "connection closed").length, 2);
    } finally {
      await snowflake.close();
    }
    assert.deepEqual(calls.slice(-2), ["connection closed", "database closed"]);

    fail = "retry";
    const retrying = new AdbcAdapter("snowflake");
    await retrying.connect(profileFor("snowflake", { connect_retries: 1, connect_timeout: "0ms" }));
    assert.equal(connectionAttempts, 2);
    assert.equal(retrying.maxConcurrentNodes, 1);
    await retrying.close();

    const adapter = new AdbcAdapter("clickhouse");
    const profile = profileFor("clickhouse");
    for (const value of ["1", "0", undefined]) {
      setting = value;
      await adapter.connect(profile);
      assert.equal(adapter.clickhouseHasLightweightDeletes, value === "1");
      await adapter.close();
    }
    fail = "system.settings";
    await adapter.connect(profile);
    assert.equal(adapter.clickhouseHasLightweightDeletes, false);
    await adapter.close();
    fail = "SELECT 1";
    await assert.rejects(adapter.connect(profile), (error) => error.code === "ADBC_CONNECTION_FAILED" && error.cause?.message === "query failed");
    assert.equal(calls.at(-1), "database closed");
    fail = "connect";
    await assert.rejects(adapter.connect(profile), (error) => error.code === "ADBC_CONNECTION_FAILED" && error.cause?.message === "connect failed");
    assert.equal(calls.at(-1), "database closed");
    fail = "";
    await adapter.connect(profile);
    fail = "connection close";
    await assert.rejects(adapter.close(), /connection close failed/);
    assert.deepEqual(calls.slice(-2), ["connection closed", "database closed"]);
    await assert.rejects(adapter.execute("SELECT 1"), { code: "ADAPTER_NOT_CONNECTED" });
    fail = "";
    await adapter.connect(profile);
    fail = "close";
    await assert.rejects(adapter.close(), /database close failed/);
    await adapter.close();
  } finally {
    hooks.deregister();
    if (previous) Object.defineProperty(globalThis, "__testSessionDatabase", previous);
    else delete globalThis.__testSessionDatabase;
  }
});
