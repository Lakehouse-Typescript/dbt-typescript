import assert from "node:assert/strict";
import test from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { findSavedQuery, metricFlowCatalog, planDimensionValuesQuery, planMetricFlowQuery, savedQueryRequest } from "../dist/metricflow/planner.js";

function fixture() {
  const modelId = "model.analytics.orders";
  const semanticModel = {
    name: "orders",
    uniqueId: "semantic_model.analytics.orders",
    resourceType: "semantic_model",
    packageName: "analytics",
    modelName: "orders",
    modelPackageName: "analytics",
    modelUniqueId: modelId,
    description: "Orders",
    aggTimeDimension: "ordered_at",
    entities: [],
    measures: [{ name: "net_amount", agg: "sum", expr: "net_amount" }],
    dimensions: [
      { name: "status", type: "categorical", expr: "status" },
      { name: "ordered_at", type: "time", expr: "ordered_at" },
    ],
    config: {},
    tags: [],
    meta: {},
    enabled: true,
    dependsOn: [modelId],
  };
  const metric = {
    name: "revenue",
    uniqueId: "metric.analytics.revenue",
    resourceType: "metric",
    packageName: "analytics",
    type: "simple",
    semanticModelName: "orders",
    definition: { type_params: { measure: "net_amount" } },
    config: {},
    tags: [],
    meta: {},
    enabled: true,
    dependencyNames: [{ kind: "measure", name: "net_amount" }],
    dependsOn: [semanticModel.uniqueId],
  };
  const node = {
    name: "orders",
    uniqueId: modelId,
    resourceType: "model",
    packageName: "analytics",
    database: "analytics",
    schema: "main",
    alias: "orders",
    columns: [
      { name: "net_amount", dataType: "DOUBLE" },
      { name: "status", dataType: "VARCHAR" },
      { name: "ordered_at", dataType: "TIMESTAMP" },
    ],
  };
  const discovered = {
    nodes: [node],
    disabledNodes: [],
    semanticModels: [semanticModel],
    metrics: [metric],
    savedQueries: [],
  };
  const quote = (value) => `"${value.replaceAll('"', '""')}"`;
  const adapter = {
    type: "duckdb",
    quote,
    renderRelation: ({ database, schema, identifier }) => [database, schema, identifier].filter(Boolean).map(quote).join("."),
  };
  return { discovered, adapter, metric, semanticModel };
}

function addMetric(discovered, base, name, type, definition) {
  const metric = { ...base, name, uniqueId: "metric.analytics." + name, type, definition, dependencyNames: [], dependsOn: [base.uniqueId] };
  discovered.metrics.push(metric);
  return metric;
}

test("combines metrics from several models with nullable dimension keys", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  for (const [name, measure] of [
    ["expenses", "cost"],
    ["refunds", "refund"],
  ]) {
    const modelId = `model.analytics.${name}`;
    const semanticId = `semantic_model.analytics.${name}`;
    discovered.nodes.push({ ...discovered.nodes[0], name, uniqueId: modelId, alias: name });
    discovered.semanticModels.push({
      ...semanticModel,
      name,
      uniqueId: semanticId,
      modelName: name,
      modelUniqueId: modelId,
      dependsOn: [modelId],
      measures: [{ name: measure, agg: "sum", expr: measure }],
    });
    discovered.metrics.push({
      ...metric,
      name: measure,
      uniqueId: `metric.analytics.${measure}`,
      semanticModelName: name,
      definition: { type_params: { measure } },
      dependencyNames: [{ kind: "measure", name: measure }],
      dependsOn: [semanticId],
    });
  }
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table orders(status varchar, net_amount double); insert into orders values ('open', 10), (null, 2);" +
        "create table expenses(status varchar, cost double); insert into expenses values ('closed', 4), (null, 3);" +
        "create table refunds(status varchar, refund double); insert into refunds values ('closed', 5), ('open', 6);",
    );
    const request = { metrics: ["revenue", "cost", "refund"], groupBy: ["status"], where: [], orderBy: ["status"] };
    const plan = planMetricFlowQuery(request, discovered, adapter);
    assert.match(plan.sql, /FULL OUTER JOIN/);
    assert.match(plan.sql, /COALESCE/);
    const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
    assert.deepEqual(rows, [
      ["closed", null, 4, 5],
      ["open", 10, null, 6],
      [null, 2, 3, null],
    ]);
    const filtered = planMetricFlowQuery({ ...request, where: ["{{ Dimension('status') }} = 'open'"] }, discovered, adapter);
    assert.deepEqual((await connection.runAndReadAll(filtered.sql)).getRowsJS(), [["open", 10, null, 6]]);
    const scalar = planMetricFlowQuery({ ...request, groupBy: [], orderBy: [] }, discovered, adapter);
    assert.match(scalar.sql, /CROSS JOIN/);
    assert.deepEqual((await connection.runAndReadAll(scalar.sql)).getRowsJS(), [[12, 7, 11]]);
    const limited = planMetricFlowQuery({ ...request, limit: 2 }, discovered, adapter);
    assert.match(limited.sql, /ORDER BY "status" ASC\nLIMIT 2$/);
    assert.equal((await connection.runAndReadAll(limited.sql)).getRowsJS().length, 2);
    for (const limit of [-1, 1.5]) {
      assert.throws(() => planMetricFlowQuery({ ...request, limit }, discovered, adapter), { code: "CLI_USAGE" });
    }
    const bounded = planMetricFlowQuery({ ...request, startTime: "2025-01-01", endTime: "2025-01-31" }, discovered, adapter);
    assert.equal((bounded.sql.match(/>= '2025-01-01'/g) ?? []).length, 3);
    assert.equal((bounded.sql.match(/<= '2025-01-31'/g) ?? []).length, 3);
    discovered.semanticModels[1].aggTimeDimension = undefined;
    assert.throws(() => planMetricFlowQuery({ ...request, startTime: "2025-01-01" }, discovered, adapter), {
      code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
    });
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("resolves qualified metrics and prefers the package of a derived metric", () => {
  const { discovered, adapter, metric } = fixture();
  const other = { ...metric, uniqueId: "metric.finance.revenue", packageName: "finance" };
  discovered.metrics.push(other);
  const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRIC_AMBIGUOUS" });
  for (const name of ["analytics.revenue", "finance.revenue"]) {
    assert.match(planMetricFlowQuery({ ...request, metrics: [name] }, discovered, adapter).sql, /SUM\(/);
  }
  const derived = addMetric(discovered, metric, "adjusted", "derived", { expr: "revenue * 2", input_metrics: ["revenue"] });
  assert.match(planMetricFlowQuery({ ...request, metrics: [derived.name] }, discovered, adapter).sql, /\* 2/);
  assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["unknown.revenue"] }, discovered, adapter), { code: "METRIC_NOT_FOUND" });
});

test("joins metrics used in filters by entity and without grouping", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  const request = { metrics: ["revenue"], groupBy: ["status"], orderBy: [] };
  for (const [reference, join] of [
    ["Metric('revenue', group_by=['customer'])", /LEFT JOIN \(/],
    ["Metric('revenue')", /CROSS JOIN \(/],
  ]) {
    const plan = planMetricFlowQuery({ ...request, where: [`{{ ${reference} }} > 10`] }, discovered, adapter);
    assert.match(plan.sql, join);
    assert.match(plan.sql, /"mf_group_by_metric_0"\."revenue" > 10/);
  }
  metric.definition.filter = "{{ Metric('revenue') }} > 0";
  assert.throws(() => planMetricFlowQuery({ ...request, where: [] }, discovered, adapter), { code: "METRIC_FILTER_CYCLE" });
  delete metric.definition.filter;
  assert.throws(() => planMetricFlowQuery({ ...request, where: ["{{ Metric('revenue', group_by=['bad name']) }} > 0"] }, discovered, adapter), {
    code: "INVALID_METRICFLOW_FILTER",
  });
});

test("rejects Metric filter references that are unavailable to the query", () => {
  const { discovered, adapter } = fixture();
  const request = { metrics: ["revenue"], groupBy: [], orderBy: [] };
  for (const [filter, code] of [
    ["{{ Metric('missing_metric') }} > 0", "METRIC_NOT_FOUND"],
    ["{{ Metric('revenue' }} > 0", "INVALID_METRICFLOW_FILTER"],
  ]) {
    assert.throws(() => planMetricFlowQuery({ ...request, where: [filter] }, discovered, adapter), { code }, filter);
  }
});

test("executes entity and metric filters for simple and cumulative metrics", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "3 days" });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table main.orders(customer_id integer, status varchar, net_amount double, ordered_at timestamp);" +
        "insert into main.orders values (1, 'open', 10, '2025-01-01'), (2, 'open', 20, '2025-01-02'), (1, 'closed', 5, '2025-01-03');" +
        "create table main.time_spine as select cast(day as date) as date_day from generate_series(date '2025-01-01', date '2025-01-03', interval 1 day) as dates(day)",
    );
    const simple = planMetricFlowQuery(
      { metrics: ["revenue"], groupBy: [], where: ["{{ Entity('customer') }} = 1", "{{ Metric('revenue') }} > 10"], orderBy: [] },
      discovered,
      adapter,
    );
    assert.deepEqual(
      (await connection.runAndReadAll(simple.sql)).getRowsJS().map(([value]) => Number(value)),
      [15],
    );
    const cumulative = planMetricFlowQuery(
      {
        metrics: ["rolling"],
        groupBy: ["metric_time__day"],
        where: ["{{ Entity('customer') }} = 1", "{{ TimeDimension('metric_time', 'day') }} >= '2025-01-01'"],
        orderBy: ["metric_time__day"],
      },
      discovered,
      adapter,
    );
    const rows = (await connection.runAndReadAll(`select cast(metric_time__day as varchar), rolling from (${cumulative.sql}) order by 1`)).getRowsJS();
    assert.deepEqual(
      rows.map(([day, value]) => [day, Number(value)]),
      [
        ["2025-01-01 00:00:00", 10],
        ["2025-01-02 00:00:00", 10],
        ["2025-01-03 00:00:00", 15],
      ],
    );
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("reports missing and ambiguous entities in filters", () => {
  const { discovered, adapter, semanticModel } = fixture();
  const request = { metrics: ["revenue"], groupBy: [], orderBy: [] };
  assert.throws(() => planMetricFlowQuery({ ...request, where: ["{{ Entity('customer') }} = 1"] }, discovered, adapter), {
    code: "ENTITY_NOT_FOUND",
  });
  semanticModel.entities.push({ name: "customer", type: "foreign", expr: "customer_id" });
  addJoinModel(
    discovered,
    semanticModel,
    "customers",
    [{ name: "customer", type: "primary", expr: "id" }],
    [{ name: "country", type: "categorical", expr: "country" }],
  );
  const joined = { ...request, groupBy: ["customer__country"] };
  assert.throws(() => planMetricFlowQuery({ ...joined, where: ["{{ Entity('customer') }} = 1"] }, discovered, adapter), {
    code: "ENTITY_AMBIGUOUS",
  });
  assert.match(planMetricFlowQuery({ ...joined, where: ["{{ Entity('orders__customer') }} = 1"] }, discovered, adapter).sql, /customer_id/);
});

test("builds conversions from measures and validates their configuration", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  const conversion = addMetric(discovered, metric, "converted_count", "conversion", {
    base_measure: "net_amount",
    conversion_measure: "converted",
    entity: "customer",
    calculation: "conversions",
    constant_properties: { status: "status" },
  });
  const request = { metrics: ["converted_count"], groupBy: [], where: [], orderBy: [] };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /mf_base_events/);
  assert.match(plan.sql, /__mf_constant_0_base/);
  const valid = conversion.definition;
  for (const [changes, code] of [
    [{ calculation: "other" }, "INVALID_METRIC"],
    [{ entity: "" }, "INVALID_METRIC"],
    [{ constant_properties: [{ base_property: "status" }] }, "INVALID_METRIC"],
    [{ conversion_measure: "missing" }, "METRIC_MEASURE_NOT_FOUND"],
  ]) {
    conversion.definition = { ...valid, ...changes };
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code });
  }
  conversion.definition = { ...valid, base_metric: "ratio" };
  addMetric(discovered, metric, "ratio", "ratio", { numerator: "revenue", denominator: "revenue" });
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "UNSUPPORTED_CONVERSION_INPUT" });
});

test("plans conversions with semi additive inputs and constant properties", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max", window_groupings: ["customer"] };
  const converted = addMetric(discovered, metric, "converted", "simple", {
    type_params: { measure: "converted" },
    non_additive_dimension: { name: "ordered_at", window_choice: "min", window_groupings: ["customer"] },
  });
  addMetric(discovered, metric, "conversion", "conversion", {
    base_metric: "revenue",
    conversion_metric: converted.name,
    entity: "customer",
    window: "7 days",
    constant_properties: [{ base_property: "status", conversion_property: "status" }],
  });
  const plan = planMetricFlowQuery({ metrics: ["conversion"], groupBy: ["status", "ordered_at"], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /mf_base_opportunity_latest/);
  assert.match(plan.sql, /mf_conversion.*latest/s);
  assert.match(plan.sql, /__mf_constant_0_base/);
  assert.match(plan.sql, /INTERVAL/);
  assert.equal(plan.dataflow.length, 2);
});

test("combines conversion metrics in ratios and derived expressions", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  addMetric(discovered, metric, "conversion", "conversion", {
    base_measure: "net_amount",
    conversion_measure: "converted",
    entity: "customer",
    window: "7 days",
  });
  addMetric(discovered, metric, "conversion_ratio", "ratio", { numerator: "conversion", denominator: "revenue" });
  const derived = addMetric(discovered, metric, "conversion_value", "derived", {
    expr: "converted + revenue",
    input_metrics: [{ name: "conversion", alias: "converted" }, { name: "revenue" }],
  });
  const request = { groupBy: ["status"], where: [], orderBy: [], limit: 3 };
  for (const name of ["conversion_ratio", "conversion_value"]) {
    const plan = planMetricFlowQuery({ ...request, metrics: [name] }, discovered, adapter);
    assert.match(plan.sql, /mf_base_events/);
    assert.match(plan.sql, /FULL OUTER JOIN/);
    assert.match(plan.sql, /LIMIT 3$/);
  }
  derived.definition.input_metrics[0].offset_window = "1 day";
  assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["conversion_value"] }, discovered, adapter), {
    code: "UNSUPPORTED_CONVERSION_OFFSET",
  });
});

test("applies separate conversion input filters and fill values", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  metric.definition.type_params.fill_nulls_with = 0;
  const converted = addMetric(discovered, metric, "converted", "simple", {
    type_params: { measure: "net_amount", fill_nulls_with: 2 },
  });
  addMetric(discovered, metric, "conversion", "conversion", {
    base_metric: { name: "revenue", filter: "{{ Dimension('status') }} = 'open'" },
    conversion_metric: { name: converted.name, filter: "{{ Dimension('status') }} = 'paid'" },
    entity: "customer",
    filter: "{{ Dimension('status') }} != 'deleted'",
    calculation: "conversion_rate",
  });
  for (const groupBy of [[], ["status"]]) {
    const plan = planMetricFlowQuery({ metrics: ["conversion"], groupBy, where: [], orderBy: [] }, discovered, adapter);
    const [base, conversion] = plan.sql.split('"mf_conversion_events" AS (');
    assert.match(base, /'open'/);
    assert.doesNotMatch(base, /'paid'/);
    assert.match(conversion, /'paid'/);
    assert.match(base, /'deleted'/);
    assert.match(conversion, /'deleted'/);
    assert.match(plan.sql, /COALESCE\(SUM\(.*?, 0\)/);
    assert.match(plan.sql, /COALESCE\(.*?, 2\)/);
  }
});

test("validates semi additive dimensions and time spine options", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
  for (const setting of [
    { name: "status", window_choice: "max" },
    { name: "ordered_at", window_choice: "median" },
    { name: "ordered_at", window_choice: "max", window_groupings: "customer" },
    { name: "ordered_at", window_choice: "max", window_groupings: [null] },
    { name: "ordered_at", window_choice: "max", window_groupings: ["unknown"] },
  ]) {
    metric.definition.non_additive_dimension = setting;
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_NON_ADDITIVE_DIMENSION" });
  }
  delete metric.definition.non_additive_dimension;
  metric.definition.join_to_timespine = "yes";
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_METRIC" });
});

test("validates limits for semi-additive metrics", () => {
  const { discovered, adapter, metric } = fixture();
  metric.definition.non_additive_dimension = {
    name: "ordered_at",
    window_choice: "max",
  };
  const request = {
    metrics: ["revenue"],
    groupBy: ["status"],
    where: [],
    orderBy: [],
  };
  assert.match(planMetricFlowQuery({ ...request, limit: 0 }, discovered, adapter).sql, /LIMIT 0$/);
  for (const limit of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => planMetricFlowQuery({ ...request, limit }, discovered, adapter), { code: "CLI_USAGE" });
  }
});

test("plans derived metrics with aliases and filtered inputs", () => {
  const { discovered, adapter, metric } = fixture();
  addMetric(discovered, metric, "adjusted", "derived", {
    type_params: { expr: "gross * 2", input_metrics: [{ name: "revenue", alias: "gross", filter: "{{ Dimension('status') }} = 'open'" }] },
  });
  const plan = planMetricFlowQuery({ metrics: ["adjusted"], groupBy: ["status"], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /SUM\(CASE WHEN .* THEN "mf_source"\."net_amount" ELSE NULL END\)/);
  assert.match(plan.sql, /\* 2/);
  assert.match(plan.sql, /'open'/);
  assert.equal(plan.dataflow[0].measure, "net_amount");
});

test("propagates filters through nested ratio and derived metrics", () => {
  const { discovered, adapter, metric } = fixture();
  addMetric(discovered, metric, "ratio", "ratio", {
    numerator: { name: "revenue", filter: "{{ Dimension('status') }} = 'open'" },
    denominator: "revenue",
  });
  addMetric(discovered, metric, "adjusted", "derived", {
    expr: "ratio * 2",
    input_metrics: [{ name: "ratio", filter: "{{ Dimension('status') }} != 'cancelled'" }],
  });
  const plan = planMetricFlowQuery({ metrics: ["adjusted"], groupBy: ["status"], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /'open'/);
  assert.match(plan.sql, /'cancelled'/);
  assert.match(plan.sql, /NULLIF/);
  assert.match(plan.sql, /\* 2/);
});

test("propagates filters to cumulative and conversion inputs", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  addMetric(discovered, metric, "total", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "conversion", "conversion", { base_metric: "revenue", conversion_metric: "revenue", entity: "customer" });
  for (const name of ["total", "conversion"]) {
    addMetric(discovered, metric, `filtered_${name}`, "derived", {
      expr: "filtered * 2",
      input_metrics: [{ name, alias: "filtered", filter: "{{ Dimension('status') }} = 'open'" }],
    });
    const plan = planMetricFlowQuery({ metrics: [`filtered_${name}`], groupBy: ["metric_time__day", "status"], where: [], orderBy: [] }, discovered, adapter);
    assert.match(plan.sql, /'open'/, name);
    assert.match(plan.sql, /\* 2/, name);
  }
});

test("resolves derived metric references and rejects undeclared expressions", () => {
  const { discovered, adapter, metric } = fixture();
  const derived = addMetric(discovered, metric, "derived", "derived", {
    expr: "{{ Metric('revenue') }} + gross * 2",
    input_metrics: [{ name: "revenue", alias: "gross" }],
  });
  const request = { metrics: ["derived"], groupBy: [], where: [], orderBy: [] };
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /SUM\(.*\).*\+.*SUM\(.*\).*\* 2/);
  for (const expression of ["{{ Metric('missing') }}", "{{ Dimension('status') }}"]) {
    derived.definition.expr = expression;
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_METRIC_EXPRESSION" });
  }
});

