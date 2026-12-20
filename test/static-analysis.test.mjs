import assert from "node:assert/strict";
import test from "node:test";
import { analyzeRenderedModels, analyzeStaticQuery, schemaMappingForResources } from "../dist/compiler/static-analysis.js";

const schemaMapping = { orders: { id: "INTEGER", amount: "DOUBLE", status: "VARCHAR" } };
const analyze = (sql, mode = "strict", adapterType = "duckdb") =>
  analyzeStaticQuery({ sql, mode, adapterType, schemaMapping, resourceId: "model.shop.orders" });

function resource(name, overrides = {}) {
  return {
    uniqueId: "model.shop." + name,
    resourceType: "model",
    alias: name,
    name,
    schema: "",
    database: null,
    config: { materialized: "table", staticAnalysis: "strict" },
    columns: [],
    dependsOn: [],
    originalFilePath: "models/" + name + ".sql",
    ...overrides,
  };
}

test("infers output types and reports invalid SQL and unknown columns", () => {
  const result = analyze("select id, amount * 2 as total from orders");
  assert.deepEqual(result.failures, []);
  assert.deepEqual(
    result.columns.map((column) => column.name),
    ["id", "total"],
  );
  assert.ok(result.columns.every((column) => column.inferredType && column.schemaType));
  assert.deepEqual(
    analyze("select * from orders").columns.map((column) => column.name),
    ["id", "amount", "status"],
  );
  assert.match(analyze("select missing from orders").failures[0], /Unknown column/);
  assert.match(analyze("select id from missing_table").failures[0], /Unknown table/);
  assert.match(analyze("select id, id as id from orders").failures[0], /duplicated/);
  assert.deepEqual(analyze("select missing from orders", "baseline"), { columns: [], failures: [] });
  assert.ok(analyze("select from", "baseline").failures.length > 0);
  assert.match(analyze("select 1", "strict", "unknown").failures[0], /not supported/);
});

test("uses declared output types when inference is unavailable", () => {
  const options = {
    sql: "select null as payload",
    mode: "strict",
    adapterType: "duckdb",
    schemaMapping: {},
    resourceId: "model.shop.payload",
  };
  const declared = analyzeStaticQuery({ ...options, declaredColumns: [{ name: "payload", dataType: "VARCHAR" }] });
  assert.deepEqual(declared, { columns: [{ name: "payload", schemaType: "VARCHAR" }], failures: [] });
  assert.deepEqual(analyzeStaticQuery(options), {
    columns: [{ name: "payload" }],
    failures: ['output column "payload" has no statically known data type'],
  });
  assert.deepEqual(analyzeStaticQuery({ ...options, mode: "baseline", adapterType: "unknown" }), { columns: [], failures: [] });
});

test("reports columns whose schema type is unknown", () => {
  const result = analyzeStaticQuery({
    sql: "select value from events",
    mode: "strict",
    adapterType: "duckdb",
    schemaMapping: { events: { value: "unknown" } },
    resourceId: "model.shop.events",
  });
  assert.deepEqual(result.columns, [{ name: "value" }]);
  assert.deepEqual(result.failures, ['output column "value" has no statically known data type']);
});

test("infers seed types and respects local, remote, and ephemeral schemas", () => {
  const seed = resource("seed", {
    resourceType: "seed",
    rawCode: 'id,enabled,price,day,name\n1,true,1.25,2025-01-01,"A,B"\n2,false,2.5,2025-01-02,C\n',
    config: { columnTypes: { id: "SMALLINT" } },
  });
  const local = resource("local", {
    config: { schemaOrigin: "local", materialized: "table" },
    columns: [{ name: "id", dataType: "INTEGER" }],
  });
  const ephemeral = resource("inline", { config: { materialized: "ephemeral" }, columns: [{ name: "id", dataType: "BIGINT" }] });
  const source = resource("raw", { resourceType: "source", identifier: "raw", config: {}, columns: [{ name: "old", dataType: "VARCHAR" }] });
  const mapping = schemaMappingForResources({
    nodes: [seed, local, ephemeral],
    sources: [source],
    inferSeeds: true,
    remoteColumns: new Map([[source.uniqueId, [{ name: "new", type: "BOOLEAN" }]]]),
  });
  assert.deepEqual(mapping.seed, { id: "SMALLINT", enabled: "BOOLEAN", price: "DECIMAL(38, 9)", day: "DATE", name: "VARCHAR" });
  assert.deepEqual(mapping.local, { id: "INTEGER" });
  assert.deepEqual(mapping.__dbt__cte__inline, { id: "BIGINT" });
  assert.deepEqual(mapping.raw, { new: "BOOLEAN" });
  assert.throws(
    () => schemaMappingForResources({ nodes: [resource("bad", { resourceType: "seed", rawCode: 'id\n"unclosed' })], sources: [], inferSeeds: true }),
    { code: "INVALID_SEED_CSV" },
  );
});

