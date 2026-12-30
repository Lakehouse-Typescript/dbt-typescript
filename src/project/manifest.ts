import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { escapeRegExp, JINJA_IDENTIFIER_PATTERN } from "../core/jinja-identifiers.js";
import { toPercentileFraction } from "../core/percentile.js";
import { DbtRelation } from "../core/relation.js";
import type {
  CheckDefinition,
  DbtAdapter,
  DbtConstraint,
  DbtManifest,
  DbtNode,
  DbtProject,
  DbtRef,
  DbtSourceNode,
  ExposureDefinition,
  GroupDefinition,
  MetricDefinition,
  ModelConfig,
  SavedQueryDefinition,
  SemanticModelDefinition,
} from "../core/types.js";
import { DBT_VERSION } from "../core/version.js";
import { dbtMetadataEnvs } from "../config/environment.js";
import { projectQuotingPolicyForAdapter } from "../config/project.js";
import { resolveSourceCatalog } from "./catalogs.js";
import { genericTestMacroBlock, macroSignaturesInSource, type DiscoveredProject } from "./discover.js";

const MANIFEST_SCHEMA = "https://schemas.getdbt.com/dbt/manifest/v12.json";

export interface ProjectHookReferenceData {
  refs: DbtRef[];
  sources: Array<[string, string]>;
  dependsOn: string[];
}

const projectHookReferences = new WeakMap<DiscoveredProject, ReadonlyMap<string, ProjectHookReferenceData>>();

export function setProjectHookReferences(discovered: DiscoveredProject, references: ReadonlyMap<string, ProjectHookReferenceData>): void {
  projectHookReferences.set(discovered, references);
}

function serializeUnrenderedConfig(config: ModelConfig): Record<string, unknown> {
  const specialKeys: Record<string, string> = {
    preHook: "pre-hook",
    postHook: "post-hook",
    schemaOrigin: "static_analysis_config",
  };
  return Object.fromEntries(
    Object.entries(config)
      .filter(([key]) => key !== "schemaOriginConfigKey")
      .map(([key, value]) => [
        specialKeys[key] ?? key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
        key === "schemaOrigin" ? { schema_origin: value } : value,
      ]),
  );
}

function serializeConstraints(constraints: DbtConstraint[] | undefined): Array<Record<string, unknown>> {
  return (constraints ?? []).map((constraint) => {
    const { toRelation: _toRelation, toUniqueId: _toUniqueId, toColumns, ...serialized } = constraint;
    return { ...serialized, ...(toColumns ? { to_columns: toColumns } : {}) };
  });
}

function projectRelationName(
  discovered: DiscoveredProject,
  relation: { database?: string | null; schema?: string; identifier: string },
  adapter?: DbtAdapter,
  adapterType?: string | null,
  defaultAdapterType?: string | null,
  nodeQuoting?: unknown,
): string {
  const selectedAdapterType = adapterType ?? adapter?.type ?? defaultAdapterType ?? "duckdb";
  const defaultType = defaultAdapterType ?? adapterType ?? adapter?.type ?? "duckdb";
  const relationAdapter = adapter?.type === selectedAdapterType ? adapter : undefined;
  const projectQuoting = projectQuotingPolicyForAdapter(discovered.project.config, selectedAdapterType, defaultType);
  const nodeQuotingValue =
    typeof nodeQuoting === "object" && nodeQuoting !== null && !Array.isArray(nodeQuoting) ? (nodeQuoting as Record<string, unknown>) : {};
  const resolvedQuoting = { ...projectQuoting };
  for (const part of ["database", "schema", "identifier", "snowflake_ignore_case"]) {
    if (typeof nodeQuotingValue[part] === "boolean") resolvedQuoting[part] = nodeQuotingValue[part] as boolean;
  }
  if (relationAdapter?.renderRelation) {
    relationAdapter.setProjectQuotingPolicy?.(resolvedQuoting);
    try {
      return relationAdapter.renderRelation(relation);
    } finally {
      relationAdapter.setProjectQuotingPolicy?.(projectQuoting);
    }
  }
  const quoteByDefault = selectedAdapterType !== "snowflake" && selectedAdapterType !== "lakecompute";
  return new DbtRelation(relation, {
    quotePolicy: {
      database: resolvedQuoting.database ?? quoteByDefault,
      schema: resolvedQuoting.schema ?? quoteByDefault,
      identifier: resolvedQuoting.identifier ?? quoteByDefault,
    },
  }).render();
}

function nodeAdapterType(node: DbtNode | DbtSourceNode, defaultAdapterType: string): string {
  const configured = node.adapter ?? node.config.adapter;
  return typeof configured === "string" && configured.trim().length > 0 ? configured.trim().toLowerCase() : defaultAdapterType;
}

function serializeFunction(node: DbtNode, macroIds: string[], relationName: string): Record<string, unknown> {
  const metadata = node.functionMetadata;
  if (!metadata) throw new DbtError(`Function ${node.uniqueId} has no function metadata`, { code: "INVALID_FUNCTION", filePath: node.originalFilePath });
  const config = node.config;
  const adapter = node.adapter ?? (typeof config.adapter === "string" ? config.adapter : undefined);
  return {
    ...(adapter ? { adapter } : {}),
    name: node.name,
    unique_id: node.uniqueId,
    resource_type: "function",
    package_name: node.packageName,
    path: node.path,
    original_file_path: node.originalFilePath,
    root_path: node.rootPath,
    fqn: node.fqn,
    database: node.database,
    schema: node.schema,
    alias: node.alias,
    description: node.description,
    checksum: node.checksum,
    raw_code: node.rawCode,
    compiled_code: node.compiledCode ?? null,
    language: metadata.language,
    arguments: metadata.arguments.map((argument) => ({
      name: argument.name,
      data_type: argument.dataType,
      description: argument.description ?? "",
      default_value: argument.defaultValue ?? null,
    })),
    returns: { data_type: metadata.returns.dataType, description: metadata.returns.description ?? "" },
    overloads: (node.functionOverloads ?? []).map((overload) => ({
      defined_in: overload.definedIn,
      path: overload.path,
      original_file_path: overload.originalFilePath,
      language: overload.metadata.language,
      arguments: overload.metadata.arguments.map((argument) => ({
        name: argument.name,
        data_type: argument.dataType,
        description: argument.description ?? "",
        default_value: argument.defaultValue ?? null,
      })),
      returns: { data_type: overload.metadata.returns.dataType, description: overload.metadata.returns.description ?? "" },
      raw_code: overload.rawCode,
      compiled_code: overload.compiledCode ?? null,
      compiled_path: overload.compiledCode ? path.join(path.dirname(node.buildPath ?? ""), overload.path).replaceAll("\\", "/") : null,
    })),
    config: {
      enabled: config.enabled ?? true,
      alias: config.alias ?? node.alias,
      schema: config.schema ?? node.schema,
      database: config.database ?? node.database,
      type: metadata.type,
      runtime_version: config.runtime_version ?? null,
      entry_point: config.entry_point ?? null,
      packages: config.packages ?? null,
      snowflake: config.snowflake ?? null,
      volatility: metadata.volatility ?? null,
      tags: node.tags,
      meta: config.meta ?? {},
      docs: config.docs ?? { show: true, node_color: null },
    },
    tags: node.tags,
    meta: config.meta ?? {},
    docs: config.docs ?? { show: true, node_color: null },
    depends_on: {
      macros: macroIds,
      nodes: node.dependsOn.filter((id) => !id.startsWith("function.")),
      functions: node.dependsOn.filter((id) => id.startsWith("function.")),
    },
    relation_name: relationName,
    compiled_path: node.compiledCode ? (node.buildPath ?? null) : null,
    created_at: Date.now() / 1000,
  };
}