test("executes grouped ratios and filtered derived metrics against DuckDB", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.measures.push({ name: "order_count", agg: "count", expr: "id" });
  addMetric(discovered, metric, "order_count", "simple", { type_params: { measure: "order_count" } });
  addMetric(discovered, metric, "average_order", "ratio", { numerator: "revenue", denominator: "order_count" });
  addMetric(discovered, metric, "adjusted", "derived", {
    expr: "average_order * 2",
    input_metrics: [{ name: "average_order", filter: "{{ Dimension('status') }} = 'open'" }],
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table main.orders(id integer, status varchar, net_amount double); insert into main.orders values (1, 'open', 10), (2, 'open', 20), (3, 'paid', 40)",
    );
    const request = { metrics: ["average_order", "adjusted"], groupBy: ["status"], where: [], orderBy: ["status"] };
    const plan = planMetricFlowQuery(request, discovered, adapter);
    const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
    assert.deepEqual(
      rows.map(([status, average, adjusted]) => [status, Number(average), adjusted === null ? null : Number(adjusted)]),
      [
        ["open", 15, 30],
        ["paid", 40, null],
      ],
    );
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("executes cumulative metrics across dates with missing orders", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "3 days" });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table main.orders(id integer, status varchar, net_amount double, ordered_at timestamp); insert into main.orders values (1, 'open', 10, '2025-01-01'), (2, 'open', 20, '2025-01-03'); create table main.time_spine as select cast(day as date) as date_day from generate_series(date '2025-01-01', date '2025-01-03', interval 1 day) as dates(day)",
    );
    const plan = planMetricFlowQuery({ metrics: ["rolling"], groupBy: ["metric_time__day"], where: [], orderBy: ["metric_time__day"] }, discovered, adapter);
    const rows = (await connection.runAndReadAll(`select cast(metric_time__day as varchar), rolling from (${plan.sql}) order by 1`)).getRowsJS();
    assert.deepEqual(
      rows.map(([day, value]) => [day, Number(value)]),
      [
        ["2025-01-01 00:00:00", 10],
        ["2025-01-02 00:00:00", 10],
        ["2025-01-03 00:00:00", 30],
      ],
    );
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("attributes conversions to matching opportunities within the window", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.dimensions.push({ name: "event_type", type: "categorical", expr: "event_type" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  metric.definition.filter = "{{ Dimension('event_type') }} = 'base'";
  addMetric(discovered, metric, "converted", "simple", {
    type_params: { measure: "converted" },
    filter: "{{ Dimension('event_type') }} = 'conversion'",
  });
  addMetric(discovered, metric, "conversion_rate", "conversion", {
    base_metric: "revenue",
    conversion_metric: "converted",
    entity: "customer",
    window: "7 days",
    constant_properties: [{ base_property: "status", conversion_property: "status" }],
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(id integer, customer_id integer, status varchar, event_type varchar, net_amount double, ordered_at timestamp);
      insert into main.orders values
      (1, 1, 'open', 'base', 1, '2025-01-01'),
      (2, 1, 'paid', 'base', 1, '2025-01-02'),
      (3, 2, 'open', 'base', 1, '2025-01-01'),
      (4, 3, 'open', 'base', 1, '2025-01-01'),
      (5, 1, 'paid', 'conversion', 0, '2025-01-03'),
      (6, 1, 'open', 'conversion', 0, '2025-01-04'),
      (7, 2, 'open', 'conversion', 0, '2025-01-10')`);
    const plan = planMetricFlowQuery({ metrics: ["conversion_rate"], groupBy: ["status"], where: [], orderBy: ["status"] }, discovered, adapter);
    const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
    assert.deepEqual(
      rows.map(([status, rate]) => [status, Number(rate)]),
      [
        ["open", 1 / 3],
        ["paid", 1],
      ],
    );
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("reports cyclic metrics, duplicate aliases, and invalid offsets", () => {
  const { discovered, adapter, metric } = fixture();
  addMetric(discovered, metric, "cycle", "derived", { expr: "cycle", input_metrics: ["cycle"] });
  addMetric(discovered, metric, "duplicates", "derived", {
    expr: "a",
    input_metrics: [
      { name: "revenue", alias: "a" },
      { name: "revenue", alias: "a" },
    ],
  });
  addMetric(discovered, metric, "offset", "derived", {
    expr: "revenue",
    input_metrics: [{ name: "revenue", offset_window: "1 day", offset_to_grain: "month" }],
  });
  const request = (name) => ({ metrics: [name], groupBy: [], where: [], orderBy: [] });
  for (const [name, code] of [
    ["cycle", "METRIC_DEPENDENCY_CYCLE"],
    ["duplicates", "DUPLICATE_METRIC_INPUT_ALIAS"],
    ["offset", "INVALID_METRIC_WINDOW"],
  ]) {
    assert.throws(
      () => planMetricFlowQuery(request(name), discovered, adapter),
      (error) => error.code === code,
    );
  }
});

test("plans conversion metrics and validates conversion settings", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  addMetric(discovered, metric, "converted", "simple", { type_params: { measure: "converted" } });
  addMetric(discovered, metric, "conversion_rate", "conversion", {
    base_metric: "revenue",
    conversion_metric: "converted",
    entity: "customer",
    window: "7 days",
    constant_properties: [{ base_property: "status", conversion_property: "status" }],
  });
  const plan = planMetricFlowQuery({ metrics: ["conversion_rate"], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /JOIN/);
  assert.match(plan.sql, /customer_id/);
  assert.equal(plan.dataflow.length, 2);
  addMetric(discovered, metric, "invalid_conversion", "conversion", { base_metric: "revenue" });
  assert.throws(
    () => planMetricFlowQuery({ metrics: ["invalid_conversion"], groupBy: [], where: [], orderBy: [] }, discovered, adapter),
    (error) => error.code === "INVALID_METRIC",
  );
});

test("joins a foreign entity to a primary entity for dimensions", () => {
  const { discovered, adapter, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "foreign", expr: "customer_id" });
  const customerId = "model.analytics.customers";
  discovered.nodes.push({ ...discovered.nodes[0], name: "customers", alias: "customers", uniqueId: customerId });
  discovered.semanticModels.push({
    ...semanticModel,
    name: "customers",
    uniqueId: "semantic_model.analytics.customers",
    modelName: "customers",
    modelUniqueId: customerId,
    entities: [{ name: "customer", type: "primary", expr: "id" }],
    dimensions: [{ name: "country", type: "categorical", expr: "country" }],
    measures: [],
  });
  const plan = planMetricFlowQuery({ metrics: ["revenue"], groupBy: ["customer__country"], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /JOIN/);
  assert.match(plan.sql, /"customers"/);
  assert.match(plan.sql, /"country"/);
});

function addJoinModel(discovered, template, name, entities, dimensions) {
  const modelId = `model.analytics.${name}`;
  const node = { ...discovered.nodes[0], name, alias: name, uniqueId: modelId };
  delete node.database;
  discovered.nodes.push(node);
  const model = {
    ...template,
    name,
    uniqueId: `semantic_model.analytics.${name}`,
    modelName: name,
    modelUniqueId: modelId,
    entities,
    dimensions,
    measures: [],
    dependsOn: [modelId],
  };
  discovered.semanticModels.push(model);
  return model;
}

test("executes a two-hop semantic join while retaining unmatched orders", async () => {
  const { discovered, adapter, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.entities = [{ name: "customer", type: "foreign", expr: "customer_id" }];
  addJoinModel(
    discovered,
    semanticModel,
    "customers",
    [
      { name: "customer", type: "unique", expr: "id" },
      { name: "country", type: "foreign", expr: "country_id" },
    ],
    [],
  );
  addJoinModel(
    discovered,
    semanticModel,
    "countries",
    [{ name: "country", type: "natural", expr: "id" }],
    [{ name: "region", type: "categorical", expr: "region" }],
  );
  const plan = planMetricFlowQuery({ metrics: ["revenue"], groupBy: ["region"], where: [], orderBy: [] }, discovered, adapter);
  assert.equal((plan.sql.match(/LEFT JOIN/g) ?? []).length, 2);
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table orders(customer_id int, net_amount double); insert into orders values (1, 10), (2, 20), (3, 5);" +
        "create table customers(id int, country_id int); insert into customers values (1, 8), (2, 9);" +
        "create table countries(id int, region varchar); insert into countries values (8, 'EU'), (9, 'US');",
    );
    const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
    assert.deepEqual(
      rows.sort((a, b) => (a[0] === null ? 1 : b[0] === null ? -1 : a[0].localeCompare(b[0]))),
      [
        ["EU", 10],
        ["US", 20],
        [null, 5],
      ],
    );
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("a direct semantic join ignores ambiguity in an unrelated model", () => {
  const { discovered, adapter, semanticModel } = fixture();
  semanticModel.entities = [
    { name: "customer", type: "foreign", expr: "customer_id" },
    { name: "supplier", type: "foreign", expr: "supplier_id" },
  ];
  addJoinModel(
    discovered,
    semanticModel,
    "unrelated",
    [
      { name: "customer", type: "primary" },
      { name: "supplier", type: "unique" },
    ],
    [],
  );
  addJoinModel(discovered, semanticModel, "customers", [{ name: "customer", type: "primary", expr: "id" }], [{ name: "region", type: "categorical" }]);
  const plan = planMetricFlowQuery({ metrics: ["revenue"], groupBy: ["region"], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /"customers"/);
  assert.doesNotMatch(plan.sql, /"unrelated"/);
});

test("rejects ambiguous and unsafe semantic join paths", () => {
  const request = { metrics: ["revenue"], groupBy: ["region"], where: [], orderBy: [] };
  const setup = () => {
    const state = fixture();
    state.semanticModel.entities = [
      { name: "customer", type: "foreign", expr: "customer_id" },
      { name: "supplier", type: "foreign", expr: "supplier_id" },
    ];
    return state;
  };
  {
    const { discovered, adapter, semanticModel } = setup();
    addJoinModel(discovered, semanticModel, "countries", [{ name: "country", type: "foreign" }], [{ name: "region", type: "categorical" }]);
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "DIMENSION_JOIN_NOT_AVAILABLE" });
  }
  {
    const { discovered, adapter, semanticModel } = setup();
    addJoinModel(
      discovered,
      semanticModel,
      "countries",
      [
        { name: "customer", type: "primary" },
        { name: "supplier", type: "unique" },
        { name: "country", type: "natural" },
      ],
      [{ name: "region", type: "categorical" }],
    );
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "AMBIGUOUS_SEMANTIC_JOIN" });
    const catalog = metricFlowCatalog(discovered, ["revenue"]);
    assert.ok(catalog.semanticModels.some((model) => model.name === "orders"));
    assert.ok(!catalog.semanticModels.some((model) => model.name === "countries"));
  }
  {
    const { discovered, adapter, semanticModel } = setup();
    for (const name of ["customer", "supplier"]) {
      addJoinModel(
        discovered,
        semanticModel,
        name,
        [
          { name, type: "primary" },
          { name: "country", type: "foreign" },
        ],
        [],
      );
    }
    addJoinModel(discovered, semanticModel, "countries", [{ name: "country", type: "primary" }], [{ name: "region", type: "categorical" }]);
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "AMBIGUOUS_SEMANTIC_JOIN" });
  }
});

test("skips unnamed entities and limits semantic joins to two hops", () => {
  const { discovered, adapter, semanticModel } = fixture();
  semanticModel.entities = [
    { type: "foreign", expr: "legacy_id" },
    { name: "customer", type: "foreign", expr: "customer_id" },
  ];
  addJoinModel(
    discovered,
    semanticModel,
    "customers",
    [
      { name: "customer", type: "primary", expr: "id" },
      { name: "country", type: "foreign", expr: "country_id" },
    ],
    [],
  );
  addJoinModel(
    discovered,
    semanticModel,
    "countries",
    [
      { name: "country", type: "primary", expr: "id" },
      { name: "continent", type: "foreign", expr: "continent_id" },
    ],
    [{ name: "country_name", type: "categorical", expr: "name" }],
  );
  addJoinModel(
    discovered,
    semanticModel,
    "continents",
    [{ name: "continent", type: "primary", expr: "id" }],
    [{ name: "continent_name", type: "categorical", expr: "name" }],
  );
  const request = {
    metrics: ["revenue"],
    groupBy: ["country_name"],
    where: [],
    orderBy: [],
  };
  const sql = planMetricFlowQuery(request, discovered, adapter).sql;
  assert.equal((sql.match(/LEFT JOIN/g) ?? []).length, 2);
  assert.match(sql, /"countries"/);
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["continent_name"] }, discovered, adapter), {
    code: "DIMENSION_JOIN_NOT_AVAILABLE",
  });
});

test("rejects equally reachable dimensions and missing joined model sources", () => {
  const { discovered, adapter, semanticModel } = fixture();
  semanticModel.entities = [{ name: "customer", type: "foreign", expr: "customer_id" }];
  for (const name of ["customers", "customer_details"]) {
    addJoinModel(
      discovered,
      semanticModel,
      name,
      [{ name: "customer", type: "primary", expr: "id" }],
      [{ name: "segment", type: "categorical", expr: "segment" }],
    );
  }
  const request = { metrics: ["revenue"], groupBy: ["segment"], where: [], orderBy: [] };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "DIMENSION_AMBIGUOUS" });
  discovered.nodes = discovered.nodes.filter((node) => node.name !== "customers");
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["customers__segment"] }, discovered, adapter), {
    code: "SEMANTIC_MODEL_MODEL_NOT_FOUND",
  });
});

test("plans non additive metrics using the latest time per group", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max", window_groupings: ["customer"] };
  const plan = planMetricFlowQuery({ metrics: ["revenue"], groupBy: ["status"], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /MAX\(/);
  assert.match(plan.sql, /JOIN/);
  metric.definition.non_additive_dimension.window_groupings = ["missing"];
  assert.throws(
    () => planMetricFlowQuery({ metrics: ["revenue"], groupBy: [], where: [], orderBy: [] }, discovered, adapter),
    (error) => error.code === "INVALID_NON_ADDITIVE_DIMENSION",
  );
});

test("plans an aggregated metric query with dimensions, filters, time bounds, ordering, and limit", () => {
  const { discovered, adapter } = fixture();
  const plan = planMetricFlowQuery(
    {
      metrics: ["revenue"],
      groupBy: ["status"],
      where: ["{{ Dimension('status') }} = 'open'"],
      startTime: "2026-01-01",
      endTime: "2026-01-31",
      orderBy: ["-revenue"],
      limit: 10,
    },
    discovered,
    adapter,
  );

  assert.match(plan.sql, /SELECT[\s\S]*SUM\("mf_source"\."net_amount"\) AS "revenue"/);
  assert.match(plan.sql, /FROM "analytics"\."main"\."orders" AS "mf_source"/);
  assert.match(plan.sql, /WHERE \("mf_source"\."status" = 'open'\)/);
  assert.match(plan.sql, /"mf_source"\."ordered_at" >= '2026-01-01'/);
  assert.match(plan.sql, /"mf_source"\."ordered_at" <= '2026-01-31'/);
  assert.match(plan.sql, /ORDER BY "revenue" DESC\nLIMIT 10$/);
  assert.deepEqual(plan.metrics, ["revenue"]);
  assert.deepEqual(plan.groupBy, ["status"]);
  assert.deepEqual(plan.dataflow, [{ metric: "revenue", semanticModel: "orders", model: "model.analytics.orders", measure: "net_amount" }]);
});

test("plans dimension values from the selected metric's semantic model", () => {
  const { discovered, adapter } = fixture();
  const sql = planDimensionValuesQuery("status", ["revenue"], [], discovered, adapter);
  assert.match(sql, /^SELECT DISTINCT "mf_source"\."status" AS "status"/);
  assert.match(sql, /FROM "analytics"\."main"\."orders" AS "mf_source"/);
  assert.match(sql, /ORDER BY 1$/);
});

test("applies saved-query defaults and lets explicit options take precedence", () => {
  const savedQuery = {
    metricNames: ["revenue"],
    queryParams: {
      metrics: ["revenue"],
      group_by: ["status"],
      where: ["{{ Dimension('status') }} = 'open'"],
      start_time: "2026-01-01",
      end_time: "2026-01-31",
      order_by: ["-revenue"],
      limit: 5,
    },
  };
  assert.deepEqual(savedQueryRequest(savedQuery, { groupBy: ["region"], startTime: "2026-02-01", limit: 10 }), {
    metrics: ["revenue"],
    groupBy: ["region"],
    where: ["{{ Dimension('status') }} = 'open'"],
    startTime: "2026-02-01",
    endTime: "2026-01-31",
    orderBy: ["-revenue"],
    limit: 10,
  });
});

test("normalizes saved-query scalar settings and combines explicit filters", () => {
  const saved = {
    metricNames: ["fallback"],
    queryParams: {
      metrics: ["revenue", null],
      group_by: ["status", 3],
      where: "{{ Dimension('status') }} = 'open'",
      order_by: " -revenue, status, ",
      start_time: "2025-01-01",
      end_time: "2025-12-31",
      limit: 0,
    },
  };
  assert.deepEqual(savedQueryRequest(saved, { where: ["1 = 1"] }), {
    metrics: ["revenue"],
    groupBy: ["status"],
    where: ["{{ Dimension('status') }} = 'open'", "1 = 1"],
    orderBy: ["-revenue", "status"],
    startTime: "2025-01-01",
    endTime: "2025-12-31",
    limit: 0,
  });
  saved.queryParams = { metrics: [], where: [null, "a", 3, "b"], order_by: ["status", null], limit: -1 };
  assert.deepEqual(savedQueryRequest(saved, { metrics: ["explicit"], groupBy: ["region"], orderBy: ["region"], endTime: "end", limit: 2 }), {
    metrics: ["explicit"],
    groupBy: ["region"],
    where: ["a", "b"],
    orderBy: ["region"],
    endTime: "end",
    limit: 2,
  });
  saved.queryParams = { where: 42, order_by: null, limit: 1.5 };
  assert.deepEqual(savedQueryRequest(saved, {}), { metrics: ["fallback"], groupBy: [], where: [], orderBy: [] });
});

test("renders time dimensions using warehouse precision and date types", () => {
  for (const [type, dataType, grain, expected] of [
    ["bigquery", "DATE", "month", "DATE_TRUNC("],
    ["bigquery", "TIMESTAMP", "month", "TIMESTAMP_TRUNC("],
    ["clickhouse", "DateTime", "month", "toStartOfMonth("],
    ["clickhouse", "DateTime", "microsecond", "toStartOfMicrosecond("],
    ["snowflake", "TIMESTAMP", "nanosecond", "DATE_TRUNC('nanosecond'"],
  ]) {
    const { discovered, adapter, semanticModel } = fixture();
    adapter.type = type;
    semanticModel.dimensions[1].data_type = dataType;
    discovered.nodes[0].columns[2].dataType = dataType;
    const plan = planMetricFlowQuery({ metrics: ["revenue"], groupBy: [`ordered_at__${grain}`], where: [], orderBy: [] }, discovered, adapter);
    assert.ok(plan.sql.includes(expected), `${type} ${dataType} ${grain}: ${plan.sql}`);
  }
});

test("reports unavailable dimensions and unselected order-by fields", () => {
  const { discovered, adapter } = fixture();
  assert.throws(
    () => planMetricFlowQuery({ metrics: ["revenue"], groupBy: ["country"], where: [], orderBy: [] }, discovered, adapter),
    (error) => error.code === "DIMENSION_NOT_FOUND",
  );
  assert.throws(
    () => planMetricFlowQuery({ metrics: ["revenue"], groupBy: [], where: [], orderBy: ["status"] }, discovered, adapter),
    (error) => error.code === "INVALID_ORDER_BY",
  );
});

test("validates metric selection and avoids planning duplicate metric ids", () => {
  const { discovered, adapter } = fixture();
  assert.throws(() => planMetricFlowQuery({ metrics: [], groupBy: [], where: [], orderBy: [] }, discovered, adapter), { code: "CLI_USAGE" });
  assert.throws(() => planMetricFlowQuery({ metrics: ["missing"], groupBy: [], where: [], orderBy: [] }, discovered, adapter), { code: "METRIC_NOT_FOUND" });

  const plan = planMetricFlowQuery({ metrics: ["revenue", "analytics.revenue"], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
  assert.deepEqual(plan.metrics, ["revenue"]);
  assert.equal((plan.sql.match(/SUM\(/g) ?? []).length, 1);
});

test("resolves saved queries by package and reports unqualified ambiguity", () => {
  const { discovered } = fixture();
  const analyticsQuery = { name: "daily", packageName: "analytics" };
  const shopQuery = { name: "daily", packageName: "shop" };
  discovered.savedQueries = [analyticsQuery, shopQuery];

  assert.equal(findSavedQuery("shop.daily", discovered), shopQuery);
  assert.throws(() => findSavedQuery("daily", discovered), { code: "SAVED_QUERY_AMBIGUOUS" });
  assert.throws(() => findSavedQuery("missing", discovered), { code: "SAVED_QUERY_NOT_FOUND" });
});

test("plans ratio metrics from their simple inputs", () => {
  const { discovered, adapter, semanticModel } = fixture();
  semanticModel.measures.push({ name: "order_count", agg: "count", expr: "id" });
  const revenue = discovered.metrics[0];
  const orderCount = {
    ...revenue,
    name: "order_count",
    uniqueId: "metric.analytics.order_count",
    definition: { type_params: { measure: "order_count" } },
    dependencyNames: [{ kind: "measure", name: "order_count" }],
  };
  const revenuePerOrder = {
    ...revenue,
    name: "revenue_per_order",
    uniqueId: "metric.analytics.revenue_per_order",
    type: "ratio",
    definition: { numerator: "revenue", denominator: "order_count" },
    dependencyNames: [
      { kind: "metric", name: "revenue" },
      { kind: "metric", name: "order_count" },
    ],
    dependsOn: [revenue.uniqueId, orderCount.uniqueId],
  };
  discovered.metrics.push(orderCount, revenuePerOrder);

  const plan = planMetricFlowQuery({ metrics: ["revenue_per_order"], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /\(1\.0 \* \(SUM\("mf_source"\."net_amount"\)\)\) \/ NULLIF\(\(COUNT\("mf_source"\."id"\)\), 0\)/);
  assert.deepEqual(plan.dataflow.map((entry) => entry.measure).sort(), ["net_amount", "order_count"]);
});

test("combines metrics from independent semantic models with a cross join", () => {
  const { discovered, adapter, metric } = fixture();
  const customersModelId = "model.analytics.customers";
  discovered.nodes.push({
    name: "customers",
    uniqueId: customersModelId,
    resourceType: "model",
    packageName: "analytics",
    database: "analytics",
    schema: "main",
    alias: "customers",
    columns: [{ name: "id", dataType: "BIGINT" }],
  });
  discovered.semanticModels.push({
    ...discovered.semanticModels[0],
    name: "customers",
    uniqueId: "semantic_model.analytics.customers",
    modelName: "customers",
    modelUniqueId: customersModelId,
    measures: [{ name: "customer_count", agg: "count", expr: "id" }],
    dimensions: [],
    dependsOn: [customersModelId],
  });
  discovered.metrics.push({
    ...metric,
    name: "customer_count",
    uniqueId: "metric.analytics.customer_count",
    semanticModelName: "customers",
    definition: { type_params: { measure: "customer_count" } },
    dependencyNames: [{ kind: "measure", name: "customer_count" }],
    dependsOn: ["semantic_model.analytics.customers"],
  });

  const plan = planMetricFlowQuery({ metrics: ["revenue", "customer_count"], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /WITH[\s\S]*CROSS JOIN/);
  assert.match(plan.sql, /SUM\("mf_source"\."net_amount"\)/);
  assert.match(plan.sql, /COUNT\("mf_source"\."id"\)/);
  assert.equal(plan.dataflow.length, 2);
});

test("plans time-grain dimensions and time-filtered dimension values", () => {
  const { discovered, adapter } = fixture();
  const plan = planMetricFlowQuery({ metrics: ["revenue"], groupBy: ["ordered_at__month"], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /DATE_TRUNC\('month', "mf_source"\."ordered_at"\) AS "ordered_at__month"/);

  const dimensionValues = planDimensionValuesQuery("status", ["revenue"], ["{{ Dimension('status') }} = 'open'"], discovered, adapter, {
    startTime: "2026-01-01",
    endTime: "2026-01-31",
  });
  assert.match(dimensionValues, /WHERE \("mf_source"\."status" = 'open'\)/);
  assert.match(dimensionValues, /"mf_source"\."ordered_at" >= '2026-01-01'/);
  assert.match(dimensionValues, /"mf_source"\."ordered_at" <= '2026-01-31'/);
});

test("filters the semantic catalog to metric dependencies", () => {
  const { discovered } = fixture();
  discovered.semanticModels.push({
    ...discovered.semanticModels[0],
    name: "unused",
    uniqueId: "semantic_model.analytics.unused",
    modelName: "unused",
    modelUniqueId: "model.analytics.unused",
  });

  const catalog = metricFlowCatalog(discovered, ["revenue"]);
  assert.deepEqual(
    catalog.metrics.map((entry) => entry.name),
    ["revenue"],
  );
  assert.deepEqual(
    catalog.semanticModels.map((entry) => entry.name),
    ["orders"],
  );
});

test("deduplicates catalog entries and terminates when metric dependencies cycle", () => {
  const { discovered, metric, semanticModel } = fixture();
  const first = addMetric(discovered, metric, "first", "derived", { expr: "second", input_metrics: ["second"] });
  const second = addMetric(discovered, metric, "second", "derived", { expr: "first", input_metrics: ["first"] });
  delete first.semanticModelName;
  delete second.semanticModelName;
  first.dependsOn = [second.uniqueId];
  second.dependsOn = [first.uniqueId, semanticModel.uniqueId];
  const catalog = metricFlowCatalog(discovered, ["first", "first"]);
  assert.deepEqual(
    catalog.metrics.map((entry) => entry.name),
    ["first"],
  );
  assert.deepEqual(
    catalog.semanticModels.map((entry) => entry.name),
    ["orders"],
  );
});

test("normalizes percentage percentile settings before rendering adapter SQL", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.measures[0].agg = "percentile";
  const p95 = {
    ...metric,
    name: "p95_revenue",
    uniqueId: "metric.analytics.p95_revenue",
    definition: {
      type_params: { measure: "net_amount", percentile: 95, percentile_type: "continuous" },
    },
  };
  discovered.metrics = [p95];

  const plan = planMetricFlowQuery({ metrics: ["p95_revenue"], groupBy: [], where: [], orderBy: [] }, discovered, adapter);

  assert.match(plan.sql, /PERCENTILE_CONT\(0\.95\) WITHIN GROUP \(ORDER BY "mf_source"\."net_amount"\) AS "p95_revenue"/);
});

test("plans cumulative metrics at a coarser requested grain using the configured period aggregation", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.dimensions[1].time_granularity = "day";
  discovered.nodes[0].columns[2].granularity = "day";
  discovered.nodes.push({
    ...discovered.nodes[0],
    name: "time_spine",
    uniqueId: "model.analytics.time_spine",
    alias: "time_spine",
    timeSpine: { standardGranularityColumn: "date_day", customGranularities: [] },
    columns: [{ name: "date_day", dataType: "DATE", granularity: "day" }],
  });
  discovered.metrics.push({
    ...metric,
    name: "month_to_date_revenue",
    uniqueId: "metric.analytics.month_to_date_revenue",
    type: "cumulative",
    definition: {
      type_params: { input_metric: "revenue", grain_to_date: "month", period_agg: "sum" },
    },
    dependencyNames: [{ kind: "metric", name: "revenue" }],
    dependsOn: [metric.uniqueId],
  });

  const plan = planMetricFlowQuery({ metrics: ["month_to_date_revenue"], groupBy: ["metric_time__month"], where: [], orderBy: [] }, discovered, adapter);

  assert.match(plan.sql, /SUM\([^\n]*"__mf_cumulative_value"\) OVER \(PARTITION BY DATE_TRUNC\('month'/);
  assert.match(plan.sql, /"metric_time__month"/);
  assert.match(plan.sourceRelation, /time_spine/);
});

test("rejects cumulative windows without metric_time and invalid percentile values", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  discovered.metrics.push({
    ...metric,
    name: "rolling_revenue",
    uniqueId: "metric.analytics.rolling_revenue",
    type: "cumulative",
    definition: { type_params: { input_metric: "revenue", window: "7 days" } },
    dependencyNames: [{ kind: "metric", name: "revenue" }],
    dependsOn: [metric.uniqueId],
  });
  assert.throws(() => planMetricFlowQuery({ metrics: ["rolling_revenue"], groupBy: [], where: [], orderBy: [] }, discovered, adapter), {
    code: "CUMULATIVE_METRIC_TIME_REQUIRED",
  });

  semanticModel.measures[0].agg = "percentile";
  discovered.metrics = [
    {
      ...metric,
      name: "invalid_percentile",
      uniqueId: "metric.analytics.invalid_percentile",
      definition: { type_params: { measure: "net_amount", percentile: 101 } },
    },
  ];
  assert.throws(() => planMetricFlowQuery({ metrics: ["invalid_percentile"], groupBy: [], where: [], orderBy: [] }, discovered, adapter), {
    code: "INVALID_METRIC",
  });
});

function addTimeSpine(discovered, semanticModel) {
  semanticModel.dimensions[1].time_granularity = "day";
  discovered.nodes[0].columns[2].granularity = "day";
  discovered.nodes.push({
    ...discovered.nodes[0],
    name: "time_spine",
    uniqueId: "model.analytics.time_spine",
    alias: "time_spine",
    timeSpine: { standardGranularityColumn: "date_day", customGranularities: [] },
    columns: [{ name: "date_day", dataType: "DATE", granularity: "day" }],
  });
}

test("renders time-spine boundaries in BigQuery queries", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  adapter.type = "bigquery";
  metric.definition.type_params.join_to_timespine = true;
  const plan = planMetricFlowQuery(
    { metrics: ["revenue"], groupBy: ["metric_time"], where: [], orderBy: [], startTime: "2025-01-01", endTime: "2025-02-01" },
    discovered,
    adapter,
  );
  assert.match(plan.sql, /date_day" >= DATE_TRUNC\('2025-01-01', DAY\)/);
  assert.match(plan.sql, /date_day" <= DATE_TRUNC\('2025-02-01', DAY\)/);
});

test("reports time filters finer than the configured spine", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.dimensions[1].time_granularity = "hour";
  metric.definition.type_params.join_to_timespine = true;
  assert.throws(
    () =>
      planMetricFlowQuery(
        { metrics: ["revenue"], groupBy: ["metric_time"], where: ["{{ Dimension('ordered_at') }} >= '2025-01-02'"], orderBy: [] },
        discovered,
        adapter,
      ),
    { code: "TIME_SPINE_GRAIN_UNAVAILABLE", message: /hour.*finer/ },
  );
});

test("reports unsupported custom grains for cumulative and shifted metrics", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior",
    input_metrics: [{ name: "revenue", alias: "prior", offset_window: "1 day" }],
  });
  for (const name of ["rolling", "previous"]) {
    assert.throws(
      () => planMetricFlowQuery({ metrics: [name], groupBy: ["metric_time__fiscal_week"], where: [], orderBy: [] }, discovered, adapter),
      { code: "TIME_SPINE_GRAIN_UNAVAILABLE", message: /fiscal_week.*finer/ },
      name,
    );
  }
});

test("fills cumulative values across time and dimension combinations", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  metric.definition.type_params.fill_nulls_with = 0;
  addMetric(discovered, metric, "rolling", "cumulative", {
    type_params: { input_metric: "revenue", window: "7 days", join_to_timespine: true },
  });
  const request = {
    metrics: ["rolling"],
    groupBy: ["metric_time__day", "status"],
    where: ["{{ Dimension('status') }} = 'open'"],
    startTime: "2025-01-01",
    endTime: "2025-02-01",
    orderBy: ["metric_time__day"],
    limit: 3,
  };
  const { sql } = planMetricFlowQuery(request, discovered, adapter);
  assert.match(sql, /mf_dimension_values/);
  assert.match(sql, /CROSS JOIN "mf_dimension_values"/);
  assert.match(sql, /LEFT JOIN "mf_input_rows"/);
  assert.match(sql, /COALESCE\(SUM\(/);
  assert.match(sql, /mf_filtered_time_spine/);
  assert.match(sql, /IS NULL AND/);
  assert.match(sql, /ORDER BY .*\nLIMIT 3$/);
  assert.throws(() => planMetricFlowQuery({ ...request, limit: -1 }, discovered, adapter), { code: "CLI_USAGE" });
});

test("requires a compatible time spine for cumulative metrics", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addMetric(discovered, metric, "rolling", "cumulative", { type_params: { input_metric: "revenue", window: "7 days" } });
  const request = { metrics: ["rolling"], groupBy: ["metric_time__day"], where: [], orderBy: [] };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "TIME_SPINE_REQUIRED" });
  addTimeSpine(discovered, semanticModel);
  discovered.nodes[1].columns[0].granularity = "month";
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "TIME_SPINE_GRAIN_UNAVAILABLE" });
});

test("combines non additive metrics with null safe dimension joins and ordering", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max", window_groupings: ["customer"] };
  semanticModel.measures.push({ name: "order_count", agg: "count", expr: "id" }, { name: "units", agg: "sum", expr: "units" });
  addMetric(discovered, metric, "order_count", "simple", { type_params: { measure: "order_count" } });
  addMetric(discovered, metric, "units", "simple", { type_params: { measure: "units" } });
  const request = { metrics: ["revenue", "order_count", "units"], groupBy: ["status"], where: [], orderBy: ["-revenue"], limit: 5 };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /FULL OUTER JOIN/);
  assert.match(plan.sql, /COALESCE\("mf_values_0"\."status", "mf_values_1"\."status"\)/);
  assert.match(plan.sql, /IS NULL AND .*IS NULL/);
  assert.match(plan.sql, /ORDER BY "revenue" DESC\nLIMIT 5$/);
  assert.deepEqual(plan.metrics, request.metrics);
  assert.throws(() => planMetricFlowQuery({ ...request, limit: -1 }, discovered, adapter), { code: "CLI_USAGE" });
});

test("combines cumulative and simple metrics across a time spine", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling_revenue", "cumulative", { type_params: { input_metric: "revenue", window: "7 days" } });
  const plan = planMetricFlowQuery(
    { metrics: ["revenue", "rolling_revenue"], groupBy: ["metric_time__day"], where: [], orderBy: ["metric_time__day"] },
    discovered,
    adapter,
  );
  assert.match(plan.sql, /FULL OUTER JOIN/);
  assert.match(plan.sql, /time_spine/);
  assert.deepEqual(plan.metrics, ["revenue", "rolling_revenue"]);
});

test("plans shifted cumulative metrics at finer and coarser time grains", () => {
  for (const period_agg of ["sum", "average", "first", "last"]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    addTimeSpine(discovered, semanticModel);
    addMetric(discovered, metric, "rolling", "cumulative", { type_params: { input_metric: "revenue", window: "7 days", period_agg } });
    addMetric(discovered, metric, "previous", "derived", {
      expr: "prior * 2",
      input_metrics: [{ name: "rolling", alias: "prior", offset_window: "1 month" }],
    });
    const request = {
      metrics: ["previous"],
      groupBy: ["metric_time__month", "status"],
      where: ["{{ TimeDimension('metric_time', 'month') }} >= '2025-01-01'", "{{ Dimension('status') }} = 'open'"],
      startTime: "2025-01-01",
      endTime: "2025-06-30",
      orderBy: ["-previous"],
      limit: 4,
    };
    const plan = planMetricFlowQuery(request, discovered, adapter);
    assert.match(plan.sql, /mf_offset_cumulative_time_spine/);
    assert.match(plan.sql, /mf_offset_cumulative_source/);
    assert.match(plan.sql, /time_spine/);
    assert.match(plan.sql, /2025-06-30/);
    assert.match(plan.sql, /LIMIT 4$/);
    assert.match(plan.sql, period_agg === "sum" ? /SUM\(/ : period_agg === "average" ? /AVG\(/ : period_agg === "first" ? /FIRST_VALUE\(/ : /LAST_VALUE\(/);
    assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["status"] }, discovered, adapter), { code: "OFFSET_METRIC_TIME_REQUIRED" });
  }
});

test("plans shifted metrics against a time spine and combines them with current values", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "prior_revenue", "simple", { type_params: { measure: "net_amount" } });
  addMetric(discovered, metric, "change", "derived", {
    expr: "current - previous",
    input_metrics: [
      { name: "revenue", alias: "current" },
      { name: "prior_revenue", alias: "previous", offset_window: "1 month" },
    ],
  });
  const request = {
    metrics: ["change"],
    groupBy: ["metric_time__month", "status"],
    where: ["{{ Dimension('status') }} = 'open'", "{{ TimeDimension('metric_time', 'month') }} >= '2025-01-01'"],
    orderBy: ["-change"],
    limit: 5,
  };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /mf_offset_time_spine/);
  assert.match(plan.sql, /INTERVAL '1 month'/);
  assert.match(plan.sql, /FULL OUTER JOIN/);
  assert.match(plan.sql, /ORDER BY "change" DESC\nLIMIT 5$/);
  assert.equal(plan.dataflow.length, 2);
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["status"] }, discovered, adapter), { code: "OFFSET_METRIC_TIME_REQUIRED" });
  discovered.nodes.pop();
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "TIME_SPINE_REQUIRED" });
});

test("validates shifted metric grains and resolves output time filters", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "prior", "derived", {
    expr: "previous",
    input_metrics: [{ name: "revenue", alias: "previous", offset_window: "1 month" }],
  });
  const request = {
    metrics: ["prior"],
    groupBy: ["metric_time__month", "status"],
    orderBy: ["prior"],
    limit: 0,
    where: ["{{ TimeDimension('metric_time', 'month') }} >= '2025-01-01'", "{{ Dimension('status') }} = 'open'"],
    startTime: "2025-01-01",
    endTime: "2025-12-31",
  };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /mf_offset_time_spine/);
  assert.match(plan.sql, /2025-12-31/);
  assert.match(plan.sql, /LIMIT 0$/);
  assert.throws(() => planMetricFlowQuery({ ...request, limit: -1 }, discovered, adapter), { code: "CLI_USAGE" });
  const time = semanticModel.dimensions.find((dimension) => dimension.name === "ordered_at");
  time.time_granularity = "fortnight";
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_TIME_GRAIN" });
  time.time_granularity = "year";
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "TIME_SPINE_GRAIN_UNAVAILABLE" });
  delete time.time_granularity;
  delete semanticModel.aggTimeDimension;
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRICFLOW_TIME_DIMENSION_REQUIRED" });
});

test("plans time spine joins and validates custom time grains", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  metric.definition.type_params.join_to_timespine = true;
  metric.definition.type_params.fill_nulls_with = 0;
  const request = { metrics: ["revenue"], groupBy: ["metric_time__day", "status"], where: [], orderBy: [] };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /LEFT JOIN/);
  assert.match(plan.sql, /COALESCE/);
  assert.match(plan.sql, /time_spine/);
  discovered.nodes[1].timeSpine.customGranularities.push({ name: "fiscal_week", columnName: "fiscal_week" });
  discovered.nodes[1].columns.push({ name: "fiscal_week", dataType: "DATE" });
  const custom = planMetricFlowQuery({ ...request, groupBy: ["metric_time__fiscal_week"] }, discovered, adapter);
  assert.match(custom.sql, /fiscal_week/);
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["metric_time__unknown"] }, discovered, adapter), {
    code: "TIME_SPINE_CUSTOM_GRANULARITY_REQUIRED",
  });
  discovered.nodes.push({ ...discovered.nodes[1], uniqueId: "model.analytics.other_spine" });
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["metric_time__fiscal_week"] }, discovered, adapter), {
    code: "TIME_SPINE_CUSTOM_GRANULARITY_AMBIGUOUS",
  });
});

test("validates custom time grains for ordinary metric queries", () => {
  const request = { metrics: ["revenue"], groupBy: ["metric_time__fiscal_week"], where: [], orderBy: [] };
  const setup = () => {
    const context = fixture();
    addTimeSpine(context.discovered, context.semanticModel);
    const spine = context.discovered.nodes[1];
    spine.timeSpine.customGranularities.push({ name: "fiscal_week", columnName: "week_start" });
    spine.columns.push({ name: "week_start", dataType: "DATE" });
    return { ...context, spine };
  };
  const valid = setup();
  const plan = planMetricFlowQuery(request, valid.discovered, valid.adapter);
  assert.match(plan.sql, /LEFT JOIN .*time_spine/);
  assert.match(plan.sql, /week_start/);
  valid.adapter.type = "bigquery";
  const timeColumn = valid.discovered.nodes[0].columns.find((column) => column.name === "ordered_at");
  timeColumn.dataType = "DATE";
  const declared = planMetricFlowQuery(request, valid.discovered, valid.adapter).sql;
  assert.match(declared, /DATE_TRUNC\([^\n]+, DAY\)/);
  valid.discovered.nodes[0].inferredColumns = [timeColumn];
  valid.discovered.nodes[0].columns = valid.discovered.nodes[0].columns.filter((column) => column !== timeColumn);
  assert.equal(planMetricFlowQuery(request, valid.discovered, valid.adapter).sql, declared);
  for (const [change, code] of [
    [({ spine }) => (spine.timeSpine.customGranularities = []), "TIME_SPINE_CUSTOM_GRANULARITY_REQUIRED"],
    [({ discovered, spine }) => discovered.nodes.push({ ...spine, uniqueId: "model.analytics.other_spine" }), "TIME_SPINE_CUSTOM_GRANULARITY_AMBIGUOUS"],
    [({ spine }) => (spine.timeSpine.standardGranularityColumn = "missing"), "INVALID_TIME_SPINE"],
    [({ spine }) => (spine.columns[0].granularity = "invalid"), "INVALID_TIME_SPINE"],
    [({ semanticModel }) => delete semanticModel.aggTimeDimension, "METRICFLOW_TIME_DIMENSION_REQUIRED"],
    [({ semanticModel }) => (semanticModel.aggTimeDimension = "missing"), "METRICFLOW_TIME_DIMENSION_REQUIRED"],
    [
      ({ discovered, semanticModel }) => discovered.semanticModels.push({ ...semanticModel, uniqueId: "semantic_model.analytics.other" }),
      "DIMENSION_AMBIGUOUS",
    ],
    [
      ({ semanticModel }) => (semanticModel.dimensions = semanticModel.dimensions.filter((dimension) => dimension.name !== "ordered_at")),
      "METRICFLOW_TIME_DIMENSION_REQUIRED",
    ],
  ]) {
    const context = setup();
    change(context);
    assert.throws(() => planMetricFlowQuery(request, context.discovered, context.adapter), { code });
  }
});

test("joins separate custom time spines and splits time filters without splitting quoted values", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  const baseSpine = discovered.nodes[1];
  discovered.nodes.push({
    ...baseSpine,
    name: "fiscal_spine",
    uniqueId: "model.analytics.fiscal_spine",
    alias: "fiscal_spine",
    timeSpine: { standardGranularityColumn: "date_day", customGranularities: [{ name: "fiscal_week", columnName: "week_start" }] },
    columns: [
      { name: "date_day", dataType: "DATE", granularity: "day" },
      { name: "week_start", dataType: "DATE" },
    ],
  });
  metric.definition.type_params.join_to_timespine = true;
  metric.definition.type_params.fill_nulls_with = null;
  const request = {
    metrics: ["revenue"],
    groupBy: ["metric_time__fiscal_week", "status"],
    orderBy: [],
    where: ["({{ TimeDimension('metric_time', 'fiscal_week') }} >= '2025-01-01' AND {{ Dimension('status') }} = 'rock and roll')"],
    startTime: "2025-01-01",
    endTime: "2025-02-01",
  };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /LEFT JOIN .*fiscal_spine/);
  assert.match(plan.sql, /week_start/);
  assert.match(plan.sql, /rock and roll/);
  assert.match(plan.sql, /"mf_join_to_timespine_custom_0"\."week_start" >= '2025-01-01'/);
  assert.match(plan.sourceRelation, /fiscal_spine/);
  discovered.nodes = [discovered.nodes[0]];
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "TIME_SPINE_REQUIRED" });
});

test("filters time-spine joins by the aggregation dimension and validates its grains", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  addTimeSpine(discovered, semanticModel);
  metric.definition.type_params.join_to_timespine = true;
  metric.definition.type_params.fill_nulls_with = 0;
  const request = {
    metrics: ["revenue"],
    groupBy: ["metric_time__day"],
    where: ["{{ TimeDimension('ordered_at', 'month') }} = '2025-01-01'"],
    orderBy: ["metric_time__day"],
    startTime: "2025-01-01",
    endTime: "2025-01-03",
  };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /DATE_TRUNC\('month', .*date_day/);
  assert.throws(() => planMetricFlowQuery({ ...request, where: ["{{ TimeDimension('ordered_at', 'unknown') }} >= '2025-01-01'"] }, discovered, adapter), {
    code: "DIMENSION_NOT_FOUND",
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(ordered_at timestamp, status varchar, net_amount double);
      insert into main.orders values ('2025-01-01', 'open', 10), ('2025-01-03', 'open', 20), ('2025-02-01', 'open', 50);
      create table main.time_spine(date_day date);
      insert into main.time_spine values ('2025-01-01'), ('2025-01-02'), ('2025-01-03'), ('2025-02-01');`);
    const rows = (
      await connection.runAndReadAll(`select cast(cast("metric_time__day" as date) as varchar), revenue from (${plan.sql}) order by 1`)
    ).getRowsJS();
    assert.deepEqual(rows, [
      ["2025-01-01", 10],
      ["2025-01-02", 0],
      ["2025-01-03", 20],
    ]);
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("preserves ordering and limits for a metric joined to the time spine", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  metric.definition.type_params.join_to_timespine = true;
  const plan = planMetricFlowQuery(
    {
      metrics: ["revenue"],
      groupBy: ["metric_time__day"],
      where: [],
      orderBy: ["-revenue"],
      limit: 10,
    },
    discovered,
    adapter,
  );
  assert.match(plan.sql, /ORDER BY "revenue" DESC\nLIMIT 10$/);
});

test("plans scalar cumulative metrics and derived cumulative inputs", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "total_revenue", "cumulative", { input_metric: "revenue" });
  addMetric(discovered, metric, "twice_total", "derived", {
    expr: "total * 2",
    input_metrics: [{ name: "total_revenue", alias: "total" }],
  });
  const request = { metrics: ["total_revenue"], groupBy: ["status"], where: [], orderBy: ["status"], startTime: "2025-01-01" };
  const scalar = planMetricFlowQuery(request, discovered, adapter);
  assert.match(scalar.sql, /SUM/);
  assert.match(scalar.sql, /2025-01-01/);
  const derived = planMetricFlowQuery({ ...request, metrics: ["twice_total"] }, discovered, adapter);
  assert.match(derived.sql, /\* 2/);
  assert.deepEqual(derived.metrics, ["twice_total"]);
});

test("validates cumulative input shapes and explicit ordering and limits", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "double_revenue", "derived", {
    expr: "revenue * 2",
    input_metrics: ["revenue"],
  });
  addMetric(discovered, metric, "running_double", "cumulative", { input_metric: "double_revenue" });
  const request = { metrics: ["running_double"], groupBy: ["status"], where: [], orderBy: [] };
  for (const groupBy of [["status"], ["metric_time__day"]]) {
    assert.throws(() => planMetricFlowQuery({ ...request, groupBy }, discovered, adapter), { code: "UNSUPPORTED_CUMULATIVE_INPUT" });
  }
  addMetric(discovered, metric, "running", "cumulative", { input_metric: "revenue" });
  const scalar = { ...request, metrics: ["running"], orderBy: ["status desc", "running asc"], limit: 0 };
  assert.match(planMetricFlowQuery(scalar, discovered, adapter).sql, /ORDER BY "status" DESC, "running" ASC\nLIMIT 0$/);
  assert.throws(() => planMetricFlowQuery({ ...scalar, limit: -1 }, discovered, adapter), { code: "CLI_USAGE" });
});