test("propagates strict analysis and column lineage through model dependencies", () => {
  const orders = resource("orders", { compiledCode: "select 1 as id" });
  const report = resource("report", { compiledCode: "select id as order_id from orders", dependsOn: [orders.uniqueId] });
  analyzeRenderedModels({ nodes: [orders, report], allNodes: [orders, report], sources: [], adapterType: "duckdb" });
  assert.equal(orders.inferredColumns[0].name, "id");
  assert.equal(report.inferredColumns[0].name, "order_id");
  assert.deepEqual(report.columnLineage, [
    { parentNodeUniqueId: orders.uniqueId, parentColumnName: "id", childNodeUniqueId: report.uniqueId, childColumnName: "order_id" },
  ]);
  report.compiledCode = "select missing from orders";
  assert.throws(() => analyzeRenderedModels({ nodes: [orders, report], allNodes: [orders, report], sources: [], adapterType: "duckdb" }), {
    code: "STATIC_ANALYSIS_FAILED",
  });
});

test("reports unknown output types for rendered models and accepts declared types", () => {
  const model = resource("payload", { compiledCode: "select null as payload" });
  const options = { nodes: [model], allNodes: [model], sources: [], adapterType: "duckdb" };
  assert.throws(
    () => analyzeRenderedModels(options),
    (error) => {
      assert.equal(error.code, "STATIC_ANALYSIS_FAILED");
      assert.match(error.message, /output column "payload" has no statically known data type/);
      return true;
    },
  );
  model.columns = [{ name: "payload", dataType: "VARCHAR" }];
  analyzeRenderedModels(options);
  assert.deepEqual(model.inferredColumns, []);
});

test("limits downstream analysis to the least strict upstream mode", (t) => {
  const info = t.mock.method(console, "info", () => {});
  const orders = resource("orders", { config: { staticAnalysis: "off" }, compiledCode: "select 1 as id" });
  const report = resource("report", { compiledCode: "select missing from orders", dependsOn: [orders.uniqueId] });
  const options = { nodes: [orders, report], allNodes: [orders, report], sources: [], adapterType: "duckdb" };
  analyzeRenderedModels(options);
  assert.equal(report.inferredColumns, undefined);
  assert.equal(info.mock.callCount(), 1);
  assert.throws(() => analyzeRenderedModels({ ...options, modeOverride: "invalid" }), { code: "INVALID_STATIC_ANALYSIS_MODE" });
});

test("infers strict ancestor seeds and reports invalid seed data", () => {
  const seed = resource("orders_seed", { resourceType: "seed", rawCode: 'id,name\n1,"unclosed', config: {} });
  const model = resource("report", { compiledCode: "select id from orders_seed", dependsOn: [seed.uniqueId] });
  const options = { nodes: [seed, model], allNodes: [seed, model], sources: [], adapterType: "duckdb" };
  assert.throws(
    () => analyzeRenderedModels(options),
    (error) => {
      assert.equal(error.code, "STATIC_ANALYSIS_FAILED");
      assert.match(error.message, /model\.shop\.orders_seed|seed\.shop\.orders_seed/);
      return true;
    },
  );
  seed.rawCode = "id,name\n1,User01\n2,User14";
  analyzeRenderedModels(options);
  assert.equal(seed.inferredColumns[0].name, "id");
  assert.equal(model.inferredColumns[0].name, "id");
  assert.ok(model.columnLineage.some((entry) => entry.parentNodeUniqueId === seed.uniqueId));
  analyzeRenderedModels({ ...options, modeOverride: "off" });
  assert.equal(seed.inferredColumns, undefined);
  assert.equal(model.columnLineage, undefined);
});

test("validates seed headers and row widths during schema inference", () => {
  for (const rawCode of ["", "id,id\n1,2", "id,\n1,2", "id,name\n1", 'id\n"unclosed']) {
    assert.throws(
      () => schemaMappingForResources({ nodes: [resource("seed", { resourceType: "seed", rawCode })], sources: [], inferSeeds: true }),
      { code: "INVALID_SEED_CSV" },
      rawCode,
    );
  }
  const seed = resource("seed", { resourceType: "seed", rawCode: "1;2025-01-01\n2;2025-01-02", config: { delimiter: ";", header: false } });
  assert.deepEqual(schemaMappingForResources({ nodes: [seed], sources: [], inferSeeds: true }).seed, { column1: "BIGINT", column2: "DATE" });
});