function serializeNode(node: DbtNode, macroIds: string[], relationName: string | null): Record<string, unknown> {
  const config = node.config;
  const adapter = node.adapter ?? (typeof config.adapter === "string" ? config.adapter : undefined);
  const contract =
    typeof config.contract === "object" && config.contract !== null && !Array.isArray(config.contract) ? (config.contract as Record<string, unknown>) : {};
  const configForArtifact: Record<string, unknown> = {
    enabled: config.enabled ?? true,
    alias: config.alias ?? node.alias,
    schema: config.schema ?? node.schema,
    database: config.database ?? node.database,
    tags: node.tags,
    meta: config.meta ?? {},
    materialized: config.materialized ?? (node.resourceType === "seed" ? "seed" : "view"),
    static_analysis: config.staticAnalysis ?? "baseline",
    incremental_strategy: config.incrementalStrategy ?? config.incremental_strategy ?? null,
    unique_key: config.uniqueKey ?? config.unique_key ?? null,
    event_time: config.eventTime ?? config.event_time ?? null,
    batch_size: config.batchSize ?? config.batch_size ?? null,
    begin: config.begin ?? null,
    lookback: config.lookback ?? null,
    group: config.group ?? null,
    grants: config.grants ?? {},
    persist_docs: config.persistDocs ?? { relation: false, columns: false },
    contract: { ...contract, enforced: contract.enforced === true, alias_types: contract.alias_types !== false },
    access: config.access ?? "protected",
  };
  if (config.schemaOrigin !== undefined) configForArtifact.static_analysis_config = { schema_origin: config.schemaOrigin };
  if (config.sync !== undefined) configForArtifact.sync = config.sync;
  if (node.version !== undefined) {
    const pointerConfig = config.latestVersionPointer ?? { enabled: true };
    configForArtifact.latest_version_pointer = {
      ...pointerConfig,
      enabled: pointerConfig.enabled ?? true,
    };
  }
  for (const key of ["error_if", "fail_calc", "limit", "severity", "store_failures", "store_failures_as", "warn_if", "where"]) {
    if (config[key] !== undefined) configForArtifact[key] = config[key];
  }
  const columns = Object.fromEntries(
    node.columns.map((column) => [
      column.name,
      {
        name: column.name,
        description: column.description ?? "",
        meta: column.meta ?? {},
        tags: [],
        quote: column.quote ?? null,
        ...(column.dataType ? { data_type: column.dataType } : {}),
        ...(column.codec === undefined ? {} : { codec: column.codec }),
        ...(column.ttl === undefined ? {} : { ttl: column.ttl }),
        ...(column.granularity ? { granularity: column.granularity } : {}),
        constraints: serializeConstraints(column.constraints),
        config: { meta: column.meta ?? {}, tags: [] },
      },
    ]),
  );

  if (node.resourceType === "seed") {
    return {
      ...(adapter ? { adapter } : {}),
      ...(node.canonicalRelationAdapter ? { canonical_relation_adapter: node.canonicalRelationAdapter } : {}),
      database: node.database,
      schema: node.schema,
      name: node.name,
      resource_type: "seed",
      package_name: node.packageName,
      path: node.path,
      original_file_path: node.originalFilePath,
      unique_id: node.uniqueId,
      fqn: node.fqn,
      alias: node.alias,
      checksum: node.checksum,
      config: { ...configForArtifact, materialized: "seed" },
      tags: node.tags,
      description: node.description,
      columns,
      meta: config.meta ?? {},
      group: config.group ?? null,
      docs: { show: true, node_color: null },
      patch_path: null,
      build_path: null,
      unrendered_config: serializeUnrenderedConfig(node.unrenderedConfig ?? config),
      created_at: Date.now() / 1000,
      config_call_dict: {},
      unrendered_config_call_dict: {},
      relation_name: relationName,
      raw_code: node.rawCode,
      doc_blocks: [],
      root_path: node.rootPath,
      depends_on: { macros: macroIds },
      defer_relation: null,
    };
  }

  if (node.resourceType === "snapshot") {
    const renderedSnapshotConfig = {
      ...configForArtifact,
      materialized: "snapshot",
      strategy: config.strategy ?? null,
      unique_key: config.uniqueKey ?? config.unique_key ?? null,
      target_schema: config.target_schema ?? config.targetSchema ?? null,
      target_database: config.target_database ?? config.targetDatabase ?? null,
      updated_at: config.updated_at ?? config.updatedAt ?? null,
      check_cols: config.check_cols ?? config.checkCols ?? null,
      ...(typeof (config.snapshot_meta_column_names ?? config.snapshotMetaColumnNames) === "object" &&
      (config.snapshot_meta_column_names ?? config.snapshotMetaColumnNames) !== null
        ? { snapshot_meta_column_names: config.snapshot_meta_column_names ?? config.snapshotMetaColumnNames }
        : {}),
      dbt_valid_to_current: config.dbt_valid_to_current ?? null,
    };
    return {
      ...(adapter ? { adapter } : {}),
      database: node.database,
      schema: node.schema,
      name: node.name,
      resource_type: "snapshot",
      package_name: node.packageName,
      path: node.path,
      original_file_path: node.originalFilePath,
      unique_id: node.uniqueId,
      fqn: node.fqn,
      alias: node.alias,
      checksum: node.checksum,
      config: renderedSnapshotConfig,
      tags: node.tags,
      description: node.description,
      columns,
      meta: config.meta ?? {},
      group: config.group ?? null,
      docs: { show: true, node_color: null },
      patch_path: null,
      build_path: node.buildPath ?? null,
      unrendered_config: serializeUnrenderedConfig(node.unrenderedConfig ?? config),
      created_at: Date.now() / 1000,
      config_call_dict: {},
      unrendered_config_call_dict: {},
      relation_name: relationName,
      raw_code: node.rawCode,
      doc_blocks: [],
      language: node.language,
      refs: node.refs.map((ref) => ({ name: ref[0], ...(ref[1] ? { package: ref[1] } : {}), version: ref[2] ?? null })),
      sources: node.sources.map((source) => [...source]),
      metrics: [],
      functions: node.dependsOn.filter((id) => id.startsWith("function.")),
      depends_on: {
        macros: macroIds,
        nodes: node.dependsOn.filter((id) => !id.startsWith("function.")),
        functions: node.dependsOn.filter((id) => id.startsWith("function.")),
      },
      compiled_path: node.compiledCode ? (node.buildPath ?? null) : null,
      compiled: node.compiledCode !== undefined,
      compiled_code: node.compiledCode ?? null,
      extra_ctes_injected: false,
      extra_ctes: [],
      _pre_injected_sql: node.compiledCode ?? node.rawCode,
      contract: { enforced: false, alias_types: true, checksum: null },
      defer_relation: null,
    };
  }

  const base: Record<string, unknown> = {
    ...(adapter ? { adapter } : {}),
    ...(node.canonicalRelationAdapter ? { canonical_relation_adapter: node.canonicalRelationAdapter } : {}),
    database: node.database,
    schema: node.schema,
    name: node.name,
    resource_type: node.resourceType,
    package_name: node.packageName,
    path: node.path,
    original_file_path: node.originalFilePath,
    unique_id: node.uniqueId,
    fqn: node.fqn,
    alias: node.alias,
    checksum: node.checksum,
    config: configForArtifact,
    tags: node.tags,
    description: node.description,
    columns,
    meta: config.meta ?? {},
    group: config.group ?? null,
    docs: { show: true, node_color: null },
    unrendered_config: serializeUnrenderedConfig(node.unrenderedConfig ?? config),
    created_at: Date.now() / 1000,
    relation_name: relationName,
    raw_code: node.rawCode,
    doc_blocks: [],
    language: node.language,
    refs: node.refs.map((ref) => ({ name: ref[0], ...(ref[1] ? { package: ref[1] } : {}), version: ref[2] ?? null })),
    sources: node.sources.map((source) => [...source]),
    metrics: [],
    functions: node.dependsOn.filter((id) => id.startsWith("function.")),
    depends_on: {
      macros: macroIds,
      nodes: node.dependsOn.filter((id) => !id.startsWith("function.")),
      functions: node.dependsOn.filter((id) => id.startsWith("function.")),
    },
    compiled_path: node.compiledCode ? (node.buildPath ?? null) : null,
    compiled: node.compiledCode !== undefined,
    compiled_code: node.compiledCode ?? null,
    extra_ctes_injected: false,
    extra_ctes: [],
  };
  if (node.resourceType === "test") {
    return {
      ...base,
      patch_path: null,
      _pre_injected_sql: node.compiledCode ?? node.rawCode,
      ...(node.testMetadata
        ? {
            attached_node: node.testMetadata.attachedNode,
            column_name: node.testMetadata.columnName ?? null,
            test_metadata: {
              name: node.testMetadata.name,
              kwargs: node.testMetadata.kwargs,
              namespace: node.testMetadata.namespace ?? null,
            },
          }
        : {}),
      contract: { enforced: false, alias_types: true, checksum: null },
    };
  }
  return {
    ...base,
    contract: {
      enforced: config.contract && typeof config.contract === "object" ? Boolean((config.contract as Record<string, unknown>).enforced) : false,
      alias_types: true,
      checksum: null,
    },
    access: config.access ?? "protected",
    constraints: serializeConstraints(node.constraints),
    version: node.version ?? null,
    latest_version: node.latestVersion ?? null,
    deprecation_date: node.deprecationDate ?? null,
    defer_relation: null,
    primary_key: [],
    time_spine: node.timeSpine
      ? {
          standard_granularity_column: node.timeSpine.standardGranularityColumn,
          custom_granularities: node.timeSpine.customGranularities.map((granularity) => ({
            name: granularity.name,
            column_name: granularity.columnName,
          })),
        }
      : null,
  };
}

