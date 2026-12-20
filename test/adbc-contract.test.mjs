import assert from "node:assert/strict";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

const warehouseContracts = [
  {
    warehouse: "athena",
    relation: '"warehouse"."analytics"."orders"',
    quotedIdentifier: '"x`""y"',
    constraints: false,
    notNull: "unsupported",
    primaryKey: "unsupported",
    microbatch: false,
  },
  {
    warehouse: "bigquery",
    relation: "`warehouse`.`analytics`.`orders`",
    quotedIdentifier: '`x``"y`',
    constraints: true,
    notNull: "enforced",
    primaryKey: "unenforced",
    microbatch: true,
  },
  {
    warehouse: "clickhouse",
    relation: "`analytics`.`orders`",
    quotedIdentifier: '`x``"y`',
    constraints: false,
    notNull: "unsupported",
    primaryKey: "unsupported",
    microbatch: false,
  },
  {
    warehouse: "databricks",
    relation: "`warehouse`.`analytics`.`orders`",
    quotedIdentifier: '`x``"y`',
    constraints: false,
    notNull: "unsupported",
    primaryKey: "unsupported",
    microbatch: false,
  },
  {
    warehouse: "exasol",
    relation: "analytics.orders",
    quotedIdentifier: '"x`""y"',
    constraints: true,
    notNull: "enforced",
    primaryKey: "enforced",
    microbatch: false,
  },
  {
    warehouse: "lakecompute",
    relation: '"warehouse"."analytics"."orders"',
    quotedIdentifier: '"x`""y"',
    constraints: false,
    notNull: "unsupported",
    primaryKey: "unsupported",
    microbatch: false,
  },
  {
    warehouse: "redshift",
    relation: '"analytics"."orders"',
    quotedIdentifier: '"x`""y"',
    constraints: false,
    notNull: "unsupported",
    primaryKey: "unsupported",
    microbatch: false,
  },
  {
    warehouse: "snowflake",
    relation: "warehouse.analytics.orders",
    quotedIdentifier: '"x`""y"',
    constraints: false,
    notNull: "unsupported",
    primaryKey: "unsupported",
    microbatch: true,
  },
  {
    warehouse: "spark",
    relation: "`warehouse`.`analytics`.`orders`",
    quotedIdentifier: '`x``"y`',
    constraints: false,
    notNull: "unsupported",
    primaryKey: "unsupported",
    microbatch: false,
  },
  {
    warehouse: "trino",
    relation: '"warehouse"."analytics"."orders"',
    quotedIdentifier: '"x`""y"',
    constraints: true,
    notNull: "enforced",
    primaryKey: "unsupported",
    microbatch: false,
  },
  {
    warehouse: "starburst",
    relation: '"warehouse"."analytics"."orders"',
    quotedIdentifier: '"x`""y"',
    constraints: true,
    notNull: "enforced",
    primaryKey: "unsupported",
    microbatch: false,
  },
];

for (const contract of warehouseContracts) {
  test(`exposes ${contract.warehouse} adapter capabilities and relation formatting`, () => {
    const adapter = new AdbcAdapter(contract.warehouse);
    assert.equal(adapter.type, contract.warehouse);
    assert.equal(adapter.supportsIncrementalContracts, true);
    assert.equal(adapter.supportsModelConstraints, contract.constraints);
    assert.equal(adapter.getModelConstraintSupport("not_null"), contract.notNull);
    assert.equal(adapter.getModelConstraintSupport("primary_key"), contract.primaryKey);
    const foreignKey = contract.warehouse === "bigquery" ? "unenforced" : contract.warehouse === "exasol" ? "enforced" : "unsupported";
    assert.equal(adapter.getModelConstraintSupport("foreign_key"), foreignKey);
    assert.equal(adapter.getModelConstraintSupport("check"), "unsupported");
    assert.equal(adapter.getModelConstraintSupport("custom"), "unsupported");
    assert.equal(adapter.supportsMicrobatchConcurrency, contract.microbatch);
    assert.equal(adapter.renderRelation({ database: "warehouse", schema: "analytics", identifier: "orders" }), contract.relation);
    assert.equal(adapter.quote('x`"y'), contract.quotedIdentifier);
  });
}

test("applies project quoting policy when rendering Snowflake relations", () => {
  const adapter = new AdbcAdapter("snowflake");
  const relation = { database: "warehouse", schema: "analytics", identifier: "orders" };
  assert.equal(adapter.renderRelation(relation), "warehouse.analytics.orders");
  adapter.setProjectQuotingPolicy({ database: true, schema: true, identifier: true });
  assert.equal(adapter.renderRelation(relation), '"warehouse"."analytics"."orders"');
});

test("removes STREAM markers from Databricks streaming table contract queries", () => {
  const adapter = new AdbcAdapter("databricks");
  assert.equal(
    adapter.getModelContractQuery("streaming_table", "SELECT * FROM STREAM source JOIN STREAM other ON source.id = other.id"),
    "SELECT * FROM source JOIN other ON source.id = other.id",
  );
  assert.equal(adapter.getModelContractQuery("table", "SELECT * FROM STREAM source"), "SELECT * FROM STREAM source");
});

test("extracts ClickHouse materialized view queries for contract validation", () => {
  const adapter = new AdbcAdapter("clickhouse");
  const query = "SELECT id FROM events";
  assert.equal(adapter.getModelContractQuery("table", query), query);
  assert.equal(adapter.getModelContractQuery("materialized_view", query), query);
  assert.equal(adapter.getModelContractQuery("materialized_view", "-- materialization_target_table: analytics.orders\n" + query), query);
});
