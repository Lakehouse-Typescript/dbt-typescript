import { dbtConsole } from "../core/logging.js";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { freshnessPeriodSeconds } from "../core/freshness.js";
import { endCliTelemetrySpan, getCliInvocationId, getCliInvocationStartedAt, startCliTelemetrySpan, writeCliError } from "../core/logging.js";
import { parseProject } from "../compiler/compiler.js";
import { TemplateRenderer } from "../compiler/renderer.js";
import { DependencyGraph } from "../graph/dependency-graph.js";
import type { GraphResource } from "../graph/dependency-graph.js";
import { adapterTypeForNode, profileForAdapterType } from "../config/profile.js";
import { dbtMetadataEnvs } from "../config/environment.js";
import { emitDbtWarning } from "../core/warnings.js";
import type {
  DbtAdapter,
  DbtCatalogDefinition,
  DbtNode,
  DbtProfile,
  DbtProject,
  DbtSampleWindow,
  DbtSourceNode,
  DeferredRelation,
  RelationParts,
} from "../core/types.js";
import { DBT_VERSION } from "../core/version.js";
import { projectAdapterQueries, withQueryCommentContext } from "../project/query-comment.js";
import { writeInformationSchemaArtifact } from "../project/info-schema.js";
import type { DiscoveredProject } from "../project/discover.js";
import type { CliArguments } from "./arguments.js";

type StateRenderingOptions = {
  defer?: true;
  favorState?: true;
  failFast?: boolean;
  deferredRelations?: ReadonlyMap<string, DeferredRelation>;
  deferSelectedIds?: ReadonlySet<string>;
  selectedResources?: ReadonlySet<string>;
  threadId?: string;
  storeFailures?: boolean;
  sample?: DbtSampleWindow;
  runtimeFlags?: Readonly<Record<string, unknown>>;
};

interface SourceFreshnessOptions {
  args: CliArguments;
  project: DbtProject;
  profile: DbtProfile;
  adapter: DbtAdapter;
  discovered: DiscoveredProject;
  legacy: boolean;
}

interface PreparedSourceFreshnessOptions extends SourceFreshnessOptions {
  invocationId: string;
  invocationStartedAt: Date;
}

interface SourceFreshnessHookOptions extends StateRenderingOptions {
  project: DbtProject;
  profile: DbtProfile;
  adapter: DbtAdapter;
  discovered: DiscoveredProject;
  variables?: Record<string, unknown>;
  invocationId: string;
  invocationStartedAt: Date;
  fullRefresh?: boolean;
  which: string;
  userSettingsFlags?: Readonly<Record<string, unknown>>;
}

interface SourceFreshnessDependencies {
  runtimeFlagsForCli(args: CliArguments): Readonly<Record<string, unknown>>;
  shouldFailFast(args: CliArguments, project: DbtProject): boolean;
  withProjectRunHooks(options: SourceFreshnessHookOptions, action: () => Promise<number>): Promise<number>;
  stateRenderingOptions(
    args: CliArguments,
    selectedIds?: ReadonlySet<string>,
    selectedResources?: ReadonlySet<string>,
    threadId?: string,
  ): StateRenderingOptions;
  selectedIdsForRendering(args: CliArguments, discovered: DiscoveredProject): ReadonlySet<string>;
  discoveredResourceTypes(discovered: DiscoveredProject): string[];
  resourceTypes(args: CliArguments, availableTypes?: Iterable<string>): string[] | undefined;
  createAdaptersForTypes(
    profile: DbtProfile,
    defaultAdapter: DbtAdapter,
    adapterTypes: Iterable<string>,
    project: DbtProject,
    userSettingsFlags?: Readonly<Record<string, unknown>>,
  ): Promise<Map<string, DbtAdapter>>;
  connectAdapterMap(profile: DbtProfile, adapters: ReadonlyMap<string, DbtAdapter>, catalogs?: readonly DbtCatalogDefinition[]): Promise<() => Promise<void>>;
  shouldGenerateInfoSchema(args: CliArguments): boolean;
  resourceTypeInvocationArgs(args: Pick<CliArguments, "resourceType" | "excludeResourceType">): Record<string, unknown>;
  syncDocumentationIndex(sourceDirectory: string, targetDirectory: string): Promise<void>;
  parsedDate(value: unknown): Date | undefined;
  relationFor(node: Pick<DbtNode, "database" | "schema" | "alias">, profile: DbtProfile): RelationParts;
}