function serializeSource(source: DbtSourceNode, relationName: string): Record<string, unknown> {
  return {
    database: source.database,
    schema: source.schema,
    ...(source.unrenderedDatabase === undefined ? {} : { unrendered_database: source.unrenderedDatabase }),
    ...(source.unrenderedSchema === undefined ? {} : { unrendered_schema: source.unrenderedSchema }),
    name: source.name,
    resource_type: "source",
    package_name: source.packageName,
    path: source.path,
    original_file_path: source.originalFilePath,
    unique_id: source.uniqueId,
    fqn: source.fqn,
    source_name: source.sourceName,
    source_description: source.sourceDescription ?? "",
    loader: source.loader ?? "",
    identifier: source.identifier,
    quoting: {
      database: source.quoting?.database ?? null,
      schema: source.quoting?.schema ?? null,
      identifier: source.quoting?.identifier ?? null,
      column: null,
    },
    loaded_at_field: source.loadedAtField ?? null,
    loaded_at_query: source.loadedAtQuery ?? null,
    freshness: source.freshness ?? null,
    external: source.external ?? null,
    description: source.description,
    columns: Object.fromEntries(
      source.columns.map((column) => [
        column.name,
        {
          name: column.name,
          description: column.description ?? "",
          meta: column.meta ?? {},
          tags: [],
          quote: column.quote ?? null,
          ...(column.dataType ? { data_type: column.dataType } : {}),
          ...(column.codec === undefined ? {} : { codec: column.codec }),
          ...(column.ttl === undefined ? {} : { ttl: column.ttl }),
          constraints: serializeConstraints(column.constraints),
          config: { meta: column.meta ?? {}, tags: [] },
        },
      ]),
    ),
    meta: source.config.meta ?? {},
    source_meta: source.sourceMeta ?? {},
    tags: source.tags,
    patch_path: null,
    config: {
      enabled: source.config.enabled ?? true,
      event_time: source.config.eventTime ?? null,
      freshness: source.freshness ?? null,
      loaded_at_field: source.loadedAtField ?? null,
      loaded_at_query: source.loadedAtQuery ?? null,
      meta: source.config.meta ?? {},
      tags: source.tags,
      ...(source.config.schemaOrigin === undefined ? {} : { static_analysis_config: { schema_origin: source.config.schemaOrigin } }),
      ...(source.config.sync === undefined ? {} : { sync: source.config.sync }),
    },
    unrendered_config: serializeUnrenderedConfig(source.unrenderedConfig ?? source.config),
    relation_name: relationName,
    created_at: Date.now() / 1000,
    doc_blocks: [],
  };
}

function serializeExposure(exposure: ExposureDefinition): Record<string, unknown> {
  return {
    name: exposure.name,
    resource_type: "exposure",
    package_name: exposure.packageName,
    path: exposure.path,
    original_file_path: exposure.originalFilePath,
    unique_id: exposure.uniqueId,
    fqn: exposure.fqn,
    type: exposure.type,
    owner: exposure.owner,
    description: exposure.description,
    label: exposure.label ?? null,
    maturity: exposure.maturity ?? null,
    meta: exposure.meta,
    tags: exposure.tags,
    config: {
      enabled: exposure.config.enabled ?? true,
      tags: exposure.tags,
      meta: exposure.meta,
    },
    unrendered_config: exposure.config,
    url: exposure.url ?? null,
    depends_on: { macros: [], nodes: exposure.dependsOn },
    refs: exposure.refs.map((ref) => ({
      name: ref.name,
      package: ref.packageName ?? null,
      version: ref.version ?? null,
    })),
    sources: exposure.sources.map((source) => [...source]),
    metrics: exposure.metrics.map((metric) => [...metric]),
    created_at: Date.now() / 1000,
  };
}

function serializeGroup(group: GroupDefinition): Record<string, unknown> {
  return {
    name: group.name,
    resource_type: "group",
    package_name: group.packageName,
    path: group.path,
    original_file_path: group.originalFilePath,
    unique_id: group.uniqueId,
    owner: group.owner,
    description: group.description ?? null,
    config: { meta: group.meta },
  };
}

export function serializeCheck(check: CheckDefinition): Record<string, unknown> {
  return {
    name: check.name,
    resource_type: "check",
    package_name: check.packageName,
    path: check.path,
    original_file_path: check.originalFilePath,
    unique_id: check.uniqueId,
    fqn: check.fqn,
    description: check.description,
    node_language: "sql",
    enabled: check.enabled,
    config: check.config,
    tags: check.tags,
    meta: check.meta,
    raw_code: check.rawCode,
    checksum: check.checksum,
    created_at: Date.now() / 1000,
  };
}