test("analyzes Snowflake model functions without rewriting literals or comments", () => {
  const snowflake = (sql) => analyzeStaticQuery({ sql, mode: "strict", adapterType: "snowflake", schemaMapping, resourceId: "model.shop.predictions" });
  const sql = [
    "select 'fake!predict(1)' as literal,",
    "  model!predict(model!predict(1)) as prediction /* outer /* nested */ comment */",
    "  -- fake!predict(2)",
  ].join("\n");
  const result = snowflake(sql);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(
    result.columns.map((column) => column.name),
    ["literal", "prediction"],
  );
  assert.equal(result.columns[1].schemaType, "variant");
  assert.equal(snowflake('select "model"!"predict"(1) as prediction').columns[0].schemaType, "variant");
  const invalid = snowflake("select model!predict(1) as prediction,\nmissing from orders");
  assert.match(invalid.failures[0], /Unknown column: missing \(2:1\)/);
});

test("preserves Snowflake literals and comments around model calls", () => {
  const snowflake = (sql) => analyzeStaticQuery({ sql, mode: "strict", adapterType: "snowflake", schemaMapping, resourceId: "model.shop.predictions" });
  for (const literal of ["$$ fake!predict(1) $$", "'it''s fake!predict(1)'", "'a\\' fake!predict(1)'"]) {
    const result = snowflake(`select ${literal} as literal, model!predict(1) as result`);
    assert.deepEqual(result.failures, [], literal);
    assert.deepEqual(
      result.columns.map(({ schemaType }) => schemaType),
      ["string", "variant"],
      literal,
    );
  }
  const nested = snowflake("select model!predict(1 /* outer /* inner */ comment */) as result -- comment\r\n");
  assert.deepEqual(nested.failures, []);
  assert.equal(nested.columns[0].schemaType, "variant");
  for (const sql of ["select model!predict(1", "select model!predict(1) as result /* unfinished", "select $tag$ unfinished"]) {
    assert.ok(snowflake(sql).failures.length > 0, sql);
  }
});

test("maps Snowflake diagnostics past arrays and comments in model calls", () => {
  const options = { mode: "strict", adapterType: "snowflake", schemaMapping: { ORDERS: { ID: "INT" } }, resourceId: "model.shop.predictions" };
  for (const argument of ["[')', '(']", "1 /* nested /* ) */ ( */", "1 -- )\r\n"]) {
    const sql = `select model!predict(${argument}) as p, missing from orders`;
    const prefix = sql.slice(0, sql.indexOf("missing"));
    const line = prefix.split("\n").length;
    const column = prefix.length - prefix.lastIndexOf("\n");
    assert.match(analyzeStaticQuery({ ...options, sql }).failures[0], new RegExp(`Unknown column: missing \\(${line}:${column}\\)`));
  }
  const empty = analyzeStaticQuery({ ...options, sql: "select model!predict() as p" });
  assert.deepEqual(empty.failures, []);
  assert.equal(empty.columns[0].schemaType, "variant");
});

test("reports unsupported dialects and honors explicit analysis overrides", (t) => {
  t.mock.method(console, "warn", () => {});
  const options = { sql: "select 1", adapterType: "unknown", schemaMapping, resourceId: "model.shop.orders" };
  assert.deepEqual(analyzeStaticQuery({ ...options, mode: "baseline" }), { columns: [], failures: [] });
  assert.match(analyzeStaticQuery({ ...options, mode: "strict" }).failures[0], /not supported/);
  const invalid = resource("bad", { config: { staticAnalysis: "invalid" }, compiledCode: "select 1" });
  assert.throws(() => analyzeRenderedModels({ nodes: [invalid], allNodes: [invalid], sources: [], adapterType: "duckdb" }), {
    code: "INVALID_STATIC_ANALYSIS_MODE",
  });
  analyzeRenderedModels({ nodes: [invalid], allNodes: [invalid], sources: [], adapterType: "duckdb", modeOverride: "off" });
  assert.equal(invalid.inferredColumns, undefined);
});

test("honors Snowflake quoted identifier settings without changing literals or comments", () => {
  const options = {
    sql: `select "id" as "result", 'lower' as literal from "orders" -- "lower"`,
    mode: "strict",
    adapterType: "snowflake",
    schemaMapping: { ORDERS: { ID: "INTEGER" } },
    resourceId: "model.shop.orders",
  };
  assert.match(analyzeStaticQuery(options).failures[0], /Unknown column/);
  const result = analyzeStaticQuery({ ...options, snowflakeIgnoreCase: true });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(
    result.columns.map((column) => column.schemaType),
    ["int", "string"],
  );
});

