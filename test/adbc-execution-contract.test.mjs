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

test("reports enforced and informational model constraints by warehouse", () => {
  for (const [type, supported, expected] of [
    ["bigquery", true, ["enforced", "unenforced", "unenforced", "unsupported"]],
    ["exasol", true, ["enforced", "enforced", "enforced", "unsupported"]],
    ["trino", true, ["enforced", "unsupported", "unsupported", "unsupported"]],
    ["starburst", true, ["enforced", "unsupported", "unsupported", "unsupported"]],
    ["clickhouse", false, ["unsupported", "unsupported", "unsupported", "unsupported"]],
    ["snowflake", false, ["unsupported", "unsupported", "unsupported", "unsupported"]],
  ]) {
    const adapter = new AdbcAdapter(type);
    assert.equal(adapter.supportsModelConstraints, supported, type);
    assert.deepEqual(
      ["not_null", "primary_key", "foreign_key", "check"].map((constraint) => adapter.getModelConstraintSupport(constraint)),
      expected,
      type,
    );
  }
});

test("resolves relation names using warehouse and profile defaults", () => {
  for (const [type, profile, relation, expected] of [
    ["clickhouse", undefined, { identifier: "orders" }, "`default`.`orders`"],
    ["clickhouse", undefined, { database: "warehouse", identifier: "orders" }, "`warehouse`.`orders`"],
    ["clickhouse", { schema: "sales", target: { schema: "tenant" } }, { identifier: "orders" }, "`tenant`.`orders`"],
    ["clickhouse", { schema: "sales", target: {} }, { schema: "explicit", identifier: "orders" }, "`explicit`.`orders`"],
    ["redshift", { database: "warehouse", schema: "sales", target: {} }, { identifier: "orders" }, '"sales"."orders"'],
    ["exasol", { database: "warehouse", schema: "sales", target: {} }, { identifier: "orders" }, "sales.orders"],
    [
      "bigquery",
      { database: "fallback", schema: "fallback", target: { project: "project", dataset: "dataset" } },
      { identifier: "orders" },
      "`project`.`dataset`.`orders`",
    ],
    ["databricks", { database: "fallback", schema: "sales", target: { catalog: "catalog" } }, { identifier: "orders" }, "`catalog`.`sales`.`orders`"],
    ["trino", undefined, { identifier: "orders" }, '"orders"'],
    [
      "trino",
      { database: "warehouse", schema: "sales", target: {} },
      { database: "other", schema: "archive", identifier: "orders" },
      '"other"."archive"."orders"',
    ],
  ]) {
    const adapter = new AdbcAdapter(type);
    adapter.profile = profile;
    assert.equal(adapter.renderRelation(relation), expected, type);
  }
});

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

test("drops schemas with cascade on warehouses that support it", async () => {
  for (const type of ["snowflake", "redshift", "databricks", "bigquery", "spark"]) {
    const adapter = new RecordingAdbcAdapter(type);
    await adapter.dropSchema("analytics");
    assert.equal(adapter.statements.length, 1, type);
    assert.match(adapter.statements[0].sql, /^DROP SCHEMA IF EXISTS .+ CASCADE$/, type);
  }
});

test("handles Exasol rename object types and BigQuery schema creation permissions", async () => {
  for (const [metadata, expected] of [
    [{ type: "view" }, "RENAME VIEW"],
    [undefined, "RENAME TABLE"],
  ]) {
    const adapter = new RecordingAdbcAdapter("exasol");
    adapter.getRelationMetadata = async () => metadata;
    await adapter.renameRelation(
      { database: "warehouse", schema: "sales", identifier: "orders" },
      { database: "warehouse", schema: "sales", identifier: "orders_next" },
    );
    assert.match(adapter.statements[0].sql, new RegExp("^" + expected));
  }

  const permitted = new RecordingAdbcAdapter("bigquery");
  const permissionError = new Error("Access denied by bigquery.datasets.create policy");
  permissionError.statusCode = 403;
  permitted.responses.push(permissionError);
  await permitted.createSchema("analytics");

  const denied = new RecordingAdbcAdapter("bigquery");
  denied.responses.push(new Error("transport unavailable"));
  await assert.rejects(denied.createSchema("analytics"), /transport unavailable/);
});