function serializeSemanticModel(semanticModel: SemanticModelDefinition, nodesById: Map<string, DbtNode>): Record<string, unknown> {
  const model = nodesById.get(semanticModel.modelUniqueId);
  return {
    name: semanticModel.name,
    resource_type: "semantic_model",
    package_name: semanticModel.packageName,
    path: semanticModel.path,
    original_file_path: semanticModel.originalFilePath,
    unique_id: semanticModel.uniqueId,
    fqn: semanticModel.fqn,
    model: semanticModel.modelUniqueId,
    node_relation: model
      ? {
          alias: model.alias,
          schema_name: model.schema,
          database: model.database,
          relation_name: null,
        }
      : null,
    description: semanticModel.description,
    label: semanticModel.label ?? null,
    defaults: semanticModel.defaults ?? null,
    entities: semanticModel.entities,
    measures: semanticModel.measures,
    dimensions: semanticModel.dimensions,
    primary_entity: semanticModel.primaryEntity ?? null,
    agg_time_dimension: semanticModel.aggTimeDimension ?? null,
    config: {
      enabled: semanticModel.enabled,
      group: semanticModel.config.group ?? null,
      meta: semanticModel.meta,
    },
    group: semanticModel.config.group ?? null,
    meta: semanticModel.meta,
    tags: semanticModel.tags,
    depends_on: { macros: [], nodes: semanticModel.dependsOn },
    created_at: Date.now() / 1000,
  };
}

function metricMapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function metricFilter(value: unknown): unknown {
  return typeof value === "string" ? { where_filters: [{ where_sql_template: value }] } : (value ?? null);
}

function metricTimeWindow(value: unknown, metric: MetricDefinition): unknown {
  if (typeof value !== "string") return value;
  const match = /^\s*(\d+)\s*([a-z]+)\s*$/i.exec(value);
  if (!match)
    throw new DbtError(`Metric ${metric.name} uses an invalid time window ${JSON.stringify(value)}`, {
      code: "INVALID_METRIC_WINDOW",
      filePath: metric.originalFilePath,
    });
  const unit = (match[2] ?? "").toLowerCase();
  const granularityByUnit: Record<string, string> = {
    ns: "nanosecond",
    nanosecond: "nanosecond",
    nanoseconds: "nanosecond",
    us: "microsecond",
    microsecond: "microsecond",
    microseconds: "microsecond",
    ms: "millisecond",
    millisecond: "millisecond",
    milliseconds: "millisecond",
    s: "second",
    sec: "second",
    secs: "second",
    second: "second",
    seconds: "second",
    m: "minute",
    min: "minute",
    mins: "minute",
    minute: "minute",
    minutes: "minute",
    h: "hour",
    hr: "hour",
    hrs: "hour",
    hour: "hour",
    hours: "hour",
    d: "day",
    day: "day",
    days: "day",
    w: "week",
    wk: "week",
    wks: "week",
    week: "week",
    weeks: "week",
    mo: "month",
    mos: "month",
    month: "month",
    months: "month",
    q: "quarter",
    quarter: "quarter",
    quarters: "quarter",
    y: "year",
    yr: "year",
    yrs: "year",
    year: "year",
    years: "year",
  };
  const granularity = Object.hasOwn(granularityByUnit, unit) ? granularityByUnit[unit] : undefined;
  if (!granularity)
    throw new DbtError(`Metric ${metric.name} uses an unsupported time window unit ${JSON.stringify(unit)}`, {
      code: "INVALID_METRIC_WINDOW",
      filePath: metric.originalFilePath,
    });
  return { count: Number(match[1]), granularity };
}

function normalizeMetricInput(value: unknown, metric: MetricDefinition, measureInput = false): Record<string, unknown> | undefined {
  const raw = metricMapping(value);
  const name = typeof value === "string" ? value : String(raw.name ?? raw.measure ?? raw.metric ?? "");
  if (!name) return undefined;
  const input: Record<string, unknown> = { name };
  for (const key of ["alias", "offset_to_grain"]) {
    if (typeof raw[key] === "string") input[key] = raw[key];
  }
  if (raw.filter !== undefined) input.filter = metricFilter(raw.filter);
  if (raw.offset_window !== undefined) input.offset_window = metricTimeWindow(raw.offset_window, metric);
  if (measureInput) {
    if (typeof raw.join_to_timespine === "boolean") input.join_to_timespine = raw.join_to_timespine;
    if (typeof raw.fill_nulls_with === "number" || raw.fill_nulls_with === null) input.fill_nulls_with = raw.fill_nulls_with;
  }
  return input;
}

function normalizeConstantProperties(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  const properties = metricMapping(value);
  if (Object.keys(properties).length === 0) return value;
  return Object.entries(properties).map(([baseProperty, conversionProperty]) => ({
    base_property: baseProperty,
    conversion_property: String(conversionProperty),
  }));
}

