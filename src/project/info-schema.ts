import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DuckDBInstance, DuckDBConnection } from "@duckdb/node-api";
import { createDuckDbInstance } from "../adapter/duckdb/duckdb-runtime.js";
import type { DbtAdapter, DbtAdapterQuery, DbtProfile, DbtProject } from "../core/types.js";
import { DbtError } from "../core/errors.js";
import { DBT_VERSION } from "../core/version.js";
import type { DiscoveredProject } from "./discover.js";
import { buildManifest, serializeCheck } from "./manifest.js";
import type { RunResultEntry } from "./run-results.js";
import type { CatalogArtifact } from "./catalog.js";
import { packageProvenanceForProjects } from "./package-manager.js";
import { readProjectGitMetadata } from "./git-metadata.js";
import type { ProjectGitMetadata } from "./git-metadata.js";

type Row = Record<string, unknown>;
export interface ViewDefinition {
  columns: string[];
  rows: Row[];
  columnTypes?: Record<string, string>;
}

interface RuntimeInfo {
  invocationId: string;
  startedAt: Date;
  command: string;
  selector?: string;
  args: Record<string, unknown>;
  profile?: DbtProfile;
  variables?: Record<string, unknown>;
  results: readonly RunResultEntry[];
  freshnessResults?: readonly Row[];
  adapterQueries?: readonly DbtAdapterQuery[];
  includeInvocation?: boolean;
}

const ARRAY_COLUMNS = new Set([
  "fqn",
  "tags",
  "depends_on",
  "depends_on_macros",
  "custom_granularities",
  "primary_key",
  "classifiers",
  "grain",
  "grain_declared",
  "grain_tested",
  "grain_inferred",
  "input_metric_names",
]);
const JSON_COLUMNS = new Set([
  "arguments",
  "agg_params",
  "column_lineage",
  "config",
  "constraints",
  "default",
  "definition",
  "dimension",
  "entity",
  "expect",
  "exports",
  "filter",
  "given",
  "meta",
  "node_relation",
  "non_additive_dimension",
  "overrides",
  "query_params",
  "type_params",
  "validity_params",
]);
const BOOLEAN_COLUMNS = new Set(["enabled", "contract_enforced", "is_partition", "quote", "docs_show", "git_uncommitted_changes"]);
const DOUBLE_COLUMNS = new Set(["created_at", "elapsed_time", "execution_time", "max_loaded_at_time_ago", "query_cost"]);
const INTEGER_COLUMNS = new Set([
  "column_index",
  "node_count",
  "target_threads",
  "failures",
  "warn_after_count",
  "error_after_count",
  "query_index",
  "rows_affected",
  "bytes_scanned",
  "row_count",
  "bytes",
]);

function mapping(value: unknown): Row {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function table(columns: string[], rows: Row[]): ViewDefinition {
  return { columns, rows };
}

function nameOf(value: Row): string {
  return String(value.name ?? "");
}

function hookSqlValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(hookSqlValues);
  const sql = mapping(value).sql;
  return typeof sql === "string" ? [sql] : [];
}

function projectHookSql(project: DbtProject, phase: "on-run-start" | "on-run-end"): string[] {
  const value = project.config.raw[phase] ?? project.config.raw[phase.replaceAll("-", "_")];
  return hookSqlValues(value);
}

function projectHookRows(projects: readonly DbtProject[]): Row[] {
  const phases = ["on-run-start", "on-run-end"] as const;
  return projects.flatMap((project) =>
    phases.flatMap((phase) => {
      const originalFilePath = path.relative(project.root, project.configPath).split(path.sep).join("/");
      return projectHookSql(project, phase).map((rawCode, index) => {
        const name = `${phase}-${index + 1}`;
        return {
          unique_id: `hook.${project.config.name}.${phase}.${index + 1}`,
          name,
          resource_type: "hook",
          package_name: project.config.name,
          original_file_path: originalFilePath,
          fqn: [project.config.name, phase, String(index + 1)],
          node_language: "sql",
          raw_code: rawCode,
          phase,
        };
      });
    }),
  );
}

