import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildOsiDocument } from "../dist/project/osi.js";
import { discoverOsiResources } from "../dist/project/osi-input.js";

const modelNodes = [
  { resourceType: "model", name: "orders_model", packageName: "demo", alias: "orders", database: "warehouse", schema: "public", version: 2 },
  { resourceType: "model", name: "customers_model", packageName: "demo", alias: "customers", database: "warehouse", schema: "public" },
];

async function withProject(run, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-osi-"));
  const project = { root, config: { name: "demo", osiPaths: options.osiPaths ?? ["models/osi"] } };
  try {
    await run(project);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeDocument(root, relativePath, document) {
  const filePath = path.join(root, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, typeof document === "string" ? document : JSON.stringify(document));
  return filePath;
}

function sourceDocument(overrides = {}) {
  return {
    version: "0.1.1",
    semantic_model: {
      name: "sales",
      description: "Sales reporting",
      relationships: [{ from: "orders", to: "customers", from_columns: ["customer_id"], to_columns: ["id"] }],
      datasets: [
        {
          name: "orders",
          source: '"warehouse".public.orders',
          label: "Orders",
          agg_time_dimension: "ordered_at",
          fields: [
            { name: "order_id", expression: "order_id", description: "Order key" },
            { name: "customer_id", expression: { dialects: [{ dialect: "ANSI_SQL", expression: "customer_id" }] } },
            { name: "amount", expression: { sql: "(amount)" }, label: "Order amount" },
            { name: "ordered_at", expression: "ordered_at", dimension: { is_time: true } },
          ],
          primary_key: ["order_id"],
        },
        {
          name: "customers",
          source: "warehouse.public.customers",
          fields: [
            { name: "id", expression: "id" },
            { name: "email", expression: "email" },
          ],
          primary_key: ["id"],
          unique_keys: [["email"]],
        },
      ],
      metrics: [
        { name: "revenue", expression: "SUM(orders.amount)", description: "Gross revenue" },
        { name: "distinct_orders", expression: "COUNT(DISTINCT orders.order_id)" },
        { name: "conversion", expression: "SUM(orders.amount) / COUNT(*)" },
        { name: "unsupported", expression: "ROUND(SUM(orders.amount), 2)" },
      ],
      ...overrides,
    },
  };
}

test("converts parenthesized aggregates and ratios with quoted SQL", async () => {
  await withProject(async (project) => {
    const document = sourceDocument({
      metrics: [
        { name: "wrapped", expression: " (((SUM(amount)))) " },
        { name: "ratio", expression: "((SUM(amount)) / (COUNT(DISTINCT order_id)))" },
        { name: "quoted", expression: "SUM(CASE WHEN status = 'a/b' THEN amount ELSE 0 END)" },
        { name: "percentile", expression: "PERCENTILE_DISC(0.9) WITHIN GROUP (ORDER BY amount)" },
      ],
    });
    await writeDocument(project.root, "models/osi/sales.json", document);
    const { metrics } = await discoverOsiResources(project, modelNodes);
    assert.deepEqual(
      metrics.map(({ name, definition }) => [name, definition]),
      [
        ["wrapped", { agg: "sum", expr: "amount" }],
        ["ratio__numerator", { agg: "sum", expr: "amount" }],
        ["ratio__denominator", { agg: "count_distinct", expr: "order_id" }],
        ["ratio", { numerator: "ratio__numerator", denominator: "ratio__denominator" }],
        ["quoted", { agg: "sum", expr: "CASE WHEN status = 'a/b' THEN amount ELSE 0 END" }],
        ["percentile", { agg: "percentile", expr: "amount", percentile: 90, percentile_type: "discrete" }],
      ],
    );
  });
});

test("keeps escaped quotes and parentheses inside aggregate expressions", async () => {
  await withProject(async (project) => {
    const expressions = [
      "CASE WHEN status = 'O''Brien )' THEN amount ELSE 0 END",
      String.raw`CASE WHEN status = 'a\'b)' THEN amount ELSE 0 END`,
      'COALESCE("amount)", amount)',
    ];
    await writeDocument(
      project.root,
      "models/osi/quoted.json",
      sourceDocument({
        metrics: expressions.map((expression, index) => ({
          name: `quoted_${index}`,
          expression: `((SUM(${expression})))`,
        })),
      }),
    );
    const { metrics } = await discoverOsiResources(project, modelNodes);
    assert.deepEqual(
      metrics.map(({ definition }) => definition),
      expressions.map((expression) => ({ agg: "sum", expr: expression })),
    );
  });
});

test("reports compound expressions that cannot be represented as OSI aggregates", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(String(message)));
  await withProject(async (project) => {
    const document = sourceDocument({
      metrics: [
        { name: "sum_and_max", expression: "SUM(amount) + MAX(amount)" },
        { name: "chained_ratio", expression: "SUM(amount) / COUNT(*) / MAX(amount)" },
        { name: "compound_denominator", expression: "SUM(amount) / (COUNT(*) + MAX(amount))" },
        { name: "compound_percentile", expression: "PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY amount) + MAX(amount)" },
        { name: "unknown_constructor", expression: "constructor(amount)" },
        { name: "unknown_prototype", expression: "__proto__(amount)" },
        { name: "quoted", expression: "SUM(CASE WHEN status = 'a) / (b' THEN amount ELSE 0 END)" },
        { name: "ratio", expression: "(SUM(amount)) / (COUNT(*))" },
      ],
    });
    await writeDocument(project.root, "models/osi/sales.json", document);
    const { metrics } = await discoverOsiResources(project, modelNodes);
    assert.deepEqual(
      metrics.map(({ name }) => name),
      ["quoted", "ratio__numerator", "ratio__denominator", "ratio"],
    );
    assert.equal(warnings.length, 6);
    for (const name of ["sum_and_max", "chained_ratio", "compound_denominator", "compound_percentile", "unknown_constructor", "unknown_prototype"]) {
      assert.ok(warnings.some((message) => message.includes(name)));
    }
  });
});