function normalizeMetricTypeParams(metric: MetricDefinition): Record<string, unknown> {
  const definition = metric.definition;
  const typeParams: Record<string, unknown> = { ...metricMapping(definition.type_params) };

  if (metric.semanticModelName && metric.type === "simple") {
    const aggregation: Record<string, unknown> = {
      semantic_model: metric.semanticModelName,
      agg: definition.agg,
      expr: definition.expr === undefined || definition.expr === null ? null : String(definition.expr),
      agg_time_dimension: definition.agg_time_dimension ?? metric.aggTimeDimension ?? null,
    };
    const percentile = definition.percentile ?? metricMapping(definition.type_params).percentile;
    const percentileType = definition.percentile_type ?? metricMapping(definition.type_params).percentile_type;
    if (percentile !== undefined || percentileType !== undefined) {
      const aggParams: Record<string, unknown> = {};
      if (typeof percentile === "number") aggParams.percentile = toPercentileFraction(percentile, true) ?? percentile;
      if (percentileType === "discrete") aggParams.use_discrete_percentile = true;
      if (percentileType === "approximate") aggParams.use_approximate_percentile = true;
      aggregation.agg_params = aggParams;
    }
    const nonAdditive = metricMapping(definition.non_additive_dimension ?? metricMapping(definition.type_params).non_additive_dimension);
    if (typeof nonAdditive.name === "string") {
      aggregation.non_additive_dimension = {
        name: nonAdditive.name,
        window_choice: nonAdditive.window_choice ?? nonAdditive.window_agg,
        window_groupings: nonAdditive.window_groupings ?? nonAdditive.group_by ?? [],
      };
    }
    typeParams.metric_aggregation_params = aggregation;
    delete typeParams.simple;

    const measureOptions = {
      ...(typeof definition.join_to_timespine === "boolean" ? { join_to_timespine: definition.join_to_timespine } : {}),
      ...(typeof definition.fill_nulls_with === "number" || definition.fill_nulls_with === null ? { fill_nulls_with: definition.fill_nulls_with } : {}),
    };
    if (Object.keys(measureOptions).length > 0) {
      const existing = normalizeMetricInput(typeParams.measure, metric, true);
      typeParams.measure = { ...(existing ?? { name: metric.name }), ...measureOptions };
    }
  }

  if (definition.expr !== undefined && metric.type === "derived") typeParams.expr = definition.expr;
  const numerator = definition.numerator;
  const denominator = definition.denominator;
  if (numerator !== undefined) typeParams.numerator = normalizeMetricInput(numerator, metric);
  if (denominator !== undefined) typeParams.denominator = normalizeMetricInput(denominator, metric);

  const inputMetrics = definition.input_metrics ?? (metric.type === "derived" ? definition.metrics : undefined);
  if (Array.isArray(inputMetrics)) typeParams.metrics = inputMetrics.map((input) => normalizeMetricInput(input, metric)).filter((input) => input !== undefined);
  delete typeParams.input_metrics;
  if (Array.isArray(typeParams.metrics))
    typeParams.metrics = typeParams.metrics.map((input) => normalizeMetricInput(input, metric)).filter((input) => input !== undefined);

  if (metric.type === "cumulative") {
    const cumulative = { ...metricMapping(typeParams.cumulative_type_params) };
    if (definition.input_metric !== undefined) cumulative.metric = normalizeMetricInput(definition.input_metric, metric);
    if (definition.window !== undefined) cumulative.window = metricTimeWindow(definition.window, metric);
    if (definition.grain_to_date !== undefined) cumulative.grain_to_date = definition.grain_to_date;
    if (definition.period_agg !== undefined) cumulative.period_agg = definition.period_agg;
    if (typeof definition.join_to_timespine === "boolean") cumulative.join_to_timespine = definition.join_to_timespine;
    if (cumulative.window !== undefined) cumulative.window = metricTimeWindow(cumulative.window, metric);
    if (cumulative.metric !== undefined) cumulative.metric = normalizeMetricInput(cumulative.metric, metric);
    typeParams.cumulative_type_params = cumulative;
  }

  if (metric.type === "conversion") {
    const conversion = { ...metricMapping(typeParams.conversion_type_params) };
    const baseMetric = definition.base_metric ?? conversion.base_metric;
    const conversionMetric = definition.conversion_metric ?? conversion.conversion_metric;
    const baseMeasure = baseMetric ?? definition.base_measure ?? conversion.base_measure;
    const conversionMeasure = conversionMetric ?? definition.conversion_measure ?? conversion.conversion_measure;
    if (baseMeasure !== undefined) conversion.base_measure = normalizeMetricInput(baseMeasure, metric, true);
    if (conversionMeasure !== undefined) conversion.conversion_measure = normalizeMetricInput(conversionMeasure, metric, true);
    if (definition.entity !== undefined) conversion.entity = definition.entity;
    if (definition.calculation !== undefined) conversion.calculation = definition.calculation;
    if (definition.window !== undefined) conversion.window = metricTimeWindow(definition.window, metric);
    const constantProperties = definition.constant_properties ?? conversion.constant_properties;
    if (constantProperties !== undefined) conversion.constant_properties = normalizeConstantProperties(constantProperties);
    delete conversion.base_metric;
    delete conversion.conversion_metric;
    typeParams.conversion_type_params = conversion;
  }

  if (typeParams.measure !== undefined) typeParams.measure = normalizeMetricInput(typeParams.measure, metric, true);
  if (Array.isArray(typeParams.input_measures))
    typeParams.input_measures = typeParams.input_measures.map((input) => normalizeMetricInput(input, metric, true)).filter((input) => input !== undefined);
  if (typeParams.numerator !== undefined) typeParams.numerator = normalizeMetricInput(typeParams.numerator, metric);
  if (typeParams.denominator !== undefined) typeParams.denominator = normalizeMetricInput(typeParams.denominator, metric);
  if (typeParams.cumulative_type_params) {
    const cumulative = { ...metricMapping(typeParams.cumulative_type_params) };
    if (cumulative.metric !== undefined) cumulative.metric = normalizeMetricInput(cumulative.metric, metric);
    if (cumulative.window !== undefined) cumulative.window = metricTimeWindow(cumulative.window, metric);
    typeParams.cumulative_type_params = cumulative;
  }
  if (typeParams.conversion_type_params) {
    const conversion = { ...metricMapping(typeParams.conversion_type_params) };
    if (conversion.base_measure !== undefined) conversion.base_measure = normalizeMetricInput(conversion.base_measure, metric, true);
    if (conversion.conversion_measure !== undefined) conversion.conversion_measure = normalizeMetricInput(conversion.conversion_measure, metric, true);
    if (conversion.window !== undefined) conversion.window = metricTimeWindow(conversion.window, metric);
    typeParams.conversion_type_params = conversion;
  }
  return typeParams;
}

function serializeMetric(metric: MetricDefinition): Record<string, unknown> {
  const definition = metric.definition;
  const typeParams = normalizeMetricTypeParams(metric);
  const filter = metricFilter(definition.filter);
  return {
    name: metric.name,
    resource_type: "metric",
    package_name: metric.packageName,
    path: metric.path,
    original_file_path: metric.originalFilePath,
    unique_id: metric.uniqueId,
    fqn: metric.fqn,
    description: metric.description,
    label: metric.label ?? null,
    type: metric.type,
    type_params: typeParams,
    filter,
    time_granularity: definition.time_granularity ?? null,
    meta: metric.meta,
    tags: metric.tags,
    config: {
      enabled: metric.enabled,
      group: metric.config.group ?? null,
      meta: metric.meta,
    },
    group: metric.config.group ?? null,
    unrendered_config: metric.config,
    sources: [],
    depends_on: { macros: [], nodes: metric.dependsOn },
    refs: [],
    created_at: Date.now() / 1000,
  };
}

function serializeSavedQuery(savedQuery: SavedQueryDefinition): Record<string, unknown> {
  return {
    name: savedQuery.name,
    resource_type: "saved_query",
    package_name: savedQuery.packageName,
    path: savedQuery.path,
    original_file_path: savedQuery.originalFilePath,
    unique_id: savedQuery.uniqueId,
    fqn: savedQuery.fqn,
    description: savedQuery.description,
    label: savedQuery.label ?? null,
    query_params: savedQuery.queryParams,
    exports: savedQuery.exports,
    tags: savedQuery.tags,
    meta: savedQuery.meta,
    group: savedQuery.config.group ?? null,
    config: {
      enabled: savedQuery.enabled,
      group: savedQuery.config.group ?? null,
      tags: savedQuery.tags,
      meta: savedQuery.meta,
    },
    unrendered_config: savedQuery.config,
    depends_on: { macros: [], nodes: savedQuery.dependsOn },
    created_at: Date.now() / 1000,
  };
}

function projectHookScripts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(projectHookScripts);
  if (typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).sql === "string") {
    return [String((value as Record<string, unknown>).sql)];
  }
  return [];
}

function serializeProjectHookOperation(options: {
  project: DbtProject;
  phase: "on-run-start" | "on-run-end";
  index: number;
  rawCode: string;
  adapterType: string;
  database: string | null;
  schema: string;
  macroIds: string[];
  references?: ProjectHookReferenceData;
}): Record<string, unknown> {
  const name = `${options.project.config.name}-${options.phase}-${options.index}`;
  return {
    adapter: options.adapterType,
    database: options.database,
    schema: options.schema,
    name,
    resource_type: "operation",
    package_name: options.project.config.name,
    path: path.posix.join("hooks", `${name}.sql`),
    original_file_path: "./dbt_project.yml",
    unique_id: `operation.${options.project.config.name}.${name}`,
    fqn: [options.project.config.name, "hooks", name],
    alias: name,
    checksum: { name: "sha256", checksum: createHash("sha256").update(options.rawCode.trim()).digest("hex") },
    config: {},
    tags: [options.phase],
    description: "",
    columns: {},
    meta: {},
    group: null,
    docs: { show: true, node_color: null },
    patch_path: null,
    build_path: null,
    unrendered_config: {},
    created_at: Date.now() / 1_000,
    config_call_dict: {},
    unrendered_config_call_dict: {},
    relation_name: null,
    raw_code: options.rawCode,
    doc_blocks: [],
    language: "sql",
    refs: (options.references?.refs ?? []).map((ref) => ({
      name: ref[0],
      ...(ref[1] ? { package: ref[1] } : {}),
      version: ref[2] ?? null,
    })),
    sources: (options.references?.sources ?? []).map((source) => [...source]),
    metrics: [],
    functions: [],
    depends_on: { macros: options.macroIds, nodes: options.references?.dependsOn ?? [] },
    compiled_path: null,
    compiled: false,
    compiled_code: null,
    extra_ctes_injected: false,
    extra_ctes: [],
    _pre_injected_sql: options.rawCode,
    contract: { enforced: false, alias_types: true, checksum: null },
  };
}

