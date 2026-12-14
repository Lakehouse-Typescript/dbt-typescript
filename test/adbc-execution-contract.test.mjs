import assert from "node:assert/strict";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

class RecordingAdbcAdapter extends AdbcAdapter {
  statements = [];
  responses = [];

  async execute(sql, options = {}) {
    this.statements.push({ sql, fetch: options.fetch === true });
    const response = this.responses.shift();
    if (response instanceof Error) throw response;
    return response ?? { columns: [], columnTypes: [], rows: [], rowCount: 0 };
  }
}

function queryResult(columns, rows) {
  return { columns, columnTypes: columns.map(() => "STRING"), rows, rowCount: rows.length };
}

test("lists Trino relations and maps materialized view metadata", async () => {
  const adapter = new RecordingAdbcAdapter("trino");
  adapter.responses.push(
    queryResult(
      ["table_schema", "table_name", "table_type"],
      [
        ["sales", "orders", "BASE TABLE"],
        ["sales", "daily_totals", "MATERIALIZED VIEW"],
      ],
    ),
  );

  const relations = await adapter.listRelationsInSchema({ database: "warehouse", schema: "sales" });
  assert.deepEqual(relations, [
    { database: "warehouse", schema: "sales", identifier: "orders", type: "table" },
    { database: "warehouse", schema: "sales", identifier: "daily_totals", type: "materialized_view" },
  ]);
  assert.match(adapter.statements[0].sql, /system\.metadata\.materialized_views/);
  assert.equal(adapter.statements[0].fetch, true);
});

test("falls back to column discovery when relation metadata is unavailable", async () => {
  const adapter = new RecordingAdbcAdapter("trino");
  adapter.responses.push(new Error("metadata permission denied"));
  adapter.getColumnsInRelation = async () => [{ name: "order_id", type: "BIGINT" }];

  assert.equal(await adapter.relationExists({ database: "warehouse", schema: "sales", identifier: "orders" }), true);
  assert.match(adapter.statements[0].sql, /information_schema\.tables/);
});

test("emits ClickHouse database DDL and relation rename SQL", async () => {
  const adapter = new RecordingAdbcAdapter("clickhouse");
  await adapter.createSchema("analytics");
  await adapter.renameRelation({ schema: "analytics", identifier: "orders" }, { schema: "analytics", identifier: "orders_next" });
  await adapter.dropSchema("analytics");

  assert.deepEqual(
    adapter.statements.map(({ sql }) => sql),
    ["CREATE DATABASE IF NOT EXISTS `analytics`", "RENAME TABLE `analytics`.`orders` TO `analytics`.`orders_next`", "DROP DATABASE IF EXISTS `analytics`"],
  );
});

test("tries a table drop after a warehouse rejects the view drop form", async () => {
  const adapter = new RecordingAdbcAdapter("trino");
  adapter.responses.push(queryResult(["table_type"], [["VIEW"]]), new Error("VIEW drop syntax is unsupported"));
  await adapter.dropRelation({ database: "warehouse", schema: "sales", identifier: "daily_totals" });

  assert.match(adapter.statements[1].sql, /^DROP VIEW IF EXISTS/);
  assert.match(adapter.statements[2].sql, /^DROP TABLE IF EXISTS/);
});