function freshnessTime(value: unknown): { count: number | null; period: string | null } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { count: null, period: null };
  const entry = value as Record<string, unknown>;
  return {
    count: typeof entry.count === "number" && Number.isFinite(entry.count) ? entry.count : null,
    period: typeof entry.period === "string" ? entry.period : null,
  };
}

async function runSourceFreshnessInternal(
  options: PreparedSourceFreshnessOptions,
  phaseSpan: ReturnType<typeof startCliTelemetrySpan>,
  dependencies: SourceFreshnessDependencies,
): Promise<number> {
  const {
    stateRenderingOptions,
    discoveredResourceTypes,
    resourceTypes,
    createAdaptersForTypes,
    connectAdapterMap,
    shouldGenerateInfoSchema,
    resourceTypeInvocationArgs,
    syncDocumentationIndex,
    parsedDate,
    relationFor,
  } = dependencies;
  const { args, project, profile, adapter, discovered, legacy } = options;
  const { invocationId, invocationStartedAt } = options;
  const projectFlags =
    typeof project.config.raw.flags === "object" && project.config.raw.flags !== null && !Array.isArray(project.config.raw.flags)
      ? (project.config.raw.flags as Record<string, unknown>)
      : {};
  const graph = new DependencyGraph<GraphResource>([
    ...discovered.nodes,
    ...discovered.sources,
    ...discovered.exposures,
    ...discovered.semanticModels,
    ...discovered.metrics,
    ...discovered.savedQueries,
  ]);
  const availableTypes = discoveredResourceTypes(discovered);
  const selectedIds = graph.select(
    args.select ?? "",
    args.exclude,
    legacy ? resourceTypes({ ...args, resourceType: "source" }, availableTypes) : resourceTypes(args, availableTypes),
    args.stateSelectors,
    args.namedSelectors,
  );
  type FreshnessResource = {
    node: DbtNode | DbtSourceNode;
    uniqueId: string;
    resourceType: "source" | "model";
    label: string;
    freshness: Record<string, unknown>;
    materialized?: string;
    loadedAtField?: string;
    loadedAtQuery?: string;
  };
  const selectedResources: FreshnessResource[] = graph.topologicalSort(selectedIds).flatMap((node): FreshnessResource[] => {
    if (node.resourceType === "source") {
      const source = node as DbtSourceNode;
      if (
        source.freshness === undefined ||
        source.freshness === null ||
        (source.freshness.warn_after === undefined && source.freshness.error_after === undefined)
      )
        return [];
      const loadedAtField = source.loadedAtField?.trim();
      const loadedAtQuery = source.loadedAtQuery?.trim();
      return [
        {
          node: source,
          uniqueId: source.uniqueId,
          resourceType: "source" as const,
          label: `${source.sourceName}.${source.name}`,
          freshness: source.freshness,
          ...(loadedAtField ? { loadedAtField } : {}),
          ...(loadedAtQuery ? { loadedAtQuery } : {}),
        },
      ];
    }
    if (node.resourceType !== "model") return [];
    const model = node as DbtNode;
    const freshness = model.config.freshness;
    if (
      typeof freshness !== "object" ||
      freshness === null ||
      Array.isArray(freshness) ||
      ((freshness as Record<string, unknown>).warn_after === undefined && (freshness as Record<string, unknown>).error_after === undefined)
    )
      return [];
    const loadedAtField = typeof model.config.loaded_at_field === "string" ? model.config.loaded_at_field.trim() : "";
    const loadedAtQuery = typeof model.config.loaded_at_query === "string" ? model.config.loaded_at_query.trim() : "";
    return [
      {
        node: model,
        uniqueId: model.uniqueId,
        resourceType: "model" as const,
        label: `${model.packageName}.${model.name}`,
        freshness: freshness as Record<string, unknown>,
        materialized: typeof model.config.materialized === "string" ? model.config.materialized : "view",
        ...(loadedAtField ? { loadedAtField } : {}),
        ...(loadedAtQuery ? { loadedAtQuery } : {}),
      },
    ];
  });
  const adapterTypes = new Set(selectedResources.map((resource) => adapterTypeForNode(resource.node, profile)));
  const adapters = await createAdaptersForTypes(profile, adapter, adapterTypes, project, args.userSettingsFlags);
  const started = new Date();
  const freshnessRows: Array<Record<string, unknown>> = [];
  const freshnessErrors = new Map<string, string>();
  const sourceRows: Array<Record<string, unknown>> = [];
  let failed = false;
  const freshnessRenderers = new Map<string, TemplateRenderer>();
  const renderFreshnessSql = (node: DbtNode | DbtSourceNode, source: string): string => {
    const adapterType = adapterTypeForNode(node, profile);
    let freshnessRenderer = freshnessRenderers.get(adapterType);
    if (!freshnessRenderer) {
      const resourceProfile = adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
      const resourceAdapter = adapters.get(adapterType);
      freshnessRenderer = new TemplateRenderer({
        discovered,
        profile: resourceProfile,
        ...(resourceAdapter ? { adapter: resourceAdapter } : {}),
        adapters,
        ...stateRenderingOptions(args, selectedIds, selectedIds, "Thread-1"),
        ...(args.vars ? { variables: args.vars } : {}),
        invocationId,
        invocationStartedAt,
        execute: false,
        which: "freshness",
      });
      freshnessRenderers.set(adapterType, freshnessRenderer);
    }
    const renderNode =
      "rawCode" in node
        ? { ...node, dependsOn: [...node.dependsOn], refs: [...node.refs], sources: [...node.sources] }
        : {
            ...node,
            rawCode: "",
            refs: [],
            sources: [],
            checksum: { name: "sha256" as const, checksum: "" },
            language: "sql" as const,
          };
    return freshnessRenderer
      .render(renderNode as DbtNode, source)
      .sql.trim()
      .replace(/;+\s*$/, "");
  };

  const closeAdapters = await connectAdapterMap(profile, adapters, discovered.catalogs);
  try {
    for (const resource of selectedResources) {
      const queryStarted = new Date();
      const threshold = resource.freshness;
      const warnAfter = threshold.warn_after;
      const errorAfter = threshold.error_after;
      const filter = typeof threshold.filter === "string" ? threshold.filter : undefined;
      const criteria = {
        warn_after: freshnessTime(warnAfter),
        error_after: freshnessTime(errorAfter),
        ...(filter === undefined ? {} : { filter }),
        ...(resource.loadedAtField ? { loaded_at_field: resource.loadedAtField } : {}),
        ...(resource.loadedAtQuery ? { loaded_at_query: resource.loadedAtQuery } : {}),
      };
      const sourceCriteria = {
        warn_after: freshnessTime(warnAfter),
        error_after: freshnessTime(errorAfter),
        ...(filter === undefined ? {} : { filter }),
      };
      let row: Record<string, unknown> | undefined;
      let errorMessage: string | undefined;
      try {
        if (warnAfter !== undefined && freshnessPeriodSeconds(warnAfter) === undefined) {
          throw new DbtError(`Freshness warn_after for ${resource.label} requires a positive integer count and period minute, hour, or day`, {
            code: "INVALID_FRESHNESS_CONFIG",
            filePath: resource.node.originalFilePath,
          });
        }
        if (errorAfter !== undefined && freshnessPeriodSeconds(errorAfter) === undefined) {
          throw new DbtError(`Freshness error_after for ${resource.label} requires a positive integer count and period minute, hour, or day`, {
            code: "INVALID_FRESHNESS_CONFIG",
            filePath: resource.node.originalFilePath,
          });
        }
        const resourceAdapterType = adapterTypeForNode(resource.node, profile);
        const resourceProfile = resourceAdapterType === profile.adapterType ? profile : profileForAdapterType(profile, resourceAdapterType);
        const resourceAdapter = adapters.get(resourceAdapterType);
        if (!resourceAdapter)
          throw new DbtError(`The ${JSON.stringify(resourceAdapterType)} adapter is not connected for ${resource.uniqueId}`, { code: "ADAPTER_NOT_FOUND" });
        const relation = relationFor(resource.node, resourceProfile);
        let loadedAt: Date | undefined;
        let rowsRead = 1;
        if (resource.loadedAtQuery) {
          const query = renderFreshnessSql(resource.node, resource.loadedAtQuery);
          const result = await withQueryCommentContext(resourceAdapter, resource.node, "Thread-1", () => resourceAdapter.execute(query, { fetch: true }));
          loadedAt = parsedDate(result.rows[0]?.[0]);
          rowsRead = result.rowCount;
        } else if (resource.loadedAtField) {
          const query = `SELECT MAX(${renderFreshnessSql(resource.node, resource.loadedAtField)}) AS max_loaded_at FROM ${resourceAdapter.renderRelation(relation)}${filter ? ` WHERE ${renderFreshnessSql(resource.node, filter)}` : ""}`;
          const result = await withQueryCommentContext(resourceAdapter, resource.node, "Thread-1", () => resourceAdapter.execute(query, { fetch: true }));
          loadedAt = parsedDate(result.rows[0]?.[0]);
          rowsRead = result.rowCount;
        } else {
          if (
            resource.node.resourceType === "source" &&
            resourceAdapterType === "bigquery" &&
            projectFlags.bigquery_reject_wildcard_metadata_source_freshness === true &&
            resource.node.identifier.includes("*")
          ) {
            throw new DbtError(`BigQuery metadata freshness for wildcard source ${resource.label} requires loaded_at_field or loaded_at_query`, {
              code: "WILDCARD_METADATA_SOURCE_FRESHNESS",
              filePath: resource.node.originalFilePath,
            });
          }
          const materializationRequiresField =
            resource.resourceType === "model" &&
            (resource.materialized === "view" || resource.materialized === "external" || resource.materialized === "ephemeral");
          if (materializationRequiresField || !resourceAdapter.getRelationLastModifiedAt) {
            throw new DbtError(`Freshness resource ${resource.label} requires loaded_at_field or loaded_at_query because adapter metadata is unavailable`, {
              code: "FRESHNESS_FIELD_REQUIRED",
              filePath: resource.node.originalFilePath,
            });
          }
          loadedAt = parsedDate(
            (await withQueryCommentContext(resourceAdapter, resource.node, "Thread-1", () => resourceAdapter.getRelationLastModifiedAt!(relation))) ??
              undefined,
          );
          if (!loadedAt) {
            throw new DbtError(
              `Freshness resource ${resource.label} has no supported adapter last-modified metadata; configure loaded_at_field or loaded_at_query`,
              { code: "FRESHNESS_METADATA_UNAVAILABLE", filePath: resource.node.originalFilePath },
            );
          }
        }
        if (!loadedAt)
          throw new DbtError(`Freshness resource ${resource.label} returned no loaded timestamp`, {
            code: "FRESHNESS_TIMESTAMP_MISSING",
            filePath: resource.node.originalFilePath,
          });
        const snapshottedAt = new Date();
        const age = Math.max(0, (snapshottedAt.getTime() - loadedAt.getTime()) / 1000);
        const errorLimit = freshnessPeriodSeconds(errorAfter);
        const warnLimit = freshnessPeriodSeconds(warnAfter);
        const status = errorLimit !== undefined && age > errorLimit ? "error" : warnLimit !== undefined && age > warnLimit ? "warn" : "pass";
        if (status === "error") failed = true;
        const readableAge =
          age < 60
            ? `${Math.round(age)}s`
            : age < 3600
              ? `${Math.round(age / 60)}m`
              : age < 86400
                ? `${Math.round(age / 3600)}h`
                : `${Math.round(age / 86400)}d`;
        if (status === "warn") {
          const message = `${resource.resourceType} ${resource.label} (last loaded ${readableAge} ago)`;
          emitDbtWarning("LogFreshnessResult", message, `WARN ${message}`);
        }
        row = {
          unique_id: resource.uniqueId,
          max_loaded_at: loadedAt.toISOString(),
          snapshotted_at: snapshottedAt.toISOString(),
          max_loaded_at_time_ago_in_s: age,
          status,
          criteria: sourceCriteria,
          adapter_response: { rows: String(rowsRead) },
          timing: [{ name: "execute", started_at: queryStarted.toISOString(), completed_at: snapshottedAt.toISOString() }],
          thread_id: "Thread-1",
          execution_time: Math.max(0, (snapshottedAt.getTime() - queryStarted.getTime()) / 1000),
        };
        if (status !== "warn") dbtConsole.log(`${status.toUpperCase()} ${resource.resourceType} ${resource.label} (last loaded ${readableAge} ago)`);
      } catch (error) {
        failed = true;
        errorMessage = error instanceof Error ? error.message : String(error);
        freshnessErrors.set(resource.uniqueId, errorMessage);
        if (resource.resourceType === "source") sourceRows.push({ unique_id: resource.uniqueId, error: errorMessage, status: "runtime error" });
        const snapshottedAt = new Date();
        row = {
          unique_id: resource.uniqueId,
          max_loaded_at: "",
          snapshotted_at: snapshottedAt.toISOString(),
          max_loaded_at_time_ago_in_s: 0,
          status: "Error",
          criteria,
          adapter_response: {},
          timing: [{ name: "execute", started_at: queryStarted.toISOString(), completed_at: snapshottedAt.toISOString() }],
          thread_id: "Thread-1",
          execution_time: Math.max(0, (snapshottedAt.getTime() - queryStarted.getTime()) / 1000),
        };
        writeCliError(`ERROR ${resource.resourceType} ${resource.label}: ${errorMessage}`);
      }
      if (row) {
        const status = row.status === "pass" ? "Pass" : row.status === "warn" ? "Warn" : "Error";
        freshnessRows.push({ ...row, status, resource_type: resource.resourceType, criteria });
        const nodeOutcome = status === "Error" ? "error" : "success";
        const nodeSpan = startCliTelemetrySpan(
          resource.uniqueId,
          {
            phase: "run",
            unique_id: resource.uniqueId,
            node_outcome: nodeOutcome,
            resource_type: resource.resourceType,
            source_freshness_status: status,
          },
          {
            eventType: "v1.public.events.fusion.node.NodeEvaluated",
            ...(phaseSpan ? { parentSpanId: phaseSpan.spanId } : {}),
            startTime: queryStarted,
          },
        );
        endCliTelemetrySpan(nodeSpan, {
          endTime: String(row.snapshotted_at),
          attributes: { execution_time: row.execution_time },
          outcome: nodeOutcome,
        });
      }
      if (resource.resourceType === "source" && !errorMessage && row) sourceRows.push({ ...row, status: row.status, criteria: sourceCriteria });
    }
  } finally {
    await closeAdapters();
  }

  const generatedAt = new Date().toISOString();
  const targetDirectory = path.resolve(project.root, project.config.targetPath);
  await mkdir(targetDirectory, { recursive: true });
  if (sourceRows.length > 0) {
    await writeFile(
      path.join(targetDirectory, "sources.json"),
      `${JSON.stringify(
        {
          metadata: {
            dbt_schema_version: "https://schemas.getdbt.com/dbt/sources/v3.json",
            dbt_version: DBT_VERSION,
            generated_at: generatedAt,
            invocation_id: invocationId,
            invocation_started_at: invocationStartedAt.toISOString(),
            env: dbtMetadataEnvs(),
          },
          results: sourceRows,
          elapsed_time: Math.max(0, (Date.now() - started.getTime()) / 1000),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }
  if (!legacy) {
    await writeFile(
      path.join(targetDirectory, "freshness.json"),
      `${JSON.stringify(
        {
          metadata: {
            dbt_schema_version: "https://schemas.getdbt.com/dbt/freshness/v0.json",
            dbt_version: DBT_VERSION,
            generated_at: generatedAt,
            invocation_id: invocationId,
            invocation_started_at: invocationStartedAt.toISOString(),
            env: dbtMetadataEnvs(),
          },
          results: freshnessRows,
          elapsed_time: Math.max(0, (Date.now() - started.getTime()) / 1000),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }
  if (shouldGenerateInfoSchema(args)) {
    const freshnessCommand = legacy ? "source freshness" : "freshness";
    const outputDirectory = await writeInformationSchemaArtifact({
      project,
      discovered,
      adapterType: profile.adapterType,
      ...(args.infoSchemaDirectory ? { directory: args.infoSchemaDirectory } : {}),
      runtime: {
        invocationId,
        startedAt: invocationStartedAt,
        command: freshnessCommand,
        ...(args.select ? { selector: args.select } : {}),
        args: {
          which: freshnessCommand,
          ...(args.select ? { select: args.select } : {}),
          ...(args.exclude ? { exclude: args.exclude } : {}),
          ...resourceTypeInvocationArgs(args),
          ...(args.vars ? { vars: args.vars } : {}),
        },
        profile,
        ...(args.vars ? { variables: args.vars } : {}),
        results: [],
        freshnessResults: freshnessRows.map((row) => ({
          ...row,
          error: freshnessErrors.get(String(row.unique_id)) ?? null,
        })),
        adapterQueries: projectAdapterQueries(project.root),
      },
    });
    await syncDocumentationIndex(outputDirectory, targetDirectory);
    dbtConsole.log(`Wrote Information Schema to ${path.relative(project.root, outputDirectory) || "."}`);
  }
  return failed ? 1 : 0;
}

export async function runSourceFreshness(options: SourceFreshnessOptions, dependencies: SourceFreshnessDependencies): Promise<number> {
  const { runtimeFlagsForCli, shouldFailFast, withProjectRunHooks, stateRenderingOptions, selectedIdsForRendering } = dependencies;
  const startedAt = new Date();
  const invocationId = getCliInvocationId() ?? process.env.DBT_INVOCATION_ID ?? randomUUID();
  const invocationStartedAt = getCliInvocationStartedAt() ?? startedAt;
  const prepared: PreparedSourceFreshnessOptions = { ...options, invocationId, invocationStartedAt };
  const command = options.legacy ? "source freshness" : "freshness";
  const phaseSpan = startCliTelemetrySpan("run", { phase: "run", command }, { startTime: startedAt });
  let failed = true;
  try {
    const failFast = shouldFailFast(options.args, options.project);
    await parseProject({
      discovered: options.discovered,
      project: options.project,
      profile: options.profile,
      adapter: options.adapter,
      ...(options.args.vars ? { variables: options.args.vars } : {}),
      failFast,
      runtimeFlags: runtimeFlagsForCli(options.args),
      which: "freshness",
      invocationId,
      invocationStartedAt,
    });
    const runFreshness = () => runSourceFreshnessInternal(prepared, phaseSpan, dependencies);
    const exitCode = await withProjectRunHooks(
      {
        project: options.project,
        profile: options.profile,
        adapter: options.adapter,
        discovered: options.discovered,
        ...stateRenderingOptions(options.args, selectedIdsForRendering(options.args, options.discovered)),
        which: "freshness",
        fullRefresh: options.args.fullRefresh,
        invocationId,
        invocationStartedAt,
        ...(options.args.userSettingsFlags ? { userSettingsFlags: options.args.userSettingsFlags } : {}),
        ...(options.args.vars ? { variables: options.args.vars } : {}),
      },
      runFreshness,
    );
    failed = exitCode !== 0;
    return exitCode;
  } finally {
    endCliTelemetrySpan(phaseSpan, {
      endTime: new Date(),
      attributes: { phase_outcome: failed ? "error" : "success" },
      outcome: failed ? "error" : "success",
    });
  }
}