test("renames standard warehouse tables within their schema", async () => {
  const adapter = new RecordingAdbcAdapter("trino");
  adapter.profile = { database: "warehouse", schema: "sales", target: {} };
  await adapter.renameRelation({ identifier: "orders" }, { identifier: "orders_next" });
  assert.equal(adapter.statements[0].sql, 'ALTER TABLE "warehouse"."sales"."orders" RENAME TO "orders_next"');
});

test("tries a table drop after a warehouse rejects the view drop form", async () => {
  const adapter = new RecordingAdbcAdapter("trino");
  adapter.responses.push(queryResult(["table_type"], [["VIEW"]]), new Error("VIEW drop syntax is unsupported"));
  await adapter.dropRelation({ database: "warehouse", schema: "sales", identifier: "daily_totals" });

  assert.match(adapter.statements[1].sql, /^DROP VIEW IF EXISTS/);
  assert.match(adapter.statements[2].sql, /^DROP TABLE IF EXISTS/);
});

test("emits Trino append SQL for an existing incremental table", async () => {
  const adapter = new RecordingAdbcAdapter("trino");
  adapter.responses.push(queryResult([], []), queryResult(["table_type"], [["BASE TABLE"]]));
  adapter.getColumnsInQuery = async () => [
    { name: "id", type: "BIGINT" },
    { name: "status", type: "VARCHAR" },
  ];
  adapter.getColumnsInRelation = async () => [
    { name: "id", type: "BIGINT" },
    { name: "status", type: "VARCHAR" },
  ];

  await adapter.createModel({
    relation: { database: "warehouse", schema: "sales", identifier: "orders" },
    sql: "SELECT 1 AS id, 'ready' AS status",
    materialized: "incremental",
  });

  assert.ok(
    adapter.statements.some(
      ({ sql }) =>
        sql ===
        'INSERT INTO "warehouse"."sales"."orders" ("id", "status")\nSELECT dbt_source."id", dbt_source."status" FROM (SELECT 1 AS id, \'ready\' AS status) AS dbt_source',
    ),
  );
});

test("emits Exasol merge SQL with warehouse-specific alias placement", async () => {
  const adapter = new RecordingAdbcAdapter("exasol");
  adapter.responses.push(queryResult([], []), queryResult(["table_type"], [["TABLE"]]));
  adapter.getColumnsInQuery = async () => [
    { name: "id", type: "DECIMAL(18, 0)" },
    { name: "status", type: "VARCHAR(2000000)" },
  ];
  adapter.getColumnsInRelation = async () => [
    { name: "id", type: "DECIMAL(18, 0)" },
    { name: "status", type: "VARCHAR(2000000)" },
  ];

  await adapter.createModel({
    relation: { schema: "sales", identifier: "orders" },
    sql: "SELECT 1 AS id, 'ready' AS status",
    materialized: "incremental",
    incrementalStrategy: "merge",
    uniqueKey: "id",
  });

  assert.ok(
    adapter.statements.some(
      ({ sql }) =>
        sql ===
        'MERGE INTO sales.orders DBT_INTERNAL_DEST USING (SELECT 1 AS id, \'ready\' AS status) DBT_INTERNAL_SOURCE ON DBT_INTERNAL_DEST."id" = DBT_INTERNAL_SOURCE."id" WHEN MATCHED THEN UPDATE SET "id" = DBT_INTERNAL_SOURCE."id", "status" = DBT_INTERNAL_SOURCE."status" WHEN NOT MATCHED THEN INSERT ("id", "status") VALUES (DBT_INTERNAL_SOURCE."id", DBT_INTERNAL_SOURCE."status")',
    ),
  );
});