test("resolves alternate relationship names and metrics by their field expressions", async () => {
  await withProject(async (project) => {
    const document = sourceDocument({
      label: "Sales",
      relationships: [{ from_dataset: "orders", to_dataset: "customers", from_columns: ["customer_id"], to_columns: ["id"] }],
      metrics: [
        { name: "average_amount", expression: "AVG((amount))" },
        { name: "customer_count", expression: "COUNT(DISTINCT customers.email)" },
        { name: "row_count", expression: "COUNT(*)" },
        { name: "median_amount", expression: "PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY orders.amount)" },
      ],
    });
    await writeDocument(project.root, "models/osi/sales.json", document);
    const { semanticModels, metrics } = await discoverOsiResources(project, modelNodes);
    assert.equal(semanticModels[0].entities.find(({ name }) => name === "customer_id").type, "foreign");
    assert.equal(semanticModels[1].label, "Sales");
    assert.deepEqual(
      metrics.map(({ semanticModelName, label, definition }) => [semanticModelName, label, definition]),
      [
        ["orders", "Orders", { agg: "average", expr: "(amount)" }],
        ["customers", undefined, { agg: "count_distinct", expr: "customers.email" }],
        ["orders", "Orders", { agg: "count", expr: "*" }],
        ["orders", "Orders", { agg: "percentile", expr: "orders.amount", percentile: 50, percentile_type: "continuous" }],
      ],
    );
  });
});

test("reports malformed and incomplete dataset identifiers", async () => {
  for (const source of ['ware"house".public.orders', "ware[house].public.orders", "public.orders"]) {
    await withProject(async (project) => {
      const document = sourceDocument({ datasets: [{ name: "orders", source }] });
      const filePath = await writeDocument(project.root, "models/osi/invalid.json", document);
      await assert.rejects(discoverOsiResources(project, modelNodes), (error) => error.code === "INVALID_OSSIE_SOURCE" && error.filePath === filePath);
    });
  }
});

