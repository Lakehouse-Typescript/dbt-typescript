import assert from "node:assert/strict";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

class RecordingAdapter extends AdbcAdapter {
  calls = [];

  async createSchema(schema) {
    this.calls.push(["schema", schema]);
  }

  async dropRelation(relation, config) {
    this.calls.push(["drop", relation, config]);
  }

  async execute(sql) {
    this.calls.push(["execute", sql]);
    return { columns: [], columnTypes: [], rows: [], rowCount: 0 };
  }
}

test("view materialization forwards the model config to relation cleanup", async () => {
  const adapter = new RecordingAdapter("trino");
  const relation = { schema: "sales", identifier: "orders" };
  const modelConfig = { example: "value" };

  await adapter.createModel({ relation, sql: "SELECT 1 AS id", materialized: "view", modelConfig });

  assert.deepEqual(adapter.calls[0], ["schema", "sales"]);
  assert.deepEqual(adapter.calls[1], ["drop", relation, modelConfig]);
  assert.match(adapter.calls[2][1], /^CREATE VIEW .* AS\nSELECT 1 AS id$/);
});

test("materialization validates requests before using the adapter", async () => {
  const adapter = new RecordingAdapter("trino");
  const relation = { schema: "sales", identifier: "orders" };

  await assert.rejects(adapter.createModel({ relation, sql: " ", materialized: "table" }), { code: "EMPTY_MODEL" });
  await assert.rejects(adapter.createModel({ relation, sql: "SELECT 1", materialized: "metric_view" }), {
    code: "UNSUPPORTED_MATERIALIZATION",
  });
  await adapter.createModel({ relation, sql: "SELECT 1", materialized: "ephemeral" });
  assert.deepEqual(adapter.calls, []);
});