async function buildViews(discovered: DiscoveredProject, adapterType?: string, gitMetadata?: ProjectGitMetadata): Promise<Map<string, ViewDefinition>> {
  const git = gitMetadata ?? (await readProjectGitMetadata(discovered.project.root));
  const manifest = buildManifest(discovered, adapterType ? { adapterType } : {});
  const nodes = Object.values(manifest.nodes).map(mapping);
  const sources = Object.values(manifest.sources).map(mapping);
  const groups = Object.values(manifest.groups).map(mapping);
  const exposures = Object.values(manifest.exposures).map(mapping);
  const metrics = Object.values(manifest.metrics).map(mapping);
  const inputMetricNamesById = new Map(
    discovered.metrics.map((metric) => [
      metric.uniqueId,
      metric.dependencyNames.filter((dependency) => dependency.kind === "metric").map((dependency) => dependency.name),
    ]),
  );
  const savedQueries = Object.values(manifest.saved_queries).map(mapping);
  const semanticModels = Object.values(manifest.semantic_models).map(mapping);
  const timeSpines = nodes
    .filter((node) => node.resource_type === "model")
    .flatMap((node) => {
      const timeSpine = mapping(node.time_spine);
      const primaryColumn = String(timeSpine.standard_granularity_column ?? "");
      if (!primaryColumn) return [];
      const columns = mapping(node.columns);
      const primaryGranularity = mapping(columns[primaryColumn]).granularity ?? null;
      const customGranularities = list(timeSpine.custom_granularities)
        .map((entry) => String(mapping(entry).name ?? ""))
        .filter((name) => name.length > 0);
      return [
        {
          unique_id: node.unique_id,
          primary_column: primaryColumn,
          primary_granularity: primaryGranularity,
          custom_granularities: customGranularities,
          node_relation: {
            alias: node.alias,
            schema_name: node.schema,
            database: node.database,
            relation_name: node.relation_name ?? null,
          },
        },
      ];
    });
  const unitTests: Row[] = Object.entries(manifest.unit_tests).map(([uniqueId, value]) => ({ unique_id: uniqueId, ...mapping(value) }));
  const checks = [...discovered.checks, ...discovered.disabledChecks].map(serializeCheck);
  const macros = Object.values(manifest.macros).map(mapping);
  const docs: Row[] = Object.entries(manifest.docs).map(([uniqueId, value]) => ({ unique_id: uniqueId, ...mapping(value) }));
  const hooks = projectHookRows(discovered.resourceProjects);
  const getNodes = (type: string): Row[] =>
    type === "function" ? Object.values(manifest.functions ?? {}).map(mapping) : nodes.filter((node) => node.resource_type === type);
  const nodeColumns = [
    ...nodes.flatMap((node) =>
      Object.values(mapping(node.columns)).map((column, index) => ({
        node_unique_id: node.unique_id,
        column_name: mapping(column).name,
        column_index: index + 1,
        data_type_declared: mapping(column).data_type ?? null,
        description: mapping(column).description ?? "",
        tags: mapping(column).tags ?? [],
        constraints: mapping(column).constraints ?? [],
        meta: mapping(column).meta ?? {},
        ingested_at: new Date().toISOString(),
      })),
    ),
    ...sources.flatMap((source) =>
      Object.values(mapping(source.columns)).map((column, index) => ({
        node_unique_id: source.unique_id,
        column_name: mapping(column).name,
        column_index: index + 1,
        data_type_declared: mapping(column).data_type ?? null,
        description: mapping(column).description ?? "",
        tags: mapping(column).tags ?? [],
        constraints: mapping(column).constraints ?? [],
        meta: mapping(column).meta ?? {},
        ingested_at: new Date().toISOString(),
      })),
    ),
  ];
  const edges = Object.entries(manifest.parent_map).flatMap(([childUniqueId, parents]) =>
    list(parents).map((parentUniqueId) => ({ parent_unique_id: parentUniqueId, child_unique_id: childUniqueId, ingested_at: new Date().toISOString() })),
  );
  const dagNodes = [
    ...nodes.filter((node) => node.config && mapping(node.config).enabled !== false),
    ...sources,
    ...exposures,
    ...metrics,
    ...savedQueries,
    ...semanticModels,
    ...unitTests,
  ].map((node) => ({ unique_id: node.unique_id, resource_type: node.resource_type, ingested_at: new Date().toISOString() }));
  const projectRows = [
    {
      project_name: discovered.project.config.name,
      dbt_version: manifest.metadata.dbt_version,
      adapter_type: manifest.metadata.adapter_type ?? null,
      git_sha: git.gitSha,
      git_branch: git.gitBranch,
      git_uncommitted_changes: git.gitUncommittedChanges,
      ingested_at: new Date().toISOString(),
    },
  ];
  const projectVars = discovered.resourceProjects.flatMap((resourceProject) =>
    Object.entries(resourceProject.config.vars).map(([varName, varValue]) => ({
      project_name: resourceProject.config.name,
      var_name: varName,
      var_value: varValue,
      ingested_at: new Date().toISOString(),
    })),
  );
  const packages = await packageProvenanceForProjects(discovered.project, discovered.resourceProjects);
  const semanticEntities: Row[] = [];
  const semanticMeasures: Row[] = [];
  const semanticDimensions: Row[] = [];
  for (const model of semanticModels) {
    const prefix = String(model.unique_id ?? "");
    for (const entry of list(model.entities))
      semanticEntities.push({
        ...mapping(entry),
        unique_id: `${prefix}.${nameOf(mapping(entry))}`,
        semantic_model_unique_id: prefix,
        ingested_at: new Date().toISOString(),
      });
    for (const entry of list(model.measures))
      semanticMeasures.push({
        ...mapping(entry),
        unique_id: `${prefix}.${nameOf(mapping(entry))}`,
        semantic_model_unique_id: prefix,
        ingested_at: new Date().toISOString(),
      });
    for (const entry of list(model.dimensions))
      semanticDimensions.push({
        ...mapping(entry),
        unique_id: `${prefix}.${nameOf(mapping(entry))}`,
        semantic_model_unique_id: prefix,
        ingested_at: new Date().toISOString(),
      });
  }
  const definition = (columns: string[], rows: Row[]): ViewDefinition =>
    table(
      columns,
      rows.map((row) => ({ ...row, ingested_at: row.ingested_at ?? new Date().toISOString() })),
    );

  return new Map<string, ViewDefinition>([
    [
      "models",
      definition(
        [
          "unique_id",
          "name",
          "resource_type",
          "package_name",
          "original_file_path",
          "fqn",
          "alias",
          "description",
          "node_language",
          "database_name",
          "schema_name",
          "relation_name",
          "identifier",
          "enabled",
          "materialized",
          "config",
          "access",
          "group",
          "contract_enforced",
          "version",
          "latest_version",
          "deprecation_date",
          "primary_key",
          "properties_yml_file_path",
          "tags",
          "meta",
          "constraints",
          "raw_code",
          "ingested_at",
        ],
        getNodes("model").map((node) => ({
          ...node,
          node_language: node.language,
          database_name: node.database,
          schema_name: node.schema,
          relation_name: node.relation_name ?? null,
          identifier: node.alias,
          enabled: mapping(node.config).enabled,
          materialized: mapping(node.config).materialized,
          access: mapping(node.config).access,
          group: node.group,
          contract_enforced: mapping(mapping(node.config).contract).enforced ?? false,
          version: node.version ?? null,
          latest_version: node.latest_version ?? null,
          deprecation_date: node.deprecation_date ?? null,
          primary_key: node.primary_key ?? null,
          properties_yml_file_path: node.patch_path ?? null,
          constraints: node.constraints ?? [],
        })),
      ),
    ],
    [
      "seeds",
      definition(
        [
          "unique_id",
          "name",
          "resource_type",
          "package_name",
          "original_file_path",
          "fqn",
          "alias",
          "description",
          "database_name",
          "schema_name",
          "relation_name",
          "identifier",
          "enabled",
          "config",
          "group",
          "properties_yml_file_path",
          "tags",
          "meta",
          "ingested_at",
        ],
        getNodes("seed").map((node) => ({
          ...node,
          database_name: node.database,
          schema_name: node.schema,
          relation_name: node.relation_name ?? null,
          identifier: node.alias,
          enabled: mapping(node.config).enabled,
          group: node.group,
          properties_yml_file_path: node.patch_path ?? null,
        })),
      ),
    ],
    [
      "snapshots",
      definition(
        [
          "unique_id",
          "name",
          "resource_type",
          "package_name",
          "original_file_path",
          "fqn",
          "alias",
          "description",
          "node_language",
          "database_name",
          "schema_name",
          "relation_name",
          "identifier",
          "enabled",
          "config",
          "group",
          "properties_yml_file_path",
          "tags",
          "meta",
          "raw_code",
          "ingested_at",
        ],
        getNodes("snapshot").map((node) => ({
          ...node,
          node_language: node.language,
          database_name: node.database,
          schema_name: node.schema,
          relation_name: node.relation_name ?? null,
          identifier: node.alias,
          enabled: mapping(node.config).enabled,
          group: node.group,
          properties_yml_file_path: node.patch_path ?? null,
        })),
      ),
    ],
    [
      "analyses",
      definition(
        [
          "unique_id",
          "name",
          "resource_type",
          "package_name",
          "original_file_path",
          "fqn",
          "description",
          "node_language",
          "enabled",
          "config",
          "group",
          "properties_yml_file_path",
          "tags",
          "meta",
          "raw_code",
          "ingested_at",
        ],
        getNodes("analysis").map((node) => ({
          ...node,
          node_language: node.language,
          enabled: mapping(node.config).enabled,
          group: node.group,
          properties_yml_file_path: node.patch_path ?? null,
        })),
      ),
    ],
    [
      "sources",
      definition(
        [
          "unique_id",
          "name",
          "resource_type",
          "package_name",
          "original_file_path",
          "fqn",
          "description",
          "database_name",
          "schema_name",
          "relation_name",
          "identifier",
          "enabled",
          "config",
          "tags",
          "meta",
          "source_name",
          "source_description",
          "loader",
          "loaded_at_field",
          "ingested_at",
        ],
        sources.map((source) => ({
          ...source,
          database_name: source.database,
          schema_name: source.schema,
          relation_name: source.relation_name ?? null,
          identifier: source.identifier,
          enabled: true,
          config: source.config ?? {},
          source_name: source.source_name,
          source_description: source.source_description ?? source.description,
          loaded_at_field: source.loaded_at_field ?? null,
        })),
      ),
    ],
    ["edges", definition(["parent_unique_id", "child_unique_id", "ingested_at"], edges)],
    [
      "groups",
      definition(
        ["unique_id", "name", "description", "owner_name", "owner_email", "ingested_at"],
        groups.map((group) => ({ ...group, owner_name: mapping(group.owner).name ?? null, owner_email: mapping(group.owner).email ?? null })),
      ),
    ],
    [
      "exposures",
      definition(
        [
          "unique_id",
          "name",
          "exposure_type",
          "label",
          "owner_name",
          "owner_email",
          "url",
          "maturity",
          "description",
          "package_name",
          "original_file_path",
          "fqn",
          "depends_on",
          "tags",
          "meta",
          "config",
          "created_at",
          "ingested_at",
        ],
        exposures.map((exposure) => ({
          ...exposure,
          exposure_type: exposure.type,
          owner_name: mapping(exposure.owner).name ?? null,
          owner_email: mapping(exposure.owner).email ?? null,
          depends_on: mapping(exposure.depends_on).nodes ?? [],
        })),
      ),
    ],
    [
      "metrics",
      definition(
        [
          "unique_id",
          "name",
          "label",
          "metric_type",
          "description",
          "package_name",
          "original_file_path",
          "fqn",
          "type_params",
          "metric_filter",
          "time_granularity",
          "input_metric_names",
          "group",
          "tags",
          "meta",
          "config",
          "created_at",
          "ingested_at",
        ],
        metrics.map((metric) => ({
          ...metric,
          metric_type: metric.type,
          type_params: metric.type_params ?? {},
          metric_filter: metric.filter ?? null,
          time_granularity: metric.time_granularity ?? null,
          input_metric_names: inputMetricNamesById.get(String(metric.unique_id ?? "")) ?? [],
        })),
      ),
    ],
    [
      "checks",
      definition(
        [
          "unique_id",
          "name",
          "resource_type",
          "package_name",
          "original_file_path",
          "fqn",
          "description",
          "node_language",
          "enabled",
          "config",
          "properties_yml_file_path",
          "tags",
          "meta",
          "raw_code",
          "ingested_at",
        ],
        checks.map((check) => ({ ...check, properties_yml_file_path: null })),
      ),
    ],
    [
      "data_tests",
      definition(
        [
          "unique_id",
          "name",
          "package_name",
          "original_file_path",
          "fqn",
          "description",
          "database_name",
          "schema_name",
          "relation_name",
          "enabled",
          "materialized",
          "config",
          "tags",
          "meta",
          "group",
          "properties_yml_file_path",
          "test_name",
          "test_definition_package",
          "arguments",
          "column_name",
          "node_unique_id",
          "severity",
          "warn_if",
          "error_if",
          "fail_calc",
          "store_failures",
          "store_failures_as",
          "ingested_at",
        ],
        getNodes("test").map((node) => ({
          ...node,
          database_name: node.database,
          schema_name: node.schema,
          relation_name: node.relation_name ?? null,
          enabled: mapping(node.config).enabled,
          materialized: mapping(node.config).materialized,
          test_name: mapping(node.test_metadata).name ?? node.name,
          test_definition_package: mapping(node.test_metadata).namespace ?? null,
          arguments: mapping(node.test_metadata).kwargs ?? {},
          column_name: mapping(node.test_metadata).column_name ?? null,
          node_unique_id: mapping(node.test_metadata).attached_node ?? null,
          severity: mapping(node.config).severity ?? "error",
          warn_if: mapping(node.config).warn_if ?? "!= 0",
          error_if: mapping(node.config).error_if ?? "!= 0",
          fail_calc: mapping(node.config).fail_calc ?? "count(*)",
          store_failures: mapping(node.config).store_failures ?? false,
          store_failures_as: mapping(node.config).store_failures_as ?? null,
        })),
      ),
    ],
    [
      "unit_tests",
      definition(
        [
          "unique_id",
          "name",
          "model",
          "description",
          "package_name",
          "original_file_path",
          "fqn",
          "given",
          "expect",
          "overrides",
          "versions",
          "version",
          "config",
          "ingested_at",
        ],
        unitTests,
      ),
    ],
    [
      "node_columns",
      definition(["node_unique_id", "column_name", "data_type_declared", "description", "tags", "constraints", "meta", "ingested_at"], nodeColumns),
    ],
    ["dag_nodes", definition(["unique_id", "resource_type", "ingested_at"], dagNodes)],
    [
      "macros",
      definition(
        [
          "unique_id",
          "name",
          "package_name",
          "original_file_path",
          "macro_sql",
          "description",
          "depends_on_macros",
          "arguments",
          "docs_show",
          "properties_yml_file_path",
          "meta",
          "ingested_at",
        ],
        macros.map((macro) => ({
          ...macro,
          depends_on_macros: mapping(macro.depends_on).macros ?? [],
          docs_show: mapping(macro.docs).show ?? true,
          properties_yml_file_path: macro.patch_path ?? null,
        })),
      ),
    ],
    [
      "docs_blocks",
      definition(
        ["unique_id", "name", "package_name", "original_file_path", "content", "ingested_at"],
        docs.map((doc) => ({ ...doc, content: doc.block_contents })),
      ),
    ],
    [
      "semantic_models",
      definition(
        ["unique_id", "name", "model", "description", "fqn", "node_relation", "primary_entity", "defaults", "group", "config", "created_at", "ingested_at"],
        semanticModels,
      ),
    ],
    ["semantic_entities", definition(["unique_id", "name", "entity_type", "description", "label", "expr", "config", "ingested_at"], semanticEntities)],
    [
      "semantic_measures",
      definition(
        [
          "unique_id",
          "name",
          "agg",
          "description",
          "label",
          "expr",
          "create_metric",
          "agg_time_dimension",
          "agg_params",
          "non_additive_dimension",
          "config",
          "ingested_at",
        ],
        semanticMeasures,
      ),
    ],
    [
      "semantic_dimensions",
      definition(
        ["unique_id", "name", "dimension_type", "description", "label", "expr", "is_partition", "time_granularity", "validity_params", "config", "ingested_at"],
        semanticDimensions,
      ),
    ],
    ["project", definition(["project_name", "dbt_version", "adapter_type", "git_sha", "git_branch", "git_uncommitted_changes", "ingested_at"], projectRows)],
    [
      "packages",
      definition(
        ["package_name", "package_source", "version", "git_url", "git_revision", "local_path", "ingested_at"],
        packages.map((entry) => ({
          package_name: entry.packageName,
          package_source: entry.packageSource,
          version: entry.version,
          git_url: entry.gitUrl,
          git_revision: entry.gitRevision,
          local_path: entry.localPath,
        })),
      ),
    ],
    ["project_vars", definition(["project_name", "var_name", "var_value", "ingested_at"], projectVars)],
    [
      "project_env_vars",
      definition(
        ["env_var_name", "ingested_at"],
        [...new Set(discovered.projectEnvVars)].sort().map((env_var_name) => ({ env_var_name })),
      ),
    ],
    [
      "functions",
      definition(
        [
          "unique_id",
          "name",
          "resource_type",
          "package_name",
          "original_file_path",
          "fqn",
          "alias",
          "description",
          "node_language",
          "database_name",
          "schema_name",
          "relation_name",
          "identifier",
          "enabled",
          "config",
          "access",
          "group",
          "properties_yml_file_path",
          "tags",
          "meta",
          "raw_code",
          "ingested_at",
        ],
        getNodes("function").map((node) => ({
          ...node,
          node_language: node.language,
          database_name: node.database,
          schema_name: node.schema,
          relation_name: node.relation_name ?? null,
          identifier: node.alias,
          enabled: mapping(node.config).enabled,
          access: mapping(node.config).access,
          group: node.group,
          properties_yml_file_path: node.patch_path ?? null,
        })),
      ),
    ],
    [
      "hooks",
      definition(
        ["unique_id", "name", "resource_type", "package_name", "original_file_path", "fqn", "node_language", "raw_code", "phase", "ingested_at"],
        hooks,
      ),
    ],
    [
      "saved_queries",
      definition(
        [
          "unique_id",
          "name",
          "label",
          "description",
          "package_name",
          "original_file_path",
          "fqn",
          "query_params",
          "exports",
          "depends_on",
          "group",
          "tags",
          "config",
          "created_at",
          "ingested_at",
        ],
        savedQueries.map((savedQuery) => ({
          ...savedQuery,
          depends_on: mapping(savedQuery.depends_on).nodes ?? [],
          group: savedQuery.group ?? null,
          tags: savedQuery.tags ?? [],
          config: savedQuery.config ?? {},
        })),
      ),
    ],
    ["time_spines", definition(["unique_id", "primary_column", "primary_granularity", "custom_granularities", "node_relation", "ingested_at"], timeSpines)],
  ]);
}

