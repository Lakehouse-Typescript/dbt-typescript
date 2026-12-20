import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStateSqlRequest,
  buildStateValuesRequest,
  stateExecutionType,
  stateSqlDialect,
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

test("canonicalizes state extras and traverses ephemeral dependencies once", () => {
  const upstream = { uniqueId: "model.analytics.upstream", resourceType: "model", config: { materialized: "ephemeral" }, dependsOn: ["seed.analytics.raw"] };
  const node = model({ config: { incrementalPredicates: ["id > 0"], contract: { z: null, a: true, omitted: undefined }, grants: null } });
  node.dependsOn = [upstream.uniqueId, upstream.uniqueId];
  const request = buildStateSqlRequest({
    node,
    profile: { ...profile(), allowClones: false },
    project: project(),
    targetTable: "warehouse.main.orders",
    materialized: "incremental",
    fullRefresh: false,
    incrementalStrategy: "delete+insert",
    sql: "select 1",
    tables: [],
    queryDependencies: [],
    nodeHash: { ...nodeHash(), node_persisted_descriptions_hash: "docs", node_database_representation: "db" },
    resolveNode: (id) => (id === upstream.uniqueId ? upstream : undefined),
    defaultCompareUnrenderedCode: false,
    deferTo: "dev",
    deferEnabled: false,
    cloneTimeTravelLimitSeconds: 30,
  });
  assert.equal(request.execution_type, "DELETE_INSERT");
  assert.equal(request.semantic_extras.contract, '{"a":true,"z":null}');
  assert.equal(request.semantic_extras.grants, "");
  assert.equal(request.semantic_extras.__persisted_docs_hash, "docs");
  assert.deepEqual(JSON.parse(request.semantic_extras.__depends_on), ["model.analytics.upstream", "seed.analytics.raw"]);
  assert.equal(request.dbt_node_state.node_database_representation, "db");
  assert.equal(request.clone_time_travel_limit, "30");
  assert.equal(request.is_defer_to_profile, true);
});

test("validates state flags and resolves configured SQL dialects", () => {
  assert.equal(stateSqlDialect({ ...profile(), adapterType: "starburst" }), "trino");
  assert.equal(stateSqlDialect({ ...profile(), adapterType: "lakecompute" }), "duckdb");
  assert.equal(stateSqlDialect(profile({ target: { dialect: "postgres" } })), "postgres");
  assert.equal(stateSqlTableReferences("select 1", { ...profile(), adapterType: "unknown" }), undefined);
  const options = {
    profile: profile(),
    project: project(),
    targetTable: "orders",
    materialized: "table",
    fullRefresh: false,
    sql: "select 1",
    tables: [],
    queryDependencies: [],
    nodeHash: nodeHash(),
    resolveNode: () => undefined,
    defaultCompareUnrenderedCode: false,
    deferTo: "prod",
    deferEnabled: false,
  };
  for (const state of [{ compareUnrenderedCode: "true" }, { ignoreExternalModifications: 1 }]) {
    assert.throws(() => buildStateSqlRequest({ ...options, node: model({ config: { state } }) }), { code: "INVALID_STATE_CONFIG" });
  }
});

test("serializes sparse and namespaced State execution outcomes", () => {
  const minimal = { dialect: "duckdb", default_catalog: "warehouse", execution_type: "VIEW", sql: "select 1", tables: [] };
  const sql = stateSqlExecutionRecord(minimal, { executionRuntimeMs: "0" });
  assert.deepEqual(sql.outcome, { execution_runtime_ms: "0" });
  assert.deepEqual(sql.enriched_sql.query_dependencies, []);
  assert.deepEqual(sql.enriched_sql.semantic_extras, {});
  assert.deepEqual(sql.enriched_sql.labels, {});
  assert.equal(Object.hasOwn(sql.enriched_sql, "target_table"), false);
  const namespaced = stateSqlExecutionRecord(
    { ...minimal, target_table: "main.orders", default_schema: "main", table_namespace: "prod", dbt_node_state: { node_unique_id: "model.shop.orders" } },
    { lastModifiedEpoch: "123", tableType: "view", executionRuntimeMs: "9" },
  );
  assert.equal(namespaced.enriched_sql.table_namespace, "prod");
  assert.equal(namespaced.enriched_sql.default_schema, "main");
  assert.deepEqual(namespaced.outcome, { last_modified_epoch: "123", table_type: "view", execution_runtime_ms: "9" });
  const values = stateValuesExecutionRecord(
    { target_table: "main.seed", dialect: "duckdb", default_catalog: "warehouse", values_hash: "abc", table_namespace: "prod" },
    { tableType: "table", executionRuntimeMs: "8" },
  );
  assert.equal(values.values.table_namespace, "prod");
  assert.deepEqual(values.values.labels, {});
  assert.deepEqual(values.values.semantic_extras, {});
});

test("preserves all node hashes in SQL and seed requests", () => {
  const hash = {
    ...nodeHash(),
    node_persisted_descriptions_hash: "docs",
    node_macros_hash: "macros",
    node_contract_hash: "contract",
    node_database_representation: "warehouse.main.orders",
  };
  const common = {
    node: model(),
    profile: profile(),
    project: project(),
    targetTable: "warehouse.main.orders",
    nodeHash: hash,
    projectId: "project-123",
    deferTo: "dev",
    deferEnabled: true,
  };
  const sql = buildStateSqlRequest({
    ...common,
    materialized: "incremental",
    fullRefresh: false,
    sql: "select 1",
    tables: [],
    queryDependencies: [],
    resolveNode: () => undefined,
    defaultCompareUnrenderedCode: false,
  });
  const values = buildStateValuesRequest({ ...common, node: { ...common.node, resourceType: "seed" } });
  for (const request of [sql, values]) {
    for (const [key, value] of Object.entries(hash)) assert.equal(request.dbt_node_state[key], value, key);
    assert.equal(request.dbt_node_state.project_id, "project-123");
    assert.equal(request.semantic_extras.__persisted_docs_hash, "docs");
    assert.equal(request.is_defer_to_profile, true);
  }
});

test("uses the adapter name for State requests without a known SQL dialect", () => {
  const node = { ...model({ config: { uniqueKey: ["id"] } }), database: null, schema: "" };
  const customProfile = { ...profile(), adapterType: "custom_warehouse", database: undefined };
  const common = {
    node,
    profile: customProfile,
    project: project(),
    targetTable: "main.orders",
    nodeHash: nodeHash(),
    deferTo: "prod",
    deferEnabled: false,
  };
  const sql = buildStateSqlRequest({
    ...common,
    materialized: "incremental",
    fullRefresh: false,
    incrementalStrategy: "merge",
    sql: "select 1 as id",
    tables: [],
    queryDependencies: [],
    resolveNode: () => undefined,
    defaultCompareUnrenderedCode: false,
  });
  const values = buildStateValuesRequest(common);
  assert.equal(sql.execution_type, "MERGE");
  assert.equal(sql.default_schema, "main");
  for (const request of [sql, values]) {
    assert.equal(request.dialect, "custom_warehouse");
    assert.equal(request.default_catalog, "");
  }
});
