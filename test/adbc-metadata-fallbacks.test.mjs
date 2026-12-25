import assert from "node:assert/strict";
import test from "node:test";
import { tableFromArrays } from "arrow-typescript";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

const relation = { database: "warehouse", schema: "sales", identifier: "orders" };
const result = (columns, rows) => ({ columns, rows, rowCount: rows.length });

class MetadataAdapter extends AdbcAdapter {
  statements = [];
  responses = [];
  schemas = [];
  async execute(sql) {
    this.statements.push(sql);
    const response = this.responses.shift();
    if (response instanceof Error) throw response;
    return response ?? result([], []);
  }
  async createSchema(schema) {
    this.schemas.push(schema);
  }
}

test("skips incomplete Snowflake relation and interactive table metadata", async () => {
  const adapter = new MetadataAdapter("snowflake");
  adapter.responses.push(
    result(
      ["schema", "name", "type"],
      [
        ["sales", null, null],
        [null, "orders", null],
        ["sales", "recent", "VIEW"],
      ],
    ),
    result(["name"], [[null], ["orders"]]),
  );
  assert.deepEqual(await adapter.listRelationsInSchema({ database: "warehouse", schema: "sales" }), [
    { database: "warehouse", schema: "sales", identifier: "orders", type: "interactive_table" },
    { database: "warehouse", schema: "sales", identifier: "recent", type: "view" },
  ]);
});

test("preserves Snowflake metadata when interactive table discovery is unavailable", async () => {
  for (const dynamic of [false, true]) {
    const adapter = new MetadataAdapter("snowflake");
    adapter.responses.push(result(["type", "dynamic", "iceberg", "transient"], [["BASE TABLE", dynamic, "YES", "NO"]]), new Error("SHOW denied"));
    assert.deepEqual(await adapter.getRelationMetadata(relation), {
      type: dynamic ? "dynamic_table" : "table",
      isIceberg: true,
      isTransient: false,
    });
    assert.match(adapter.statements[1], /^SHOW INTERACTIVE TABLES/);
  }
  const interactive = new MetadataAdapter("snowflake");
  interactive.responses.push(result(["type"], [["BASE TABLE"]]), result(["name"], [["orders"]]));
  assert.deepEqual(await interactive.getRelationMetadata(relation), { type: "interactive_table" });
});

test("discovers columns when relation metadata is absent or inaccessible", async () => {
  for (const response of [result(["type"], []), result(["type"], [["UNKNOWN"]]), new Error("metadata denied")]) {
    for (const columns of [[{ name: "id", type: "BIGINT" }], [], new Error("columns denied")]) {
      const adapter = new MetadataAdapter("trino");
      adapter.responses.push(response);
      adapter.getColumnsInRelation = async () => {
        if (columns instanceof Error) throw columns;
        return columns;
      };
      assert.deepEqual(await adapter.getRelationMetadata(relation), Array.isArray(columns) && columns.length > 0 ? { type: "table" } : null);
    }
  }
});

test("falls back to query schemas when the driver returns no table fields", async () => {
  for (const schema of [{ fields: [] }, new Error("schema unavailable")]) {
    const adapter = new AdbcAdapter("trino");
    const queries = [];
    adapter.defaultConnection = {
      async getTableSchema(options) {
        assert.deepEqual(options, { catalog: "warehouse", dbSchema: "sales", tableName: "orders" });
        if (schema instanceof Error) throw schema;
        return schema;
      },
      async query(sql) {
        queries.push(sql);
        return tableFromArrays({ id: [1], status: ["open"] });
      },
    };
    const columns = await adapter.getColumnsInRelation(relation);
    assert.deepEqual(
      columns.map((column) => column.name),
      ["id", "status"],
    );
    assert.match(queries[0], /^SELECT \* FROM "warehouse"\."sales"\."orders" LIMIT 0$/);
  }
});

test("uses catalog and schema defaults when creating functions", async (t) => {
  t.mock.method(console, "warn", () => {});
  const metadata = { language: "sql", type: "scalar", arguments: [{ name: "x", dataType: "INTEGER" }], returns: { dataType: "INTEGER" } };
  for (const [type, profile, target, expectedSchema] of [
    ["trino", undefined, { database: "analytics", identifier: "double_value" }, 'CREATE SCHEMA IF NOT EXISTS "analytics"."default"'],
    ["trino", { database: "analytics", schema: "sales", target: {} }, { identifier: "double_value" }, "sales"],
    ["starburst", { database: "galaxy", schema: "functions", target: {} }, { identifier: "double_value" }, undefined],
  ]) {
    const adapter = new MetadataAdapter(type);
    adapter.profile = profile;
    await adapter.createFunction({ relation: target, body: "x * 2", metadata, description: "Doubles x" });
    if (expectedSchema?.startsWith("CREATE")) assert.equal(adapter.statements[0], expectedSchema);
    else assert.deepEqual(adapter.schemas, expectedSchema ? [expectedSchema] : []);
    assert.match(adapter.statements.at(-1), /^CREATE OR REPLACE FUNCTION/);
    assert.match(adapter.statements.at(-1), /x \* 2/);
  }
});

test("returns no BigQuery freshness timestamp without a configured profile", async () => {
  const adapter = new MetadataAdapter("bigquery");
  assert.equal(await adapter.getRelationLastModifiedAt(relation), null);
  assert.deepEqual(adapter.statements, []);
});

test("uses quoting policy and escaped names in freshness lookups", async () => {
  for (const type of ["snowflake", "exasol"]) {
    for (const quoted of [false, true]) {
      const adapter = new MetadataAdapter(type);
      adapter.profile = { database: "Warehouse", schema: "fallback", target: {} };
      adapter.setProjectQuotingPolicy({ database: quoted, schema: quoted, identifier: quoted });
      adapter.responses.push(result(["modified"], [["2025-01-02"]]), result(["modified"], [[false]]));
      const target = { schema: "Sales'2025", identifier: "Order'Rows" };
      assert.equal(await adapter.getRelationLastModifiedAt(target), "2025-01-02");
      const sql = adapter.statements[0];
      const columns = type === "snowflake" ? ["table_schema", "table_name"] : ["root_name", "object_name"];
      for (const [index, value] of ["Sales''2025", "Order''Rows"].entries()) {
        const column = columns[index];
        const predicate = quoted ? `${column} = '${value}'` : `UPPER(${column}) = UPPER('${value}')`;
        assert.ok(sql.includes(predicate), sql);
      }
      if (type === "snowflake") assert.ok(sql.includes(quoted ? '"Warehouse".INFORMATION_SCHEMA' : "Warehouse.INFORMATION_SCHEMA"));
      assert.equal(await adapter.getRelationLastModifiedAt(target), null);
    }
  }
});

test("returns no freshness timestamp when the catalog is unavailable", async () => {
  for (const type of ["snowflake", "redshift", "trino"]) {
    const adapter = new MetadataAdapter(type);
    assert.equal(await adapter.getRelationLastModifiedAt({ schema: "sales", identifier: "orders" }), null);
    assert.deepEqual(adapter.statements, []);
  }
});