test("plans cumulative and shifted semi additive metrics with grouped windows", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max", window_groupings: ["customer"] };
  addMetric(discovered, metric, "total", "cumulative", { input_metric: "revenue" });
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "shifted", "derived", {
    expr: "previous * 2",
    input_metrics: [{ name: "rolling", alias: "previous", offset_window: "1 month" }],
  });
  addMetric(discovered, metric, "shifted_simple", "derived", {
    expr: "previous * 2",
    input_metrics: [{ name: "revenue", alias: "previous", offset_window: "1 month" }],
  });
  for (const [name, groupBy, latest] of [
    ["total", ["status"], /mf_cumulative_scalar_non_additive_latest/],
    ["rolling", ["metric_time__day", "status"], /mf_cumulative_non_additive_latest/],
    ["shifted", ["metric_time__day", "status"], /mf_cumulative_non_additive_latest/],
    ["shifted_simple", ["metric_time__day", "status"], /mf_offset_non_additive_latest/],
  ]) {
    const plan = planMetricFlowQuery(
      {
        metrics: [name],
        groupBy,
        where: ["{{ Dimension('status') }} = 'open'", "{{ TimeDimension('metric_time', 'day') }} >= '2025-01-01'"],
        startTime: "2025-01-01",
        endTime: "2025-02-01",
        orderBy: [],
      },
      discovered,
      adapter,
    );
    assert.match(plan.sql, latest);
    assert.match(plan.sql, /MAX\(/);
    assert.match(plan.sql, /IS NULL AND/);
    assert.match(plan.sql, /2025-02-01/);
  }
});