test("maps warehouse relation types and preserves Snowflake flags", async () => {
  const relation = { database: "warehouse", schema: "sales", identifier: "orders" };
  for (const [warehouse, row, expected, query] of [
    ["clickhouse", ["Dictionary"], { type: "dictionary" }, /system\.tables/],
    ["bigquery", ["MATERIALIZED VIEW"], { type: "materialized_view" }, /INFORMATION_SCHEMA\.TABLES/],
    ["databricks", ["STREAMING TABLE"], { type: "streaming_table" }, /INFORMATION_SCHEMA\.TABLES/],
    ["snowflake", ["BASE TABLE", false, "YES", "NO"], { type: "table", isIceberg: true, isTransient: false }, /INFORMATION_SCHEMA\.TABLES/],
    ["exasol", ["view"], { type: "view" }, /sys\.exa_all_views/],
  ]) {
    const adapter = new RecordingAdbcAdapter(warehouse);
    adapter.responses.push(queryResult(["type", "dynamic", "iceberg", "transient"], [row]));
    assert.deepEqual(await adapter.getRelationMetadata(relation), expected, warehouse);
    assert.match(adapter.statements[0].sql, query);
  }
});

test("handles missing metadata and failed relation drops", async () => {
  const relation = { database: "warehouse", schema: "sales", identifier: "orders" };
  const missing = new RecordingAdbcAdapter("trino");
  missing.getColumnsInRelation = async () => {
    throw new Error("not found");
  };
  assert.equal(await missing.getRelationMetadata(relation), null);
  await missing.dropRelation(relation);
  assert.equal(missing.statements.length, 2);

  const denied = new RecordingAdbcAdapter("trino");
  denied.responses.push(queryResult(["type"], [["BASE TABLE"]]), new Error("denied"), new Error("denied"), new Error("denied"));
  await assert.rejects(denied.dropRelation(relation), { code: "RELATION_DROP_FAILED" });
  assert.deepEqual(
    denied.statements.slice(1).map(({ sql }) => sql.split(" IF EXISTS")[0]),
    ["DROP TABLE", "DROP VIEW", "DROP MATERIALIZED VIEW"],
  );
});

test("drops relation categories with their warehouse-specific object names", async () => {
  const relation = { database: "warehouse", schema: "sales", identifier: "orders" };
  for (const [type, kinds] of [
    ["dictionary", ["DICTIONARY"]],
    ["view", ["VIEW", "TABLE"]],
    ["metric_view", ["VIEW", "TABLE"]],
    ["materialized_view", ["MATERIALIZED VIEW", "VIEW", "TABLE"]],
    ["dynamic_table", ["DYNAMIC TABLE"]],
    ["table", ["TABLE", "VIEW", "MATERIALIZED VIEW"]],
  ]) {
    const adapter = new RecordingAdbcAdapter("trino");
    adapter.getRelationMetadata = async () => ({ type });
    await adapter.dropRelation(relation);
    assert.deepEqual(
      adapter.statements.map(({ sql }) => sql.match(/^DROP (.+?) IF EXISTS/)?.[1]),
      [kinds[0]],
      type,
    );
  }

  const fallback = new RecordingAdbcAdapter("trino");
  fallback.getRelationMetadata = async () => ({ type: "materialized_view" });
  fallback.responses.push(new Error("materialized views are unavailable"));
  await fallback.dropRelation(relation);
  assert.deepEqual(
    fallback.statements.map(({ sql }) => sql.match(/^DROP (.+?) IF EXISTS/)?.[1]),
    ["MATERIALIZED VIEW", "VIEW"],
  );

  const clickhouse = new RecordingAdbcAdapter("clickhouse");
  clickhouse.getRelationMetadata = async () => ({ type: "table" });
  clickhouse.modelMaterialization.clickhouseOnClusterClause = async () => " ON CLUSTER cluster";
  await clickhouse.dropRelation(relation);
  assert.match(clickhouse.statements[0].sql, / ON CLUSTER cluster$/);
});