export function buildManifest(
  discovered: DiscoveredProject,
  options: {
    adapter?: DbtAdapter;
    adapters?: ReadonlyMap<string, DbtAdapter>;
    adapterType?: string;
    targetDatabase?: string | null;
    targetSchema?: string;
    invocationId?: string;
    invocationStartedAt?: Date;
  } = {},
): DbtManifest {
  const defaultAdapterType = options.adapterType ?? options.adapter?.type ?? "duckdb";
  options.adapter?.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(discovered.project.config, options.adapter.type, defaultAdapterType));
  for (const [adapterType, adapter] of options.adapters ?? []) {
    adapter.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(discovered.project.config, adapterType, defaultAdapterType));
  }
  const invocationId = options.invocationId ?? randomUUID();
  const macroDefinitions = new Map<
    string,
    { name: string; packageName: string; source: string; filePath: string; projectRoot: string; relativePath: string; args: string[] }
  >();
  const macrosByName = new Map<string, Array<{ name: string; packageName: string }>>();
  for (const file of discovered.macroFiles) {
    for (const signature of macroSignaturesInSource(file.source)) {
      const name = signature.name;
      const macroId = `macro.${file.packageName}.${name}`;
      if (macroDefinitions.has(macroId))
        throw new DbtError(`Macro ${JSON.stringify(name)} is defined more than once in ${file.packageName}`, {
          code: "DUPLICATE_MACRO",
          filePath: file.absolutePath,
        });
      macroDefinitions.set(macroId, {
        name,
        packageName: file.packageName,
        source: signature.source,
        filePath: file.absolutePath,
        projectRoot: file.projectRoot,
        relativePath: file.relativePath,
        args: signature.args,
      });
      macrosByName.set(name, [...(macrosByName.get(name) ?? []), { name, packageName: file.packageName }]);
    }
  }
  for (const test of discovered.genericTests) {
    const name = `test_${test.name}`;
    const macroId = `macro.${test.packageName}.${name}`;
    if (macroDefinitions.has(macroId))
      throw new DbtError(`Macro ${JSON.stringify(name)} is defined more than once in ${test.packageName}`, {
        code: "DUPLICATE_MACRO",
        filePath: test.absolutePath,
      });
    macroDefinitions.set(macroId, {
      name,
      packageName: test.packageName,
      source: genericTestMacroBlock(test),
      filePath: test.absolutePath,
      projectRoot: test.projectRoot,
      relativePath: test.relativePath,
      args: test.args.map((argument) => argument.name),
    });
    macrosByName.set(name, [...(macrosByName.get(name) ?? []), { name, packageName: test.packageName }]);
  }
  const macroIdsFor = (source: string, packageName: string): string[] => {
    const ids = new Set<string>();
    const qualified = new RegExp(String.raw`(?<![\p{XID_Continue}_])(${JINJA_IDENTIFIER_PATTERN})\.(${JINJA_IDENTIFIER_PATTERN})\s*\(`, "gu");
    const unqualifiedSource = source.replace(qualified, " ");
    for (const match of source.matchAll(qualified)) {
      const packageCandidate = match[1] ?? "";
      const name = match[2] ?? "";
      const macroId = `macro.${packageCandidate}.${name}`;
      if (macroDefinitions.has(macroId)) ids.add(macroId);
    }
    for (const [name, candidates] of macrosByName) {
      if (!new RegExp(String.raw`(?<![.\p{XID_Continue}_])${escapeRegExp(name)}(?![\p{XID_Continue}_])\s*\(`, "u").test(unqualifiedSource)) continue;
      const selected =
        candidates.find((macro) => macro.packageName === packageName) ??
        candidates.find((macro) => macro.packageName === discovered.project.config.name) ??
        candidates[0];
      if (selected) ids.add(`macro.${selected.packageName}.${name}`);
    }
    return [...ids];
  };
  const functionMacroIdsFor = (node: DbtNode): string[] => [
    ...new Set([
      ...macroIdsFor(node.rawCode, node.packageName),
      ...(node.functionOverloads ?? []).flatMap((overload) => macroIdsFor(overload.rawCode, node.packageName)),
    ]),
  ];
  const relationName = (node: DbtNode | DbtSourceNode): string => {
    const adapterType = nodeAdapterType(node, defaultAdapterType);
    const adapter = options.adapters?.get(adapterType) ?? (options.adapter?.type === adapterType ? options.adapter : undefined);
    const catalog = node.resourceType === "source" ? resolveSourceCatalog(node, discovered.catalogs, adapterType) : {};
    const database = catalog.database ?? node.database ?? (adapterType === defaultAdapterType ? options.targetDatabase : undefined) ?? null;
    const schema = catalog.schema || node.schema || (adapterType === defaultAdapterType && options.targetSchema) || "main";
    return projectRelationName(
      discovered,
      { database, schema, identifier: node.resourceType === "source" ? node.identifier : node.alias },
      adapter,
      adapterType,
      defaultAdapterType,
      node.resourceType === "source" ? node.quoting : node.config.quoting,
    );
  };
  const nodeRelationName = (node: DbtNode): string | null => {
    if (node.resourceType === "seed" || node.resourceType === "snapshot") {
      return relationName(node);
    }
    if (node.resourceType === "model" && node.config.materialized !== "ephemeral") {
      return relationName(node);
    }
    return null;
  };
  const macros = Object.fromEntries(
    [...macroDefinitions.values()].map((macro) => {
      const macroId = `macro.${macro.packageName}.${macro.name}`;
      const calls = macroIdsFor(macro.source, macro.packageName).filter((id) => id !== macroId);
      const properties = discovered.macroProperties.get(`${macro.packageName}.${macro.name}`);
      const documentedArguments = properties?.arguments;
      return [
        macroId,
        {
          name: macro.name,
          resource_type: "macro",
          package_name: macro.packageName,
          path: macro.relativePath,
          original_file_path: pathRelative(macro.projectRoot, macro.filePath),
          unique_id: macroId,
          macro_sql: macro.source,
          depends_on: { macros: calls },
          description: properties?.description ?? "",
          meta: properties?.meta ?? {},
          docs: { show: properties?.docsShow ?? true, node_color: properties?.nodeColor ?? null },
          patch_path: properties?.patchPath ?? null,
          arguments: documentedArguments
            ? documentedArguments.map((argument) => ({ name: argument.name, type: argument.type ?? null, description: argument.description ?? "" }))
            : macro.args.map((name) => ({ name, type: null, description: "" })),
          created_at: Date.now() / 1000,
          supported_languages: ["sql"],
        },
      ];
    }),
  );
  const projectTargetNode = discovered.nodes.find((node) => node.packageName === discovered.project.config.name);
  const operationDatabase = options.targetDatabase === undefined ? (projectTargetNode?.database ?? null) : options.targetDatabase;
  const operationSchema = options.targetSchema ?? projectTargetNode?.schema ?? "main";
  const resolvedHookReferences = projectHookReferences.get(discovered);
  const operationNodes = Object.fromEntries(
    discovered.resourceProjects.flatMap((project) => {
      const phases = ["on-run-start", "on-run-end"] as const;
      return phases.flatMap((phase) => {
        const scripts = projectHookScripts(project.config.raw[phase] ?? project.config.raw[phase.replaceAll("-", "_")]);
        return scripts.map((rawCode, index) => {
          const operationId = `operation.${project.config.name}.${project.config.name}-${phase}-${index}`;
          const references = resolvedHookReferences?.get(operationId);
          const operation = serializeProjectHookOperation({
            project,
            phase,
            index,
            rawCode,
            adapterType: defaultAdapterType,
            database: operationDatabase,
            schema: operationSchema,
            macroIds: macroIdsFor(rawCode, project.config.name),
            ...(references ? { references } : {}),
          });
          return [operationId, operation] as const;
        });
      });
    }),
  );
  const nodes = {
    ...Object.fromEntries(
      discovered.nodes
        .filter((node) => node.resourceType !== "function")
        .map((node) => [node.uniqueId, serializeNode(node, macroIdsFor(node.rawCode, node.packageName), nodeRelationName(node))]),
    ),
    ...operationNodes,
  };
  const functions = Object.fromEntries(
    discovered.nodes
      .filter((node) => node.resourceType === "function")
      .map((node) => [node.uniqueId, serializeFunction(node, functionMacroIdsFor(node), relationName(node))]),
  );
  const sources = Object.fromEntries(discovered.sources.map((source) => [source.uniqueId, serializeSource(source, relationName(source))]));
  const exposures = Object.fromEntries(discovered.exposures.map((exposure) => [exposure.uniqueId, serializeExposure(exposure)]));
  const groups = Object.fromEntries(discovered.groups.map((group) => [group.uniqueId, serializeGroup(group)]));
  const nodesById = new Map([...discovered.nodes, ...discovered.disabledNodes].map((node) => [node.uniqueId, node]));
  const semanticModels = Object.fromEntries(
    discovered.semanticModels.map((semanticModel) => [semanticModel.uniqueId, serializeSemanticModel(semanticModel, nodesById)]),
  );
  const metrics = Object.fromEntries(discovered.metrics.map((metric) => [metric.uniqueId, serializeMetric(metric)]));
  const savedQueries = Object.fromEntries(discovered.savedQueries.map((savedQuery) => [savedQuery.uniqueId, serializeSavedQuery(savedQuery)]));
  const disabledEntries: Array<[string, Record<string, unknown>[]]> = [
    ...discovered.disabledNodes.map((node): [string, Record<string, unknown>[]] => [
      node.uniqueId,
      [
        node.resourceType === "function"
          ? serializeFunction(node, functionMacroIdsFor(node), relationName(node))
          : serializeNode(node, macroIdsFor(node.rawCode, node.packageName), null),
      ],
    ]),
    ...discovered.disabledExposures.map((exposure): [string, Record<string, unknown>[]] => [exposure.uniqueId, [serializeExposure(exposure)]]),
    ...discovered.disabledSemanticModels.map((semanticModel): [string, Record<string, unknown>[]] => [
      semanticModel.uniqueId,
      [serializeSemanticModel(semanticModel, nodesById)],
    ]),
    ...discovered.disabledMetrics.map((metric): [string, Record<string, unknown>[]] => [metric.uniqueId, [serializeMetric(metric)]]),
    ...discovered.disabledSavedQueries.map((savedQuery): [string, Record<string, unknown>[]] => [savedQuery.uniqueId, [serializeSavedQuery(savedQuery)]]),
  ];
  const disabled = Object.fromEntries(disabledEntries);
  const allIds = new Set([
    ...Object.keys(nodes),
    ...Object.keys(functions),
    ...Object.keys(sources),
    ...Object.keys(exposures),
    ...Object.keys(semanticModels),
    ...Object.keys(metrics),
    ...Object.keys(savedQueries),
    ...discovered.unitTests.map((unitTest) => unitTest.uniqueId),
  ]);
  const parentMap: Record<string, string[]> = {};
  const childMap: Record<string, string[]> = Object.fromEntries([...allIds].map((id) => [id, []]));
  for (const node of discovered.nodes) {
    parentMap[node.uniqueId] = node.dependsOn;
    for (const parentId of node.dependsOn) childMap[parentId]?.push(node.uniqueId);
  }
  for (const [operationId, operationNode] of Object.entries(operationNodes)) {
    const dependencies = (operationNode.depends_on as { nodes?: string[] }).nodes ?? [];
    parentMap[operationId] = dependencies;
    for (const parentId of dependencies) childMap[parentId]?.push(operationId);
  }
  for (const source of discovered.sources) parentMap[source.uniqueId] = [];
  for (const unitTest of discovered.unitTests) {
    parentMap[unitTest.uniqueId] = unitTest.dependsOn;
    for (const parentId of unitTest.dependsOn) childMap[parentId]?.push(unitTest.uniqueId);
  }
  for (const semanticModel of discovered.semanticModels) {
    parentMap[semanticModel.uniqueId] = semanticModel.dependsOn;
    for (const parentId of semanticModel.dependsOn) childMap[parentId]?.push(semanticModel.uniqueId);
  }
  for (const metric of discovered.metrics) {
    parentMap[metric.uniqueId] = metric.dependsOn;
    for (const parentId of metric.dependsOn) childMap[parentId]?.push(metric.uniqueId);
  }
  for (const savedQuery of discovered.savedQueries) {
    parentMap[savedQuery.uniqueId] = savedQuery.dependsOn;
    for (const parentId of savedQuery.dependsOn) childMap[parentId]?.push(savedQuery.uniqueId);
  }
  for (const exposure of discovered.exposures) {
    parentMap[exposure.uniqueId] = exposure.dependsOn;
    for (const parentId of exposure.dependsOn) childMap[parentId]?.push(exposure.uniqueId);
  }
  const groupMap = new Map<string, string[]>();
  for (const resource of [...discovered.nodes, ...discovered.semanticModels, ...discovered.metrics, ...discovered.savedQueries]) {
    const group = resource.config.group;
    if (typeof group !== "string") continue;
    const members = groupMap.get(group) ?? [];
    members.push(resource.uniqueId);
    groupMap.set(group, members);
  }

  return {
    metadata: {
      dbt_schema_version: MANIFEST_SCHEMA,
      dbt_version: DBT_VERSION,
      generated_at: new Date().toISOString(),
      invocation_id: invocationId,
      invocation_started_at: (options.invocationStartedAt ?? new Date()).toISOString(),
      project_name: discovered.project.config.name,
      project_id: createHash("md5").update(discovered.project.config.name).digest("hex"),
      env: dbtMetadataEnvs(),
      ...(options.adapterType === undefined ? {} : { adapter_type: options.adapterType }),
      quoting: {
        database: discovered.project.config.quoting.database ?? null,
        schema: discovered.project.config.quoting.schema ?? null,
        identifier: discovered.project.config.quoting.identifier ?? null,
        column: discovered.project.config.quoting.column ?? null,
      },
    },
    nodes,
    functions,
    sources,
    macros,
    docs: Object.fromEntries(
      discovered.docs.map((doc) => {
        const uniqueId = `doc.${doc.packageName}.${doc.name}`;
        return [
          uniqueId,
          {
            name: doc.name,
            resource_type: "doc",
            package_name: doc.packageName,
            path: doc.relativePath,
            original_file_path: doc.originalFilePath,
            unique_id: uniqueId,
            block_contents: doc.contents,
          },
        ];
      }),
    ),
    exposures,
    metrics,
    groups,
    selectors: Object.fromEntries(
      discovered.selectors.map((selector) => [
        selector.name,
        {
          name: selector.name,
          definition: selector.definition,
          ...(selector.description === undefined ? {} : { description: selector.description }),
          default: selector.default ?? false,
        },
      ]),
    ),
    disabled,
    parent_map: parentMap,
    child_map: childMap,
    group_map: Object.fromEntries(groupMap),
    saved_queries: savedQueries,
    semantic_models: semanticModels,
    unit_tests: Object.fromEntries(
      discovered.unitTests.map((unitTest) => [
        unitTest.uniqueId,
        {
          model: unitTest.modelUniqueId,
          given: unitTest.given.map((fixture) => ({
            ...(fixture.input === undefined ? {} : { input: fixture.input }),
            ...(fixture.rows === undefined ? {} : { rows: fixture.rows }),
            format: fixture.format ?? "dict",
            fixture: fixture.fixture ?? null,
          })),
          expect: {
            ...(unitTest.expect.rows === undefined ? {} : { rows: unitTest.expect.rows }),
            format: unitTest.expect.format ?? "dict",
            fixture: unitTest.expect.fixture ?? null,
          },
          name: unitTest.name,
          resource_type: "unit_test",
          package_name: unitTest.packageName,
          path: unitTest.path,
          original_file_path: unitTest.originalFilePath,
          unique_id: unitTest.uniqueId,
          fqn: unitTest.fqn,
          description: unitTest.description,
          overrides: unitTest.overrides ?? null,
          depends_on: { macros: [], nodes: unitTest.dependsOn },
          config: {
            enabled: unitTest.config.enabled ?? true,
            tags: unitTest.tags,
            meta: unitTest.config.meta ?? {},
          },
          checksum: null,
          schema: null,
          created_at: Date.now() / 1000,
          versions: unitTest.versions ?? null,
          version: unitTest.version ?? null,
        },
      ]),
    ),
  };
}