test("infers seed types with custom quoting, escapes and embedded line breaks", () => {
  const seed = resource("seed", {
    resourceType: "seed",
    rawCode: "\uFEFFid;label;observed;amount;empty\r\n1;'it\\'s; fine\r\nnext';2025-01-01T12:30:00;1e2;\r\n2;'quoted';2025-01-02 10:00:00;2.5;\r\n",
    config: { field_delimiter: ";", quote: "'", escape: "\\" },
  });
  const mapping = schemaMappingForResources({ nodes: [seed], sources: [], inferSeeds: true });
  assert.deepEqual(mapping.seed, { id: "BIGINT", label: "VARCHAR", observed: "TIMESTAMP", amount: "DECIMAL(38, 9)", empty: "VARCHAR" });
  const doubled = resource("doubled", {
    resourceType: "seed",
    rawCode: 'id,name\n1,"a""b"\n',
    config: {},
  });
  assert.deepEqual(schemaMappingForResources({ nodes: [doubled], sources: [], inferSeeds: true }).doubled, { id: "BIGINT", name: "VARCHAR" });
  for (const config of [{ delimiter: "::" }, { quote: "" }, { escape: "xx" }]) {
    assert.throws(() => schemaMappingForResources({ nodes: [{ ...seed, config, inferredColumns: undefined }], sources: [], inferSeeds: true }), {
      code: "INVALID_SEED_CSV",
    });
  }
});

test("combines declared, inferred and warehouse schemas according to resource type", () => {
  const columns = [{ name: "id", dataType: "INTEGER" }, { name: "declared" }];
  const inferredColumns = [
    { name: "id", dataType: "BIGINT" },
    { name: "computed", dataType: "BOOLEAN" },
  ];
  const table = resource("table", { columns, inferredColumns });
  const incremental = resource("incremental", { columns, inferredColumns, config: { materialized: "incremental" } });
  const snapshot = resource("snapshot", { columns, inferredColumns, resourceType: "snapshot" });
  const local = resource("local", { columns, inferredColumns, config: { schemaOrigin: "local" } });
  const ephemeral = resource("inline", { columns, inferredColumns, config: { materialized: "ephemeral", schemaOrigin: "local" } });
  const source = resource("raw", { resourceType: "source", identifier: "raw", columns, config: {} });
  const nodes = [table, incremental, snapshot, local, ephemeral];
  const remoteColumns = new Map(
    [...nodes, source].map((node) => [
      node.uniqueId,
      [
        { name: "id", type: "SMALLINT" },
        { name: "remote", type: "DATE" },
      ],
    ]),
  );
  const mapping = schemaMappingForResources({ nodes, sources: [source], remoteColumns, defaultDatabase: "warehouse", defaultSchema: "public" });
  const expected = { id: "BIGINT", declared: "unknown", computed: "BOOLEAN" };
  assert.deepEqual(mapping.warehouse.public.table, expected);
  assert.deepEqual(mapping.warehouse.public.incremental, { ...expected, remote: "DATE" });
  assert.deepEqual(mapping.warehouse.public.snapshot, { ...expected, remote: "DATE" });
  assert.deepEqual(mapping.warehouse.public.local, { id: "INTEGER", declared: "unknown" });
  assert.deepEqual(mapping.warehouse.public.__dbt__cte__inline, expected);
  assert.deepEqual(mapping.warehouse.public.raw, { id: "SMALLINT", remote: "DATE" });
  assert.deepEqual(schemaMappingForResources({ nodes: [], sources: [source] }).raw, { id: "INTEGER", declared: "unknown" });
});

test("reports an unsupported adapter once per project and fails strict models", (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  const first = resource("first", { config: { staticAnalysis: "baseline" }, compiledCode: "select 1" });
  const second = resource("second", { config: { staticAnalysis: "baseline" }, compiledCode: "select 2" });
  const seed = resource("seed", { resourceType: "seed", config: {} });
  const options = { nodes: [first, second, seed], allNodes: [first, second, seed], sources: [], adapterType: "unsupported" };
  analyzeRenderedModels(options);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /not supported.*baseline analysis is skipped/);
  assert.throws(
    () => analyzeRenderedModels({ ...options, modeOverride: "strict" }),
    (error) => error.code === "STATIC_ANALYSIS_FAILED" && /model.shop.first/.test(error.message) && /model.shop.second/.test(error.message),
  );
  assert.equal(warnings.length, 1);
  analyzeRenderedModels({ ...options, modeOverride: "off" });
  assert.equal(warnings.length, 1);
});