test("cleans Athena table storage only for non-native Glue drops", async () => {
  const relation = { database: "AwsDataCatalog", schema: "sales", identifier: "orders" };
  for (const [catalog, type, config, location, expected] of [
    ["AwsDataCatalog", "table", {}, "s3://bucket/orders/", ["lookup", "delete"]],
    ["AwsDataCatalog", "table", { native_drop: true }, "s3://bucket/orders/", []],
    ["external", "table", {}, "s3://bucket/orders/", []],
    ["AwsDataCatalog", "view", {}, "s3://bucket/orders/", []],
    ["AwsDataCatalog", "table", {}, undefined, ["lookup"]],
  ]) {
    const adapter = new RecordingAdbcAdapter("athena");
    adapter.profile = { database: catalog, schema: "sales", target: { catalog } };
    adapter.getRelationMetadata = async () => ({ type });
    const calls = [];
    adapter.athenaAwsResources = {
      getTableLocation: async (table) => {
        assert.deepEqual(table, { databaseName: "sales", tableName: "orders" });
        calls.push("lookup");
        return location;
      },
      deleteS3Prefix: async (prefix) => {
        assert.equal(prefix, location);
        calls.push("delete");
      },
    };
    await adapter.dropRelation({ ...relation, database: catalog }, config);
    assert.deepEqual(calls, expected, `${catalog} ${type} ${JSON.stringify(config)}`);
    assert.match(adapter.statements[0].sql, new RegExp(`^DROP ${type.toUpperCase()} IF EXISTS`));
  }
});

test("drops materialized views first and rejects cross schema renames", async () => {
  const adapter = new RecordingAdbcAdapter("trino");
  adapter.responses.push(
    queryResult(
      ["schema", "name", "type"],
      [
        ["sales", "orders", "BASE TABLE"],
        ["sales", "summary", "MATERIALIZED VIEW"],
      ],
    ),
    queryResult(["type"], [["MATERIALIZED VIEW"]]),
    queryResult([], []),
    queryResult(["type"], [["BASE TABLE"]]),
    queryResult([], []),
  );
  await adapter.dropSchema("sales");
  assert.match(adapter.statements[2].sql, /^DROP MATERIALIZED VIEW/);
  assert.match(adapter.statements[4].sql, /^DROP TABLE/);
  assert.match(adapter.statements[5].sql, /^DROP SCHEMA IF EXISTS/);
  await assert.rejects(adapter.renameRelation({ schema: "sales", identifier: "orders" }, { schema: "other", identifier: "orders" }), {
    code: "UNSUPPORTED_RELATION_RENAME",
  });
});

test("reads warehouse modification times and handles absent metadata", async () => {
  const relation = { database: "warehouse", schema: "sales", identifier: "orders" };
  const timestamp = new Date("2025-01-02T03:04:05Z");
  for (const [warehouse, sql] of [
    ["snowflake", /SELECT last_altered.*INFORMATION_SCHEMA\.TABLES/],
    ["redshift", /SELECT MAX\(qd\.start_time\).*sys_query_detail/],
    ["exasol", /SELECT last_commit.*sys\.exa_all_objects/],
  ]) {
    const adapter = new RecordingAdbcAdapter(warehouse);
    adapter.responses.push(queryResult(["modified"], [[timestamp]]), queryResult(["modified"], [[null]]));
    assert.equal(await adapter.getRelationLastModifiedAt(relation), timestamp);
    assert.match(adapter.statements[0].sql, sql);
    assert.equal(adapter.statements[0].fetch, true);
    assert.equal(await adapter.getRelationLastModifiedAt(relation), null);
  }
  const unsupported = new RecordingAdbcAdapter("trino");
  assert.equal(await unsupported.getRelationLastModifiedAt(relation), null);
  assert.equal(await unsupported.getRelationLastModifiedAt({ identifier: "orders" }), null);
  assert.deepEqual(unsupported.statements, []);
});