test("propagates OSI directory errors other than missing paths", { skip: process.platform === "win32" }, async () => {
  await withProject(async (project) => {
    await symlink("loop", path.join(project.root, "loop"), "dir");
    await assert.rejects(discoverOsiResources({ ...project, config: { ...project.config, osiPaths: ["loop"] } }, modelNodes), { code: "ELOOP" });
  });
});

test("discovers Ossie datasets, keys, relationships, and supported aggregate metrics", async () => {
  await withProject(async (project) => {
    const filePath = await writeDocument(project.root, "models/osi/sales.json", sourceDocument());
    const { semanticModels, metrics } = await discoverOsiResources(project, modelNodes);
    assert.equal(semanticModels.length, 2);
    assert.equal(semanticModels[0].path, "models/osi/sales.json");
    assert.deepEqual(semanticModels[0].fqn, ["demo", "models", "osi", "orders"]);
    assert.equal(semanticModels[0].modelName, "orders_model");
    assert.equal(semanticModels[0].modelVersion, 2);
    assert.equal(semanticModels[0].description, "Sales reporting");
    assert.equal(semanticModels[0].label, "Orders");
    assert.equal(semanticModels[0].aggTimeDimension, "ordered_at");
    assert.deepEqual(
      semanticModels[0].entities.map(({ name, type }) => ({ name, type })),
      [
        { name: "order_id", type: "primary" },
        { name: "customer_id", type: "foreign" },
      ],
    );
    assert.deepEqual(
      semanticModels[0].dimensions.map(({ name, type }) => ({ name, type })),
      [
        { name: "amount", type: "categorical" },
        { name: "ordered_at", type: "time" },
      ],
    );
    assert.equal(semanticModels[0].dimensions[0].expr, "(amount)");
    assert.equal(semanticModels[0].dimensions[0].label, "Order amount");
    assert.equal(semanticModels[1].entities[1].type, "unique");

    assert.deepEqual(
      metrics.map(({ name, type }) => [name, type]),
      [
        ["revenue", "simple"],
        ["distinct_orders", "simple"],
        ["conversion__numerator", "simple"],
        ["conversion__denominator", "simple"],
        ["conversion", "ratio"],
      ],
    );
    assert.deepEqual(metrics[0].definition, { agg: "sum", expr: "orders.amount" });
    assert.deepEqual(metrics[1].definition, { agg: "count_distinct", expr: "orders.order_id" });
    assert.equal(metrics[0].semanticModelName, "orders");
    assert.equal(metrics[0].description, "Gross revenue");
    assert.equal(metrics[4].dependencyNames.length, 2);
    assert.ok(metrics.every((metric) => metric.path === "models/osi/sales.json"));
    assert.ok(filePath.endsWith("models/osi/sales.json"));
  });
});

test("preserves labels and expressions on Ossie entity fields", async () => {
  await withProject(async (project) => {
    const document = sourceDocument({ metrics: [] });
    const fields = document.semantic_model.datasets[0].fields;
    Object.assign(fields[0], { expression: "CAST(order_id AS BIGINT)", label: "Order identifier" });
    Object.assign(fields[1], { description: "Customer reference", label: "Customer" });
    await writeDocument(project.root, "models/osi/entities.json", document);
    const { semanticModels } = await discoverOsiResources(project, modelNodes);
    assert.deepEqual(semanticModels[0].entities, [
      { name: "order_id", type: "primary", expr: "CAST(order_id AS BIGINT)", description: "Order key", label: "Order identifier" },
      { name: "customer_id", type: "foreign", description: "Customer reference", label: "Customer" },
    ]);
  });
});

