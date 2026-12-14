import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { PostgresAdapter } from "../dist/adapter/postgres/postgres-adapter.js";

test("returns PostgreSQL values with column names and stable type metadata", async (context) => {
  context.mock.method(Pool.prototype, "query", async (query) => {
    if (query === "SELECT 1") return { rows: [{ "?column?": 1 }], fields: [], rowCount: 1 };
    if (query === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }], fields: [], rowCount: 1 };
    return {
      fields: [
        { name: "id", dataTypeID: 20 },
        { name: "label", dataTypeID: 1043 },
        { name: "ratio", dataTypeID: 1700 },
      ],
      rows: [{ id: 3, label: "3", ratio: "9.25" }],
      rowCount: 1,
    };
  });

  const adapter = new PostgresAdapter();
  try {
    await adapter.connect({
      profileName: "test",
      targetName: "dev",
      adapterType: "postgres",
      schema: "public",
      threads: 1,
      credentials: {},
      target: { type: "postgres", sslmode: "disable", host: "localhost", user: "dbt", password: "secret", dbname: "analytics" },
    });

    const result = await adapter.execute("select id, label, ratio from values", { fetch: true });
    assert.deepEqual(result, {
      columns: ["id", "label", "ratio"],
      columnTypes: ["BIGINT", "VARCHAR", "NUMERIC"],
      rows: [[3, "3", "9.25"]],
      rowCount: 1,
    });
    assert.equal(adapter.quote('Odd"Name'), '"Odd""Name"');
    assert.equal(adapter.renderRelation({ schema: "warehouse", identifier: "daily sales" }), '"warehouse"."daily sales"');
  } finally {
    await adapter.close();
  }
});
