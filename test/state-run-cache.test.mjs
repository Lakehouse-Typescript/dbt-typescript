import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStateSqlRequest,
  buildStateValuesRequest,
  stateExecutionType,
  stateSqlExecutionRecord,
  stateSqlTableReferences,
  stateValuesExecutionRecord,
} from "../dist/project/state-run-cache.js";

function profile(options = {}) {
  return {
    profileName: "analytics",
    targetName: "dev",
    adapterType: "duckdb",
    database: "warehouse",
    schema: "main",
    target: { ...options.target },
  };
}

function model(options = {}) {
  return {
    uniqueId: "model.analytics.orders",
    resourceType: "model",
    name: "orders",
    fqn: ["analytics", "orders"],
    database: "warehouse",
    schema: "main",
    config: {
      materialized: "incremental",
      uniqueKey: "id",
      mergeUpdateColumns: ["id", "amount"],
      state: { compare_unrendered_code: true, ignore_external_modifications: true },
      ...options.config,
    },
    dependsOn: [],
  };
}

function project() {
  return { config: { name: "analytics" } };
}

function nodeHash() {
  return {
    node_unique_id: "model.analytics.orders",
    node_hash: "hash-orders",
    node_body_hash: "body-orders",
    node_configs_hash: "configs-orders",
  };
}

test("maps materialization and incremental strategy to state execution types", () => {
  assert.equal(stateExecutionType({ materialized: "view", fullRefresh: false, hasUniqueKey: false }), "VIEW");
  assert.equal(stateExecutionType({ materialized: "incremental", incrementalStrategy: "merge", fullRefresh: false, hasUniqueKey: true }), "MERGE");
  assert.equal(stateExecutionType({ materialized: "incremental", incrementalStrategy: "merge", fullRefresh: false, hasUniqueKey: false }), "APPEND");
  assert.equal(stateExecutionType({ materialized: "snapshot", fullRefresh: false, hasUniqueKey: false }), "SNAPSHOT");
  assert.equal(stateExecutionType({ materialized: "python_udf", fullRefresh: false, hasUniqueKey: false }), "DBT_CUSTOM");
});

test("extracts distinct table references from nested SQL scopes", () => {
  const tables = stateSqlTableReferences(
    "with recent as (select * from warehouse.raw.orders) select * from recent join warehouse.reference.customers c on c.id = recent.id",
    profile(),
  );
  assert.ok(tables);
  assert.deepEqual(tables.map((table) => table.name).sort(), ["customers", "orders"]);
  assert.deepEqual(stateSqlTableReferences("select from (", profile()), undefined);
  assert.equal(stateSqlTableReferences("   ", profile()), undefined);
});

test("builds enriched SQL requests with node state, defer settings, and semantic extras", () => {
  const request = buildStateSqlRequest({
    node: model(),
    profile: profile({ target: { allow_clones: false } }),
    project: project(),
    targetTable: "warehouse.main.orders",
    materialized: "incremental",
    fullRefresh: false,
    incrementalStrategy: "merge",
    sql: "select 1 as id, 10 as amount",
    tables: [{ name: "warehouse.raw.orders", kind: "table" }],
    queryDependencies: [],
    nodeHash: nodeHash(),
    resolveNode: () => undefined,
    defaultCompareUnrenderedCode: false,
    deferTo: "prod",
    deferEnabled: true,
    projectId: "project-123",
  });

  assert.equal(request.execution_type, "MERGE");
  assert.equal(request.dialect, "duckdb");
  assert.equal(request.allow_clones, false);
  assert.equal(request.clone_chain_depth_limit, "0");
  assert.equal(request.compare_unrendered_code, true);
  assert.equal(request.ignore_external_modifications, true);
  assert.equal(request.dbt_node_state.project_id, "project-123");
  assert.equal(request.semantic_extras.merge_update_columns, '["id","amount"]');
  assert.equal(request.is_defer_to_profile, false);
  assert.equal(request.defer_enabled, true);
});

test("builds seed value requests and serializes state execution records", () => {
  const seed = {
    ...model(),
    uniqueId: "seed.analytics.orders",
    resourceType: "seed",
    config: { columnTypes: { id: "BIGINT" }, delimiter: "|", quoteColumns: false },
  };
  const valuesRequest = buildStateValuesRequest({
    node: seed,
    profile: profile(),
    project: project(),
    targetTable: "warehouse.main.orders",
    nodeHash: nodeHash(),
    deferTo: "dev",
    deferEnabled: false,
    lastModifiedEpoch: "1734170400",
    cloneTimeTravelLimitSeconds: 600,
  });
  assert.equal(valuesRequest.values_hash, "hash-orders");
  assert.equal(valuesRequest.last_modified_epoch, "1734170400");
  assert.equal(valuesRequest.clone_time_travel_limit, "600");
  assert.deepEqual(JSON.parse(valuesRequest.semantic_extras.column_types), { id: "BIGINT" });
  assert.equal(valuesRequest.is_defer_to_profile, true);

  const sqlRecord = stateSqlExecutionRecord(
    buildStateSqlRequest({
      node: model(),
      profile: profile(),
      project: project(),
      targetTable: "warehouse.main.orders",
      materialized: "incremental",
      fullRefresh: false,
      sql: "select 1 as id",
      tables: [],
      queryDependencies: [],
      nodeHash: nodeHash(),
      resolveNode: () => undefined,
      defaultCompareUnrenderedCode: false,
      deferTo: "dev",
      deferEnabled: false,
    }),
    { lastModifiedEpoch: "1734170400", tableType: "table", executionRuntimeMs: "12" },
  );
  assert.equal(sqlRecord.outcome.execution_runtime_ms, "12");
  assert.equal(sqlRecord.enriched_sql.sql, "select 1 as id");
  assert.equal(sqlRecord.outcome.last_modified_epoch, "1734170400");

  const valuesRecord = stateValuesExecutionRecord(valuesRequest, { executionRuntimeMs: "4" });
  assert.equal(valuesRecord.values.target_table, "warehouse.main.orders");
  assert.equal(valuesRecord.outcome.execution_runtime_ms, "4");
});