function catalogRelationRows(catalog: CatalogArtifact | undefined, generatedAt: string): Row[] {
  if (!catalog) return [];
  const entries = [...Object.values(catalog.nodes), ...Object.values(catalog.sources)];
  return entries.flatMap((entry) => {
    const uniqueId = String(entry.unique_id ?? "");
    if (!uniqueId || catalogEntryHasError(catalog, uniqueId)) return [];
    const metadata = mapping(entry.metadata);
    const stats = mapping(entry.stats);
    const numberStat = (name: string): number | null => {
      const value = mapping(stats[name]).value ?? stats[name];
      const number = Number(value);
      return value === undefined || value === null || value === "" || !Number.isFinite(number) ? null : number;
    };
    const modified = stats.last_modified ?? stats.lastModified ?? null;
    return [
      {
        unique_id: uniqueId,
        table_type: metadata.type ?? null,
        table_owner: metadata.owner ?? null,
        database_name: metadata.database ?? null,
        schema_name: metadata.schema ?? null,
        table_name: metadata.name ?? null,
        row_count: numberStat("row_count"),
        bytes: numberStat("bytes"),
        last_modified: modified,
        ingested_at: generatedAt,
      },
    ];
  });
}

function catalogEntryHasError(catalog: CatalogArtifact, uniqueId: string): boolean {
  return (catalog.errors ?? []).some((error) => error.startsWith(`${uniqueId}:`) || error === `No warehouse columns were found for ${uniqueId}`);
}