test("renders cumulative windows in each warehouse's time arithmetic", () => {
  for (const [type, window, spineType, expected] of [
    ["bigquery", "2 months", "TIMESTAMP", /TIMESTAMP\(DATETIME_SUB\(DATETIME\(.*INTERVAL 2 MONTH/],
    ["bigquery", "2 weeks", "TIMESTAMP", /TIMESTAMP_SUB\(.*INTERVAL 14 DAY/],
    ["bigquery", "2 days", "DATE", /DATE_SUB\(.*INTERVAL 2 DAY/],
    ["clickhouse", "2 weeks", "DATE", /subtractWeeks\(/],
    ["snowflake", "2 nanoseconds", "TIMESTAMP", /DATEADD\(nanosecond, -2,/],
    ["redshift", "2 days", "DATE", /DATEADD\(day, -2,/],
    ["trino", "2 days", "DATE", /date_add\('day', -2,/],
    ["databricks", "2 days", "DATE", /INTERVAL 2 DAY/],
    ["postgres", "2 days", "DATE", /INTERVAL '2 day'/],
  ]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    adapter.type = type;
    addTimeSpine(discovered, semanticModel);
    discovered.nodes[1].columns[0].dataType = spineType;
    addMetric(discovered, metric, "rolling", "cumulative", { type_params: { input_metric: "revenue", window } });
    const plan = planMetricFlowQuery({ metrics: ["rolling"], groupBy: ["metric_time__day"], where: [], orderBy: [] }, discovered, adapter);
    assert.match(plan.sql, expected, type + ": " + window);
  }
});

test("validates cumulative window precision and units for each adapter", () => {
  for (const [type, window, code] of [
    ["duckdb", "1 nanosecond", "UNSUPPORTED_TIME_WINDOW"],
    ["trino", "1 microsecond", "UNSUPPORTED_TIME_WINDOW"],
    ["athena", "1 microsecond", "UNSUPPORTED_TIME_WINDOW"],
    ["duckdb", "0 days", "INVALID_METRIC_WINDOW"],
    ["duckdb", "2 fortnights", "INVALID_METRIC_WINDOW"],
    ["duckdb", "1 constructor", "INVALID_METRIC_WINDOW"],
    ["duckdb", { count: 1, unit: "__proto__" }, "INVALID_METRIC_WINDOW"],
    ["duckdb", { count: 1.5, unit: "day" }, "INVALID_METRIC_WINDOW"],
  ]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    adapter.type = type;
    addTimeSpine(discovered, semanticModel);
    addMetric(discovered, metric, "rolling", "cumulative", { type_params: { input_metric: "revenue", window } });
    assert.throws(
      () => planMetricFlowQuery({ metrics: ["rolling"], groupBy: ["metric_time__day"], where: [], orderBy: [] }, discovered, adapter),
      { code },
      type + ": " + JSON.stringify(window),
    );
  }
});

test("renders cumulative window boundaries for date and timestamp spines", () => {
  for (const [warehouse, dataType, window, expected] of [
    ["bigquery", "DATE", "2 months", /DATE_SUB\(.*INTERVAL 2 MONTH\)/],
    ["bigquery", "DATE", "2 weeks", /DATE_SUB\(.*INTERVAL 2 WEEK\)/],
    ["bigquery", "DATETIME", "2 hours", /TIMESTAMP_SUB\(.*INTERVAL 2 HOUR\)/],
    ["bigquery", "TIMESTAMP", "2 years", /TIMESTAMP\(DATETIME_SUB\(DATETIME\(.*INTERVAL 2 YEAR/],
    ["clickhouse", "DateTime", "2 quarters", /subtractQuarters\(.*2\)/],
    ["clickhouse", "DateTime", "2 minutes", /subtractMinutes\(.*2\)/],
    ["snowflake", "TIMESTAMP", "2 microseconds", /DATEADD\(microsecond, -2,/],
    ["starburst", "TIMESTAMP", "2 milliseconds", /date_add\('millisecond', -2,/],
    ["spark", "TIMESTAMP", "2 hours", /INTERVAL 2 HOUR/],
    ["duckdb", "DATE", "2 weeks", /INTERVAL '2 week'/],
    ["exasol", "TIMESTAMP", "2 days", /DATEADD\(day, -2,/],
  ]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    adapter.type = warehouse;
    addTimeSpine(discovered, semanticModel);
    discovered.nodes[1].columns[0].dataType = dataType;
    addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window });
    const plan = planMetricFlowQuery({ metrics: ["rolling"], groupBy: ["metric_time__day"], where: [], orderBy: [] }, discovered, adapter);
    assert.match(plan.sql, expected, `${warehouse} ${dataType} ${window}`);
  }
});

test("renders percentile SQL for each supported warehouse and percentile type", () => {
  const supported = {
    bigquery: { approximate_continuous: "APPROX_QUANTILES" },
    clickhouse: { continuous: "quantileExactInclusive", approximate_continuous: "quantile(" },
    duckdb: { continuous: "PERCENTILE_CONT", discrete: "PERCENTILE_DISC", approximate_continuous: "approx_quantile" },
    snowflake: { continuous: "PERCENTILE_CONT", discrete: "PERCENTILE_DISC", approximate_continuous: "APPROX_PERCENTILE" },
    postgres: { continuous: "PERCENTILE_CONT", discrete: "PERCENTILE_DISC" },
    redshift: { continuous: "PERCENTILE_CONT", approximate_discrete: "APPROXIMATE PERCENTILE_DISC" },
    databricks: { continuous: "PERCENTILE_CONT", approximate_discrete: "APPROX_PERCENTILE" },
    spark: { continuous: "PERCENTILE_CONT", discrete: "PERCENTILE_DISC", approximate_discrete: "APPROX_PERCENTILE" },
    trino: { approximate_continuous: "approx_percentile" },
    starburst: { approximate_continuous: "approx_percentile" },
    athena: { approximate_continuous: "approx_percentile" },
    exasol: {},
  };
  for (const [warehouse, types] of Object.entries(supported)) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    adapter.type = warehouse;
    semanticModel.measures[0].agg = "percentile";
    for (const type of ["continuous", "discrete", "approximate_continuous", "approximate_discrete"]) {
      metric.definition.type_params.percentile = 95;
      metric.definition.type_params.percentile_type = type;
      const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
      if (types[type]) {
        const plan = planMetricFlowQuery(request, discovered, adapter);
        assert.ok(plan.sql.includes(types[type]), warehouse + ": " + type);
      } else {
        assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "UNSUPPORTED_PERCENTILE_TYPE" }, warehouse + ": " + type);
      }
    }
  }
});

test("renders aggregation variants and validates metric parameters", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
  const measure = semanticModel.measures[0];
  for (const [aggregation, sql] of [
    ["sum", "SUM("],
    ["min", "MIN("],
    ["max", "MAX("],
    ["average", "AVG("],
    ["count", "COUNT("],
    ["count_distinct", "COUNT(DISTINCT"],
    ["sum_boolean", "SUM(CASE WHEN"],
    ["median", "MEDIAN("],
  ]) {
    measure.agg = aggregation;
    assert.ok(planMetricFlowQuery(request, discovered, adapter).sql.includes(sql), aggregation);
  }
  adapter.type = "trino";
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /approx_percentile/);
  measure.agg = "unsupported";
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "UNSUPPORTED_MEASURE_AGGREGATION" });
  measure.agg = "sum";
  metric.definition.type_params.join_to_timespine = "yes";
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_METRIC" });
  delete metric.definition.type_params.join_to_timespine;
  metric.definition.non_additive_dimension = { name: "status", window_choice: "max" };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_NON_ADDITIVE_DIMENSION" });
  delete metric.definition.non_additive_dimension;
  metric.definition.type_params.measure = "missing";
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRIC_MEASURE_NOT_FOUND" });
});

test("validates percentile configuration from metric and legacy measure settings", () => {
  const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
  for (const [params, expected] of [
    [{ percentile: 0 }, "INVALID_METRIC"],
    [{ percentile: 101 }, "INVALID_METRIC"],
    [{ percentile: "95" }, "INVALID_METRIC"],
    [{ percentile: 95, percentile_type: 2 }, "INVALID_METRIC"],
    [{ percentile: 95, percentile_type: "unknown" }, "INVALID_METRIC"],
    [{ percentile: 95, agg_params: { use_discrete_percentile: "yes" } }, "INVALID_METRIC"],
    [{ percentile: 95, agg_params: { use_approximate_percentile: 1 } }, "INVALID_METRIC"],
  ]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    semanticModel.measures[0].agg = "percentile";
    Object.assign(metric.definition.type_params, params);
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: expected }, JSON.stringify(params));
  }
  for (const [params, sql] of [
    [{ percentile: 0.5 }, /PERCENTILE_CONT\(0\.5\)/],
    [{ percentile: 0.5, use_discrete_percentile: true }, /PERCENTILE_DISC\(0\.5\)/],
    [{ percentile: 0.5, use_approximate_percentile: true }, /approx_quantile/],
  ]) {
    const { discovered, adapter, semanticModel } = fixture();
    Object.assign(semanticModel.measures[0], { agg: "percentile", agg_params: params });
    assert.match(planMetricFlowQuery(request, discovered, adapter).sql, sql);
  }
});

test("approximates BigQuery percentile offsets within the quantile limit", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  adapter.type = "bigquery";
  semanticModel.measures[0].agg = "percentile";
  metric.definition.type_params.percentile_type = "approximate_continuous";
  const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
  for (const [percentile, numerator, denominator] of [
    [0.5, 1, 2],
    [0.123456789, 10, 81],
    [0.3141592653589793, 312689, 995320],
  ]) {
    metric.definition.type_params.percentile = percentile;
    const sql = planMetricFlowQuery(request, discovered, adapter).sql;
    assert.match(sql, new RegExp(`APPROX_QUANTILES\\([^\\n]+, ${denominator}\\)\\[OFFSET\\(${numerator}\\)\\]`));
    assert.ok(Math.abs(numerator / denominator - percentile) < 1e-8);
  }
});

test("validates non additive dimension definitions and grouping names", () => {
  const request = { metrics: ["revenue"], groupBy: ["status"], where: [], orderBy: [] };
  for (const nonAdditive of [
    {},
    { name: "ordered_at", window_choice: "sum" },
    { name: "ordered_at", window_choice: "max", window_groupings: "customer" },
    { name: "status", window_choice: "max" },
    { name: "missing", window_choice: "max" },
    { name: "ordered_at", window_choice: "min", window_groupings: [null] },
    { name: "ordered_at", window_choice: "min", window_groupings: ["missing"] },
  ]) {
    const { discovered, adapter, metric } = fixture();
    metric.definition.non_additive_dimension = nonAdditive;
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_NON_ADDITIVE_DIMENSION" }, JSON.stringify(nonAdditive));
  }
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.dimensions[1].time_granularity = "fortnight";
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max" };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_NON_ADDITIVE_DIMENSION" });
  semanticModel.dimensions[1].time_granularity = "day";
  const plan = planMetricFlowQuery(
    { ...request, groupBy: ["metric_time"], startTime: "2025-01-01", endTime: "2025-01-31", orderBy: ["-revenue"], limit: 2 },
    discovered,
    adapter,
  );
  assert.match(plan.sql, /MAX\(/);
  assert.match(plan.sql, /ORDER BY "revenue" DESC\nLIMIT 2$/);
});

test("validates limits for ratio and derived MetricFlow query plans", () => {
  const { discovered, adapter, metric } = fixture();
  addMetric(discovered, metric, "ratio", "ratio", { numerator: "revenue", denominator: "revenue" });
  addMetric(discovered, metric, "derived", "derived", {
    expr: "current + prior",
    input_metrics: [
      { name: "revenue", alias: "current" },
      { name: "revenue", alias: "prior" },
    ],
  });

  for (const name of ["ratio", "derived"]) {
    assert.throws(
      () => planMetricFlowQuery({ metrics: [name], groupBy: [], where: [], orderBy: [], limit: -1 }, discovered, adapter),
      { code: "CLI_USAGE" },
      name,
    );
  }
});

test("resolves simple metrics from semantic models with inline aggregations", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
  metric.definition = { agg: "count" };
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /COUNT\(\*\)/);
  delete metric.semanticModelName;
  metric.definition = { agg: "sum", expr: "net_amount" };
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /SUM\(/);
  metric.dependsOn = [];
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRIC_SEMANTIC_MODEL_NOT_FOUND" });
  const other = { ...semanticModel, name: "other", uniqueId: "semantic_model.analytics.other" };
  discovered.semanticModels.push(other);
  metric.dependsOn = [semanticModel.uniqueId, other.uniqueId];
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRIC_SEMANTIC_MODEL_AMBIGUOUS" });
  metric.definition = { measure: "net_amount" };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRIC_MEASURE_AMBIGUOUS" });
});

