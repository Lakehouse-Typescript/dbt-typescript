import assert from "node:assert/strict";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";
import { AdbcModelMaterialization } from "../dist/adapter/adbc/adbc-model-materialization.js";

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

test("covers Athena CTAS bucket settings and Snowflake interactive table scope", async (t) => {
  t.mock.method(console, "warn", () => {});
  const athena = new AdbcModelMaterialization({
    type: "athena",
    profile: { schema: "sales", target: { s3_staging_dir: "s3://warehouse/staging" } },
    quote: (value) => `"${value}"`,
    renderRelation: ({ identifier }) => `"${identifier}"`,
  });
  const relation = { schema: "sales", identifier: "orders" };

  await assert.rejects(athena.athenaCtasOptions(relation, { table_type: "iceberg", external_location: "s3://warehouse/orders" }), {
    code: "INVALID_MODEL_CONFIG",
  });
  const options = await athena.athenaCtasOptions(relation, { table_type: "iceberg", bucketed_by: ["customer_id"], bucket_count: 8 });
  assert.match(options, /table_type = 'ICEBERG'/);
  assert.doesNotMatch(options, /bucketed_by|bucket_count/);

  const bigquery = new RecordingAdapter("bigquery");
  await assert.rejects(
    bigquery.createModel({
      relation,
      sql: "SELECT 1 AS created_at",
      materialized: "table",
      modelConfig: { partition_by: { field: "created_at", data_type: "date", time_ingestion_partitioning: true } },
    }),
    { code: "INVALID_INCREMENTAL_CONFIG" },
  );

  const statements = [];
  const snowflake = new AdbcModelMaterialization({
    type: "snowflake",
    defaultDatabase: () => null,
    defaultSchema: () => null,
    quoteRelationPart: (value) => `"${value}"`,
    execute: async (sql) => {
      statements.push(sql);
      return { columns: [], columnTypes: [], rows: [], rowCount: 0 };
    },
  });
  await assert.rejects(snowflake.snowflakeInteractiveTableRows({}), { code: "INVALID_MODEL_CONFIG" });
  await snowflake.snowflakeInteractiveTableRows({ database: "warehouse", schema: "sales" });
  assert.match(statements[0], /SHOW INTERACTIVE TABLES IN SCHEMA \"warehouse\"\.\"sales\"/);
});
