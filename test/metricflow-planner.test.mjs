import assert from "node:assert/strict";
import test from "node:test";
import { planDimensionValuesQuery, planMetricFlowQuery, savedQueryRequest } from "../dist/metricflow/planner.js";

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
