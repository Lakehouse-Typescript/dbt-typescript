import { parse, resolveDialect, resolveScopes } from "sqllens";
import type { Dialect, Scope } from "sqllens";
import { DbtError } from "../core/errors.js";
import type { DbtNode, DbtProfile, DbtProject, Materialization } from "../core/types.js";
import type { StateSelectorNodeData } from "./state-hash.js";
import type { SubmitEnrichedSQLRequest, SubmitValuesRequest } from "./state-service-client.js";

export interface StateSqlTableReference {
  fqn: string;
  key: string;
  name: string;
  catalog?: string;
  schema?: string;
}

const sqlSemanticExtraKeys = new Set([
  "on_schema_change",
  "incremental_predicates",
  "merge_update_columns",
  "merge_exclude_columns",
  "contract",
  "constraints",
  "cluster_by",
  "unique_key",
  "grants",
  "event_time",
  "sql_header",
  "lookback",
  "partition_by",
  "table_format",
  "severity",
  "limit",
  "where",
  "fail_calc",
  "warn_if",
  "error_if",
  "store_failures",
  "store_failures_as",
  "auto_liquid_cluster",
  "databricks_tags",
  "file_format",
  "location_root",
  "include_full_name_in_path",
  "clustered_by",
  "buckets",
  "liquid_clustered_by",
  "tblproperties",
  "transient",
  "target_lag",
  "refresh_mode",
  "immutable_where",
  "copy_grants",
  "tmp_relation_type",
  "unlogged",
  "indexes",
  "require_partition_filter",
  "partition_expiration_days",
  "hours_to_expiration",
  "dist",
  "sort",
  "sort_type",
]);

const seedSemanticExtraKeys = new Set(["column_types", "quote_columns", "delimiter"]);
const persistedDocsHashSemanticExtraKey = "__persisted_docs_hash";
const dependsOnSemanticExtraKey = "__depends_on";

function snakeCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`).replaceAll("-", "_");
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Date) return value.toISOString();
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalValue(entry)]),
  );
}

function semanticExtras(node: DbtNode, keys = sqlSemanticExtraKeys): Record<string, string> {
  const extras: Record<string, string> = {};
  for (const [key, value] of Object.entries(node.config)) {
    const normalizedKey = snakeCase(key);
    if (!keys.has(normalizedKey) || value === undefined) continue;
    extras[normalizedKey] = value === null ? "" : JSON.stringify(canonicalValue(value));
  }
  return extras;
}

function withNodeStateSemanticExtras(extras: Record<string, string>, nodeHash: StateSelectorNodeData): Record<string, string> {
  return nodeHash.node_persisted_descriptions_hash ? { ...extras, [persistedDocsHashSemanticExtraKey]: nodeHash.node_persisted_descriptions_hash } : extras;
}

function dependsOnSemanticExtra(node: DbtNode, resolveNode: (uniqueId: string) => DbtNode | undefined): string | undefined {
  const dependencies = new Set<string>();
  const pending = [...node.dependsOn];
  while (pending.length > 0) {
    const uniqueId = pending.pop();
    if (!uniqueId || dependencies.has(uniqueId)) continue;
    dependencies.add(uniqueId);
    const dependency = resolveNode(uniqueId);
    if (
      dependency?.resourceType === "model" &&
      typeof dependency.config.materialized === "string" &&
      dependency.config.materialized.toLowerCase() === "ephemeral"
    ) {
      pending.push(...dependency.dependsOn);
    }
  }
  return dependencies.size > 0 ? JSON.stringify([...dependencies].sort()) : undefined;
}

function normalizedStrategy(strategy: string): string {
  return strategy.replaceAll("+", "_").toLowerCase();
}

function stateAllowClones(profile: DbtProfile): boolean {
  const configured = profile.allowClones ?? profile.target.allow_clones;
  return configured !== false;
}

function stateCompareUnrenderedCode(node: DbtNode, defaultValue: boolean): boolean {
  const state = node.config.state;
  const configured = state?.compare_unrendered_code ?? state?.compareUnrenderedCode;
  if (configured === undefined) return defaultValue;
  if (typeof configured !== "boolean") {
    throw new DbtError("state.compare_unrendered_code must be a boolean", {
      code: "INVALID_STATE_CONFIG",
      filePath: node.originalFilePath,
    });
  }
  return configured;
}

function stateIgnoreExternalModifications(node: DbtNode): boolean {
  const state = node.config.state;
  const configured = state?.ignore_external_modifications ?? state?.ignoreExternalModifications;
  if (configured === undefined) return false;
  if (typeof configured !== "boolean") {
    throw new DbtError("state.ignore_external_modifications must be a boolean", {
      code: "INVALID_STATE_CONFIG",
      filePath: node.originalFilePath,
    });
  }
  return configured;
}

export function stateSqlDialect(profile: DbtProfile): Dialect | undefined {
  const configuredDialect = typeof profile.target.dialect === "string" ? profile.target.dialect.trim() : "";
  const adapterType = profile.adapterType.trim().toLowerCase();
  const defaultDialect = adapterType === "starburst" ? "trino" : adapterType === "lakecompute" ? "duckdb" : adapterType;
  return resolveDialect(configuredDialect || defaultDialect);
}

export function stateExecutionType(options: {
  materialized: Materialization;
  fullRefresh: boolean;
  incrementalStrategy?: string;
  hasUniqueKey: boolean;
}): string {
  const materialized = options.materialized.toLowerCase();
  if (materialized === "view" || materialized === "materialized_view") return "VIEW";

  const knownMaterializations = new Set(["table", "view", "materialized_view", "incremental", "ephemeral", "semantic_view", "snapshot"]);
  const strategy = options.incrementalStrategy ? normalizedStrategy(options.incrementalStrategy) : undefined;
  const knownStrategies = new Set(["append", "delete_insert", "merge", "insert_overwrite", "microbatch"]);
  const custom = !knownMaterializations.has(materialized) || (materialized === "incremental" && strategy !== undefined && !knownStrategies.has(strategy));
  if (custom) return "DBT_CUSTOM";

  if (materialized === "incremental" && !options.fullRefresh) {
    const currentStrategy = strategy ?? "append";
    if (currentStrategy === "merge" && !options.hasUniqueKey) return "APPEND";
    return currentStrategy.toUpperCase();
  }
  if (materialized === "snapshot" && !options.fullRefresh) return "SNAPSHOT";
  return "FULL";
}

export function stateSqlTableReferences(sql: string, profile: DbtProfile): StateSqlTableReference[] | undefined {
  const dialect = stateSqlDialect(profile);
  if (!dialect || !sql.trim()) return undefined;
  try {
    const parsed = parse(sql, dialect);
    if (parsed.errors > 0) return undefined;
    const scopes = resolveScopes(parsed.ast, dialect);
    const references = new Map<string, StateSqlTableReference>();
    const visit = (scope: Scope): void => {
      for (const entry of scope.sourceList) {
        if (entry.source.kind !== "table" || entry.source.source.kind !== "table") continue;
        const relation = entry.source.source.relation;
        references.set(relation.key.join("\u0000"), {
          fqn: relation.fqn,
          key: relation.key.join("."),
          name: relation.name,
          ...(relation.catalog ? { catalog: relation.catalog } : {}),
          ...(relation.schema ? { schema: relation.schema } : {}),
        });
      }
      for (const child of scope.children) visit(child);
    };
    visit(scopes.root);
    return [...references.values()];
  } catch {
    return undefined;
  }
}

export function buildStateSqlRequest(options: {
  node: DbtNode;
  profile: DbtProfile;
  project: DbtProject;
  targetTable: string;
  materialized: Materialization;
  fullRefresh: boolean;
  incrementalStrategy?: string;
  sql: string;
  tables: SubmitEnrichedSQLRequest["tables"];
  queryDependencies: NonNullable<SubmitEnrichedSQLRequest["query_dependencies"]>;
  nodeHash: StateSelectorNodeData;
  resolveNode: (uniqueId: string) => DbtNode | undefined;
  defaultCompareUnrenderedCode: boolean;
  cloneTimeTravelLimitSeconds?: number;
  projectId?: string;
  deferTo: string;
  deferEnabled: boolean;
}): SubmitEnrichedSQLRequest {
  const uniqueKey = options.node.config.uniqueKey;
  const hasUniqueKey = (typeof uniqueKey === "string" && uniqueKey.length > 0) || (Array.isArray(uniqueKey) && uniqueKey.length > 0);
  const requestSemanticExtras = withNodeStateSemanticExtras(semanticExtras(options.node), options.nodeHash);
  const dependsOn = dependsOnSemanticExtra(options.node, options.resolveNode);
  if (dependsOn !== undefined) requestSemanticExtras[dependsOnSemanticExtraKey] = dependsOn;
  const allowClones = stateAllowClones(options.profile);
  const request: SubmitEnrichedSQLRequest = {
    target_table: options.targetTable,
    dialect: stateSqlDialect(options.profile) ?? options.profile.adapterType,
    default_catalog: options.node.database ?? options.profile.database ?? "",
    default_schema: options.node.schema || options.profile.schema,
    execution_type: stateExecutionType({
      materialized: options.materialized,
      fullRefresh: options.fullRefresh,
      ...(options.incrementalStrategy ? { incrementalStrategy: options.incrementalStrategy } : {}),
      hasUniqueKey,
    }),
    sql: options.sql,
    tables: options.tables,
    query_dependencies: options.queryDependencies,
    semantic_extras: requestSemanticExtras,
    freshness_tolerance_seconds: "2700",
    ...(options.cloneTimeTravelLimitSeconds === undefined ? {} : { clone_time_travel_limit: String(options.cloneTimeTravelLimitSeconds) }),
    lenient_dependencies: [],
    tolerate_nondeterminism: true,
    labels: {
      dbt_node_name: options.node.name,
      dbt_node_fqn: options.node.fqn.join("."),
      dbt_node_unique_id: options.node.uniqueId,
    },
    stale_upstream_policy: "ANY",
    dbt_node_state: {
      node_unique_id: options.node.uniqueId,
      target_name: options.profile.targetName,
      project_name: options.project.config.name,
      resource_type: options.node.resourceType,
      node_hash: options.nodeHash.node_hash,
      ...(options.nodeHash.node_body_hash ? { node_body_hash: options.nodeHash.node_body_hash } : {}),
      ...(options.nodeHash.node_configs_hash ? { node_configs_hash: options.nodeHash.node_configs_hash } : {}),
      ...(options.nodeHash.node_persisted_descriptions_hash ? { node_persisted_descriptions_hash: options.nodeHash.node_persisted_descriptions_hash } : {}),
      ...(options.nodeHash.node_macros_hash ? { node_macros_hash: options.nodeHash.node_macros_hash } : {}),
      ...(options.nodeHash.node_contract_hash ? { node_contract_hash: options.nodeHash.node_contract_hash } : {}),
      profile_name: options.profile.profileName,
      ...(options.projectId ? { project_id: options.projectId } : {}),
      ...(options.nodeHash.node_database_representation ? { node_database_representation: options.nodeHash.node_database_representation } : {}),
    },
    compare_unrendered_code: stateCompareUnrenderedCode(options.node, options.defaultCompareUnrenderedCode),
    ignore_external_modifications: stateIgnoreExternalModifications(options.node),
    allow_clones: allowClones,
    ...(!allowClones ? { clone_chain_depth_limit: "0" } : {}),
    is_defer_to_profile: options.profile.targetName === options.deferTo,
    defer_enabled: options.deferEnabled,
    table_schemas: [],
    compare_selected_columns: false,
    target_table_missing: false,
  };
  return request;
}

export function buildStateValuesRequest(options: {
  node: DbtNode;
  profile: DbtProfile;
  project: DbtProject;
  targetTable: string;
  nodeHash: StateSelectorNodeData;
  projectId?: string;
  deferTo: string;
  deferEnabled: boolean;
  lastModifiedEpoch?: string;
  cloneTimeTravelLimitSeconds?: number;
}): SubmitValuesRequest {
  const allowClones = stateAllowClones(options.profile);
  return {
    target_table: options.targetTable,
    dialect: stateSqlDialect(options.profile) ?? options.profile.adapterType,
    default_catalog: options.node.database ?? options.profile.database ?? "",
    values_hash: options.nodeHash.node_hash,
    semantic_extras: withNodeStateSemanticExtras(semanticExtras(options.node, seedSemanticExtraKeys), options.nodeHash),
    ...(options.cloneTimeTravelLimitSeconds === undefined ? {} : { clone_time_travel_limit: String(options.cloneTimeTravelLimitSeconds) }),
    ...(options.lastModifiedEpoch ? { last_modified_epoch: options.lastModifiedEpoch } : {}),
    labels: {
      dbt_node_name: options.node.name,
      dbt_node_fqn: options.node.fqn.join("."),
      dbt_node_unique_id: options.node.uniqueId,
    },
    allow_clones: allowClones,
    ...(!allowClones ? { clone_chain_depth_limit: "0" } : {}),
    is_defer_to_profile: options.profile.targetName === options.deferTo,
    defer_enabled: options.deferEnabled,
    dbt_node_state: {
      node_unique_id: options.node.uniqueId,
      target_name: options.profile.targetName,
      project_name: options.project.config.name,
      resource_type: options.node.resourceType,
      node_hash: options.nodeHash.node_hash,
      ...(options.nodeHash.node_body_hash ? { node_body_hash: options.nodeHash.node_body_hash } : {}),
      ...(options.nodeHash.node_configs_hash ? { node_configs_hash: options.nodeHash.node_configs_hash } : {}),
      ...(options.nodeHash.node_persisted_descriptions_hash ? { node_persisted_descriptions_hash: options.nodeHash.node_persisted_descriptions_hash } : {}),
      ...(options.nodeHash.node_macros_hash ? { node_macros_hash: options.nodeHash.node_macros_hash } : {}),
      ...(options.nodeHash.node_contract_hash ? { node_contract_hash: options.nodeHash.node_contract_hash } : {}),
      profile_name: options.profile.profileName,
      ...(options.projectId ? { project_id: options.projectId } : {}),
      ...(options.nodeHash.node_database_representation ? { node_database_representation: options.nodeHash.node_database_representation } : {}),
    },
  };
}

export function stateSqlExecutionRecord(
  request: SubmitEnrichedSQLRequest,
  outcome: {
    lastModifiedEpoch?: string;
    tableType?: string;
    executionRuntimeMs: string;
  },
): Record<string, unknown> {
  const enrichedSql: Record<string, unknown> = {
    dialect: request.dialect,
    default_catalog: request.default_catalog,
    execution_type: request.execution_type,
    sql: request.sql,
    tables: request.tables,
    query_dependencies: request.query_dependencies ?? [],
    semantic_extras: request.semantic_extras ?? {},
    labels: request.labels ?? {},
    from_speculative_submit: false,
    ...(request.target_table === undefined ? {} : { target_table: request.target_table }),
    ...(request.dbt_node_state === undefined ? {} : { dbt_node_state: request.dbt_node_state }),
    ...(request.default_schema === undefined ? {} : { default_schema: request.default_schema }),
    ...(request.table_namespace === undefined ? {} : { table_namespace: request.table_namespace }),
  };
  return {
    outcome: {
      ...(outcome.lastModifiedEpoch ? { last_modified_epoch: outcome.lastModifiedEpoch } : {}),
      ...(outcome.tableType ? { table_type: outcome.tableType } : {}),
      execution_runtime_ms: outcome.executionRuntimeMs,
    },
    enriched_sql: enrichedSql,
  };
}

export function stateValuesExecutionRecord(
  request: SubmitValuesRequest,
  outcome: {
    lastModifiedEpoch?: string;
    tableType?: string;
    executionRuntimeMs: string;
  },
): Record<string, unknown> {
  return {
    outcome: {
      ...(outcome.lastModifiedEpoch ? { last_modified_epoch: outcome.lastModifiedEpoch } : {}),
      ...(outcome.tableType ? { table_type: outcome.tableType } : {}),
      execution_runtime_ms: outcome.executionRuntimeMs,
    },
    values: {
      target_table: request.target_table,
      dialect: request.dialect,
      default_catalog: request.default_catalog,
      values_hash: request.values_hash,
      semantic_extras: request.semantic_extras ?? {},
      labels: request.labels ?? {},
      ...(request.dbt_node_state === undefined ? {} : { dbt_node_state: request.dbt_node_state }),
      ...(request.table_namespace === undefined ? {} : { table_namespace: request.table_namespace }),
    },
  };
}