test("accepts version 0.1.0, object or list semantic models, ANSI expressions, and ignored paths", async () => {
  await withProject(async (project) => {
    await writeFile(path.join(project.root, ".dbtignore"), "models/osi/ignored/\n");
    const document = sourceDocument();
    document.version = "0.1.0";
    document.semantic_model.datasets = [document.semantic_model.datasets[0]];
    document.semantic_model.relationships = [];
    document.semantic_model.metrics = [
      {
        name: "ratio",
        expression: {
          dialects: [
            { dialect: "ansi_sql", expression: "SUM(amount) / COUNT(*)" },
            { dialect: "OTHER", expression: "not selected" },
          ],
        },
      },
    ];
    await writeDocument(project.root, "models/osi/finance/sales.json", document);
    await writeDocument(project.root, "models/osi/ignored/skip.json", sourceDocument());
    await writeDocument(project.root, "models/osi/.hidden/skip.json", sourceDocument());
    await writeDocument(project.root, "models/osi/node_modules/skip.json", sourceDocument());
    const result = await discoverOsiResources(
      { ...project, config: { ...project.config, osiPaths: ["models/osi", "models/osi/finance", "models/osi/ignored", "missing"] } },
      modelNodes,
    );
    assert.deepEqual(
      result.semanticModels.map(({ name }) => name),
      ["orders"],
    );
    assert.deepEqual(
      result.metrics.map(({ name }) => name),
      ["ratio__numerator", "ratio__denominator", "ratio"],
    );
  });
});

test("discovers arrays of semantic models and handles escaped relation identifiers", async () => {
  await withProject(async (project) => {
    const document = {
      version: "0.1.1",
      semantic_model: [
        { name: "quoted_database", agg_time_dimension: "observed_at", datasets: [{ name: "first", source: "`ware``house`.public.orders", fields: [] }] },
        { name: "bracket_database", datasets: [{ name: "second", source: "[warehouse].[public].[customers]", fields: [] }] },
      ],
    };
    const customModels = [
      { resourceType: "model", name: "orders", packageName: "demo", alias: "orders", database: "ware`house", schema: "public" },
      { resourceType: "model", name: "customers", packageName: "demo", alias: "customers", database: "warehouse", schema: "public" },
    ];
    await writeDocument(project.root, "models/osi/multiple.json", document);
    const result = await discoverOsiResources(project, customModels);
    assert.deepEqual(
      result.semanticModels.map(({ name, modelName, aggTimeDimension }) => [name, modelName, aggTimeDimension]),
      [
        ["first", "orders", "observed_at"],
        ["second", "customers", undefined],
      ],
    );
  });

  await withProject(async (project) => {
    const filePath = path.join(project.root, "models/osi/not-a-directory");
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "not a directory");
    const result = await discoverOsiResources({ ...project, config: { ...project.config, osiPaths: ["models/osi/not-a-directory"] } }, modelNodes);
    assert.deepEqual(result, { semanticModels: [], metrics: [] });
  });
});

test("reports invalid Ossie documents with their source file", async () => {
  const invalidDocuments = [
    ["{", "INVALID_OSSIE_DOCUMENT"],
    ["[]", "INVALID_OSSIE_DOCUMENT"],
    [JSON.stringify({ version: "2.0.0", semantic_model: { name: "sales", datasets: [{}] } }), "UNSUPPORTED_OSSIE_VERSION"],
    [JSON.stringify({ version: "0.1.1", semantic_model: [] }), "INVALID_OSSIE_DOCUMENT"],
    [
      JSON.stringify({ version: "0.1.1", semantic_model: { name: "bad__name", datasets: [{ name: "orders", source: "warehouse.public.orders" }] } }),
      "INVALID_OSSIE_SEMANTIC_MODEL",
    ],
    [JSON.stringify({ version: "0.1.1", semantic_model: { name: "sales", datasets: [] } }), "INVALID_OSSIE_SEMANTIC_MODEL"],
  ];
  for (const [source, code] of invalidDocuments) {
    await withProject(async (project) => {
      const filePath = await writeDocument(project.root, "models/osi/bad.json", source);
      await assert.rejects(discoverOsiResources(project, modelNodes), (error) => error.code === code && error.filePath === filePath);
    });
  }
});