export function buildSemanticManifest(
  discovered: DiscoveredProject,
  manifest: DbtManifest,
  adapter?: DbtAdapter,
  adapters?: ReadonlyMap<string, DbtAdapter>,
): Record<string, unknown> {
  const defaultAdapterType = manifest.metadata.adapter_type ?? adapter?.type ?? "duckdb";
  adapter?.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(discovered.project.config, adapter.type, defaultAdapterType));
  for (const [adapterType, relationAdapter] of adapters ?? []) {
    relationAdapter.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(discovered.project.config, adapterType, defaultAdapterType));
  }
  const nodesById = new Map([...discovered.nodes, ...discovered.disabledNodes].map((node) => [node.uniqueId, node]));
  const timeSpineTableConfigurations = discovered.nodes.flatMap((node) => {
    if (node.resourceType !== "model" || !node.timeSpine) return [];
    const column = node.columns.find((entry) => entry.name === node.timeSpine!.standardGranularityColumn);
    if (!column?.granularity) return [];
    return [
      {
        location: projectRelationName(
          discovered,
          { database: node.database, schema: node.schema, identifier: node.alias },
          adapters?.get(nodeAdapterType(node, defaultAdapterType)) ?? adapter,
          nodeAdapterType(node, defaultAdapterType),
          defaultAdapterType,
          node.config.quoting,
        ),
        column_name: node.timeSpine.standardGranularityColumn,
        grain: column.granularity,
      },
    ];
  });
  const semanticModels = Object.values(manifest.semantic_models).map((value) => {
    const semanticModel = value as Record<string, unknown>;
    const model = nodesById.get(String(semanticModel.model ?? ""));
    const modelAdapterType = model ? nodeAdapterType(model, defaultAdapterType) : defaultAdapterType;
    const relation = model
      ? {
          alias: model.alias,
          schema_name: model.schema,
          database: model.database,
          relation_name: projectRelationName(
            discovered,
            { database: model.database, schema: model.schema, identifier: model.alias },
            adapters?.get(modelAdapterType) ?? adapter,
            modelAdapterType,
            defaultAdapterType,
            model.config.quoting,
          ),
        }
      : null;
    return {
      name: semanticModel.name,
      defaults: semanticModel.defaults,
      description: semanticModel.description,
      node_relation: relation,
      entities: semanticModel.entities,
      measures: semanticModel.measures,
      dimensions: semanticModel.dimensions,
      primary_entity: semanticModel.primary_entity,
      agg_time_dimension: semanticModel.agg_time_dimension,
      metadata: semanticModel.meta ?? null,
    };
  });
  const metrics = Object.values(manifest.metrics).map((value) => {
    const metric = value as Record<string, unknown>;
    return {
      name: metric.name,
      description: metric.description,
      type: metric.type,
      type_params: metric.type_params,
      filter: metric.filter ?? null,
      metadata: metric.meta ?? null,
    };
  });
  const savedQueries = Object.values(manifest.saved_queries).map((value) => {
    const savedQuery = value as Record<string, unknown>;
    const savedQueryConfig = metricMapping(savedQuery.config);
    const exports = Array.isArray(savedQuery.exports)
      ? savedQuery.exports.map((entry) => {
          const exportDefinition = metricMapping(entry);
          const exportConfig = metricMapping(exportDefinition.config);
          return {
            name: exportDefinition.name,
            config: {
              export_as: exportConfig.export_as ?? savedQueryConfig.export_as ?? "view",
              schema_name: exportConfig.schema_name ?? exportConfig.schema ?? savedQueryConfig.schema ?? null,
              alias: exportConfig.alias ?? null,
            },
          };
        })
      : [];
    return {
      name: savedQuery.name,
      query_params: savedQuery.query_params,
      description: savedQuery.description,
      metadata: savedQuery.meta ?? null,
      label: savedQuery.label ?? null,
      exports,
    };
  });
  return {
    metadata: {
      dbt_schema_version: "https://schemas.getdbt.com/dbt/semantic_manifest/v0.json",
      dbt_version: manifest.metadata.dbt_version,
      generated_at: manifest.metadata.generated_at,
      invocation_id: manifest.metadata.invocation_id,
      invocation_started_at: manifest.metadata.invocation_started_at,
      project_name: manifest.metadata.project_name,
      env: manifest.metadata.env,
      ...(manifest.metadata.adapter_type === undefined ? {} : { adapter_type: manifest.metadata.adapter_type }),
    },
    semantic_models: semanticModels,
    metrics,
    project_configuration: {
      time_spine_table_configurations: timeSpineTableConfigurations,
      metadata: null,
      dsi_package_version: {},
    },
    saved_queries: savedQueries,
  };
}

function pathRelative(root: string, filePath: string): string {
  return filePath.startsWith(`${root}/`)
    ? filePath
        .slice(root.length + 1)
        .split(path.sep)
        .join("/")
    : filePath;
}

export function manifestArtifactPath(project: DbtProject): string {
  return `${project.config.targetPath.replace(/\/$/, "")}/manifest.json`;
}
