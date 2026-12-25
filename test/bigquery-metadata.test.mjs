import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { tableFromArrays } from "arrow-typescript";

test("closes temporary BigQuery metadata connections in a different region", async (t) => {
  const calls = [];
  let failure;
  const database = class {
    constructor(options) {
      calls.push(options);
    }
    async connect() {
      calls.push("connect");
      if (failure === "connect") throw new Error("connect failed");
      return {
        async query(sql) {
          calls.push(sql);
          if (failure === "query") throw new Error("query failed");
          return tableFromArrays({ modified: ["2025-01-01"] });
        },
        async execute() {
          return 0;
        },
        async close() {
          calls.push("connection closed");
          if (failure === "close") throw new Error("close failed");
        },
      };
    }
    async close() {
      calls.push("database closed");
    }
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "__testMetadataDatabase");
  globalThis.__testMetadataDatabase = database;
  const mockModule = "export const AdbcDatabase = globalThis.__testMetadataDatabase;";
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@apache-arrow/adbc-driver-manager" && context.parentURL?.includes("/adapter/adbc/adbc-adapter.js")) {
        return { url: `data:text/javascript,${encodeURIComponent(mockModule)}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { AdbcAdapter } = await import("../dist/adapter/adbc/adbc-adapter.js");
    const adapter = new AdbcAdapter("bigquery");
    adapter.profile = {
      database: "project",
      schema: "sales",
      threads: 1,
      target: { access_token: "token", location: "US", adbc_driver: "mock", adbc_uri: ":memory:" },
    };
    adapter.setQueryCommentRuntime({ decorate: (sql) => "/* metadata */ " + sql });
    t.mock.method(globalThis, "fetch", async () => Response.json({ location: "EU" }));
    const relation = { database: "project", schema: "sales", identifier: "orders" };
    assert.equal(await adapter.getRelationLastModifiedAt(relation), "2025-01-01");
    assert.equal(calls[0].databaseOptions["adbc.bigquery.sql.location"], "EU");
    assert.match(calls[2], /^\/\* metadata \*\/ SELECT .*region-eu/);
    assert.deepEqual(calls.slice(-2), ["connection closed", "database closed"]);
    for (const stage of ["connect", "query", "close"]) {
      failure = stage;
      calls.length = 0;
      await assert.rejects(adapter.getRelationLastModifiedAt(relation), new RegExp(`${stage} failed`));
      assert.equal(calls.at(-1), "database closed");
      assert.equal(calls.includes("connection closed"), stage !== "connect");
    }
  } finally {
    hooks.deregister();
    if (previous) Object.defineProperty(globalThis, "__testMetadataDatabase", previous);
    else delete globalThis.__testMetadataDatabase;
  }
});