test("lists warehouse relations and preserves Snowflake table flags", async () => {
  const adapter = new RecordingAdbcAdapter("snowflake");
  adapter.responses.push(
    queryResult(
      ["schema", "name", "type", "dynamic", "iceberg", "transient"],
      [
        ["sales", "orders", "BASE TABLE", false, "YES", "NO"],
        ["sales", "live", "BASE TABLE", false, "NO", "YES"],
        ["sales", "", "BASE TABLE", false],
      ],
    ),
    queryResult(["name"], [["live"]]),
  );
  assert.deepEqual(await adapter.listRelationsInSchema({ database: "warehouse", schema: "sales" }), [
    { database: "warehouse", schema: "sales", identifier: "orders", type: "table", isIceberg: true, isTransient: false },
    { database: "warehouse", schema: "sales", identifier: "live", type: "interactive_table", isIceberg: false, isTransient: true },
  ]);
  assert.match(adapter.statements[1].sql, /SHOW INTERACTIVE TABLES/);

  const fallback = new RecordingAdbcAdapter("snowflake");
  fallback.responses.push(queryResult(["schema", "name", "type"], [["sales", "orders", "BASE TABLE"]]), new Error("SHOW unavailable"));
  assert.equal((await fallback.listRelationsInSchema({ database: "warehouse", schema: "sales" }))[0].type, "table");
  const bigquery = new RecordingAdbcAdapter("bigquery");
  assert.deepEqual(await bigquery.listRelationsInSchema({ database: "warehouse", schema: "other.sales" }), []);
  assert.deepEqual(bigquery.statements, []);
});

test("identifies Snowflake interactive tables in schema listings", async () => {
  const adapter = new RecordingAdbcAdapter("snowflake");
  adapter.responses.push(queryResult(["schema", "name", "type"], [["sales", "live", "BASE TABLE"]]), queryResult(["name"], [["live"]]));
  assert.equal((await adapter.listRelationsInSchema({ database: "warehouse", schema: "sales" }))[0].type, "interactive_table");
});

test("lists relations using each warehouse's metadata syntax", async () => {
  for (const [warehouse, pattern] of [
    ["exasol", /sys\.exa_all_tables[\s\S]*sys\.exa_all_views/],
    ["clickhouse", /system\.tables WHERE database/],
    ["bigquery", /warehouse\.sales\.INFORMATION_SCHEMA\.TABLES/],
    ["databricks", /INFORMATION_SCHEMA\.TABLES WHERE table_schema/],
    ["trino", /system\.metadata\.materialized_views/],
  ]) {
    const adapter = new RecordingAdbcAdapter(warehouse);
    adapter.responses.push(
      queryResult(
        ["schema", "name", "type"],
        [
          ["sales", "orders", "BASE TABLE"],
          ["sales", "summary", "MATERIALIZED VIEW"],
          [null, "", null],
        ],
      ),
    );
    assert.deepEqual(await adapter.listRelationsInSchema({ database: "warehouse", schema: "sales" }), [
      { database: "warehouse", schema: "sales", identifier: "orders", type: "table" },
      { database: "warehouse", schema: "sales", identifier: "summary", type: "materialized_view" },
    ]);
    assert.match(adapter.statements[0].sql, pattern);
  }
});

test("resolves BigQuery storage metadata in the dataset location", async () => {
  const relation = { database: "warehouse", schema: "sales", identifier: "orders" };
  for (const [datasetLocation, configuredLocation, expectedLocation] of [
    ["EU", "US", "EU"],
    [null, "US", "US"],
    [null, "invalid/location", null],
    [null, undefined, null],
    [new Error("lookup failed"), "US", "US"],
  ]) {
    const adapter = new RecordingAdbcAdapter("bigquery");
    adapter.profile = { target: { location: configuredLocation } };
    adapter.bigQueryDatasetLocation = async () => {
      if (datasetLocation instanceof Error) throw datasetLocation;
      return datasetLocation;
    };
    const queries = [];
    adapter.queryBigQueryMetadataAtLocation = async (sql, location) => {
      queries.push({ sql, location });
      return queryResult(["modified"], [["2025-01-01"]]);
    };
    assert.equal(await adapter.getRelationLastModifiedAt(relation), expectedLocation ? "2025-01-01" : null);
    assert.equal(queries.length, expectedLocation ? 1 : 0);
    if (expectedLocation) {
      assert.equal(queries[0].location, expectedLocation);
      assert.match(queries[0].sql, new RegExp("region-" + expectedLocation.toLowerCase() + ".*TABLE_STORAGE"));
    }
  }
  const adapter = new RecordingAdbcAdapter("bigquery");
  adapter.bigQueryDatasetLocation = async () => {
    throw new Error("lookup failed");
  };
  await assert.rejects(adapter.getRelationLastModifiedAt(relation), /lookup failed/);
});
