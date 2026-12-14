import assert from "node:assert/strict";
import test from "node:test";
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