test("validates derived offsets and cumulative options at their input boundaries", () => {
  const { discovered, adapter, metric } = fixture();
  const request = { metrics: ["derived"], groupBy: ["metric_time"], where: [], orderBy: [] };
  const derived = addMetric(discovered, metric, "derived", "derived", { expr: "x", input_metrics: [{ name: "revenue", alias: "x" }] });
  for (const settings of [{ offset_window: "0 days" }, { offset_to_grain: "fortnight" }, { offset_window: "2 days", offset_to_grain: "month" }]) {
    derived.definition.input_metrics = [{ name: "revenue", alias: "x", ...settings }];
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_METRIC_WINDOW" }, JSON.stringify(settings));
  }
  const cumulative = addMetric(discovered, metric, "cumulative", "cumulative", { input_metric: "revenue" });
  for (const settings of [
    { grain_to_date: false },
    { grain_to_date: "fortnight" },
    { window: "1 day", grain_to_date: "month" },
    { join_to_timespine: "yes" },
    { period_agg: 1 },
    { period_agg: "median" },
  ]) {
    cumulative.definition = { input_metric: "revenue", ...settings };
    assert.throws(
      () => planMetricFlowQuery({ ...request, metrics: ["cumulative"] }, discovered, adapter),
      { code: "INVALID_METRIC" },
      JSON.stringify(settings),
    );
  }
});

test("reports unsupported metric types and incomplete conversions", () => {
  const { discovered, adapter, metric } = fixture();
  const request = { metrics: ["custom"], groupBy: [], where: [], orderBy: [] };
  const custom = addMetric(discovered, metric, "custom", "custom", {});
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "UNSUPPORTED_METRIC_TYPE" });
  custom.type = "conversion";
  custom.definition = { base_metric: "revenue" };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_METRIC" });
  custom.definition = { base_measure: "missing", conversion_measure: "net_amount", entity: "customer", calculation: "conversions" };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRIC_MEASURE_NOT_FOUND" });
});

test("executes conversions with semi additive input metrics", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.dimensions.push({ name: "event_type", type: "categorical", expr: "event_type" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  metric.definition.filter = "{{ Dimension('event_type') }} = 'base'";
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max", window_groupings: ["customer"] };
  addMetric(discovered, metric, "converted", "simple", {
    type_params: { measure: "converted" },
    filter: "{{ Dimension('event_type') }} = 'conversion'",
    non_additive_dimension: { name: "ordered_at", window_choice: "max", window_groupings: ["customer"] },
  });
  addMetric(discovered, metric, "conversion_count", "conversion", {
    base_metric: "revenue",
    conversion_metric: "converted",
    entity: "customer",
    calculation: "conversions",
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(id integer, customer_id integer, status varchar, event_type varchar, net_amount double, ordered_at timestamp);
      insert into main.orders values
      (1, 1, 'open', 'base', 1, '2025-01-01'),
      (2, 1, 'open', 'base', 1, '2025-01-02'),
      (3, 1, 'open', 'conversion', 0, '2025-01-03'),
      (4, 1, 'open', 'conversion', 0, '2025-01-04')`);
    const plan = planMetricFlowQuery({ metrics: ["conversion_count"], groupBy: ["status"], where: [], orderBy: [] }, discovered, adapter);
    const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
    assert.deepEqual(
      rows.map(([status, count]) => [status, Number(count)]),
      [["open", 1]],
    );
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("executes scalar and grouped conversions with null fills and time bounds", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.dimensions.push({ name: "event_type", type: "categorical", expr: "event_type" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  metric.definition.filter = "{{ Dimension('event_type') }} = 'base'";
  addMetric(discovered, metric, "converted", "simple", {
    type_params: { measure: "converted" },
    filter: "{{ Dimension('event_type') }} = 'conversion'",
    fill_nulls_with: 0,
  });
  addMetric(discovered, metric, "conversion_rate", "conversion", {
    base_metric: "revenue",
    conversion_metric: "converted",
    entity: "customer",
    window: "7 days",
    fill_nulls_with: 0,
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(id integer, customer_id integer, status varchar, event_type varchar, net_amount double, ordered_at timestamp);
      insert into main.orders values
      (1, 1, 'open', 'base', 1, '2025-01-01'),
      (2, 2, 'closed', 'base', 1, '2025-01-02'),
      (3, 3, 'excluded', 'base', 1, '2024-01-01'),
      (4, 1, 'open', 'conversion', 0, '2025-01-03')`);
    for (const groupBy of [[], ["status"]]) {
      const plan = planMetricFlowQuery(
        { metrics: ["conversion_rate"], groupBy, where: [], orderBy: [], startTime: "2025-01-01", endTime: "2025-01-31" },
        discovered,
        adapter,
      );
      const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
      if (groupBy.length === 0)
        assert.deepEqual(
          rows.map(([value]) => Number(value)),
          [0.5],
        );
      else
        assert.deepEqual(rows.map(([status, value]) => [status, Number(value)]).sort(), [
          ["closed", 0],
          ["open", 1],
        ]);
    }
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("executes derived and ratio metrics containing conversions and shifted inputs", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.dimensions.push({ name: "event_type", type: "categorical", expr: "event_type" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  metric.definition.filter = "{{ Dimension('event_type') }} = 'base'";
  addMetric(discovered, metric, "converted", "simple", {
    type_params: { measure: "converted" },
    filter: "{{ Dimension('event_type') }} = 'conversion'",
  });
  addMetric(discovered, metric, "conversion", "conversion", {
    base_metric: "revenue",
    conversion_metric: "converted",
    entity: "customer",
    calculation: "conversions",
    fill_nulls_with: 0,
  });
  addMetric(discovered, metric, "conversion_ratio", "ratio", { numerator: "conversion", denominator: "revenue" });
  addMetric(discovered, metric, "adjusted", "derived", {
    expr: "converted_value + previous_value",
    input_metrics: [
      { name: "conversion", alias: "converted_value" },
      { name: "revenue", alias: "previous_value", offset_window: "1 day" },
    ],
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(id integer, customer_id integer, status varchar, event_type varchar, net_amount double, ordered_at timestamp);
      insert into main.orders values
      (1, 1, 'open', 'base', 2, '2025-01-01'),
      (2, 2, 'closed', 'base', 4, '2025-01-01'),
      (3, 1, 'open', 'base', 2, '2025-01-02'),
      (4, 1, 'open', 'conversion', 0, '2025-01-02 12:00:00');
      create table main.time_spine as select cast(day as date) as date_day
      from generate_series(date '2025-01-01', date '2025-01-03', interval 1 day) as dates(day)`);
    const request = { groupBy: ["status"], where: [], orderBy: [] };
    const ratio = planMetricFlowQuery({ ...request, metrics: ["conversion_ratio"] }, discovered, adapter);
    const ratioRows = (await connection.runAndReadAll(ratio.sql)).getRowsJS();
    assert.deepEqual(ratioRows.map(([status, value]) => [status, Number(value)]).sort(), [
      ["closed", 0],
      ["open", 0.25],
    ]);
    const adjusted = planMetricFlowQuery({ ...request, metrics: ["adjusted"], groupBy: ["metric_time__day", "status"] }, discovered, adapter);
    const rows = (await connection.runAndReadAll(adjusted.sql)).getRowsJS();
    assert.ok(rows.some(([day, status, value]) => day.toISOString().startsWith("2025-01-02") && status === "open" && Number(value) === 3));
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("reports unsupported conversion nesting before generating SQL", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  addMetric(discovered, metric, "conversion", "conversion", { base_metric: "revenue", conversion_metric: "revenue", entity: "customer" });
  addMetric(discovered, metric, "rolling_conversion", "cumulative", { input_metric: "conversion", window: "7 days" });
  addMetric(discovered, metric, "conversion_with_prior", "derived", {
    expr: "current + prior",
    input_metrics: [
      { name: "conversion", alias: "current" },
      { name: "revenue", alias: "prior", offset_window: "1 day" },
    ],
  });
  addMetric(discovered, metric, "shifted_conversion_with_prior", "derived", {
    expr: "value",
    input_metrics: [{ name: "conversion_with_prior", alias: "value", offset_to_grain: "month" }],
  });
  const request = { groupBy: ["metric_time__day"], where: [], orderBy: [] };
  assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["rolling_conversion"] }, discovered, adapter), {
    code: "UNSUPPORTED_CONVERSION_QUERY_SHAPE",
  });
  assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["shifted_conversion_with_prior"] }, discovered, adapter), {
    code: "UNSUPPORTED_CONVERSION_OFFSET",
  });
});

test("resolves conversion inputs from nested parameters and reports ambiguous measures", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  const conversion = addMetric(discovered, metric, "conversion", "conversion", {
    type_params: {
      conversion_type_params: {
        base_measure: { measure: "net_amount", filter: "{{ Dimension('status') }} = 'open'" },
        conversion_measure: "converted",
        entity: "customer",
        calculation: "conversions",
        window: { count: "2", granularity: "weeks" },
        constant_properties: { status: "status" },
      },
    },
  });
  const request = { metrics: ["conversion"], groupBy: [], where: [], orderBy: [] };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /mf_base_events/);
  assert.match(plan.sql, /__mf_constant_0_base/);
  const duplicate = { ...semanticModel, name: "other", uniqueId: "semantic_model.analytics.other" };
  discovered.semanticModels.push(duplicate);
  conversion.dependsOn.push(duplicate.uniqueId);
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRIC_MEASURE_AMBIGUOUS" });
});

test("resolves derived input definitions from dependencies and nested metric parameters", () => {
  const { discovered, adapter, metric } = fixture();
  const derived = addMetric(discovered, metric, "derived", "derived", { type_params: { expr: "revenue * 2" } });
  derived.dependencyNames = [{ kind: "metric", name: "revenue" }];
  const request = { metrics: ["derived"], groupBy: [], where: [], orderBy: [] };
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /\* 2/);
  derived.definition = { metrics: [{ metric: "revenue", alias: "value" }], expr: "value + 1" };
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /\+ 1/);
  derived.definition = { input_metrics: [{ measure: "revenue" }] };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_METRIC" });
  derived.definition = { input_metrics: [{}], expr: "x" };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_METRIC_INPUT" });
});

test("plans nested offsets through ratios and derived metrics", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "ratio", "ratio", { numerator: "revenue", denominator: "revenue" });
  addMetric(discovered, metric, "shifted", "derived", {
    expr: "prior",
    input_metrics: [{ name: "ratio", alias: "prior", offset_window: "1 month" }],
  });
  addMetric(discovered, metric, "twice_shifted", "derived", {
    expr: "prior",
    input_metrics: [{ name: "shifted", alias: "prior", offset_window: "1 year" }],
  });
  const request = { metrics: ["twice_shifted"], groupBy: ["metric_time__month"], where: [], orderBy: [] };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /mf_offset_time_spine/);
  assert.match(plan.sql, /INTERVAL '1 month'/);
  assert.match(plan.sql, /INTERVAL '1 year'/);
  assert.match(plan.sql, /NULLIF/);
  assert.equal(plan.dataflow.length, 2);
});

test("rejects offsets on conversions and cumulative metrics with shifted inputs", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  addMetric(discovered, metric, "conversion", "conversion", {
    base_metric: "revenue",
    conversion_metric: "revenue",
    entity: "customer",
  });
  addMetric(discovered, metric, "shifted_conversion", "derived", {
    expr: "prior",
    input_metrics: [{ name: "conversion", alias: "prior", offset_to_grain: "month" }],
  });
  const request = { metrics: ["shifted_conversion"], groupBy: ["metric_time__month"], where: [], orderBy: [] };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "UNSUPPORTED_CONVERSION_OFFSET" });
  addMetric(discovered, metric, "shifted", "derived", {
    expr: "prior",
    input_metrics: [{ name: "revenue", alias: "prior", offset_window: "1 month" }],
  });
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "shifted", window: "7 days" });
  assert.throws(
    () => planMetricFlowQuery({ ...request, metrics: ["rolling"] }, discovered, adapter),
    (error) => ["UNSUPPORTED_CUMULATIVE_INPUT", "UNSUPPORTED_OFFSET_CUMULATIVE_METRIC"].includes(error.code),
  );
});

test("validates result limits across metric plan shapes", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  addMetric(discovered, metric, "ratio", "ratio", { numerator: "revenue", denominator: "revenue" });
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "conversion", "conversion", { base_metric: "revenue", conversion_metric: "revenue", entity: "customer" });
  addMetric(discovered, metric, "shifted", "derived", {
    expr: "prior",
    input_metrics: [{ name: "revenue", alias: "prior", offset_window: "1 month" }],
  });
  for (const name of ["revenue", "ratio", "rolling", "conversion", "shifted"]) {
    const request = { metrics: [name], groupBy: ["metric_time__day"], where: [], orderBy: [], limit: 2 };
    assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /LIMIT 2$/, name);
    for (const limit of [-1, 1.5, Number.NaN]) {
      assert.throws(() => planMetricFlowQuery({ ...request, limit }, discovered, adapter), { code: "CLI_USAGE" }, name);
    }
  }
});

test("plans ratio and derived metrics with time spine joins on individual inputs", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  metric.definition.type_params.join_to_timespine = true;
  addMetric(discovered, metric, "ordinary", "simple", { type_params: { measure: "net_amount" } });
  addMetric(discovered, metric, "ratio", "ratio", { type_params: { numerator: "revenue", denominator: "ordinary" } });
  addMetric(discovered, metric, "derived", "derived", {
    expr: "current + other",
    input_metrics: [
      { name: "revenue", alias: "current" },
      { name: "ordinary", alias: "other" },
    ],
  });
  const request = { groupBy: ["metric_time__day"], where: [], orderBy: ["metric_time__day"], limit: 2 };
  for (const name of ["ratio", "derived"]) {
    const plan = planMetricFlowQuery({ ...request, metrics: [name] }, discovered, adapter);
    assert.match(plan.sql, /mf_join_to_timespine_grid/);
    assert.match(plan.sql, /FULL OUTER JOIN/);
    assert.match(plan.sql, /ORDER BY "metric_time__day" ASC\nLIMIT 2$/);
    assert.deepEqual(plan.metrics, [name]);
    assert.equal(plan.dataflow.length, 2);
  }
});

test("plans time spine metrics without time grouping and checks incompatible grains", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  metric.definition.type_params.join_to_timespine = true;
  const request = { metrics: ["revenue"], groupBy: ["status"], where: [], orderBy: ["status"] };
  const ordinary = planMetricFlowQuery(request, discovered, adapter);
  assert.doesNotMatch(ordinary.sql, /mf_join_to_timespine_grid/);
  assert.match(ordinary.sql, /ORDER BY "status" ASC$/);
  discovered.nodes[1].columns[0].granularity = "month";
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["metric_time__day"] }, discovered, adapter), { code: "TIME_SPINE_GRAIN_UNAVAILABLE" });
  delete semanticModel.aggTimeDimension;
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["metric_time__day"] }, discovered, adapter), { code: "METRICFLOW_TIME_DIMENSION_REQUIRED" });
});

test("plans shifted cumulative metrics with time as the only grouping", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days", period_agg: "first" });
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior",
    input_metrics: [{ name: "rolling", alias: "prior", offset_window: "1 month" }],
  });
  const plan = planMetricFlowQuery(
    { metrics: ["previous"], groupBy: ["metric_time__month"], where: [], orderBy: ["metric_time__month"], limit: 3 },
    discovered,
    adapter,
  );
  assert.match(plan.sql, /FIRST_VALUE\(/);
  assert.match(plan.sql, /mf_offset_cumulative_time_spine/);
  assert.match(plan.sql, /LIMIT 3$/);
});

test("aggregates shifted cumulative values with time and dimension filters", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  const rolling = addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior",
    input_metrics: [{ name: "rolling", alias: "prior", offset_window: "1 day" }],
  });
  const request = {
    metrics: ["previous"],
    groupBy: ["metric_time__month", "status"],
    where: ["{{ TimeDimension('metric_time', 'month') }} >= '2025-01-01' AND {{ Dimension('status') }} = 'open'"],
    startTime: "2025-01-01",
    endTime: "2025-03-01",
    orderBy: ["-previous"],
    limit: 4,
  };
  for (const [period, expected] of [
    ["sum", /SUM\(/],
    ["average", /AVG\(/],
    ["first", /FIRST_VALUE\(/],
    ["last", /LAST_VALUE\(/],
  ]) {
    rolling.definition.period_agg = period;
    const plan = planMetricFlowQuery(request, discovered, adapter);
    assert.match(plan.sql, /mf_offset_cumulative_time_spine/);
    assert.match(plan.sql, /2025-03-01/);
    assert.match(plan.sql, /'open'/);
    assert.match(plan.sql, expected);
    assert.match(plan.sql, /ORDER BY "previous" DESC\nLIMIT 4$/);
  }
});

test("qualifies calculated dimensions and measures without rewriting qualified columns", async () => {
  const { discovered, adapter, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.dimensions.push(
    { name: "normalized_status", type: "categorical", expr: "lower(status)" },
    { name: "qualified_status", type: "categorical", expr: "mf_source.status" },
  );
  semanticModel.measures[0].expr = "net_amount * 2";
  const request = { metrics: ["revenue"], groupBy: ["normalized_status"], where: [], orderBy: ["normalized_status"] };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /lower\("mf_source"\."status"\)/);
  assert.match(plan.sql, /"mf_source"\."net_amount" \* 2/);
  const qualified = planMetricFlowQuery({ ...request, groupBy: ["qualified_status"], orderBy: [] }, discovered, adapter);
  assert.match(qualified.sql, /"mf_source"\."status"/);
  assert.doesNotMatch(qualified.sql, /"mf_source"\."mf_source"/);
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run("create table orders(status varchar, net_amount double); insert into orders values ('Open', 10), ('open', 5), ('Paid', 2)");
    assert.deepEqual((await connection.runAndReadAll(plan.sql)).getRowsJS(), [
      ["open", 30],
      ["paid", 4],
    ]);
    assert.equal((await connection.runAndReadAll(qualified.sql)).getRowsJS().length, 3);
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("executes distinct dimension values across semantic models", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  const other = addJoinModel(discovered, semanticModel, "refunds", [], [{ name: "status", type: "categorical", expr: "status" }]);
  other.aggTimeDimension = "ordered_at";
  other.dimensions.push({ name: "ordered_at", type: "time", expr: "ordered_at" });
  other.measures = [{ name: "refund", agg: "sum", expr: "refund" }];
  discovered.metrics.push({
    ...metric,
    name: "refund",
    uniqueId: "metric.analytics.refund",
    semanticModelName: "refunds",
    definition: { type_params: { measure: "refund" } },
    dependsOn: [other.uniqueId],
  });
  const sql = planDimensionValuesQuery("status", ["revenue", "refund"], ["{{ Dimension('status') }} != 'hidden'"], discovered, adapter, {
    startTime: "2025-01-01",
    endTime: "2025-02-01",
  });
  assert.match(sql, /UNION ALL/);
  assert.match(sql, /mf_dimension_values/);
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table orders(status varchar, ordered_at date, net_amount double);" +
        "insert into orders values ('open', '2025-01-10', 1), ('hidden', '2025-01-10', 2);" +
        "create table refunds(status varchar, ordered_at date, refund double);" +
        "insert into refunds values ('open', '2025-01-11', 2), ('paid', '2025-01-12', 3), ('old', '2024-01-12', 4);",
    );
    assert.deepEqual((await connection.runAndReadAll(sql)).getRowsJS(), [["open"], ["paid"]]);
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("requires one aggregation-time dimension when bounding dimension values", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete semanticModel.aggTimeDimension;
  assert.match(planDimensionValuesQuery("status", ["revenue"], [], discovered, adapter), /SELECT DISTINCT/);
  assert.throws(() => planDimensionValuesQuery("status", ["revenue"], [], discovered, adapter, { startTime: "2025-01-01" }), {
    code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
  });
  semanticModel.aggTimeDimension = "ordered_at";
  semanticModel.dimensions.push({ name: "shipped_at", type: "time", expr: "shipped_at" });
  addMetric(discovered, metric, "shipped", "simple", { type_params: { measure: "net_amount", agg_time_dimension: "shipped_at" } });
  assert.throws(() => planDimensionValuesQuery("status", ["revenue", "shipped"], [], discovered, adapter, { endTime: "2025-02-01" }), {
    code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
  });
});

test("cross joins scalar metrics with different aggregation rules", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max" };
  semanticModel.measures.push({ name: "order_count", agg: "count", expr: "*" });
  addMetric(discovered, metric, "order_count", "simple", { type_params: { measure: "order_count" } });
  const plan = planMetricFlowQuery({ metrics: ["revenue", "order_count"], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /CROSS JOIN/);
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table orders(ordered_at date, net_amount double); insert into orders values ('2025-01-01', 10), ('2025-01-02', 20), ('2025-01-02', 5);",
    );
    assert.deepEqual((await connection.runAndReadAll(plan.sql)).getRowsJS(), [[25, 3n]]);
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("renders shifted metric windows in each warehouse dialect", () => {
  for (const [type, spineType, expected] of [
    ["bigquery", "DATE", /DATE_SUB\(.*INTERVAL 2 WEEK/],
    ["bigquery", "TIMESTAMP", /TIMESTAMP_SUB\(.*INTERVAL 14 DAY/],
    ["clickhouse", "DATE", /subtractWeeks\(/],
    ["snowflake", "TIMESTAMP", /DATEADD\(week, -2,/],
    ["redshift", "DATE", /DATEADD\(week, -2,/],
    ["trino", "DATE", /date_add\('week', -2,/],
    ["athena", "DATE", /date_add\('week', -2,/],
    ["databricks", "DATE", /INTERVAL 2 WEEK/],
    ["spark", "DATE", /INTERVAL 2 WEEK/],
    ["postgres", "DATE", /INTERVAL '2 week'/],
  ]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    adapter.type = type;
    addTimeSpine(discovered, semanticModel);
    discovered.nodes[1].columns[0].dataType = spineType;
    addMetric(discovered, metric, "prior", "derived", {
      expr: "previous",
      input_metrics: [{ name: "revenue", alias: "previous", offset_window: "2 weeks" }],
    });
    const plan = planMetricFlowQuery(
      {
        metrics: ["prior"],
        groupBy: ["metric_time__week"],
        where: ["{{ TimeDimension('metric_time', 'week') }} >= '2025-01-01'"],
        startTime: "2025-01-01",
        endTime: "2025-12-31",
        orderBy: ["metric_time__week"],
        limit: 4,
      },
      discovered,
      adapter,
    );
    assert.match(plan.sql, expected, type + ": " + spineType);
    assert.match(plan.sql, /2025-12-31/);
    assert.match(plan.sql, /LIMIT 4$/);
  }
});

test("shifts BigQuery date and timestamp spines with calendar and fixed windows", () => {
  for (const [dataType, window, expected] of [
    ["DATE", "2 months", /DATE_SUB\(.*INTERVAL 2 MONTH/],
    ["TIMESTAMP", "2 months", /TIMESTAMP\(DATETIME_SUB\(DATETIME\(.*INTERVAL 2 MONTH/],
    ["TIMESTAMP", "2 days", /TIMESTAMP_SUB\(.*INTERVAL 2 DAY/],
    ["TIMESTAMP", "2 weeks", /TIMESTAMP_SUB\(.*INTERVAL 14 DAY/],
  ]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    adapter.type = "bigquery";
    addTimeSpine(discovered, semanticModel);
    discovered.nodes[1].columns[0].dataType = dataType;
    addMetric(discovered, metric, "prior", "derived", {
      expr: "previous",
      input_metrics: [{ name: "revenue", alias: "previous", offset_window: window }],
    });
    const plan = planMetricFlowQuery({ metrics: ["prior"], groupBy: ["metric_time__day"], where: [], orderBy: [] }, discovered, adapter);
    assert.match(plan.sql, expected, `${dataType}: ${window}`);
  }
});

test("combines different metric plan shapes with consistent output ordering", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "prior", "derived", {
    expr: "previous",
    input_metrics: [{ name: "revenue", alias: "previous", offset_window: "1 month" }],
  });
  addMetric(discovered, metric, "conversion", "conversion", {
    base_metric: "revenue",
    conversion_metric: "revenue",
    entity: "customer",
  });
  const request = { groupBy: ["metric_time__day"], where: [], orderBy: ["metric_time__day"], limit: 3 };
  for (const metrics of [
    ["conversion", "revenue"],
    ["prior", "revenue"],
    ["rolling", "revenue"],
    ["rolling", "prior", "conversion"],
  ]) {
    const plan = planMetricFlowQuery({ ...request, metrics }, discovered, adapter);
    assert.deepEqual(plan.metrics, metrics);
    assert.match(plan.sql, /FULL OUTER JOIN/);
    assert.match(plan.sql, /ORDER BY "metric_time__day" ASC\nLIMIT 3$/);
    for (const name of metrics) assert.ok(plan.sql.includes('AS "' + name + '"'), name);
  }
  const scalar = planMetricFlowQuery({ ...request, metrics: ["conversion", "revenue"], groupBy: [], orderBy: ["-conversion"] }, discovered, adapter);
  assert.match(scalar.sql, /CROSS JOIN/);
  assert.match(scalar.sql, /ORDER BY "conversion" DESC\nLIMIT 3$/);
});

test("validates offsets and conversion inputs on non-derived metrics", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  const ratio = addMetric(discovered, metric, "ratio", "ratio", { numerator: "revenue", denominator: "revenue" });
  const cumulative = addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  const conversion = addMetric(discovered, metric, "conversion", "conversion", {
    base_metric: "revenue",
    conversion_metric: "revenue",
    entity: "customer",
  });
  const request = { groupBy: ["metric_time__day"], where: [], orderBy: [] };
  for (const [field, value] of [
    ["offset_window", "1 month"],
    ["offset_to_grain", "month"],
  ]) {
    ratio.definition.numerator = { name: "revenue", [field]: value };
    cumulative.definition.input_metric = { name: "revenue", [field]: value };
    conversion.definition.base_metric = { name: "revenue", [field]: value };
    for (const name of ["ratio", "rolling", "conversion"]) {
      assert.throws(() => planMetricFlowQuery({ ...request, metrics: [name] }, discovered, adapter), { code: "INVALID_METRIC_WINDOW" });
    }
  }
  ratio.definition.numerator = "revenue";
  conversion.definition.base_metric = "ratio";
  assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["conversion"] }, discovered, adapter), { code: "UNSUPPORTED_CONVERSION_INPUT" });
  addMetric(discovered, metric, "duplicate_alias", "derived", {
    expr: "a + a",
    input_metrics: [
      { name: "revenue", alias: "a" },
      { name: "revenue", alias: "a" },
    ],
  });
  assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["duplicate_alias"] }, discovered, adapter), { code: "DUPLICATE_METRIC_INPUT_ALIAS" });
});

test("validates non additive time grains and entity groupings", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
  const settings = { name: "ordered_at", window_choice: "max" };
  for (const nonAdditive of [
    { ...settings, name: "status" },
    { ...settings, window_groupings: [null] },
    { ...settings, window_groupings: ["missing"] },
  ]) {
    metric.definition.non_additive_dimension = nonAdditive;
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_NON_ADDITIVE_DIMENSION" });
  }
  metric.definition.non_additive_dimension = settings;
  semanticModel.dimensions[1].time_granularity = "fortnight";
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_NON_ADDITIVE_DIMENSION" });
});

test("executes ratios and derived metrics across independent semantic models", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  const modelId = "model.analytics.expenses";
  const semanticId = "semantic_model.analytics.expenses";
  discovered.nodes.push({ ...discovered.nodes[0], name: "expenses", alias: "expenses", uniqueId: modelId });
  discovered.semanticModels.push({
    ...semanticModel,
    name: "expenses",
    uniqueId: semanticId,
    modelName: "expenses",
    modelUniqueId: modelId,
    dependsOn: [modelId],
    measures: [{ name: "cost", agg: "sum", expr: "cost" }],
  });
  discovered.metrics.push({
    ...metric,
    name: "cost",
    uniqueId: "metric.analytics.cost",
    semanticModelName: "expenses",
    definition: { measure: "cost" },
    dependsOn: [semanticId],
  });
  addMetric(discovered, metric, "margin_ratio", "ratio", { numerator: "revenue", denominator: "cost" });
  addMetric(discovered, metric, "double_ratio", "derived", { expr: "ratio * 2", input_metrics: [{ name: "margin_ratio", alias: "ratio" }] });

  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table orders(status varchar, net_amount double); insert into orders values ('open', 10), ('closed', 8), (null, 2);" +
        "create table expenses(status varchar, cost double); insert into expenses values ('open', 4), ('closed', 2), (null, 0);",
    );
    const request = { groupBy: ["status"], where: [], orderBy: ["status"] };
    for (const [name, expected] of [
      [
        "margin_ratio",
        [
          ["closed", 4],
          ["open", 2.5],
          [null, null],
        ],
      ],
      [
        "double_ratio",
        [
          ["closed", 8],
          ["open", 5],
          [null, null],
        ],
      ],
    ]) {
      const plan = planMetricFlowQuery({ ...request, metrics: [name] }, discovered, adapter);
      assert.match(plan.sql, /NULLIF/);
      assert.deepEqual((await connection.runAndReadAll(plan.sql)).getRowsJS(), expected);
      assert.deepEqual(plan.dataflow.map((entry) => entry.measure).sort(), ["cost", "net_amount"]);
    }
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("applies ratio input filters separately and the metric filter to both inputs", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.dimensions.push({ name: "channel", type: "categorical", expr: "channel" });
  addMetric(discovered, metric, "filtered_ratio", "ratio", {
    numerator: { name: "revenue", filter: "{{ Dimension('status') }} = 'paid'" },
    denominator: { name: "revenue", filter: "{{ Dimension('status') }} = 'open'" },
    filter: "{{ Dimension('channel') }} = 'web'",
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(status varchar, channel varchar, net_amount double);
      insert into main.orders values ('paid', 'web', 12), ('open', 'web', 4), ('paid', 'store', 100), ('open', 'store', 20)`);
    const plan = planMetricFlowQuery({ metrics: ["filtered_ratio"], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
    const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
    assert.equal(Number(rows[0][0]), 3);
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("propagates input filters through nested metric definitions", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  addMetric(discovered, metric, "ratio", "ratio", { numerator: "revenue", denominator: "revenue" });
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "conversion", "conversion", { base_metric: "revenue", conversion_metric: "revenue", entity: "customer" });
  addMetric(discovered, metric, "derived", "derived", { expr: "x * 2", input_metrics: [{ name: "revenue", alias: "x" }] });
  for (const name of ["ratio", "rolling", "conversion", "derived"]) {
    const filtered = `filtered_${name}`;
    addMetric(discovered, metric, filtered, "derived", {
      expr: "value",
      input_metrics: [{ name, alias: "value", filter: "{{ Dimension('status') }} = 'open'" }],
    });
    const plan = planMetricFlowQuery({ metrics: [filtered], groupBy: ["metric_time__day"], where: [], orderBy: [] }, discovered, adapter);
    assert.match(plan.sql, /'open'/, name);
    assert.deepEqual(plan.metrics, [filtered]);
  }
});

test("reports incomplete metric definitions and unsupported nested cumulative inputs", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  const request = { groupBy: ["metric_time__day"], where: [], orderBy: [] };
  const derived = addMetric(discovered, metric, "derived", "derived", {});
  for (const definition of [{}, { input_metrics: [] }, { input_metrics: "revenue" }, { input_metrics: ["revenue"] }]) {
    derived.definition = definition;
    assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["derived"] }, discovered, adapter), { code: "INVALID_METRIC" });
  }
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "ratio", "ratio", { numerator: "revenue", denominator: "revenue" });
  addMetric(discovered, metric, "nested", "cumulative", { input_metric: "ratio", window: "7 days" });
  assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["nested"] }, discovered, adapter), { code: "UNSUPPORTED_CUMULATIVE_INPUT" });
  delete semanticModel.aggTimeDimension;
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["rolling"] }, discovered, adapter), { code: "METRICFLOW_TIME_DIMENSION_REQUIRED" });
});