function buildRuntimeViews(runtime: RuntimeInfo, catalog: CatalogArtifact | undefined, git: ProjectGitMetadata): Map<string, ViewDefinition> {
  const generatedAt = new Date();
  const createdAt = generatedAt.toISOString();
  const resultRows = runtime.results.map((result) => {
    const adapterResponse = mapping(result.adapter_response);
    return {
      unique_id: result.unique_id,
      invocation_id: runtime.invocationId,
      status: result.status,
      execution_time: result.execution_time,
      thread_id: result.thread_id,
      message: result.message,
      failures: result.failures,
      relation_name: result.relation_name,
      adapter_response: result.adapter_response,
      timing: result.timing,
      batch_results: adapterResponse.batch_results ?? adapterResponse.microbatch_batches ?? adapterResponse.microbatch_failed_batches ?? null,
      created_at: result.timing.at(-1)?.completed_at ?? createdAt,
    };
  });
  const latestResults = new Map<string, Row>();
  for (const row of resultRows) latestResults.set(String(row.unique_id), row);
  const freshnessRows = (runtime.freshnessResults ?? []).map((result) => {
    const criteria = mapping(result.criteria);
    const warnAfter = mapping(criteria.warn_after);
    const errorAfter = mapping(criteria.error_after);
    return {
      unique_id: result.unique_id,
      resource_type: result.resource_type,
      invocation_id: runtime.invocationId,
      status: result.status,
      max_loaded_at: result.max_loaded_at || null,
      snapshotted_at: result.snapshotted_at ?? null,
      max_loaded_at_time_ago: result.max_loaded_at_time_ago_in_s ?? null,
      execution_time: result.execution_time ?? null,
      thread_id: result.thread_id ?? null,
      error: result.error ?? null,
      warn_after_count: warnAfter.count ?? null,
      warn_after_period: warnAfter.period ?? null,
      error_after_count: errorAfter.count ?? null,
      error_after_period: errorAfter.period ?? null,
      freshness_filter: criteria.filter ?? null,
      adapter_response: result.adapter_response ?? {},
      timing: result.timing ?? [],
      ingested_at: createdAt,
    };
  });
  const profile = runtime.profile;
  const invocationRows =
    runtime.includeInvocation === false
      ? []
      : [
          {
            invocation_id: runtime.invocationId,
            command: runtime.command,
            selector: runtime.selector ?? null,
            dbt_version: DBT_VERSION,
            generated_at: createdAt,
            elapsed_time: Math.max(0, (generatedAt.getTime() - runtime.startedAt.getTime()) / 1000),
            args: JSON.stringify(runtime.args),
            node_count: resultRows.length + freshnessRows.length,
            target_name: profile?.targetName ?? null,
            target_type: profile?.adapterType ?? null,
            target_database: profile?.database ?? null,
            target_schema: profile?.schema ?? null,
            target_threads: profile?.threads ?? null,
            vars_override: runtime.variables ? JSON.stringify(runtime.variables) : null,
            git_sha: git.gitSha,
            git_branch: git.gitBranch,
            git_uncommitted_changes: git.gitUncommittedChanges,
          },
        ];
  return new Map<string, ViewDefinition>([
    [
      "invocations",
      {
        columns: [
          "invocation_id",
          "command",
          "selector",
          "dbt_version",
          "generated_at",
          "elapsed_time",
          "args",
          "node_count",
          "target_name",
          "target_type",
          "target_database",
          "target_schema",
          "target_threads",
          "vars_override",
          "git_sha",
          "git_branch",
          "git_uncommitted_changes",
        ],
        rows: invocationRows,
        columnTypes: { generated_at: "TIMESTAMP" },
      },
    ],
    [
      "run_results",
      {
        columns: [
          "unique_id",
          "invocation_id",
          "status",
          "execution_time",
          "thread_id",
          "message",
          "failures",
          "relation_name",
          "adapter_response",
          "timing",
          "batch_results",
          "created_at",
        ],
        rows: resultRows,
        columnTypes: { created_at: "TIMESTAMP" },
      },
    ],
    [
      "run_results_latest",
      {
        columns: [
          "unique_id",
          "invocation_id",
          "status",
          "execution_time",
          "thread_id",
          "message",
          "failures",
          "relation_name",
          "adapter_response",
          "timing",
          "batch_results",
          "created_at",
        ],
        rows: [...latestResults.values()],
        columnTypes: { created_at: "TIMESTAMP" },
      },
    ],
    [
      "freshness",
      {
        columns: [
          "unique_id",
          "resource_type",
          "invocation_id",
          "status",
          "max_loaded_at",
          "snapshotted_at",
          "max_loaded_at_time_ago",
          "execution_time",
          "thread_id",
          "error",
          "warn_after_count",
          "warn_after_period",
          "error_after_count",
          "error_after_period",
          "freshness_filter",
          "adapter_response",
          "timing",
          "ingested_at",
        ],
        rows: freshnessRows,
        columnTypes: { max_loaded_at: "TIMESTAMP", snapshotted_at: "TIMESTAMP", adapter_response: "JSON", timing: "JSON", ingested_at: "TIMESTAMP" },
      },
    ],
    [
      "relations",
      {
        columns: ["unique_id", "table_type", "table_owner", "database_name", "schema_name", "table_name", "row_count", "bytes", "last_modified", "ingested_at"],
        rows: catalogRelationRows(catalog, createdAt),
        columnTypes: { ingested_at: "TIMESTAMP" },
      },
    ],
    [
      "adapter_queries",
      {
        columns: [
          "unique_id",
          "invocation_id",
          "query_index",
          "query_sql",
          "query_id",
          "rows_affected",
          "bytes_scanned",
          "query_cost",
          "error_message",
          "started_at",
          "completed_at",
        ],
        rows: (runtime.adapterQueries ?? []).map((query) => ({
          unique_id: query.uniqueId,
          invocation_id: runtime.invocationId,
          query_index: query.queryIndex,
          query_sql: query.querySql,
          query_id: query.queryId ?? null,
          rows_affected: query.rowsAffected ?? null,
          bytes_scanned: query.bytesScanned ?? null,
          query_cost: query.queryCost ?? null,
          error_message: query.errorMessage ?? null,
          started_at: query.startedAt.toISOString(),
          completed_at: query.completedAt.toISOString(),
        })),
        columnTypes: { started_at: "TIMESTAMP", completed_at: "TIMESTAMP" },
      },
    ],
  ]);
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function columnType(column: string): string {
  if (ARRAY_COLUMNS.has(column)) return "VARCHAR[]";
  if (JSON_COLUMNS.has(column)) return "JSON";
  if (BOOLEAN_COLUMNS.has(column)) return "BOOLEAN";
  if (INTEGER_COLUMNS.has(column)) return "INTEGER";
  if (DOUBLE_COLUMNS.has(column)) return "DOUBLE";
  if (column === "ingested_at") return "TIMESTAMP";
  return "VARCHAR";
}

function literal(value: unknown, type: string): string {
  if (value === undefined || value === null) return `CAST(NULL AS ${type})`;
  if (type === "JSON") return `CAST(${quoteLiteral(JSON.stringify(value) ?? "null")} AS JSON)`;
  if (type === "VARCHAR[]") {
    const values = Array.isArray(value) ? value : [];
    return `[${values.map((entry) => quoteLiteral(String(entry))).join(", ")}]::VARCHAR[]`;
  }
  if (type === "BOOLEAN") return value === true || value === "true" ? "TRUE" : "FALSE";
  if (type === "INTEGER") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? String(number) : "CAST(NULL AS INTEGER)";
  }
  if (type === "DOUBLE") {
    const number = Number(value);
    return Number.isFinite(number) ? String(number) : "CAST(NULL AS DOUBLE)";
  }
  if (type === "TIMESTAMP") return `CAST(${quoteLiteral(String(value))} AS TIMESTAMP)`;
  return quoteLiteral(typeof value === "string" ? value : (JSON.stringify(value) ?? String(value)));
}