test("validates dataset relations, field names, expressions, keys, and relationships", async () => {
  const cases = [
    [{ name: "sales", datasets: [{ source: "warehouse.public.orders", fields: [] }] }, "INVALID_OSSIE_DOCUMENT"],
    [{ name: "sales", datasets: [{ name: "orders" }] }, "INVALID_OSSIE_DOCUMENT"],
    [{ name: "sales", datasets: [{ name: "orders", source: "warehouse..orders" }] }, "INVALID_OSSIE_SOURCE"],
    [{ name: "sales", datasets: [{ name: "orders", source: '"warehouse.public.orders' }] }, "INVALID_OSSIE_SOURCE"],
    [{ name: "sales", datasets: [{ name: "orders", source: "warehouse.public.orders", fields: [{ expression: "id" }] }] }, "INVALID_OSSIE_DOCUMENT"],
    [
      { name: "sales", datasets: [{ name: "orders", source: "warehouse.public.orders", fields: [{ name: "id", expression: { dialects: [] } }] }] },
      "INVALID_OSSIE_EXPRESSION",
    ],
    [{ name: "sales", datasets: [{ name: "orders", source: "warehouse.public.orders", fields: [], unique_keys: [[]] }] }, "INVALID_OSSIE_DATASET"],
    [{ name: "sales", datasets: [{ name: "orders", source: "warehouse.public.orders", fields: [], primary_key: ["missing"] }] }, "INVALID_OSSIE_DATASET"],
    [
      {
        name: "sales",
        datasets: [{ name: "orders", source: "warehouse.public.orders", fields: [{ name: "id", expression: "id" }] }],
        relationships: [{ from: "orders", to: "absent", from_columns: ["id"], to_columns: ["id"] }],
      },
      "INVALID_OSSIE_RELATIONSHIP",
    ],
    [
      {
        name: "sales",
        datasets: [{ name: "orders", source: "warehouse.public.orders", fields: [{ name: "id", expression: "id" }] }],
        relationships: [{ from: "orders", to: "orders", from_columns: [], to_columns: [] }],
      },
      "INVALID_OSSIE_RELATIONSHIP",
    ],
    [
      {
        name: "sales",
        datasets: [{ name: "orders", source: "warehouse.public.orders", fields: [{ name: "id", expression: "id" }] }],
        relationships: [{ from: "orders", to: "orders", from_columns: ["id"], to_columns: ["missing"] }],
      },
      "INVALID_OSSIE_RELATIONSHIP",
    ],
  ];
  for (const [semanticModel, code] of cases) {
    await withProject(async (project) => {
      const filePath = await writeDocument(project.root, "models/osi/input.json", { version: "0.1.1", semantic_model: semanticModel });
      await assert.rejects(discoverOsiResources(project, modelNodes), (error) => error.code === code && error.filePath === filePath);
    });
  }

  await withProject(async (project) => {
    const filePath = await writeDocument(project.root, "models/osi/input.json", sourceDocument());
    const duplicateNode = { ...modelNodes[0], name: "also_orders" };
    await assert.rejects(
      discoverOsiResources(project, [modelNodes[0], duplicateNode, modelNodes[1]]),
      (error) => error.code === "OSSIE_MODEL_AMBIGUOUS" && error.filePath === filePath,
    );
  });
  await withProject(async (project) => {
    const filePath = await writeDocument(project.root, "models/osi/input.json", sourceDocument());
    await assert.rejects(discoverOsiResources(project, [modelNodes[1]]), (error) => error.code === "OSSIE_MODEL_NOT_FOUND" && error.filePath === filePath);
  });
});