test("rejects non-simple conversion inputs and missing conversion time dimensions", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  addMetric(discovered, metric, "ratio", "ratio", { numerator: "revenue", denominator: "revenue" });
  const conversion = addMetric(discovered, metric, "conversion", "conversion", {
    base_metric: "revenue",
    conversion_metric: "ratio",
    entity: "customer",
  });
  const request = { metrics: ["conversion"], groupBy: [], where: [], orderBy: [] };
  for (const [base, converted] of [
    ["revenue", "ratio"],
    ["ratio", "revenue"],
  ]) {
    conversion.definition = { base_metric: base, conversion_metric: converted, entity: "customer" };
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "UNSUPPORTED_CONVERSION_INPUT" });
  }
  conversion.definition = { base_metric: "revenue", conversion_metric: "revenue", entity: "customer" };
  delete semanticModel.aggTimeDimension;
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRICFLOW_TIME_DIMENSION_REQUIRED" });
});

test("combines derived cumulative metrics with independent metrics and preserves limits", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "double_rolling", "derived", {
    expr: "rolling_value * 2",
    input_metrics: [{ name: "rolling", alias: "rolling_value" }],
  });
  const request = { metrics: ["double_rolling", "revenue"], groupBy: ["metric_time__day", "status"], where: [], orderBy: ["-double_rolling"], limit: 2 };
  const grouped = planMetricFlowQuery(request, discovered, adapter);
  assert.deepEqual(grouped.metrics, ["double_rolling", "revenue"]);
  assert.match(grouped.sql, /FULL OUTER JOIN/);
  assert.match(grouped.sql, /mf_time_spine/);
  assert.match(grouped.sql, /ORDER BY "double_rolling" DESC\nLIMIT 2$/);
  assert.throws(() => planMetricFlowQuery({ ...request, limit: -1 }, discovered, adapter), { code: "CLI_USAGE" });
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: [] }, discovered, adapter), { code: "CUMULATIVE_METRIC_TIME_REQUIRED" });
  discovered.metrics.find((entry) => entry.name === "rolling").definition = { input_metric: "revenue" };
  const scalar = planMetricFlowQuery({ ...request, groupBy: [] }, discovered, adapter);
  assert.match(scalar.sql, /CROSS JOIN/);
  assert.deepEqual(scalar.metrics, request.metrics);
});

test("combines time-spine metrics with ordinary metrics and validates nested cumulative ratios", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  const filled = addMetric(discovered, metric, "filled", "simple", { type_params: { measure: "net_amount", join_to_timespine: true } });
  filled.dependsOn = metric.dependsOn;
  filled.dependencyNames = metric.dependencyNames;
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "ratio", "ratio", { numerator: "rolling", denominator: "revenue" });
  const request = { metrics: ["filled", "revenue"], groupBy: ["metric_time__day"], where: [], orderBy: [] };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.deepEqual(plan.metrics, request.metrics);
  assert.match(plan.sql, /FULL OUTER JOIN/);
  assert.match(plan.sql, /time_spine/);
  assert.throws(() => planMetricFlowQuery({ ...request, metrics: ["ratio"] }, discovered, adapter), { code: "UNSUPPORTED_CUMULATIVE_QUERY_SHAPE" });
});

test("uses inferred time column types for metric plans", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  adapter.type = "bigquery";
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  addMetric(discovered, metric, "converted", "simple", { type_params: { measure: "converted" } });
  addMetric(discovered, metric, "conversion_count", "conversion", {
    base_metric: "revenue",
    conversion_metric: "converted",
    entity: "customer",
    calculation: "conversions",
  });
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "prior", "derived", {
    expr: "previous",
    input_metrics: [{ name: "revenue", alias: "previous", offset_window: "1 month" }],
  });
  const requests = ["revenue", "rolling", "prior", "conversion_count"].map((name) => ({
    metrics: [name],
    groupBy: ["metric_time__day"],
    where: [],
    orderBy: [],
  }));
  const node = discovered.nodes[0];
  node.columns.find((column) => column.name === "ordered_at").dataType = "DATE";
  const declared = requests.map((request) => planMetricFlowQuery(request, discovered, adapter).sql);
  node.inferredColumns = [node.columns.find((column) => column.name === "ordered_at")];
  node.columns = node.columns.filter((column) => column.name !== "ordered_at");
  assert.deepEqual(
    requests.map((request) => planMetricFlowQuery(request, discovered, adapter).sql),
    declared,
  );
});

test("keeps quoted and nested predicates intact when splitting time filters", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "prior", "derived", {
    expr: "previous",
    input_metrics: [{ name: "revenue", alias: "previous", offset_window: "1 day" }],
  });
  const predicates = [
    "{{ TimeDimension('metric_time', 'day') }} >= '2025-01-01' AND {{ Dimension('status') }} = 'rock ''and'' roll'",
    "({{ Dimension('status') }} = 'open' OR {{ Dimension('status') }} = 'closed and paid')",
  ];
  for (const name of ["rolling", "prior"]) {
    const plan = planMetricFlowQuery(
      { metrics: [name], groupBy: ["metric_time__day", "status"], where: predicates, orderBy: [], limit: 10 },
      discovered,
      adapter,
    );
    assert.match(plan.sql, /rock ''and'' roll/, name);
    assert.match(plan.sql, /closed and paid/, name);
    assert.match(plan.sql, / OR /, name);
    assert.match(plan.sql, /2025-01-01/, name);
    assert.doesNotMatch(plan.sql, /\{\{|\}\}/, name);
    assert.match(plan.sql, /LIMIT 10$/, name);
  }
  const escaped = planMetricFlowQuery(
    {
      metrics: ["rolling"],
      groupBy: ["metric_time__day", "status"],
      where: ["({{ Dimension('status') }} = 'a\\'and\\'b' AND {{ TimeDimension('metric_time', 'day') }} >= '2025-01-01')"],
      orderBy: [],
    },
    discovered,
    adapter,
  );
  assert.match(escaped.sql, /a\\'and\\'b/);
});

test("splits parenthesized time predicates around escaped SQL strings", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", {
    input_metric: "revenue",
    window: "7 days",
  });
  addMetric(discovered, metric, "prior", "derived", {
    expr: "previous",
    input_metrics: [{ name: "revenue", alias: "previous", offset_window: "1 day" }],
  });
  const where = [
    "({{ TimeDimension('metric_time', 'day') }} >= '2025-01-01') AND ({{ Dimension('status') }} = 'rock ''and'' roll')",
    "(({{ Dimension('status') }} = 'a\\'and\\'b') AND ({{ TimeDimension('metric_time', 'day') }} < '2025-02-01'))",
  ];
  for (const name of ["rolling", "prior"]) {
    const { sql } = planMetricFlowQuery(
      {
        metrics: [name],
        groupBy: ["metric_time__day", "status"],
        where,
        orderBy: [],
      },
      discovered,
      adapter,
    );
    assert.match(sql, /rock ''and'' roll/);
    assert.match(sql, /a\\'and\\'b/);
    assert.match(sql, /2025-01-01/);
    assert.match(sql, /2025-02-01/);
    assert.doesNotMatch(sql, /\{\{|\}\}/);
  }
});

test("resolves cumulative and derived inputs from each supported definition field", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  const cumulativeDefinitions = [
    { input_metric: "revenue", window: "2 days" },
    { type_params: { input_metric: "revenue", window: "2 days" } },
    { type_params: { cumulative_type_params: { input_metric: "revenue", window: "2 days" } } },
    { type_params: { cumulative_type_params: { metric: "revenue", window: "2 days" } } },
  ];
  for (const [index, definition] of cumulativeDefinitions.entries()) {
    const name = `rolling_${index}`;
    addMetric(discovered, metric, name, "cumulative", definition);
    const plan = planMetricFlowQuery({ metrics: [name], groupBy: ["metric_time__day"], where: [], orderBy: [] }, discovered, adapter);
    assert.match(plan.sql, /__mf_cumulative_value/, name);
  }

  for (const field of ["name", "metric", "measure"]) {
    const name = `derived_${field}`;
    addMetric(discovered, metric, name, "derived", {
      expr: "source_value",
      input_metrics: [{ [field]: "revenue", alias: "source_value" }],
    });
    const plan = planMetricFlowQuery({ metrics: [name], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
    assert.match(plan.sql, new RegExp(`AS \\"${name}\\"`), field);
  }
});

test("selects compatible time spines when multiple grains are configured", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  const day = discovered.nodes.at(-1);
  discovered.nodes.push({
    ...day,
    name: "hour_spine",
    uniqueId: "model.analytics.hour_spine",
    alias: "hour_spine",
    timeSpine: { standardGranularityColumn: "time_hour", customGranularities: [] },
    columns: [{ name: "time_hour", dataType: "TIMESTAMP", granularity: "hour" }],
  });
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior",
    input_metrics: [{ name: "revenue", alias: "prior", offset_window: "1 day" }],
  });
  const request = { groupBy: ["metric_time__day"], where: [], orderBy: [] };
  const rolling = planMetricFlowQuery({ ...request, metrics: ["rolling"] }, discovered, adapter);
  assert.match(rolling.sql, /"hour_spine"/);
  const previous = planMetricFlowQuery({ ...request, metrics: ["previous"] }, discovered, adapter);
  assert.match(previous.sql, /"time_spine"/);
  assert.doesNotMatch(previous.sql, /"hour_spine"/);
});