test("uses remote schemas for incremental resources and skips non-model analysis outputs", () => {
  const incremental = resource("incremental", {
    config: { materialized: "incremental", staticAnalysis: "strict" },
    compiledCode: "select remote_id from incremental",
  });
  const snapshot = resource("snapshot", {
    resourceType: "snapshot",
    config: { materialized: "snapshot", staticAnalysis: "strict" },
    compiledCode: "select remote_id from snapshot",
  });
  const metricView = resource("metric_view", {
    config: { materialized: "metric_view", staticAnalysis: "strict" },
    compiledCode: "select missing from metric_view",
  });
  const singularTest = resource("singular_test", {
    resourceType: "test",
    config: { staticAnalysis: "strict" },
    compiledCode: "select 1 as assertion",
  });
  const empty = resource("empty", { compiledCode: "" });
  const skipped = resource("analysis", { resourceType: "analysis", compiledCode: "select missing" });
  const sourceInNodes = resource("embedded_source", { resourceType: "source", compiledCode: "select missing" });
  const nodes = [incremental, snapshot, metricView, singularTest, empty, skipped, sourceInNodes];
  const remoteColumns = new Map([incremental, snapshot].map((node) => [node.uniqueId, [{ name: "remote_id", type: "BIGINT" }]]));

  analyzeRenderedModels({
    nodes,
    allNodes: nodes,
    sources: [],
    adapterType: "duckdb",
    remoteColumns,
  });

  assert.deepEqual(incremental.inferredColumns, [{ name: "remote_id", dataType: "bigint" }]);
  assert.deepEqual(snapshot.inferredColumns, [{ name: "remote_id", dataType: "bigint" }]);
  assert.equal(metricView.inferredColumns, undefined);
  assert.equal(singularTest.inferredColumns, undefined);
  assert.equal(empty.inferredColumns, undefined);
  assert.equal(skipped.inferredColumns, undefined);
  assert.equal(sourceInNodes.inferredColumns, undefined);
});

test("treats remote source metadata as authoritative only when present", () => {
  const source = resource("raw_orders", {
    resourceType: "source",
    identifier: "raw_orders",
    config: { schemaOrigin: "remote" },
    columns: [{ name: "declared_id", dataType: "INTEGER" }],
  });
  assert.deepEqual(schemaMappingForResources({ nodes: [], sources: [source], remoteColumns: new Map([[source.uniqueId, []]]) }), {});
  assert.deepEqual(schemaMappingForResources({ nodes: [], sources: [source] }).raw_orders, { declared_id: "INTEGER" });
  assert.deepEqual(
    schemaMappingForResources({ nodes: [], sources: [source], remoteColumns: new Map([[source.uniqueId, [{ name: "warehouse_id", type: "BIGINT" }]]]) })
      .raw_orders,
    { warehouse_id: "BIGINT" },
  );
});

test("analyzes warehouse aliases with the corresponding SQL dialect", () => {
  for (const [alias, dialect, sql] of [
    ["starburst", "trino", "select id from orders union all select id from orders"],
    ["lakecompute", "duckdb", "select * exclude status from orders"],
  ]) {
    const options = { sql, mode: "strict", resourceId: "model.shop.orders", schemaMapping };
    const result = analyzeStaticQuery({ ...options, adapterType: alias });
    assert.deepEqual(result, analyzeStaticQuery({ ...options, adapterType: dialect }));
    assert.deepEqual(result.failures, []);
    assert.equal(result.columns[0].name, "id");
  }
});

test("reports unsupported multi-statement SQL in queries and rendered models", () => {
  const sql = "select 1 as id; select 2 as id";
  const expected = 'SQL construct "multi-statement" is not supported by strict analysis';
  assert.deepEqual(analyze(sql), { columns: [], failures: [expected] });
  const model = resource("orders", { compiledCode: sql });
  assert.throws(
    () => analyzeRenderedModels({ nodes: [model], allNodes: [model], sources: [], adapterType: "duckdb" }),
    (error) => error.code === "STATIC_ANALYSIS_FAILED" && error.message.includes(expected),
  );
});

test("defaults rendered models to baseline analysis when no mode is configured", () => {
  const model = resource("orders", { config: { materialized: "table" }, compiledCode: "select missing" });
  const options = { nodes: [model], allNodes: [model], sources: [], adapterType: "duckdb" };
  assert.doesNotThrow(() => analyzeRenderedModels(options));
  assert.throws(() => analyzeRenderedModels({ ...options, modeOverride: "strict" }), {
    code: "STATIC_ANALYSIS_FAILED",
    message: /Unknown column/,
  });
});