test("converts semantic manifest fields, entity links, filtered metrics, ratios, and issue cases", () => {
  const semanticModels = [
    {
      name: "orders",
      node_relation: { relation_name: "warehouse.public.orders" },
      description: "Order records",
      entities: [
        { name: "order_id", type: "primary", expr: "id", label: "Order" },
        { name: "customer_id", type: "foreign", expr: "customer_id" },
        { name: "natural_key", type: "natural" },
      ],
      dimensions: [
        { name: "created_at", type: "time", datatype: "timestamp", description: "Creation time" },
        { name: "region", expr: "region_code", type: "categorical" },
      ],
      measures: [{ name: "amount", expr: "net_amount", description: "Net amount" }],
    },
    {
      name: "customers",
      node_relation: { relation_name: "warehouse.public.customers" },
      entities: [
        { name: "customer_id", type: "primary", expr: "id" },
        { name: "email", type: "unique" },
      ],
    },
  ];
  const metrics = [
    {
      name: "revenue",
      unique_id: "metric.demo.revenue",
      package_name: "demo",
      type: "simple",
      description: "Revenue",
      datatype: "NUMBER",
      filter: { where_filters: [{ where_sql_template: "{{ Dimension('is_valid') }} = TRUE" }] },
      type_params: {
        metric_aggregation_params: { agg: "sum", semantic_model: "orders", expr: "amount", filter: "region = 'west'" },
        measure: { name: "amount", filter: "amount > 0" },
      },
    },
    {
      name: "count_rows",
      unique_id: "metric.demo.count_rows",
      package_name: "demo",
      type: "simple",
      type_params: { metric_aggregation_params: { agg: "count", semantic_model: "orders", expr: "*" } },
    },
    {
      name: "distinct_customers",
      unique_id: "metric.demo.distinct_customers",
      package_name: "demo",
      type: "simple",
      type_params: { metric_aggregation_params: { agg: "count_distinct", semantic_model: "orders", expr: "customer_id" } },
    },
    {
      name: "minimum",
      unique_id: "metric.demo.minimum",
      package_name: "demo",
      type: "simple",
      filter: {
        where_filters: [
          { where_sql_template: "{{ TimeDimension('created_at', 'month').grain('quarter') }} IS NOT NULL" },
          { where_sql_template: "{{ Entity('customer_id', entity_path=['orders']) }} IS NOT NULL" },
          { where_sql_template: "{{ Metric('previous_orders') }} > 0" },
          { where_sql_template: "{{ Other('value') }} = 1" },
        ],
      },
      type_params: { metric_aggregation_params: { agg: "min", semantic_model: "orders", expr: "amount" } },
    },
    {
      name: "maximum",
      unique_id: "metric.demo.maximum",
      package_name: "demo",
      type: "simple",
      type_params: { metric_aggregation_params: { agg: "max", semantic_model: "orders", expr: "amount + 1" } },
    },
    {
      name: "average",
      unique_id: "metric.demo.average",
      package_name: "demo",
      type: "simple",
      type_params: { metric_aggregation_params: { agg: "average", semantic_model: "orders", expr: "amount" } },
    },
    {
      name: "boolean_sum",
      unique_id: "metric.demo.boolean_sum",
      package_name: "demo",
      type: "simple",
      type_params: { metric_aggregation_params: { agg: "sum_boolean", semantic_model: "orders", expr: "is_active", filter: "active" } },
    },
    {
      name: "median",
      unique_id: "metric.demo.median",
      package_name: "demo",
      type: "simple",
      type_params: { metric_aggregation_params: { agg: "median", semantic_model: "orders", expr: "amount" } },
    },
    {
      name: "p95",
      unique_id: "metric.demo.p95",
      package_name: "demo",
      type: "simple",
      type_params: {
        metric_aggregation_params: {
          agg: "percentile",
          semantic_model: "orders",
          expr: "amount",
          agg_params: { percentile: 95, use_discrete_percentile: true },
        },
      },
    },
    {
      name: "rate",
      unique_id: "metric.demo.rate",
      package_name: "demo",
      type: "ratio",
      type_params: { numerator: { name: "revenue" }, denominator: { name: "count_rows" } },
    },
    {
      name: "cumulative_revenue",
      unique_id: "metric.demo.cumulative_revenue",
      package_name: "demo",
      type: "cumulative",
      type_params: { cumulative_type_params: { metric: { name: "revenue" } } },
    },
    {
      name: "double_rate",
      unique_id: "metric.demo.double_rate",
      package_name: "demo",
      type: "derived",
      type_params: { expr: "r + r", metrics: [{ name: "rate", alias: "r" }] },
    },
    { name: "private", unique_id: "metric.demo.private", type: "simple", type_params: { is_private: true } },
    { name: "conversion", type: "conversion" },
  ];
  const result = buildOsiDocument({ semantic_models: semanticModels, metrics });
  assert.equal(result.document.version, "0.1.1");
  const semanticModel = result.document.semantic_model[0];
  assert.equal(semanticModel.datasets[0].source, "warehouse.public.orders");
  assert.deepEqual(semanticModel.datasets[0].primary_key, ["id"]);
  assert.equal(semanticModel.datasets[0].fields[0].expression.dialects[0].expression, "id");
  assert.equal(semanticModel.datasets[0].fields.find(({ name }) => name === "created_at").dimension.is_time, true);
  assert.deepEqual(semanticModel.relationships, [
    { name: "orders__customers__customer_id", from: "orders", to: "customers", from_columns: ["customer_id"], to_columns: ["id"] },
  ]);
  const converted = new Map(semanticModel.metrics.map((metric) => [metric.name, metric.expression.dialects[0].expression]));
  assert.equal(converted.get("revenue"), "SUM(CASE WHEN ((is_valid = TRUE) AND (amount > 0)) AND (region = 'west') THEN orders.amount END)");
  assert.equal(converted.get("count_rows"), "COUNT(*)");
  assert.equal(converted.get("distinct_customers"), "COUNT(DISTINCT orders.customer_id)");
  assert.match(converted.get("minimum"), /MIN\(CASE WHEN/);
  assert.match(converted.get("minimum"), /created_at__quarter IS NOT NULL/);
  assert.match(converted.get("minimum"), /orders__customer_id IS NOT NULL/);
  assert.match(converted.get("minimum"), /previous_orders > 0/);
  assert.match(converted.get("minimum"), /\{\{ Other\('value'\) \}\} = 1/);
  assert.equal(converted.get("maximum"), "MAX(amount + 1)");
  assert.equal(converted.get("average"), "AVG(orders.amount)");
  assert.equal(converted.get("boolean_sum"), "SUM(CASE WHEN (active) AND orders.is_active THEN 1 ELSE 0 END)");
  assert.equal(converted.get("median"), "PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY orders.amount)");
  assert.equal(converted.get("p95"), "PERCENTILE_DISC(0.95) WITHIN GROUP (ORDER BY orders.amount)");
  assert.equal(converted.get("rate"), "(SUM(CASE WHEN ((is_valid = TRUE) AND (amount > 0)) AND (region = 'west') THEN orders.amount END)) / (COUNT(*))");
  assert.equal(converted.get("cumulative_revenue"), converted.get("revenue"));
  assert.equal(
    converted.get("double_rate"),
    "((SUM(CASE WHEN ((is_valid = TRUE) AND (amount > 0)) AND (region = 'west') THEN orders.amount END)) / (COUNT(*))) + ((SUM(CASE WHEN ((is_valid = TRUE) AND (amount > 0)) AND (region = 'west') THEN orders.amount END)) / (COUNT(*)))",
  );
  assert.deepEqual(result.issues, [
    { code: "NATURAL_ENTITY_DROPPED", elementName: "natural_key" },
    { code: "CUMULATIVE_SEMANTICS_LOSS", elementName: "cumulative_revenue" },
    { code: "PRIVATE_METRIC_DROPPED", elementName: "private" },
    { code: "CONVERSION_METRIC_DROPPED", elementName: "conversion" },
  ]);
});

test("reports unsupported Ossie conversions, invalid metric inputs, and missing sources", () => {
  assert.throws(
    () => buildOsiDocument({ semantic_models: [{ name: "orders" }], metrics: [] }),
    (error) => error.code === "INVALID_OSSIE_SEMANTIC_MODEL",
  );
  assert.throws(
    () => buildOsiDocument({ semantic_models: [], metrics: [{ name: "unsupported", type: "custom" }] }),
    (error) => error.code === "UNSUPPORTED_OSSIE_METRIC_TYPE",
  );
  assert.throws(
    () => buildOsiDocument({ semantic_models: [], metrics: [{ name: "unsupported_aggregation", type: "simple" }] }),
    (error) => error.code === "UNSUPPORTED_OSSIE_AGGREGATION",
  );
  assert.throws(
    () => buildOsiDocument({ semantic_models: [], metrics: [{ name: "broken_ratio", type: "ratio", type_params: {} }] }),
    (error) => error.code === "INVALID_OSSIE_METRIC",
  );
  assert.throws(
    () => buildOsiDocument({ semantic_models: [], metrics: [{ name: "missing_input", type: "cumulative", type_params: {} }] }),
    (error) => error.code === "INVALID_OSSIE_METRIC",
  );
  assert.throws(
    () => buildOsiDocument({ semantic_models: [], metrics: [{ name: "unknown", type: "ratio", type_params: { numerator: "absent", denominator: "absent" } }] }),
    (error) => error.code === "METRIC_REFERENCE_NOT_FOUND",
  );
  assert.throws(
    () =>
      buildOsiDocument({
        semantic_models: [],
        metrics: [
          { name: "cycle_a", unique_id: "a", package_name: "demo", type: "cumulative", type_params: { metric: "cycle_b" } },
          { name: "cycle_b", unique_id: "b", package_name: "demo", type: "cumulative", type_params: { metric: "cycle_a" } },
        ],
      }),
    (error) => error.code === "METRIC_CYCLE",
  );
});

test("renders filtered row counts and continuous percentiles", () => {
  const simple = (name, aggregation, filter) => ({
    name,
    unique_id: `metric.demo.${name}`,
    type: "simple",
    ...(filter ? { filter } : {}),
    type_params: {
      metric_aggregation_params: { semantic_model: "orders", ...aggregation },
    },
  });
  const manifest = {
    semantic_models: [
      {
        name: "orders",
        node_relation: { relation_name: "warehouse.public.orders" },
      },
    ],
    metrics: [
      simple("paid_count", { agg: "count", expr: "*" }, "status = 'paid'"),
      simple("active_count", { agg: "sum_boolean", expr: "active" }),
      simple("p50", {
        agg: "percentile",
        expr: "amount",
        agg_params: { percentile: 50 },
      }),
    ],
  };
  const metrics = buildOsiDocument(manifest).document.semantic_model[0].metrics;
  assert.deepEqual(
    metrics.map((metric) => metric.expression.dialects[0].expression),
    [
      "COUNT(CASE WHEN status = 'paid' THEN 1 END)",
      "SUM(CASE WHEN orders.active THEN 1 ELSE 0 END)",
      "PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY orders.amount)",
    ],
  );
  for (const percentile of [0, -1, 101, Number.NaN]) {
    assert.throws(
      () =>
        buildOsiDocument({
          ...manifest,
          metrics: [
            simple("invalid", {
              agg: "percentile",
              expr: "amount",
              agg_params: { percentile },
            }),
          ],
        }),
      {
        code: "INVALID_OSSIE_METRIC",
      },
    );
  }
});

test("preserves incomplete filter calls and handles escaped quotes", () => {
  const filters = ["{{ Dimension('unclosed' }} = 1", "{{ Dimension }} = 1", "{{ Dimension('status', note='o\\'hare') }} = 1"];
  const manifest = {
    semantic_models: [
      {
        name: "orders",
        node_relation: { relation_name: "warehouse.public.orders" },
      },
    ],
    metrics: filters.map((filter, index) => ({
      name: `metric_${index}`,
      unique_id: `metric.demo.metric_${index}`,
      type: "simple",
      filter: { where_filters: [{ where_sql_template: filter }] },
      type_params: {
        metric_aggregation_params: {
          agg: "sum",
          semantic_model: "orders",
          expr: "amount",
        },
      },
    })),
  };
  const metrics = buildOsiDocument(manifest).document.semantic_model[0].metrics;
  assert.deepEqual(
    metrics.map((metric) => metric.expression.dialects[0].expression),
    [
      "SUM(CASE WHEN {{ Dimension('unclosed' }} = 1 THEN orders.amount END)",
      "SUM(CASE WHEN {{ Dimension }} = 1 THEN orders.amount END)",
      "SUM(CASE WHEN status = 1 THEN orders.amount END)",
    ],
  );
});