test("chooses the appropriate spine when several grains satisfy a query", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  const day = discovered.nodes.at(-1);
  for (const grain of ["hour", "month"]) {
    discovered.nodes.push({
      ...day,
      name: `${grain}_spine`,
      uniqueId: `model.analytics.${grain}_spine`,
      alias: `${grain}_spine`,
      timeSpine: { standardGranularityColumn: `time_${grain}`, customGranularities: [] },
      columns: [{ name: `time_${grain}`, dataType: "TIMESTAMP", granularity: grain }],
    });
  }
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  const filled = addMetric(discovered, metric, "filled", "simple", { type_params: { measure: "net_amount", join_to_timespine: true } });
  const request = { groupBy: ["metric_time__day"], where: [], orderBy: [] };
  for (let index = 0; index < 2; index += 1) {
    const cumulative = planMetricFlowQuery({ ...request, metrics: ["rolling"] }, discovered, adapter).sql;
    assert.match(cumulative, /"hour_spine"/);
    const joined = planMetricFlowQuery({ ...request, metrics: [filled.name] }, discovered, adapter).sql;
    assert.match(joined, /"time_spine"/);
    assert.doesNotMatch(joined, /"hour_spine"|"month_spine"/);
    discovered.nodes.reverse();
  }
});

test("uses the coarsest compatible spine for shifted cumulative metrics", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  const day = discovered.nodes.at(-1);
  for (const grain of ["hour", "month"]) {
    discovered.nodes.push({
      ...day,
      name: `${grain}_spine`,
      uniqueId: `model.analytics.${grain}_spine`,
      alias: `${grain}_spine`,
      timeSpine: { standardGranularityColumn: `time_${grain}`, customGranularities: [] },
      columns: [{ name: `time_${grain}`, dataType: "TIMESTAMP", granularity: grain }],
    });
  }
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "7 days" });
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior",
    input_metrics: [{ name: "rolling", alias: "prior", offset_window: "1 day" }],
  });
  const request = { metrics: ["previous"], groupBy: ["metric_time__day"], where: [], orderBy: [] };
  for (let index = 0; index < 2; index += 1) {
    const { sql } = planMetricFlowQuery(request, discovered, adapter);
    assert.match(sql, /FROM "analytics"\."main"\."time_spine" AS "mf_offset_cumulative_spine_source"/);
    discovered.nodes.reverse();
  }
});

test("applies query filters to conversion and semi additive metric inputs", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.dimensions.push({ name: "event_type", type: "categorical", expr: "event_type" });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  metric.definition.filter = "{{ Dimension('event_type') }} = 'base'";
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max", window_groupings: ["customer"] };
  addMetric(discovered, metric, "converted", "simple", {
    type_params: { measure: "converted" },
    filter: "{{ Dimension('event_type') }} = 'conversion'",
  });
  addMetric(discovered, metric, "conversion", "conversion", {
    base_metric: "revenue",
    conversion_metric: "converted",
    entity: "customer",
    calculation: "conversions",
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(id integer, customer_id integer, status varchar, event_type varchar, net_amount double, ordered_at timestamp);
      insert into main.orders values
      (1, 1, 'open', 'base', 2, '2025-01-01'),
      (2, 1, 'open', 'base', 5, '2025-01-02'),
      (3, 1, 'open', 'conversion', 0, '2025-01-03'),
      (4, 2, 'closed', 'base', 100, '2025-01-02'),
      (5, 2, 'closed', 'conversion', 0, '2025-01-03')`);
    const request = { groupBy: [], where: ["{{ Dimension('status') }} = 'open'"], orderBy: [] };
    const revenue = planMetricFlowQuery({ ...request, metrics: ["revenue"] }, discovered, adapter);
    assert.equal(Number((await connection.runAndReadAll(revenue.sql)).getRowsJS()[0][0]), 5);
    const conversion = planMetricFlowQuery({ ...request, metrics: ["conversion"] }, discovered, adapter);
    assert.equal(Number((await connection.runAndReadAll(conversion.sql)).getRowsJS()[0][0]), 1);
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("executes shifted semi additive metrics with time and dimension filters", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max", window_groupings: ["customer"] };
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior",
    input_metrics: [{ name: "revenue", alias: "prior", offset_window: "1 day" }],
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`
      create table main.orders(customer_id integer, status varchar, net_amount double, ordered_at timestamp);
      insert into main.orders values
        (1, 'open', 2, '2025-01-01 09:00:00'), (1, 'open', 5, '2025-01-01 16:00:00'),
        (2, 'open', 7, '2025-01-01 12:00:00'), (3, 'closed', 100, '2025-01-01 12:00:00'),
        (1, 'open', 11, '2025-01-02 10:00:00'), (2, 'open', 13, '2025-01-02 12:00:00');
      create table main.time_spine as
        select cast(day as date) as date_day from generate_series(date '2025-01-01', date '2025-01-04', interval 1 day) as dates(day);
    `);
    for (const where of [
      ["{{ TimeDimension('metric_time', 'day') }} >= '2025-01-02'", "{{ Dimension('status') }} = 'open'"],
      ["({{ TimeDimension('metric_time', 'day') }} >= '2025-01-03' OR {{ Dimension('status') }} = 'open')"],
    ]) {
      const plan = planMetricFlowQuery(
        {
          metrics: ["previous"],
          groupBy: ["metric_time__day", "status"],
          where,
          startTime: "2025-01-02",
          endTime: "2025-01-03",
          orderBy: ["metric_time__day"],
        },
        discovered,
        adapter,
      );
      const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
      assert.deepEqual(
        rows.map((row) => [row[0].toISOString().slice(0, 10), row[1], row[2]]),
        [
          ["2025-01-02", "open", 12],
          ["2025-01-03", "open", 24],
        ],
      );
    }
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("reports missing aggregation-time dimensions in specialized plans", () => {
  for (const [configure, groupBy, bounds] of [
    [({ metric }) => (metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max" }), [], {}],
    [({ metric }) => (metric.definition.type_params.join_to_timespine = true), ["metric_time__day"], {}],
    [({ discovered, metric }) => addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue" }), [], { startTime: "2025-01-01" }],
  ]) {
    const context = fixture();
    delete context.semanticModel.aggTimeDimension;
    const configured = configure(context);
    const name = configured?.uniqueId ? configured.name : "revenue";
    assert.throws(
      () => planMetricFlowQuery({ metrics: [name], groupBy, where: [], orderBy: [], ...bounds }, context.discovered, context.adapter),
      { code: "METRICFLOW_TIME_DIMENSION_REQUIRED" },
      name,
    );
  }
});

test("validates time-spine precision and query limits for each plan shape", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "filled", "simple", { type_params: { measure: "net_amount", join_to_timespine: true } });
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "1 day" });
  addMetric(discovered, metric, "prior", "derived", {
    expr: "previous",
    input_metrics: [{ name: "revenue", alias: "previous", offset_window: "1 day" }],
  });
  const request = { groupBy: ["metric_time__day"], where: [], orderBy: ["metric_time__day"] };
  for (const name of ["revenue", "filled", "rolling", "prior"]) {
    const plan = planMetricFlowQuery({ ...request, metrics: [name], limit: 0 }, discovered, adapter);
    assert.match(plan.sql, /LIMIT 0$/, name);
    for (const limit of [-1, 1.5, Infinity]) {
      assert.throws(() => planMetricFlowQuery({ ...request, metrics: [name], limit }, discovered, adapter), { code: "CLI_USAGE" }, name);
    }
  }
  for (const type of ["trino", "athena", "duckdb"]) {
    const warehouse = { ...adapter, type };
    assert.throws(
      () => planMetricFlowQuery({ ...request, metrics: ["revenue"], groupBy: ["metric_time__nanosecond"], orderBy: [] }, discovered, warehouse),
      { code: "INVALID_TIME_GRAIN" },
      type,
    );
  }
  for (const type of ["trino", "athena"]) {
    assert.throws(
      () => planMetricFlowQuery({ ...request, metrics: ["revenue"], groupBy: ["metric_time__microsecond"], orderBy: [] }, discovered, { ...adapter, type }),
      { code: "INVALID_TIME_GRAIN" },
      type,
    );
  }
});

test("resolves disabled semantic sources and reports missing sources", () => {
  const { discovered, adapter, semanticModel } = fixture();
  const request = { metrics: ["revenue"], groupBy: ["status"], where: [], orderBy: [] };
  const [node] = discovered.nodes;
  discovered.nodes = [];
  discovered.disabledNodes.push(node);
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /orders/);
  discovered.disabledNodes = [];
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "SEMANTIC_MODEL_MODEL_NOT_FOUND" });
  discovered.nodes.push(node);
  semanticModel.measures = [];
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRIC_MEASURE_NOT_FOUND" });
});

test("chooses compatible spines for shifted and cumulative metrics", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  const daySpine = discovered.nodes[1];
  for (const grain of ["hour", "month"]) {
    discovered.nodes.push({
      ...daySpine,
      name: `${grain}_spine`,
      uniqueId: `model.analytics.${grain}_spine`,
      alias: `${grain}_spine`,
      timeSpine: { standardGranularityColumn: `time_${grain}`, customGranularities: [] },
      columns: [{ name: `time_${grain}`, dataType: "TIMESTAMP", granularity: grain }],
    });
  }
  addMetric(discovered, metric, "prior", "derived", {
    expr: "previous",
    input_metrics: [{ name: "revenue", alias: "previous", offset_window: "1 day" }],
  });
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "1 day" });
  const request = { groupBy: ["metric_time__day"], where: [], orderBy: [] };
  for (const reverse of [false, true]) {
    if (reverse) discovered.nodes.reverse();
    const shifted = planMetricFlowQuery({ ...request, metrics: ["prior"] }, discovered, adapter);
    assert.match(shifted.sql, /time_spine/);
    assert.doesNotMatch(shifted.sql, /hour_spine|month_spine/);
    const cumulative = planMetricFlowQuery({ ...request, metrics: ["rolling"] }, discovered, adapter);
    assert.match(cumulative.sql, /hour_spine/);
    assert.doesNotMatch(cumulative.sql, /month_spine/);
  }
});

test("validates unresolved semantic models and missing aggregations", () => {
  const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
  {
    const { discovered, adapter, metric } = fixture();
    metric.definition = {};
    delete metric.semanticModelName;
    metric.dependsOn = [];
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "METRIC_SEMANTIC_MODEL_NOT_FOUND" });
  }
  {
    const { discovered, adapter, metric, semanticModel } = fixture();
    metric.definition = { type_params: { measure: "net_amount" } };
    delete semanticModel.measures[0].agg;
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "INVALID_METRIC" });
  }
});

test("reports empty and ambiguous dimension references", () => {
  const { discovered, adapter, semanticModel } = fixture();
  const request = { metrics: ["revenue"], groupBy: ["__"], where: [], orderBy: [] };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "CLI_USAGE" });
  semanticModel.dimensions.push({ name: "status", type: "categorical", expr: "other_status" });
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["status"] }, discovered, adapter), { code: "DIMENSION_AMBIGUOUS" });
  assert.throws(() => planDimensionValuesQuery("status", [], [], discovered, adapter), { code: "CLI_USAGE" });
});

test("rejects unsupported filter macros in ordinary and cumulative queries", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "3 days" });
  for (const name of ["revenue", "rolling"]) {
    for (const filter of ["{{ invalid('x') }}", "status = 'open' }}"]) {
      assert.throws(
        () => planMetricFlowQuery({ metrics: [name], groupBy: ["metric_time__day"], where: [filter], orderBy: [] }, discovered, adapter),
        { code: "INVALID_METRICFLOW_FILTER" },
        name + ": " + filter,
      );
    }
  }
});

test("resolves entity filters against cumulative metric inputs", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "revenue", window: "3 days" });
  const plan = planMetricFlowQuery(
    {
      metrics: ["rolling"],
      groupBy: ["metric_time__day"],
      where: ["{{ Entity('customer') }} = 7"],
      orderBy: [],
    },
    discovered,
    adapter,
  );
  assert.match(plan.sql, /customer_id.*= 7/);
});

test("uses semantic names when entity and dimension expressions are omitted", () => {
  const { discovered, adapter, semanticModel } = fixture();
  semanticModel.entities.push({ name: "account_id", type: "primary" });
  semanticModel.dimensions.push({ name: "country", type: "categorical" });
  discovered.nodes[0].columns.push({ name: "account_id", dataType: "INTEGER" }, { name: "country", dataType: "VARCHAR" });
  const plan = planMetricFlowQuery({ metrics: ["revenue"], groupBy: ["@entity:account_id", "country"], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /"mf_source"\."account_id"/);
  assert.match(plan.sql, /"mf_source"\."country"/);
});

test("uses time grain metadata from semantic dimensions or model columns", () => {
  for (const grainSource of ["dimension", "type_params", "column", "default"]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    addTimeSpine(discovered, semanticModel);
    const dimension = semanticModel.dimensions[1];
    const column = discovered.nodes[0].columns[2];
    delete dimension.time_granularity;
    delete column.granularity;
    if (grainSource === "dimension") dimension.time_granularity = "day";
    if (grainSource === "type_params") dimension.type_params = { time_granularity: "day" };
    if (grainSource === "column") column.granularity = "day";
    metric.definition.type_params.join_to_timespine = true;
    const plan = planMetricFlowQuery({ metrics: ["revenue"], groupBy: ["ordered_at"], where: [], orderBy: [] }, discovered, adapter);
    assert.match(plan.sql, /time_spine/, grainSource);
  }
});

test("counts rows in cumulative and conversion metrics with filtered inputs", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.dimensions.push({ name: "event_type", type: "categorical", expr: "event_type" });
  semanticModel.measures.push({ name: "events", agg: "count", expr: "*" });
  for (const event of ["base", "conversion"]) {
    addMetric(discovered, metric, event, "simple", {
      type_params: { measure: "events" },
      filter: `{{ Dimension('event_type') }} = '${event}'`,
    });
  }
  addMetric(discovered, metric, "rolling", "cumulative", { input_metric: "base", window: "2 days" });
  addMetric(discovered, metric, "rate", "conversion", { base_metric: "base", conversion_metric: "conversion", entity: "customer" });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`
      create table orders(customer_id integer, event_type varchar, ordered_at timestamp);
      insert into orders values
        (1, 'base', '2025-01-01'), (2, 'base', '2025-01-02'), (1, 'conversion', '2025-01-02');
      create table time_spine as
        select cast(day as date) as date_day from generate_series(date '2025-01-01', date '2025-01-03', interval 1 day) as dates(day);
    `);
    const rolling = planMetricFlowQuery(
      { metrics: ["rolling"], groupBy: ["metric_time"], where: [], orderBy: ["metric_time"], startTime: "2025-01-01", endTime: "2025-01-03" },
      discovered,
      adapter,
    );
    const rows = (await connection.runAndReadAll(rolling.sql)).getRowsJS();
    assert.deepEqual(
      rows.map(([day, count]) => [day.toISOString().slice(0, 10), Number(count)]),
      [
        ["2025-01-01", 1],
        ["2025-01-02", 2],
        ["2025-01-03", 1],
      ],
    );
    const rate = planMetricFlowQuery({ metrics: ["rate"], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
    const result = (await connection.runAndReadAll(rate.sql)).getRowsJS();
    assert.equal(Number(result[0][0]), 0.5);
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("reports ambiguous derived input aliases with different filters", () => {
  const { discovered, adapter, metric } = fixture();
  addMetric(discovered, metric, "gross", "simple", {
    type_params: { measure: "net_amount" },
    filter: "{{ Dimension('status') }} = 'closed'",
  });
  addMetric(discovered, metric, "ambiguous", "derived", {
    expr: "gross + net",
    input_metrics: [
      { name: "revenue", alias: "gross" },
      { name: "gross", alias: "net" },
    ],
  });
  assert.throws(() => planMetricFlowQuery({ metrics: ["ambiguous"], groupBy: [], where: [], orderBy: [] }, discovered, adapter), {
    code: "INVALID_METRIC_EXPRESSION",
  });
});

test("treats an empty metric filter group as an ungrouped reference", () => {
  const { discovered, adapter } = fixture();
  const request = { metrics: ["revenue"], groupBy: ["status"], orderBy: [] };
  const ungrouped = planMetricFlowQuery({ ...request, where: ["{{ Metric('revenue') }} > 10"] }, discovered, adapter);
  for (const reference of ["{{ Metric('revenue', group_by=[]) }}", "{{ Metric('revenue', [ ]) }}"]) {
    const plan = planMetricFlowQuery({ ...request, where: [`${reference} > 10`] }, discovered, adapter);
    assert.equal(plan.sql, ungrouped.sql, reference);
  }
  assert.throws(() => planMetricFlowQuery({ ...request, where: ["{{ Metric('revenue', group_by=['']) }} > 10"] }, discovered, adapter), {
    code: "INVALID_METRICFLOW_FILTER",
  });
});

test("filters rows by a metric grouped by an entity", async () => {
  const { discovered, adapter, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(customer_id integer, status varchar, net_amount double);
      insert into main.orders values (1, 'open', 10), (1, 'closed', 8), (2, 'open', 20), (3, 'closed', 5);`);
    const plan = planMetricFlowQuery(
      {
        metrics: ["revenue"],
        groupBy: ["status"],
        where: ["{{ Metric('revenue', group_by=['customer']) }} > 15"],
        orderBy: ["status"],
      },
      discovered,
      adapter,
    );
    const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
    assert.deepEqual(
      rows.map(([status, revenue]) => [status, Number(revenue)]),
      [
        ["closed", 8],
        ["open", 30],
      ],
    );
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("uses daily grain for an unqualified metric time with joined and shifted metrics", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  addTimeSpine(discovered, semanticModel);
  metric.definition.type_params.join_to_timespine = true;
  metric.definition.type_params.fill_nulls_with = 0;
  addMetric(discovered, metric, "base_revenue", "simple", { type_params: { measure: "net_amount" } });
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior",
    input_metrics: [{ name: "base_revenue", alias: "prior", offset_window: "1 day" }],
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(ordered_at timestamp, net_amount double);
      insert into main.orders values ('2025-01-01 12:00:00', 10), ('2025-01-03 12:00:00', 20);
      create table main.time_spine(date_day date);
      insert into main.time_spine values ('2025-01-01'), ('2025-01-02'), ('2025-01-03'), ('2025-01-04');`);
    const where = ["{{ TimeDimension('metric_time', 'day') }} >= '2025-01-02'"];
    for (const [name, expected] of [
      [
        "revenue",
        [
          ["2025-01-02", 0],
          ["2025-01-03", 20],
          ["2025-01-04", 0],
        ],
      ],
      [
        "previous",
        [
          ["2025-01-02", 10],
          ["2025-01-04", 20],
        ],
      ],
    ]) {
      const plan = planMetricFlowQuery({ metrics: [name], groupBy: ["metric_time"], where, orderBy: ["metric_time"] }, discovered, adapter);
      const rows = (await connection.runAndReadAll(`select cast(cast("metric_time" as date) as varchar), "${name}" from (${plan.sql}) order by 1`)).getRowsJS();
      assert.deepEqual(rows, expected, name);
    }
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("combines input and metric filters in derived, cumulative, and conversion queries", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  semanticModel.dimensions.push({ name: "channel", type: "categorical", expr: "channel" });
  semanticModel.measures.push({ name: "event_count", agg: "count", expr: "id" });
  addMetric(discovered, metric, "event_count", "simple", { type_params: { measure: "event_count" } });
  const paid = "{{ Dimension('status') }} = 'paid'";
  const open = "{{ Dimension('status') }} = 'open'";
  const web = "{{ Dimension('channel') }} = 'web'";
  addMetric(discovered, metric, "scaled", "derived", {
    expr: "amount * 2",
    input_metrics: [{ name: "revenue", alias: "amount", filter: paid }],
    filter: web,
  });
  addMetric(discovered, metric, "total", "cumulative", { input_metric: { name: "revenue", filter: paid }, filter: web });
  addMetric(discovered, metric, "conversions", "conversion", {
    base_metric: { name: "revenue", filter: paid },
    conversion_metric: { name: "event_count", filter: open },
    entity: "customer",
    calculation: "conversions",
    filter: web,
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table main.orders(id integer, customer_id integer, status varchar, channel varchar, net_amount double, ordered_at timestamp);
      insert into main.orders values
      (1, 1, 'paid', 'web', 12, '2025-01-01'), (2, 1, 'open', 'web', 4, '2025-01-02'),
      (3, 2, 'paid', 'store', 100, '2025-01-01'), (4, 2, 'open', 'store', 20, '2025-01-02');
      create table main.time_spine(date_day date);
      insert into main.time_spine values ('2025-01-01'), ('2025-01-02');`);
    for (const [name, expected] of [
      ["scaled", 24],
      ["total", 12],
      ["conversions", 1],
    ]) {
      const plan = planMetricFlowQuery({ metrics: [name], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
      const rows = (await connection.runAndReadAll(plan.sql)).getRowsJS();
      assert.equal(Number(rows[0][0]), expected, name);
    }
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("executes conversions with calculated time dimensions and optional fills", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  semanticModel.dimensions.find((dimension) => dimension.name === "ordered_at").expr = "date_trunc('day', ordered_at)";
  semanticModel.dimensions.push({
    name: "event_type",
    type: "categorical",
    expr: "event_type",
  });
  semanticModel.entities.push({
    name: "customer",
    type: "primary",
    expr: "customer_id",
  });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  metric.definition.filter = "{{ Dimension('event_type') }} = 'base'";
  const converted = addMetric(discovered, metric, "converted", "simple", {
    type_params: { measure: "converted" },
    filter: "{{ Dimension('event_type') }} = 'conversion'",
  });
  const conversion = addMetric(discovered, metric, "conversions", "conversion", {
    base_metric: "revenue",
    conversion_metric: "converted",
    entity: "customer",
    calculation: "conversions",
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(`create table orders(id integer, customer_id integer, status varchar, event_type varchar, net_amount double, ordered_at timestamp);
      insert into orders values (1, 1, 'open', 'base', 1, '2025-01-01 10:00:00'),
      (2, 2, 'closed', 'base', 1, '2025-01-02 10:00:00'), (3, 1, 'open', 'conversion', 0, '2025-01-03 10:00:00')`);
    const request = {
      metrics: ["conversions"],
      groupBy: ["status"],
      where: [],
      orderBy: ["status"],
    };
    const withoutFill = planMetricFlowQuery(request, discovered, adapter);
    assert.match(withoutFill.sql, /date_trunc\('day', "mf_.*"\."ordered_at"\)/i);
    const values = async (plan) =>
      (await connection.runAndReadAll(plan.sql)).getRowsJS().map(([status, value]) => [status, value === null ? null : Number(value)]);
    assert.deepEqual(await values(withoutFill), [
      ["closed", null],
      ["open", 1],
    ]);
    conversion.definition.fill_nulls_with = 0;
    assert.deepEqual(await values(planMetricFlowQuery(request, discovered, adapter)), [
      ["closed", 0],
      ["open", 1],
    ]);
    delete conversion.definition.fill_nulls_with;
    metric.definition.type_params.measure = {
      name: "net_amount",
      fill_nulls_with: 4,
    };
    for (const fill of [null, 7]) {
      converted.definition.type_params.measure = {
        name: "converted",
        fill_nulls_with: fill,
      };
      const plan = planMetricFlowQuery(request, discovered, adapter);
      assert.match(plan.sql, /COALESCE\(SUM\([^\n]+, 4\)/);
      assert.deepEqual(await values(plan), [
        ["closed", fill],
        ["open", 1],
      ]);
    }
    conversion.definition.type_params = { fill_nulls_with: null };
    const nullFill = planMetricFlowQuery(request, discovered, adapter);
    assert.match(nullFill.sql, /COALESCE\(COALESCE\([^\n]+, 7\), NULL\)/);
    assert.deepEqual(await values(nullFill), [
      ["closed", 7],
      ["open", 1],
    ]);
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("resolves dimension qualifiers from model and entity metadata", () => {
  const request = { metrics: ["revenue"], where: [], orderBy: [] };
  for (const entity of ["customer", { name: "customer" }]) {
    const { discovered, adapter, semanticModel } = fixture();
    semanticModel.primaryEntity = "order";
    semanticModel.dimensions[0].entity = entity;
    for (const prefix of ["orders", "analytics", "order", "customer"]) {
      const plan = planMetricFlowQuery({ ...request, groupBy: [`${prefix}__status`] }, discovered, adapter);
      assert.match(plan.sql, /"mf_source"\."status"/, prefix);
    }
    assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["supplier__status"] }, discovered, adapter), {
      code: "DIMENSION_NOT_FOUND",
    });
  }
});

test("combines legacy percentile approximation and discrete settings", () => {
  const request = { metrics: ["revenue"], groupBy: [], where: [], orderBy: [] };
  for (const [approximate, discrete, type] of [
    [false, false, "continuous"],
    [false, true, "discrete"],
    [true, false, "approximate_continuous"],
    [true, true, "approximate_discrete"],
  ]) {
    const { discovered, adapter, semanticModel } = fixture();
    adapter.type = type === "approximate_discrete" ? "spark" : "duckdb";
    Object.assign(semanticModel.measures[0], {
      agg: "percentile",
      agg_params: {
        percentile: 0.95,
        use_approximate_percentile: approximate,
        use_discrete_percentile: discrete,
      },
    });
    const legacy = planMetricFlowQuery(request, discovered, adapter).sql;
    const explicit = fixture();
    explicit.adapter.type = adapter.type;
    explicit.semanticModel.measures[0].agg = "percentile";
    Object.assign(explicit.metric.definition.type_params, {
      percentile: 95,
      percentile_type: type,
    });
    assert.equal(legacy, planMetricFlowQuery(request, explicit.discovered, explicit.adapter).sql, type);
  }
});

test("executes unqualified time filters for cumulative, shifted, and spine-joined metrics", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", {
    input_metric: "revenue",
    window: "7 days",
    join_to_timespine: true,
  });
  addMetric(discovered, metric, "previous", "derived", {
    expr: "a",
    input_metrics: [{ name: "revenue", alias: "a", offset_window: "1 day" }],
  });
  addMetric(discovered, metric, "filled", "simple", {
    type_params: {
      measure: "net_amount",
      join_to_timespine: true,
      fill_nulls_with: 0,
    },
  });
  const request = {
    groupBy: ["metric_time__day"],
    orderBy: ["metric_time__day"],
  };
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table orders(status varchar, net_amount double, ordered_at timestamp);" +
        "insert into orders values ('open', 10, '2025-01-01'), ('open', 20, '2025-01-02'), ('closed', 5, '2025-01-03');" +
        "create table time_spine as select cast(day as date) as date_day from generate_series(date '2025-01-01', date '2025-01-03', interval 1 day) as dates(day)",
    );
    for (const [name, filter, expected] of [
      ["rolling", "{{ TimeDimension('metric_time') }} >= '2025-01-02'", [30, 35]],
      ["previous", "{{ TimeDimension('metric_time') }} >= '2025-01-02'", [10, 20]],
      ["filled", "{{ Dimension('ordered_at__day') }} >= '2025-01-02'", [20, 5]],
    ]) {
      const plan = planMetricFlowQuery({ ...request, metrics: [name], where: [filter] }, discovered, adapter);
      const rows = (await connection.runAndReadAll(`select "${name}" from (${plan.sql}) order by metric_time__day`)).getRowsJS();
      assert.deepEqual(
        rows.map(([value]) => Number(value)),
        expected,
        name,
      );
    }
    assert.throws(
      () =>
        planMetricFlowQuery(
          {
            ...request,
            metrics: ["rolling"],
            where: ["{{ TimeDimension('metric_time', 'fortnight') }} >= '2025-01-02'"],
          },
          discovered,
          adapter,
        ),
      { code: "INVALID_TIME_GRAIN" },
    );
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("aligns offset-to-grain metrics to the configured time spine", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "month_aligned", "derived", {
    expr: "prior",
    input_metrics: [{ name: "revenue", alias: "prior", offset_to_grain: "month" }],
  });
  const request = {
    metrics: ["month_aligned"],
    groupBy: ["metric_time__day"],
    where: [],
    orderBy: ["metric_time__day"],
  };
  for (const type of ["duckdb", "bigquery", "trino"]) {
    const plan = planMetricFlowQuery(request, discovered, { ...adapter, type });
    assert.match(plan.sql, /mf_offset_time_spine/);
    assert.match(plan.sql, /DATE_TRUNC\([^\n]*month/i);
    assert.match(plan.sql, /ORDER BY "metric_time__day" ASC$/);
  }
});

test("groups semi-additive conversion inputs by unqualified metric time", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({
    name: "customer",
    type: "primary",
    expr: "customer_id",
  });
  semanticModel.measures.push({
    name: "order_count",
    agg: "count",
    expr: "id",
  });
  metric.definition.non_additive_dimension = {
    name: "ordered_at",
    window_choice: "min",
    window_groupings: ["customer"],
  };
  addMetric(discovered, metric, "count_orders", "simple", {
    type_params: { measure: "order_count" },
  });
  addMetric(discovered, metric, "conversion_rate", "conversion", {
    base_metric: "revenue",
    conversion_metric: "count_orders",
    entity: "customer",
    calculation: "conversion_rate",
  });
  const plan = planMetricFlowQuery(
    {
      metrics: ["conversion_rate"],
      groupBy: ["metric_time__month", "status"],
      where: ["{{ Dimension('status') }} = 'open'"],
      orderBy: [],
    },
    discovered,
    adapter,
  );
  assert.match(plan.sql, /MIN\(/);
  assert.match(plan.sql, /__mf_base_window_group_0/);
  assert.match(plan.sql, /metric_time__month/);
  assert.match(plan.sql, /NULLIF\(/);
});

test("groups both semi-additive conversion events by metric time", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({ name: "customer", type: "primary", expr: "customer_id" });
  metric.definition.non_additive_dimension = { name: "ordered_at", window_choice: "max", window_groupings: ["customer"] };
  addMetric(discovered, metric, "conversion", "conversion", {
    base_metric: "revenue",
    conversion_metric: "revenue",
    entity: "customer",
    calculation: "conversion_rate",
    window: "7 days",
  });
  const plan = planMetricFlowQuery({ metrics: ["conversion"], groupBy: ["metric_time"], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /__mf_base_window_group_0/);
  assert.match(plan.sql, /__mf_conversion_window_group_0/);
  assert.match(plan.sql, /MAX\(/);
  assert.match(plan.sql, /DATE_TRUNC\('day', .*ordered_at/);
  assert.match(plan.sql, /AS "metric_time"/);
});

test("combines scalar ratio inputs with time-spine and semi-additive settings", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  metric.definition.non_additive_dimension = {
    name: "ordered_at",
    window_choice: "min",
  };
  metric.definition.type_params.join_to_timespine = true;
  semanticModel.measures.push({
    name: "order_count",
    agg: "count",
    expr: "id",
  });
  addMetric(discovered, metric, "count_orders", "simple", {
    type_params: { measure: "order_count" },
  });
  addMetric(discovered, metric, "average_order", "ratio", {
    numerator: "revenue",
    denominator: "count_orders",
  });
  const plan = planMetricFlowQuery(
    {
      metrics: ["average_order"],
      groupBy: [],
      where: ["{{ Dimension('status') }} = 'open'"],
      orderBy: [],
    },
    discovered,
    adapter,
  );
  assert.match(plan.sql, /CROSS JOIN/);
  assert.match(plan.sql, /MIN\(/);
  assert.match(plan.sql, /NULLIF\(/);
});

test("executes bounded offsets with unqualified metric time", async () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  delete discovered.nodes[0].database;
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior",
    input_metrics: [{ name: "revenue", alias: "prior", offset_window: "1 day" }],
  });
  const database = await DuckDBInstance.create(":memory:");
  const connection = await database.connect();
  try {
    await connection.run(
      "create table orders(status varchar, net_amount double, ordered_at timestamp);" +
        "insert into orders values ('open', 10, '2025-01-01'), ('open', 20, '2025-01-02'), ('open', 30, '2025-01-03');" +
        "create table time_spine as select cast(day as date) as date_day from generate_series(date '2025-01-01', date '2025-01-04', interval 1 day) as days(day)",
    );
    for (const nonAdditive of [false, true]) {
      if (nonAdditive)
        metric.definition.non_additive_dimension = {
          name: "ordered_at",
          window_choice: "max",
        };
      const plan = planMetricFlowQuery(
        {
          metrics: ["previous"],
          groupBy: ["metric_time"],
          where: [],
          orderBy: ["metric_time"],
          startTime: "2025-01-02",
          endTime: "2025-01-03",
        },
        discovered,
        adapter,
      );
      const rows = (await connection.runAndReadAll(`select previous from (${plan.sql}) order by metric_time`)).getRowsJS();
      assert.deepEqual(
        rows.map(([value]) => Number(value)),
        [10, 20],
      );
    }
  } finally {
    connection.disconnectSync();
    database.closeSync();
  }
});

test("resolves conversion properties that refer to entities", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  semanticModel.entities.push({
    name: "customer",
    type: "primary",
    expr: "customer_id",
  });
  semanticModel.measures.push({ name: "converted", agg: "count", expr: "id" });
  addMetric(discovered, metric, "conversion", "conversion", {
    base_measure: "net_amount",
    conversion_measure: "converted",
    entity: "customer",
    constant_properties: { customer: "customer", status: "status" },
  });
  const plan = planMetricFlowQuery({ metrics: ["conversion"], groupBy: [], where: [], orderBy: [] }, discovered, adapter);
  assert.match(plan.sql, /"customer_id" AS "__mf_constant_0_base"/);
  assert.match(plan.sql, /"customer_id" AS "__mf_constant_0_conversion"/);
  assert.match(plan.sql, /"status" AS "__mf_constant_1_base"/);
  assert.match(plan.sql, /"status" AS "__mf_constant_1_conversion"/);
});

test("uses column and nested dimension grains when joining the time spine", () => {
  for (const nested of [false, true]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    addTimeSpine(discovered, semanticModel);
    delete semanticModel.dimensions[1].time_granularity;
    if (nested) {
      semanticModel.dimensions[1].type_params = { time_granularity: "day" };
      discovered.nodes[0].columns[2].granularity = "month";
    }
    metric.definition.type_params.join_to_timespine = true;
    const plan = planMetricFlowQuery(
      {
        metrics: ["revenue"],
        groupBy: ["metric_time__day"],
        where: ["{{ TimeDimension('ordered_at', 'month') }} = '2025-01-01'"],
        orderBy: [],
      },
      discovered,
      adapter,
    );
    assert.match(plan.sql, /DATE_TRUNC\('month', .*date_day/);
    assert.match(plan.sql, /"metric_time__day"/);
  }
});

test("groups scalar semi-additive cumulative metrics by the source time dimension", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.entities.push({
    name: "customer",
    type: "primary",
    expr: "customer_id",
  });
  metric.definition.non_additive_dimension = {
    name: "ordered_at",
    window_choice: "max",
    window_groupings: ["customer"],
  };
  addMetric(discovered, metric, "total", "cumulative", {
    input_metric: "revenue",
  });
  const request = {
    metrics: ["total"],
    groupBy: ["ordered_at", "status"],
    where: [],
    orderBy: [],
  };
  const plan = planMetricFlowQuery(request, discovered, adapter);
  assert.match(plan.sql, /mf_cumulative_scalar_non_additive_latest/);
  assert.match(plan.sql, /"ordered_at" AS "ordered_at"/);
  assert.match(plan.sql, /__mf_window_key_1/);
  assert.throws(() => planMetricFlowQuery({ ...request, limit: -1 }, discovered, adapter), { code: "CLI_USAGE" });
});

test("validates custom grains for shifted cumulative metrics", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  addMetric(discovered, metric, "rolling", "cumulative", {
    input_metric: "revenue",
    window: "7 days",
  });
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior * 2",
    input_metrics: [{ name: "rolling", alias: "prior", offset_window: "1 month" }],
  });
  const request = {
    metrics: ["previous"],
    groupBy: ["metric_time", "status"],
    where: [],
    orderBy: [],
  };
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /"metric_time__day"/);
  assert.throws(() => planMetricFlowQuery({ ...request, groupBy: ["metric_time__fiscal_week", "status"] }, discovered, adapter), {
    code: "INVALID_TIME_GRAIN",
  });
});