function informationSchemaDirectory(project: DbtProject, directory?: string): string {
  const configuredDirectory = directory ?? process.env.DBT_ENGINE_INFO_SCHEMA_DIR;
  return path.resolve(project.root, configuredDirectory ?? path.join(project.config.targetPath, "info_schema"), "v1");
}

async function listInformationSchemaArtifacts(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

export async function createCheckInfoSchema(adapter: DbtAdapter, discovered: DiscoveredProject, adapterType?: string): Promise<Map<string, string>> {
  const views = await buildViews(discovered, adapterType);
  const relations = new Map<string, string>();
  for (const [viewName, view] of views) {
    const relation = `__dbt_info_schema_${viewName}`;
    relations.set(viewName, relation);
    const projection = (row?: Row): string =>
      view.columns
        .map((column) => {
          const type = columnType(column);
          return `${literal(row?.[column], type)} AS ${adapter.quote(column)}`;
        })
        .join(", ");
    const query = view.rows.length > 0 ? view.rows.map((row) => `SELECT ${projection(row)}`).join("\nUNION ALL\n") : `SELECT ${projection()} WHERE FALSE`;
    await adapter.execute(`CREATE TEMP TABLE ${adapter.quote(relation)} AS\n${query}`);
  }
  return relations;
}

export async function writeInformationSchemaArtifact(options: {
  project: DbtProject;
  discovered: DiscoveredProject;
  adapterType?: string;
  directory?: string;
  runtime?: RuntimeInfo;
  catalog?: CatalogArtifact;
}): Promise<string> {
  const outputDirectory = informationSchemaDirectory(options.project, options.directory);
  await mkdir(outputDirectory, { recursive: true });
  const existingArtifactNames = new Set(await readdir(outputDirectory));
  for (const entry of await readdir(outputDirectory, { withFileTypes: true })) {
    const projectMetadata = entry.name.startsWith("dbt.") && entry.name.endsWith(".parquet");
    const runtimeMetadata = entry.name.startsWith("dbt_rt.") && entry.name.endsWith(".parquet");
    if (entry.isFile() && (projectMetadata || (runtimeMetadata && !options.runtime))) {
      await rm(path.join(outputDirectory, entry.name), { force: true });
    }
  }

  const gitMetadata = await readProjectGitMetadata(options.project.root);
  const views = new Map(await buildViews(options.discovered, options.adapterType, gitMetadata));
  const baseNodeColumns = views.get("node_columns");
  if (baseNodeColumns) {
    const inferredColumnsByNode = new Map<string, Map<string, string>>();
    for (const node of options.discovered.nodes) {
      if (!node.inferredColumns?.length) continue;
      inferredColumnsByNode.set(node.uniqueId, new Map(node.inferredColumns.map((column) => [column.name, column.dataType])));
    }
    const catalogColumnsByNode = new Map<string, Map<string, Row>>();
    const catalogEntries = [...Object.values(options.catalog?.nodes ?? {}), ...Object.values(options.catalog?.sources ?? {})];
    for (const entry of catalogEntries) {
      const uniqueId = String(entry.unique_id ?? "");
      if (!uniqueId || (options.catalog && catalogEntryHasError(options.catalog, uniqueId))) continue;
      const columns = new Map<string, Row>();
      for (const [columnName, value] of Object.entries(mapping(entry.columns))) {
        const column = mapping(value);
        columns.set(String(column.name ?? columnName), column);
      }
      catalogColumnsByNode.set(uniqueId, columns);
    }
    const mergedRows: Row[] = baseNodeColumns.rows.map((row) => {
      const actual = catalogColumnsByNode.get(String(row.node_unique_id))?.get(String(row.column_name));
      const inferredType = inferredColumnsByNode.get(String(row.node_unique_id))?.get(String(row.column_name)) ?? null;
      const actualType = typeof actual?.type === "string" && actual.type.toUpperCase() !== "UNKNOWN" ? actual.type : null;
      return {
        ...row,
        column_index: actual?.index ?? row.column_index,
        data_type_inferred: inferredType,
        data_type_actual: actualType,
        data_type: actualType ?? inferredType ?? row.data_type_declared ?? null,
        quote: actual?.quote ?? null,
        granularity: actual?.granularity ?? null,
        classifiers: Array.isArray(actual?.classifiers) ? actual.classifiers : [],
        comment: actual?.comment ?? null,
      };
    });
    const seenColumns = new Set(mergedRows.map((row) => `${String(row.node_unique_id)}\u0000${String(row.column_name)}`));
    for (const [uniqueId, columns] of catalogColumnsByNode) {
      for (const [columnName, column] of columns) {
        const rowKey = `${uniqueId}\u0000${columnName}`;
        if (seenColumns.has(rowKey)) continue;
        const actualType = typeof column.type === "string" && column.type.toUpperCase() !== "UNKNOWN" ? column.type : null;
        const inferredType = inferredColumnsByNode.get(uniqueId)?.get(columnName) ?? null;
        mergedRows.push({
          node_unique_id: uniqueId,
          column_name: columnName,
          column_index: column.index ?? mergedRows.filter((row) => row.node_unique_id === uniqueId).length + 1,
          data_type_declared: null,
          data_type_inferred: inferredType,
          data_type_actual: actualType,
          data_type: actualType ?? inferredType,
          description: "",
          quote: null,
          granularity: null,
          tags: [],
          classifiers: [],
          meta: {},
          constraints: [],
          comment: column.comment ?? null,
          ingested_at: new Date().toISOString(),
        });
        seenColumns.add(rowKey);
      }
    }
    for (const [uniqueId, columns] of inferredColumnsByNode) {
      for (const [columnName, inferredType] of columns) {
        const rowKey = `${uniqueId}\u0000${columnName}`;
        if (seenColumns.has(rowKey)) continue;
        mergedRows.push({
          node_unique_id: uniqueId,
          column_name: columnName,
          column_index: mergedRows.filter((row) => row.node_unique_id === uniqueId).length + 1,
          data_type_declared: null,
          data_type_inferred: inferredType,
          data_type_actual: null,
          data_type: inferredType,
          description: "",
          quote: null,
          granularity: null,
          tags: [],
          classifiers: [],
          meta: {},
          constraints: [],
          comment: null,
          ingested_at: new Date().toISOString(),
        });
        seenColumns.add(rowKey);
      }
    }
    views.set("node_columns", {
      columns: [
        "node_unique_id",
        "column_name",
        "column_index",
        "data_type_declared",
        "data_type_inferred",
        "data_type_actual",
        "data_type",
        "description",
        "quote",
        "granularity",
        "tags",
        "classifiers",
        "meta",
        "constraints",
        "comment",
        "ingested_at",
      ],
      rows: mergedRows,
    });
  }
  views.set("column_lineage", {
    columns: ["parent_node_unique_id", "parent_column_name", "child_node_unique_id", "child_column_name", "evolution", "ingested_at"],
    rows: options.discovered.nodes.flatMap((node) =>
      (node.columnLineage ?? []).map((lineage) => ({
        parent_node_unique_id: lineage.parentNodeUniqueId,
        parent_column_name: lineage.parentColumnName,
        child_node_unique_id: lineage.childNodeUniqueId,
        child_column_name: lineage.childColumnName,
        evolution: null,
        ingested_at: new Date().toISOString(),
      })),
    ),
  });
  const namespaces: Array<[string, Map<string, ViewDefinition>]> = [["dbt", views]];
  if (options.runtime) namespaces.push(["dbt_rt", buildRuntimeViews(options.runtime, options.catalog, gitMetadata)]);
  if (options.adapterType === "datafusion") {
    const { writeDataFusionInformationSchema } = await import("../adapter/datafusion/info-schema.js");
    await writeDataFusionInformationSchema(outputDirectory, namespaces, columnType, existingArtifactNames, options.runtime?.invocationId);
    return outputDirectory;
  }
  const instance = await createDuckDbInstance(":memory:");
  let connection: DuckDBConnection | undefined;
  try {
    connection = await instance.connect();
    const writtenRuntimeArtifacts = new Set<string>();
    for (const [namespace, namespaceViews] of namespaces) {
      for (const [viewName, view] of namespaceViews) {
        const projection = (row?: Row): string =>
          view.columns
            .map((column) => {
              const type = view.columnTypes?.[column] ?? columnType(column);
              return `${literal(row?.[column], type)} AS ${quoteIdentifier(column)}`;
            })
            .join(", ");
        let query = view.rows.length > 0 ? view.rows.map((row) => `SELECT ${projection(row)}`).join("\nUNION ALL\n") : `SELECT ${projection()} WHERE FALSE`;
        const artifactName = `${namespace}.${viewName}.parquet`;
        const outputPath = path.join(outputDirectory, artifactName).replaceAll("\\", "/");
        if (
          namespace === "dbt_rt" &&
          ["invocations", "run_results", "freshness", "adapter_queries"].includes(viewName) &&
          existingArtifactNames.has(artifactName)
        ) {
          const priorPath = outputPath;
          query = `SELECT * FROM read_parquet(${quoteLiteral(priorPath)}) WHERE invocation_id IS DISTINCT FROM ${quoteLiteral(options.runtime!.invocationId)}\nUNION ALL BY NAME\n${query}`;
        } else if (namespace === "dbt_rt" && viewName === "run_results_latest" && writtenRuntimeArtifacts.has("dbt_rt.run_results.parquet")) {
          const runResultsPath = path.join(outputDirectory, "dbt_rt.run_results.parquet").replaceAll("\\", "/");
          query = `SELECT * FROM read_parquet(${quoteLiteral(runResultsPath)})\nQUALIFY ROW_NUMBER() OVER (PARTITION BY unique_id ORDER BY created_at DESC NULLS LAST, invocation_id DESC) = 1`;
        }
        const temporaryOutputPath = path.join(outputDirectory, `.dbt-info-schema-${randomUUID()}.parquet`).replaceAll("\\", "/");
        try {
          await connection.run(`COPY (${query}) TO ${quoteLiteral(temporaryOutputPath)} (FORMAT PARQUET)`);
          await rename(temporaryOutputPath, outputPath);
        } finally {
          await rm(temporaryOutputPath, { force: true });
        }
        if (namespace === "dbt_rt") writtenRuntimeArtifacts.add(artifactName);
      }
    }
  } finally {
    connection?.disconnectSync();
    instance.closeSync();
  }
  return outputDirectory;
}

export async function queryInformationSchema(options: {
  project: DbtProject;
  discovered: DiscoveredProject;
  view?: string;
  renderQuery?: (infoSchemaTables: ReadonlyMap<string, string>) => string;
  limit: number;
  adapterType?: string;
  directory?: string;
}): Promise<{ sql: string; columns: string[]; columnTypes: string[]; rows: unknown[][]; rowCount: number }> {
  if (!Number.isSafeInteger(options.limit) || options.limit < 0) {
    throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
  }
  if (options.view === undefined && options.renderQuery === undefined) {
    throw new DbtError("An Information Schema view or query is required", { code: "INFO_SCHEMA_VIEW_NOT_FOUND" });
  }
  let requestedView: string | undefined;
  let requestedNamespace: string | undefined;
  if (options.view !== undefined) {
    const parts = options.view.trim().split(".");
    requestedNamespace = parts.length === 2 ? parts[0]?.toLowerCase() : undefined;
    requestedView = (parts.length === 2 ? parts[1] : parts[0])?.toLowerCase();
    if (parts.length > 2 || !requestedView || (requestedNamespace !== undefined && !["dbt", "dbt_rt"].includes(requestedNamespace))) {
      throw new DbtError(`Information Schema view ${JSON.stringify(options.view)} is not available`, { code: "INFO_SCHEMA_VIEW_NOT_FOUND" });
    }
  }

  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "dbt-information-schema-"));
  let instance: DuckDBInstance | undefined;
  let datafusion: import("datafusion-typescript").SessionContext | undefined;
  let connection: DuckDBConnection | undefined;
  try {
    const sourceDirectory = informationSchemaDirectory(options.project, options.directory);
    const sourceArtifacts = await listInformationSchemaArtifacts(sourceDirectory);
    const savedRuntimeArtifacts = sourceArtifacts.filter((name) => name.startsWith("dbt_rt.") && name.endsWith(".parquet"));
    const outputDirectory = await writeInformationSchemaArtifact({
      project: options.project,
      discovered: options.discovered,
      directory: temporaryDirectory,
      ...(options.adapterType ? { adapterType: options.adapterType } : {}),
      ...(savedRuntimeArtifacts.length === 0
        ? {
            runtime: {
              invocationId: "",
              startedAt: new Date(),
              command: "show",
              args: {},
              results: [],
              includeInvocation: false,
            },
          }
        : {}),
    });
    const artifacts = await readdir(outputDirectory);
    const projectViews = artifacts
      .filter((name) => name.startsWith("dbt.") && name.endsWith(".parquet"))
      .map((name) => `dbt.${name.slice("dbt.".length, -".parquet".length)}`);
    const runtimeViews = (
      savedRuntimeArtifacts.length > 0 ? savedRuntimeArtifacts : artifacts.filter((name) => name.startsWith("dbt_rt.") && name.endsWith(".parquet"))
    ).map((name) => `dbt_rt.${name.slice("dbt_rt.".length, -".parquet".length)}`);
    const available = [...projectViews, ...runtimeViews].sort();
    let qualifiedView: string | undefined;
    if (requestedView !== undefined) {
      const candidates = requestedNamespace ? [`${requestedNamespace}.${requestedView}`] : [`dbt.${requestedView}`, `dbt_rt.${requestedView}`];
      qualifiedView = candidates.find((candidate) => available.includes(candidate));
      if (!qualifiedView) {
        throw new DbtError(`Information Schema view ${JSON.stringify(options.view)} is not available. Available views: ${available.join(", ")}`, {
          code: "INFO_SCHEMA_VIEW_NOT_FOUND",
        });
      }
    }
    if (options.adapterType === "datafusion") {
      const { SessionContext } = await import("datafusion-typescript");
      datafusion = new SessionContext();
    } else {
      instance = await createDuckDbInstance(":memory:");
      connection = await instance.connect();
    }
    let sql: string;
    if (options.renderQuery) {
      const infoSchemaTables = new Map<string, string>();
      for (const qualifiedName of available) {
        const [namespace, name] = qualifiedName.split(".") as [string, string];
        const relation = `__dbt_info_schema_${namespace}_${name}`;
        const artifactDirectory = namespace === "dbt_rt" && savedRuntimeArtifacts.length > 0 ? sourceDirectory : outputDirectory;
        const artifactPath = path.join(artifactDirectory, `${qualifiedName}.parquet`).replaceAll("\\", "/");
        if (datafusion) await datafusion.registerParquet(relation, artifactPath);
        else await connection!.run(`CREATE VIEW ${quoteIdentifier(relation)} AS SELECT * FROM read_parquet(${quoteLiteral(artifactPath)})`);
        infoSchemaTables.set(qualifiedName, relation);
        if (namespace === "dbt" || !infoSchemaTables.has(name)) infoSchemaTables.set(name, relation);
      }
      sql = options.renderQuery(infoSchemaTables).trim();
      if (!sql) throw new DbtError("The inline Information Schema query is empty", { code: "EMPTY_QUERY" });
    } else {
      const [namespace, name] = qualifiedView!.split(".") as [string, string];
      const artifactDirectory = namespace === "dbt_rt" && savedRuntimeArtifacts.length > 0 ? sourceDirectory : outputDirectory;
      const artifactPath = path.join(artifactDirectory, `${namespace}.${name}.parquet`).replaceAll("\\", "/");
      if (datafusion) {
        await datafusion.registerParquet("dbt_view", artifactPath);
        sql = `SELECT * FROM dbt_view LIMIT ${options.limit}`;
      } else sql = `SELECT * FROM read_parquet(${quoteLiteral(artifactPath)}) LIMIT ${options.limit}`;
    }
    if (datafusion) {
      const { queryResult } = await import("../adapter/datafusion/result.js");
      return { sql, ...(await queryResult(await datafusion.sql(sql))) };
    }
    const result = await connection!.runAndReadAll(sql);
    return {
      sql,
      columns: result.columnNames(),
      columnTypes: result.columnTypes().map((type) => type.toString()),
      rows: await result.getRowsJS(),
      rowCount: result.currentRowCount,
    };
  } finally {
    connection?.disconnectSync();
    instance?.closeSync();
    await datafusion?.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