test("ignores time spines whose standard column is missing", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  const spine = discovered.nodes.at(-1);
  const validSpine = {
    ...spine,
    name: "valid_spine",
    uniqueId: "model.analytics.valid_spine",
    alias: "valid_spine",
  };
  spine.timeSpine = {
    ...spine.timeSpine,
    standardGranularityColumn: "missing",
  };
  metric.definition.type_params.join_to_timespine = true;
  const request = {
    metrics: ["revenue"],
    groupBy: ["metric_time__day"],
    where: [],
    orderBy: [],
  };
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), {
    code: "TIME_SPINE_REQUIRED",
  });
  discovered.nodes.push(validSpine);
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /valid_spine/);
});

test("ignores incomplete time spines for cumulative and offset metrics", () => {
  for (const metricType of ["cumulative", "offset"]) {
    const { discovered, adapter, metric, semanticModel } = fixture();
    addTimeSpine(discovered, semanticModel);
    const spine = discovered.nodes.at(-1);
    const validSpine = {
      ...spine,
      name: "valid_spine",
      uniqueId: "model.analytics.valid_spine",
      alias: "valid_spine",
    };
    spine.timeSpine = {
      ...spine.timeSpine,
      standardGranularityColumn: "missing",
    };
    if (metricType === "cumulative") {
      addMetric(discovered, metric, "derived", "cumulative", {
        input_metric: "revenue",
        window: "7 days",
      });
    } else {
      addMetric(discovered, metric, "derived", "derived", {
        expr: "prior",
        input_metrics: [{ name: "revenue", alias: "prior", offset_window: "1 day" }],
      });
    }
    const request = {
      metrics: ["derived"],
      groupBy: ["metric_time__day"],
      where: [],
      orderBy: [],
    };
    assert.throws(() => planMetricFlowQuery(request, discovered, adapter), { code: "TIME_SPINE_REQUIRED" }, metricType);
    discovered.nodes.push(validSpine);
    assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /valid_spine/, metricType);
  }
});

test("reports unsupported source time grains for time-spine joins", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  semanticModel.dimensions[1].time_granularity = "invalid";
  metric.definition.type_params.join_to_timespine = true;
  assert.throws(
    () =>
      planMetricFlowQuery(
        {
          metrics: ["revenue"],
          groupBy: ["ordered_at"],
          where: [],
          orderBy: [],
        },
        discovered,
        adapter,
      ),
    {
      code: "INVALID_TIME_GRAIN",
    },
  );
});

test("uses the model column grain when cumulative dimensions omit it", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  addTimeSpine(discovered, semanticModel);
  delete semanticModel.dimensions[1].time_granularity;
  addMetric(discovered, metric, "rolling", "cumulative", {
    input_metric: "revenue",
    window: "3 days",
  });
  const request = {
    metrics: ["rolling"],
    groupBy: ["metric_time"],
    where: [],
    orderBy: [],
  };
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /date_day/);
  discovered.nodes.at(-1).columns[0].granularity = "month";
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), {
    code: "TIME_SPINE_GRAIN_UNAVAILABLE",
  });
  delete discovered.nodes[0].columns[2].granularity;
  assert.match(planMetricFlowQuery(request, discovered, adapter).sql, /date_day/);
});

test("plans unqualified metric time for shifted and cumulative semi-additive metrics", () => {
  const { discovered, adapter, metric, semanticModel } = fixture();
  const request = {
    metrics: ["previous"],
    groupBy: ["metric_time"],
    where: [],
    orderBy: [],
  };
  addMetric(discovered, metric, "previous", "derived", {
    expr: "prior",
    input_metrics: [{ name: "revenue", alias: "prior", offset_window: "1 day" }],
  });
  assert.throws(() => planMetricFlowQuery(request, discovered, adapter), {
    code: "TIME_SPINE_REQUIRED",
  });

  addTimeSpine(discovered, semanticModel);
  metric.definition.non_additive_dimension = {
    name: "ordered_at",
    window_choice: "max",
  };
  addMetric(discovered, metric, "monthly_prior", "derived", {
    expr: "prior",
    input_metrics: [{ name: "revenue", alias: "prior", offset_to_grain: "month" }],
  });
  addMetric(discovered, metric, "rolling", "cumulative", {
    input_metric: "revenue",
    window: "7 days",
  });
  const shifted = planMetricFlowQuery({ ...request, metrics: ["monthly_prior"] }, discovered, adapter).sql;
  const cumulative = planMetricFlowQuery({ ...request, metrics: ["rolling"] }, discovered, adapter).sql;
  assert.match(shifted, /mf_offset_non_additive_latest/);
  assert.match(shifted, /DATE_TRUNC\('month',/);
  assert.match(cumulative, /mf_cumulative_non_additive_latest/);
  assert.match(cumulative, /MAX\(/);
  assert.match(cumulative, /AS "metric_time"/);
});
