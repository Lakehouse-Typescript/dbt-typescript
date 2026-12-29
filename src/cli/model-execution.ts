import { dbtConsole } from "../core/logging.js";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { writeCliError } from "../core/logging.js";
import { enforcedModelContract, hasEnforcedModelContract, prepareModelSqlForContract, validateModelContractConfiguration } from "../core/model-contract.js";
import type {
  DbtAdapter,
  DbtCatalogDefinition,
  DbtIncrementalStrategyContext,
  DbtMicrobatchExecution,
  DbtNode,
  DbtProfile,
  DbtProject,
  DbtSampleWindow,
  DbtSourceNode,
  RelationParts,
  SavedQueryDefinition,
  StaticAnalysisMode,
  UnitTestDefinition,
} from "../core/types.js";
import { configureAdapterProjectFlags, createAdapterForProfile } from "../adapter/registry.js";
import { adapterTypeForNode, profileForAdapterType } from "../config/profile.js";
import { projectQuotingPolicyForAdapter } from "../config/project.js";
import { resolveWriteJsonFlag } from "../config/flags.js";
import { DEFAULT_SQL_PARSE_SETTINGS } from "../config/sql-parse.js";
import type { SqlParseSettings } from "../config/sql-parse.js";
import { compileProject, injectEphemeralCtes, parseProject, runArtifactPath } from "../compiler/compiler.js";
import { TemplateRenderer } from "../compiler/renderer.js";
import { DependencyGraph } from "../graph/dependency-graph.js";
import type { DetailedSelection, GraphResource } from "../graph/dependency-graph.js";
import { type discoverProject, macroSignaturesInSource } from "../project/discover.js";
import { buildMicrobatchWindows } from "../project/microbatch.js";
import { withQueryCommentContext } from "../project/query-comment.js";
import type { resolveStateServiceConfig } from "../project/state-service-config.js";
import type { StateServiceClient, SubmitSQLResponse } from "../project/state-service-client.js";
import { buildStateSelectorNodeData } from "../project/state-hash.js";
import type { StateSelectorNodeData } from "../project/state-hash.js";
import {
  buildStateSqlRequest,
  buildStateValuesRequest,
  stateSqlExecutionRecord,
  stateSqlTableReferences,
  stateValuesExecutionRecord,
} from "../project/state-run-cache.js";
import { buildManifest } from "../project/manifest.js";
import { persistResourceDocs } from "../project/persist-docs.js";
import { applyResourceGrants } from "../project/grants.js";
import { applyResourceLakeFormationTags } from "../project/lakeformation.js";
import { executeUnitTest } from "../testing/unit-tests.js";
import type { CliArguments } from "./arguments.js";
import { DbtColumn, DbtRelation } from "../core/relation.js";
import { makeRunResultEntry, makeRunResultTiming, RunResultsCollector } from "../project/run-results.js";
import { emitDbtWarning, emitDbtWarningOnce } from "../core/warnings.js";
import { planMetricFlowQuery, savedQueryRequest } from "../metricflow/planner.js";

export type AdapterRoutedResource = DbtNode | UnitTestDefinition;

export function adapterTypeForResource(resource: AdapterRoutedResource, profile: DbtProfile, discovered: Awaited<ReturnType<typeof discoverProject>>): string {
  if (resource.config.adapter === undefined && resource.resourceType === "unit_test") {
    const model = discovered.nodes.find((candidate) => candidate.uniqueId === resource.modelUniqueId);
    if (model) return adapterTypeForNode(model, profile);
  }
  if (resource.config.adapter === undefined && resource.resourceType === "test" && resource.testMetadata?.attachedNode) {
    const attachedNodeId = resource.testMetadata.attachedNode;
    const model = discovered.nodes.find((candidate) => candidate.uniqueId === attachedNodeId);
    if (model) return adapterTypeForNode(model, profile);
    const source = discovered.sources.find((candidate) => candidate.uniqueId === attachedNodeId);
    if (source) return adapterTypeForNode(source, profile);
  }
  return adapterTypeForNode(resource, profile);
}

export function adapterContextForResource(
  resource: AdapterRoutedResource,
  profile: DbtProfile,
  adapters: ReadonlyMap<string, DbtAdapter>,
  discovered: Awaited<ReturnType<typeof discoverProject>>,
): { adapterType: string; profile: DbtProfile; adapter: DbtAdapter } {
  const adapterType = adapterTypeForResource(resource, profile, discovered);
  const nodeProfile = adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
  const nodeAdapter = adapters.get(adapterType);
  if (!nodeAdapter) throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not available for ${resource.uniqueId}`, { code: "ADAPTER_NOT_FOUND" });
  return { adapterType, profile: nodeProfile, adapter: nodeAdapter };
}

export async function createAdaptersForTypes(
  profile: DbtProfile,
  defaultAdapter: DbtAdapter,
  adapterTypes: Iterable<string>,
  project: DbtProject,
  userSettingsFlags?: Readonly<Record<string, unknown>>,
): Promise<Map<string, DbtAdapter>> {
  const adapters = new Map<string, DbtAdapter>([[profile.adapterType, defaultAdapter]]);
  try {
    for (const adapterType of adapterTypes) {
      if (adapterType === profile.adapterType || adapters.has(adapterType)) continue;
      const nodeProfile = profileForAdapterType(profile, adapterType);
      const nodeAdapter = await createAdapterForProfile(nodeProfile, {
        baseDirectory: project.root,
        project,
        ...(userSettingsFlags ? { userSettingsFlags } : {}),
      });
      if (!nodeAdapter) throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not installed`, { code: "ADAPTER_NOT_FOUND" });
      adapters.set(adapterType, nodeAdapter);
    }
    const defaultAdapterType = profile.defaultAdapterType ?? profile.adapterType;
    for (const [adapterType, adapter] of adapters) {
      adapter.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(project.config, adapterType, defaultAdapterType));
      configureAdapterProjectFlags(adapter, project, userSettingsFlags);
    }
  } catch (error) {
    await Promise.allSettled([...adapters.entries()].filter(([type]) => type !== profile.adapterType).map(([, adapter]) => adapter.close()));
    throw error;
  }
  return adapters;
}

export async function connectAdapterMap(
  profile: DbtProfile,
  adapters: ReadonlyMap<string, DbtAdapter>,
  catalogs: readonly DbtCatalogDefinition[] = [],
): Promise<() => Promise<void>> {
  const connected: DbtAdapter[] = [];
  try {
    for (const [adapterType, adapter] of adapters) {
      const adapterProfile = adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
      connected.push(adapter);
      await adapter.connect(adapterProfile, catalogs);
    }
  } catch (error) {
    await Promise.allSettled([...connected].reverse().map((adapter) => adapter.close()));
    throw error;
  }
  return async () => {
    const results = await Promise.allSettled([...connected].reverse().map((adapter) => adapter.close()));
    const failedClose = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failedClose) throw failedClose.reason;
  };
}

export type ActiveStateService = {
  client: StateServiceClient;
  config: NonNullable<ReturnType<typeof resolveStateServiceConfig>>;
};

export function hasConfiguredResourceHooks(node: DbtNode): boolean {
  const hasHooks = (value: unknown): boolean =>
    Array.isArray(value) ? value.length > 0 : typeof value === "string" ? value.trim().length > 0 : value !== undefined && value !== null;
  return [node.config.preHook, node.config.pre_hook, node.config["pre-hook"], node.config.postHook, node.config.post_hook, node.config["post-hook"]].some(
    hasHooks,
  );
}

export async function createSeedWithStateCache(options: {
  args: CliArguments;
  stateService?: ActiveStateService;
  node: DbtNode;
  nodeHash?: StateSelectorNodeData;
  profile: DbtProfile;
  project: DbtProject;
  adapter: DbtAdapter;
  relation: RelationParts;
  fullRefresh: boolean;
  retrying: boolean;
  empty: boolean;
  hasResourceHooks: boolean;
  create: () => Promise<void>;
}): Promise<{ result: "loaded" | "reused" | "cloned" }> {
  const stateService = options.stateService;
  if (!stateService || !options.nodeHash || options.args.stateMode === "noop") {
    await options.create();
    return { result: "loaded" };
  }

  let readCache =
    (options.args.stateMode === undefined || options.args.stateMode === "read-write") &&
    !options.fullRefresh &&
    !options.empty &&
    !options.retrying &&
    !options.hasResourceHooks;
  let lastModifiedEpoch: string | undefined;
  if (readCache && options.adapter.getRelationLastModifiedAt) {
    try {
      const lastModified = parsedDate(await options.adapter.getRelationLastModifiedAt(options.relation));
      if (lastModified) lastModifiedEpoch = String(Math.floor(lastModified.getTime() / 1000));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const message = `dbt State seed freshness lookup failed: ${detail}; continuing without dbt State`;
      emitDbtWarningOnce("StateServiceWarn", message, `[WARNING][StateServiceWarn]: ${message}`);
      readCache = false;
    }
  }

  const request = buildStateValuesRequest({
    node: options.node,
    profile: options.profile,
    project: options.project,
    targetTable: options.adapter.renderRelation(options.relation),
    nodeHash: options.nodeHash,
    ...(stateService.config.platformProjectId ? { projectId: stateService.config.platformProjectId } : {}),
    deferTo: stateService.config.deferTo,
    deferEnabled: options.args.defer === true,
    ...(stateService.config.cloneTimeTravelLimitSeconds === undefined ? {} : { cloneTimeTravelLimitSeconds: stateService.config.cloneTimeTravelLimitSeconds }),
    ...(lastModifiedEpoch ? { lastModifiedEpoch } : {}),
  });
  const stateWarning = (operation: string, error: unknown): void => {
    const detail = error instanceof Error ? error.message : String(error);
    const message = `dbt State seed ${operation} failed: ${detail}; continuing without dbt State`;
    emitDbtWarningOnce("StateServiceWarn", message, `[WARNING][StateServiceWarn]: ${message}`);
  };
  const executionOutcome = async (startedAt: number): Promise<{ lastModifiedEpoch?: string; tableType?: string; executionRuntimeMs: string }> => {
    let outcomeLastModifiedEpoch: string | undefined;
    let tableType: string | undefined;
    try {
      const metadata = await options.adapter.getRelationMetadata(options.relation);
      if (metadata?.type) tableType = metadata.type;
      const modifiedValue = await options.adapter.getRelationLastModifiedAt?.(options.relation);
      const modifiedAt = parsedDate(modifiedValue);
      if (modifiedAt) outcomeLastModifiedEpoch = String(Math.floor(modifiedAt.getTime() / 1000));
    } catch {
      // The seed is already loaded; State can record the execution without optional metadata.
    }
    return {
      ...(outcomeLastModifiedEpoch ? { lastModifiedEpoch: outcomeLastModifiedEpoch } : {}),
      ...(tableType ? { tableType } : {}),
      executionRuntimeMs: String(Math.max(0, Date.now() - startedAt)),
    };
  };
  const recordSuccessfulSeed = async (startedAt: number): Promise<void> => {
    try {
      await stateService.client.recordExecutions({
        records: [stateValuesExecutionRecord(request, await executionOutcome(startedAt))],
      });
    } catch (error) {
      stateWarning("execution recording", error);
    }
  };
  const confirmSuccessfulSeed = async (requestId: string, startedAt: number): Promise<void> => {
    try {
      const outcome = await executionOutcome(startedAt);
      await stateService.client.confirmExecution({
        request_id: requestId,
        failed_to_clone: false,
        ...(outcome.lastModifiedEpoch ? { last_modified_epoch: outcome.lastModifiedEpoch } : {}),
        ...(outcome.tableType ? { table_type: outcome.tableType } : {}),
        execution_runtime_ms: outcome.executionRuntimeMs,
        ...(request.labels ? { labels: request.labels } : {}),
      });
    } catch (error) {
      stateWarning("execution confirmation", error);
    }
  };
  const executeAndRecord = async (): Promise<{ result: "loaded" }> => {
    const startedAt = Date.now();
    await options.create();
    if (!options.empty) await recordSuccessfulSeed(startedAt);
    return { result: "loaded" };
  };

  if (!readCache) return executeAndRecord();

  let response: SubmitSQLResponse;
  try {
    response = await stateService.client.submitValues(request);
  } catch (error) {
    stateWarning("values submission", error);
    return executeAndRecord();
  }
  if (response.response === "skip_execution" && response.skip_execution) return { result: "reused" };

  const readyToClone = response.response === "ready_to_clone" ? response.ready_to_clone : undefined;
  if (readyToClone) {
    const startedAt = Date.now();
    try {
      if (readyToClone.clone_sqls.length === 0) throw new DbtError("dbt State returned no seed clone statements", { code: "STATE_CLONE_EMPTY" });
      for (const cloneSql of readyToClone.clone_sqls) await options.adapter.execute(cloneSql, { fetch: false });
      await confirmSuccessfulSeed(readyToClone.request_id, startedAt);
      return { result: "cloned" };
    } catch (error) {
      try {
        await stateService.client.confirmExecution({
          request_id: readyToClone.request_id,
          failed_to_clone: true,
          ...(request.labels ? { labels: request.labels } : {}),
        });
      } catch (confirmError) {
        stateWarning("clone failure confirmation", confirmError);
      }
      stateWarning("clone application", error);
      return executeAndRecord();
    }
  }

  const readyToExecute = response.response === "ready_to_execute" ? response.ready_to_execute : undefined;
  if (readyToExecute?.request_id) {
    const startedAt = Date.now();
    await options.create();
    if (!options.empty) await confirmSuccessfulSeed(readyToExecute.request_id, startedAt);
    return { result: "loaded" };
  }
  return executeAndRecord();
}

export function executionThreadLimit(profile: DbtProfile, adapter?: DbtAdapter): number {
  if (profile.threads > 0) return profile.threads;
  const adapterLimit = adapter?.maxConcurrentNodeLimit;
  return Number.isSafeInteger(adapterLimit) && adapterLimit !== undefined && adapterLimit > 0 ? adapterLimit : Math.max(1, os.availableParallelism());
}

export function executionConcurrencyCeiling(profile: DbtProfile, adapter: DbtAdapter): number {
  const threadLimit = executionThreadLimit(profile, adapter);
  const adapterLimit = adapter.maxConcurrentNodeLimit ?? adapter.maxConcurrentNodes;
  return Number.isSafeInteger(adapterLimit) && adapterLimit !== undefined && adapterLimit > 0 ? Math.max(1, Math.min(threadLimit, adapterLimit)) : threadLimit;
}

export function executionConcurrency(profile: DbtProfile, adapter: DbtAdapter): number {
  const threadLimit = executionThreadLimit(profile, adapter);
  const adapterLimit = adapter.maxConcurrentNodes;
  return Number.isSafeInteger(adapterLimit) && adapterLimit !== undefined && adapterLimit > 0 ? Math.max(1, Math.min(threadLimit, adapterLimit)) : threadLimit;
}

export function withAdapterExecutionContext<T>(adapter: DbtAdapter, action: () => Promise<T>): Promise<T> {
  return adapter.withExecutionContext ? adapter.withExecutionContext(action) : action();
}

export function microbatchConcurrency(profile: DbtProfile, adapter: DbtAdapter): number {
  if (adapter.supportsMicrobatchConcurrency !== true || !adapter.withMicrobatchExecutionContext) return 1;
  const adapterLimit = adapter.maxConcurrentMicrobatches;
  const threadLimit = executionThreadLimit(profile, adapter);
  return Number.isSafeInteger(adapterLimit) && adapterLimit !== undefined && adapterLimit > 0 ? Math.max(1, Math.min(threadLimit, adapterLimit)) : threadLimit;
}

export function jinjaBlocks(source: string): string[] {
  return [...source.matchAll(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g)].map((match) => match[0] ?? "");
}

export function jinjaUsesThis(source: string): boolean {
  return jinjaBlocks(source).some((block) => /\bthis\b/.test(block));
}

export function jinjaMacroCalls(source: string): Set<string> {
  const names = new Set<string>();
  for (const block of jinjaBlocks(source)) {
    for (const match of block.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const name = match[1];
      if (name) names.add(name);
    }
  }
  return names;
}

export function microbatchModelUsesThis(node: DbtNode, discovered: Awaited<ReturnType<typeof discoverProject>>): boolean {
  const macrosByName = new Map<string, string[]>();
  for (const file of discovered.macroFiles) {
    for (const macro of macroSignaturesInSource(file.source)) {
      const definitions = macrosByName.get(macro.name) ?? [];
      definitions.push(macro.source);
      macrosByName.set(macro.name, definitions);
    }
  }

  const pendingNodes = [node];
  const visitedNodes = new Set<string>();
  const pendingMacros = new Set<string>();
  while (pendingNodes.length > 0) {
    const current = pendingNodes.pop();
    if (!current || visitedNodes.has(current.uniqueId)) continue;
    visitedNodes.add(current.uniqueId);
    if (jinjaUsesThis(current.rawCode)) return true;
    for (const macroName of jinjaMacroCalls(current.rawCode)) pendingMacros.add(macroName);
    for (const dependencyId of current.dependsOn) {
      const dependency = discovered.nodes.find((candidate) => candidate.uniqueId === dependencyId);
      if (dependency?.resourceType === "model" && dependency.config.materialized === "ephemeral") pendingNodes.push(dependency);
    }
  }

  const visitedMacros = new Set<string>();
  let dynamicDispatch = false;
  while (pendingMacros.size > 0) {
    const macroName = pendingMacros.values().next().value as string | undefined;
    if (!macroName) break;
    pendingMacros.delete(macroName);
    if (visitedMacros.has(macroName)) continue;
    visitedMacros.add(macroName);
    for (const source of macrosByName.get(macroName) ?? []) {
      if (jinjaUsesThis(source)) return true;
      if (/\badapter\s*\.\s*dispatch\s*\(/.test(source)) dynamicDispatch = true;
      for (const nestedMacro of jinjaMacroCalls(source)) pendingMacros.add(nestedMacro);
    }
  }
  return dynamicDispatch && [...macrosByName.values()].some((definitions) => definitions.some(jinjaUsesThis));
}

export function projectBatchTests(project: DbtProject): boolean | undefined {
  const flagsValue = project.config.raw.flags;
  if (flagsValue === undefined) return undefined;
  if (typeof flagsValue !== "object" || flagsValue === null || Array.isArray(flagsValue)) {
    throw new DbtError("flags must be a mapping", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  const value = (flagsValue as Record<string, unknown>).batch_tests;
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new DbtError("flags.batch_tests must be a boolean", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  return value;
}

export function projectNullSafeKeyEquality(project: DbtProject): boolean {
  const rawFlags = project.config.raw.flags;
  return (
    typeof rawFlags === "object" &&
    rawFlags !== null &&
    !Array.isArray(rawFlags) &&
    (rawFlags as Record<string, unknown>).enable_truthy_nulls_equals_macro === true
  );
}

export function projectSnowflakeDefaultTransientDynamicTables(project: DbtProject, userSettingsFlags?: Record<string, unknown>): boolean {
  const rawFlags = project.config.raw.flags;
  if (typeof rawFlags === "object" && rawFlags !== null && !Array.isArray(rawFlags)) {
    const projectValue = (rawFlags as Record<string, unknown>).snowflake_default_transient_dynamic_tables;
    if (typeof projectValue === "boolean") return projectValue;
  }
  return userSettingsFlags?.snowflake_default_transient_dynamic_tables === true;
}

export function unitTestDisplayName(unitTest: UnitTestDefinition): string {
  return unitTest.version === undefined ? unitTest.name : `${unitTest.name} (v${unitTest.version})`;
}

export function parseBooleanEnvironment(value: string, name: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes"].includes(normalized)) return true;
  if (["0", "false", "no"].includes(normalized)) return false;
  throw new DbtError(`${name} must be true or false`, { code: "CLI_USAGE" });
}

export function projectFailFast(project: DbtProject): boolean | undefined {
  const flagsValue = project.config.raw.flags;
  if (flagsValue === undefined) return undefined;
  if (typeof flagsValue !== "object" || flagsValue === null || Array.isArray(flagsValue)) {
    throw new DbtError("flags must be a mapping", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  const value = (flagsValue as Record<string, unknown>).fail_fast;
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new DbtError("flags.fail_fast must be a boolean", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  return value;
}

export function shouldFailFast(args: CliArguments, project: DbtProject): boolean {
  if (args.failFast !== undefined) return args.failFast;
  const environmentValue = process.env.DBT_ENGINE_FAIL_FAST;
  if (environmentValue !== undefined) return parseBooleanEnvironment(environmentValue, "DBT_ENGINE_FAIL_FAST");
  return projectFailFast(project) ?? (typeof args.userSettingsFlags?.fail_fast === "boolean" ? args.userSettingsFlags.fail_fast : false);
}

export function shouldBatchTests(args: CliArguments, project: DbtProject): boolean {
  const projectValue = projectBatchTests(project);
  if (args.batchTests !== undefined) return args.batchTests;
  const environmentValue = process.env.DBT_ENGINE_BATCH_TESTS;
  if (environmentValue !== undefined) return parseBooleanEnvironment(environmentValue, "DBT_ENGINE_BATCH_TESTS");
  return projectValue ?? (typeof args.userSettingsFlags?.batch_tests === "boolean" ? args.userSettingsFlags.batch_tests : false);
}

const BATCH_TEST_EXCLUSIONS = [
  "severity",
  "error_if",
  "errorIf",
  "warn_if",
  "warnIf",
  "fail_calc",
  "failCalc",
  "limit",
  "where",
  "store_failures",
  "storeFailures",
  "store_failures_as",
  "storeFailuresAs",
  "sql_header",
  "sqlHeader",
] as const;

export function batchTestGroupKey(node: DbtNode, storeFailuresFlag: boolean): string | undefined {
  const name = node.testMetadata?.name;
  const attachedNode = node.testMetadata?.attachedNode;
  if (
    node.resourceType !== "test" ||
    node.testType !== "generic" ||
    node.testMetadata?.namespace !== undefined ||
    (name !== "unique" && name !== "not_null") ||
    !attachedNode ||
    storeFailuresFlag
  )
    return undefined;
  const configs = [node.testConfigBase, node.testConfigOverrides, node.config];
  if (BATCH_TEST_EXCLUSIONS.some((key) => configs.some((config) => config?.[key] !== undefined && config[key] !== null))) return undefined;
  return `${attachedNode}\u0000${name}\u0000${typeof node.config.adapter === "string" ? node.config.adapter.trim().toLowerCase() : ""}`;
}

export function batchTestGroups(nodes: DbtNode[], storeFailuresFlag: boolean): Map<string, DbtNode[]> {
  const groups = new Map<string, DbtNode[]>();
  for (const node of nodes) {
    const key = batchTestGroupKey(node, storeFailuresFlag);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), node]);
  }
  return new Map([...groups].filter(([, group]) => group.length > 1));
}

export function relationFor(node: Pick<DbtNode, "database" | "schema" | "alias">, profile: DbtProfile): RelationParts {
  return {
    database: node.database ?? profile.database ?? null,
    schema: node.schema || profile.schema,
    identifier: node.alias,
  };
}

export function resolvePythonModelRelations(
  node: DbtNode,
  discovered: Awaited<ReturnType<typeof discoverProject>>,
  contextForNode: (node: DbtNode | DbtSourceNode) => { adapter: DbtAdapter; profile: DbtProfile },
): { refs: Record<string, string>; sources: Record<string, string> } {
  const relationForPython = (relation: RelationParts, context: { adapter: DbtAdapter; profile: DbtProfile }): string =>
    context.adapter.type === "bigquery"
      ? [relation.database ?? context.profile.database, relation.schema ?? context.profile.schema, relation.identifier]
          .filter((part): part is string => typeof part === "string" && part.length > 0)
          .join(".")
      : context.adapter.renderRelation(relation);
  const dependencyIds = new Set(node.dependsOn);
  const refs: Record<string, string> = {};
  for (const reference of node.refs) {
    const modelName = reference[0];
    const packageName = reference.length > 1 ? reference[1] : undefined;
    const requestedVersion = reference.length > 2 ? reference[2] : undefined;
    const target = discovered.nodes.find(
      (candidate) =>
        dependencyIds.has(candidate.uniqueId) &&
        ["model", "seed", "snapshot"].includes(candidate.resourceType) &&
        candidate.name === modelName &&
        (packageName === undefined || candidate.packageName === packageName) &&
        (requestedVersion === undefined
          ? candidate.version === undefined || String(candidate.version) === String(candidate.latestVersion)
          : String(candidate.version) === String(requestedVersion)),
    );
    if (!target)
      throw new DbtError(`Python model ${node.name} references an unresolved model ${modelName}`, { code: "REF_NOT_FOUND", filePath: node.originalFilePath });
    if (target.resourceType === "model" && target.config.materialized === "ephemeral") {
      throw new DbtError(`Python model ${node.name} cannot reference ephemeral model ${target.name}`, {
        code: "INVALID_PYTHON_REFERENCE",
        filePath: node.originalFilePath,
      });
    }
    const key = [packageName, modelName, ...(requestedVersion === undefined ? [] : [`v${requestedVersion}`])].filter(Boolean).join(".");
    const targetContext = contextForNode(target);
    refs[key] = relationForPython(relationFor(target, targetContext.profile), targetContext);
  }
  const sources: Record<string, string> = {};
  for (const [sourceName, tableName] of node.sources) {
    const target = discovered.sources.find(
      (candidate) => candidate.packageName === node.packageName && candidate.sourceName === sourceName && candidate.name === tableName,
    );
    if (!target)
      throw new DbtError(`Python model ${node.name} references unresolved source ${sourceName}.${tableName}`, {
        code: "SOURCE_NOT_FOUND",
        filePath: node.originalFilePath,
      });
    const targetContext = contextForNode(target);
    sources[`${sourceName}.${tableName}`] = relationForPython(
      { database: target.database, schema: target.schema, identifier: target.identifier },
      targetContext,
    );
  }
  return { refs, sources };
}

export function clickhouseDistributedLocalRelation(relation: RelationParts, profile: DbtProfile): RelationParts {
  const suffix = profile.target.local_suffix ?? profile.target.localSuffix;
  const prefix = profile.target.local_db_prefix ?? profile.target.localDbPrefix;
  return {
    ...relation,
    schema: `${typeof prefix === "string" ? prefix : ""}${relation.schema ?? profile.schema ?? "default"}`,
    identifier: `${relation.identifier}${typeof suffix === "string" ? suffix : "_local"}`,
  };
}

export async function writeRunSql(project: DbtProject, node: DbtNode): Promise<void> {
  const outputPath = runArtifactPath(project, node);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${(node.compiledCode ?? node.rawCode).trim()}\n`, "utf8");
}

export type StateRenderingOptions = {
  defer?: true;
  favorState?: true;
  failFast?: boolean;
  deferredRelations?: ReadonlyMap<string, import("../core/types.js").DeferredRelation>;
  deferSelectedIds?: ReadonlySet<string>;
  selectedResources?: ReadonlySet<string>;
  threadId?: string;
  storeFailures?: boolean;
  sample?: DbtSampleWindow;
  runtimeFlags?: Readonly<Record<string, unknown>>;
};

export function runtimeFlagsForCli(args: CliArguments): Readonly<Record<string, unknown>> {
  const environmentFailFast = process.env.DBT_ENGINE_FAIL_FAST;
  const failFast = args.failFast ?? (environmentFailFast === undefined ? undefined : parseBooleanEnvironment(environmentFailFast, "DBT_ENGINE_FAIL_FAST"));
  const environmentBatchTests = process.env.DBT_ENGINE_BATCH_TESTS;
  const batchTests =
    args.batchTests ?? (environmentBatchTests === undefined ? undefined : parseBooleanEnvironment(environmentBatchTests, "DBT_ENGINE_BATCH_TESTS"));
  return {
    FULL_REFRESH: args.fullRefresh,
    ...(failFast === undefined ? {} : { FAIL_FAST: failFast }),
    ...(args.partialParse === undefined ? {} : { PARTIAL_PARSE: args.partialParse }),
    ...(args.staticParser === undefined ? {} : { STATIC_PARSER: args.staticParser }),
    ...(batchTests === undefined ? {} : { BATCH_TESTS: batchTests }),
    ...(args.cacheSelectedOnly === undefined ? {} : { CACHE_SELECTED_ONLY: args.cacheSelectedOnly }),
    ...(args.populateCache === undefined ? {} : { POPULATE_CACHE: args.populateCache }),
    EMPTY: args.empty,
    ...(args.sample === undefined ? {} : { SAMPLE: args.sample }),
    STORE_FAILURES: args.storeFailures,
    WHICH: args.command,
    DEFER: args.defer,
    FAVOR_STATE: args.favorState,
    ...(args.indirectSelection === undefined ? {} : { INDIRECT_SELECTION: args.indirectSelection }),
    ...(args.warnError === undefined ? {} : { WARN_ERROR: args.warnError }),
    ...(args.introspect === undefined ? {} : { INTROSPECT: args.introspect }),
    ...(args.warnErrorOptions === undefined ? {} : { WARN_ERROR_OPTIONS: args.warnErrorOptions }),
    ...(args.userSettingsFlags === undefined ? {} : { USER_SETTINGS_FLAGS: args.userSettingsFlags }),
    ...(args.targetPath === undefined ? {} : { TARGET_PATH: args.targetPath }),
    ...(args.deferStateDirectory === undefined ? {} : { DEFER_STATE: args.deferStateDirectory }),
    ...(args.profilesDirectory === undefined ? {} : { PROFILES_DIR: args.profilesDirectory }),
    ...(args.resourceType === undefined ? {} : { RESOURCE_TYPE: args.resourceType }),
    ...(args.logPath === undefined ? {} : { LOG_PATH: args.logPath }),
    ...(args.logFormat === undefined ? {} : { LOG_FORMAT: args.logFormat }),
    ...(args.logLevel === undefined ? {} : { LOG_LEVEL: args.logLevel }),
    ...(args.logFormatFile === undefined ? {} : { LOG_FORMAT_FILE: args.logFormatFile }),
    ...(args.logLevelFile === undefined ? {} : { LOG_LEVEL_FILE: args.logLevelFile }),
    ...(args.debug === undefined ? {} : { DEBUG: args.debug }),
    ...(args.quiet === undefined ? {} : { QUIET: args.quiet }),
    ...(args.hintsEnabled === undefined ? {} : { HINTS_ENABLED: args.hintsEnabled }),
    ...(args.useColors === undefined ? {} : { USE_COLORS: args.useColors }),
    ...(args.useColorsFile === undefined ? {} : { USE_COLORS_FILE: args.useColorsFile }),
    USE_FAST_TEST_EDGES: args.useFastTestEdges ?? false,
    SQLPARSE: args.sqlParseOptions ?? DEFAULT_SQL_PARSE_SETTINGS,
    ...(args.print === undefined ? {} : { PRINT: args.print }),
    ...(args.writeJson === undefined ? {} : { WRITE_JSON: args.writeJson }),
  };
}

export function writeJsonEnabled(args: CliArguments, project: DbtProject, profile?: DbtProfile): boolean {
  return resolveWriteJsonFlag({
    runtimeValue: args.writeJson,
    projectFlags: project.config.raw.flags,
    userSettingsFlags: args.userSettingsFlags,
    profileConfig: profile?.globalConfig,
  });
}

export function createRunResultsCollector(
  args: CliArguments,
  project: DbtProject,
  command: string,
  runArgs: Record<string, unknown>,
  profile?: DbtProfile,
): RunResultsCollector {
  return new RunResultsCollector(project, command, runArgs, writeJsonEnabled(args, project, profile), profile?.defaultAdapterType ?? profile?.adapterType);
}

export function stateRenderingOptions(
  args: CliArguments,
  deferSelectedIds?: ReadonlySet<string>,
  selectedResources = deferSelectedIds,
  threadId?: string,
): StateRenderingOptions {
  return {
    ...(args.defer ? { defer: true as const } : {}),
    ...(args.favorState ? { favorState: true as const } : {}),
    ...(args.failFast === undefined ? {} : { failFast: args.failFast }),
    ...(args.deferredRelations ? { deferredRelations: args.deferredRelations } : {}),
    ...(deferSelectedIds ? { deferSelectedIds } : {}),
    ...(selectedResources ? { selectedResources } : {}),
    storeFailures: args.storeFailures,
    ...(args.sampleWindow === undefined ? {} : { sample: args.sampleWindow }),
    runtimeFlags: runtimeFlagsForCli(args),
    ...(threadId ? { threadId } : {}),
  };
}

export function staticAnalysisOptions(args: CliArguments): { staticAnalysis?: NonNullable<CliArguments["staticAnalysis"]> } {
  return args.staticAnalysis === undefined ? {} : { staticAnalysis: args.staticAnalysis };
}

export function rendererStateOptions(options: StateRenderingOptions): StateRenderingOptions {
  return {
    ...(options.defer ? { defer: true as const } : {}),
    ...(options.favorState ? { favorState: true as const } : {}),
    ...(options.failFast === undefined ? {} : { failFast: options.failFast }),
    ...(options.deferredRelations ? { deferredRelations: options.deferredRelations } : {}),
    ...(options.deferSelectedIds ? { deferSelectedIds: options.deferSelectedIds } : {}),
    ...(options.selectedResources ? { selectedResources: options.selectedResources } : {}),
    ...(options.storeFailures === undefined ? {} : { storeFailures: options.storeFailures }),
    ...(options.sample === undefined ? {} : { sample: options.sample }),
    ...(options.runtimeFlags ? { runtimeFlags: options.runtimeFlags } : {}),
    ...(options.threadId ? { threadId: options.threadId } : {}),
  };
}

export function indirectlySelectedTest(dependencies: readonly string[], selection: DetailedSelection, graph: DependencyGraph<GraphResource>): boolean {
  if (dependencies.length === 0) return false;
  const selectedByCriteria = new Set(selection.criteria.flatMap((criterion) => [...criterion.ids]));
  return selection.criteria.some((criterion) => {
    if (!dependencies.some((dependency) => criterion.ids.has(dependency))) return false;
    if (criterion.mode === "eager") return true;
    if (criterion.mode === "empty") return false;
    if (criterion.mode === "cautious") return dependencies.every((dependency) => selectedByCriteria.has(dependency));
    return dependencies.every(
      (dependency) => selectedByCriteria.has(dependency) || [...graph.ancestors([dependency])].some((ancestor) => selectedByCriteria.has(ancestor)),
    );
  });
}

export function stateInvocationArgs(
  args: Pick<CliArguments, "stateDirectory" | "deferStateDirectory" | "defer" | "favorState" | "staticAnalysis" | "stateMode">,
): Record<string, unknown> {
  return {
    ...(args.stateDirectory ? { state: args.stateDirectory } : {}),
    ...(args.deferStateDirectory ? { defer_state: args.deferStateDirectory } : {}),
    ...(args.defer ? { defer: true } : {}),
    ...(args.favorState ? { favor_state: true } : {}),
    ...(args.staticAnalysis ? { static_analysis: args.staticAnalysis } : {}),
    ...(args.stateMode ? { run_cache_mode: args.stateMode } : {}),
  };
}

export function threadInvocationArgs(args: Pick<CliArguments, "threads">): Record<string, unknown> {
  return args.threads === undefined ? {} : { threads: args.threads };
}

export function resourceTypeValues(value: string | undefined): string[] {
  return value?.trim().split(/\s+/).filter(Boolean) ?? [];
}

export function discoveredResourceTypes(discovered: Awaited<ReturnType<typeof discoverProject>>): string[] {
  return [
    ...new Set(
      [
        ...discovered.nodes,
        ...discovered.sources,
        ...discovered.unitTests,
        ...discovered.exposures,
        ...discovered.semanticModels,
        ...discovered.metrics,
        ...discovered.savedQueries,
        ...discovered.checks,
      ].map((resource) => resource.resourceType),
    ),
  ];
}

export function resourceTypes(args: CliArguments, availableTypes: Iterable<string> = []): string[] | undefined {
  const included = resourceTypeValues(args.resourceType);
  const excluded = new Set(resourceTypeValues(args.excludeResourceType));
  if (included.length === 0 && excluded.size === 0) return undefined;
  const values = included.length > 0 ? [...new Set(included)] : [...new Set(availableTypes)];
  return values.filter((resourceType) => !excluded.has(resourceType));
}

export function listResourceTypes(args: CliArguments, availableTypes: Iterable<string>): string[] {
  const available = [...new Set(availableTypes)];
  const requested = resourceTypeValues(args.resourceType);
  const excluded = new Set(resourceTypeValues(args.excludeResourceType));
  let included: string[];
  if (requested.includes("all")) included = available;
  else if (requested.length === 0 || requested.includes("default")) included = available.filter((resourceType) => resourceType !== "analysis");
  else included = requested;
  return included.filter((resourceType) => !excluded.has(resourceType));
}

export function resourceTypeInvocationArgs(args: Pick<CliArguments, "resourceType" | "excludeResourceType">): Record<string, unknown> {
  const included = resourceTypeValues(args.resourceType);
  const excluded = resourceTypeValues(args.excludeResourceType);
  return {
    ...(included.length > 0 ? { resource_type: included } : {}),
    ...(excluded.length > 0 ? { exclude_resource_types: excluded } : {}),
  };
}

export function hookSqlValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(hookSqlValues);
  if (typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).sql === "string") {
    return [String((value as Record<string, unknown>).sql)];
  }
  return [];
}

export async function executeHooks(
  options: {
    scripts: unknown;
    project: DbtProject;
    profile: DbtProfile;
    adapter: DbtAdapter;
    adapters?: ReadonlyMap<string, DbtAdapter>;
    discovered: Awaited<ReturnType<typeof discoverProject>>;
    node: DbtNode;
    variables?: Record<string, unknown>;
    invocationId?: string;
    invocationStartedAt?: Date;
    fullRefresh?: boolean;
    failFast?: boolean;
    which?: string;
    contextOverrides?: Record<string, unknown>;
    label: string;
    scriptIndexOffset?: number;
  } & StateRenderingOptions,
): Promise<void> {
  const renderer = new TemplateRenderer({
    discovered: options.discovered,
    profile: options.profile,
    adapter: options.adapter,
    ...(options.adapters ? { adapters: options.adapters } : {}),
    ...rendererStateOptions(options),
    disableEmptyRelationRewrite: true,
    ...(options.variables ? { variables: options.variables } : {}),
    ...(options.invocationId ? { invocationId: options.invocationId } : {}),
    ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
    ...(options.fullRefresh ? { fullRefresh: true } : {}),
    ...(options.failFast === undefined ? {} : { failFast: options.failFast }),
    execute: true,
    ...(options.which ? { which: options.which } : {}),
    ...(options.contextOverrides ? { contextOverrides: options.contextOverrides } : {}),
  });
  let index = options.scriptIndexOffset ?? 0;
  for (const script of hookSqlValues(options.scripts)) {
    index += 1;
    const rendered = await renderer.renderExecuting(options.node, script);
    const statement = rendered.sql.trim();
    if (rendered.runQueries.length > 0) dbtConsole.log(`OK ${options.label} ${index}`);
    if (statement) {
      await options.adapter.execute(statement, { fetch: false });
      dbtConsole.log(`OK ${options.label} ${index}`);
    }
  }
}

export async function executeResourceHooks(
  options: {
    phase: "pre" | "post";
    project: DbtProject;
    profile: DbtProfile;
    adapter: DbtAdapter;
    adapters?: ReadonlyMap<string, DbtAdapter>;
    discovered: Awaited<ReturnType<typeof discoverProject>>;
    node: DbtNode;
    variables?: Record<string, unknown>;
    invocationId?: string;
    invocationStartedAt?: Date;
    fullRefresh?: boolean;
    failFast?: boolean;
    which?: string;
  } & StateRenderingOptions,
): Promise<void> {
  const value =
    options.phase === "pre"
      ? (options.node.config.preHook ?? options.node.config.pre_hook ?? options.node.config["pre-hook"])
      : (options.node.config.postHook ?? options.node.config.post_hook ?? options.node.config["post-hook"]);
  await executeHooks({
    ...options,
    scripts: value,
    label: `${options.phase}-hook ${options.node.name}`,
  });
}

export async function executeSelectedModels(options: {
  args: CliArguments;
  project: DbtProject;
  profile: DbtProfile;
  adapter: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  runResults?: RunResultsCollector;
  stateService?: ActiveStateService;
  retrying?: boolean;
  preparsed?: boolean;
  isCancellationRequested?: () => boolean;
}): Promise<{
  modelCount: number;
  functionCount: number;
  snapshotCount: number;
  manifestPath: string;
  testResult: { passed: number; warned: number; failed: number };
}> {
  const { args, project, profile, adapter, discovered, runResults } = options;
  const failFast = shouldFailFast(args, project);
  if (!options.preparsed)
    await parseProject({
      discovered,
      project,
      profile,
      adapter,
      ...(args.vars ? { variables: args.vars } : {}),
      fullRefresh: args.fullRefresh,
      failFast,
      empty: args.empty,
      storeFailures: args.storeFailures,
      which: args.command,
      runtimeFlags: runtimeFlagsForCli(args),
      ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
    });
  const selectedResourceTypes = resourceTypes(args, discoveredResourceTypes(discovered));
  const selectionGraph = new DependencyGraph<GraphResource>([
    ...discovered.nodes,
    ...discovered.sources,
    ...discovered.unitTests,
    ...discovered.exposures,
    ...discovered.semanticModels,
    ...discovered.metrics,
    ...discovered.savedQueries,
  ]);
  const selection = selectionGraph.selectDetailed(
    args.select ?? "",
    args.exclude,
    selectedResourceTypes,
    args.stateSelectors,
    args.namedSelectors,
    args.indirectSelection,
  );
  const selectedIds = selection.ids;
  if (args.command === "build") {
    for (const ancestorId of selectionGraph.ancestors(selectedIds)) {
      if (discovered.nodes.some((node) => node.uniqueId === ancestorId && node.resourceType === "function")) selectedIds.add(ancestorId);
    }
  }
  const compiledIds = new Set(
    [...selectedIds].filter((id) => discovered.nodes.some((node) => node.uniqueId === id) || discovered.sources.some((source) => source.uniqueId === id)),
  );
  const isBuild = args.command === "build";
  const excludedIds = args.exclude ? selectionGraph.select(args.exclude, undefined, undefined, args.stateSelectors, args.namedSelectors) : new Set<string>();
  const allowsDataTests = selectedResourceTypes === undefined || selectedResourceTypes.includes("test");
  const allowsUnitTests = selectedResourceTypes === undefined || selectedResourceTypes.includes("unit_test");
  const allowsSavedQueries = selectedResourceTypes === undefined || selectedResourceTypes.includes("saved_query");
  const selectedBuildNodeIds = new Set(
    discovered.nodes
      .filter(
        (node) =>
          selectedIds.has(node.uniqueId) &&
          ((node.resourceType === "seed" && isBuild) ||
            (node.resourceType === "snapshot" && (isBuild || args.command === "snapshot")) ||
            (node.resourceType === "function" && isBuild) ||
            (node.resourceType === "model" && (isBuild || args.command === "run"))),
      )
      .map((node) => node.uniqueId),
  );
  const stateCacheNodeIds = new Set(
    discovered.nodes
      .filter((node) => selectedBuildNodeIds.has(node.uniqueId) && ["model", "seed", "snapshot"].includes(node.resourceType))
      .map((node) => node.uniqueId),
  );
  const stateNodeHashes =
    options.stateService && args.stateMode !== "noop" && stateCacheNodeIds.size > 0
      ? new Map(
          (await buildStateSelectorNodeData(discovered, stateCacheNodeIds, { adapterType: profile.adapterType })).map((entry) => [entry.node_unique_id, entry]),
        )
      : new Map();
  const exportsEnabled = process.env.DBT_ENGINE_EXPORT_SAVED_QUERIES?.trim().toLowerCase() === "true";
  const savedQueriesToExport =
    isBuild && exportsEnabled && allowsSavedQueries
      ? discovered.savedQueries.filter((savedQuery) => {
          if (!savedQuery.enabled || savedQuery.exports.length === 0 || excludedIds.has(savedQuery.uniqueId)) return false;
          if (selectedIds.has(savedQuery.uniqueId)) return true;
          const ancestors = selectionGraph.ancestors([savedQuery.uniqueId]);
          return [...selectedBuildNodeIds].some((uniqueId) => ancestors.has(uniqueId));
        })
      : [];
  const adapterResourceIds = new Set([...selectedIds, ...selectionGraph.ancestors(selectedIds)]);
  for (const savedQuery of savedQueriesToExport) {
    adapterResourceIds.add(savedQuery.uniqueId);
    for (const ancestorId of selectionGraph.ancestors([savedQuery.uniqueId])) adapterResourceIds.add(ancestorId);
  }
  if (isBuild && allowsDataTests) {
    for (const node of discovered.nodes) {
      if (
        node.resourceType === "test" &&
        !excludedIds.has(node.uniqueId) &&
        (selectedIds.has(node.uniqueId) || (!options.retrying && indirectlySelectedTest(node.dependsOn, selection, selectionGraph)))
      ) {
        adapterResourceIds.add(node.uniqueId);
      }
    }
  }
  if (isBuild && allowsUnitTests) {
    for (const unitTest of discovered.unitTests) {
      if (
        unitTest.config.enabled !== false &&
        !excludedIds.has(unitTest.uniqueId) &&
        (selectedIds.has(unitTest.uniqueId) || (!options.retrying && indirectlySelectedTest(unitTest.dependsOn, selection, selectionGraph)))
      ) {
        adapterResourceIds.add(unitTest.uniqueId);
      }
    }
  }
  const adapterTypeForTask = (task: DbtNode | UnitTestDefinition): string => {
    if (task.config.adapter === undefined && task.resourceType === "unit_test") {
      const model = discovered.nodes.find((candidate) => candidate.uniqueId === task.modelUniqueId);
      if (model) return adapterTypeForNode(model, profile);
    }
    if (task.config.adapter === undefined && task.resourceType === "test" && task.testMetadata?.attachedNode) {
      const attachedNodeId = task.testMetadata.attachedNode;
      const model = discovered.nodes.find((candidate) => candidate.uniqueId === attachedNodeId);
      if (model) return adapterTypeForNode(model, profile);
      const source = discovered.sources.find((candidate) => candidate.uniqueId === attachedNodeId);
      if (source) return adapterTypeForNode(source, profile);
    }
    return adapterTypeForNode(task, profile);
  };
  const adapterTypeForSavedQuery = (savedQuery: SavedQueryDefinition): string => {
    if (savedQuery.config.adapter !== undefined) return adapterTypeForNode(savedQuery, profile);
    const ancestorIds = selectionGraph.ancestors([savedQuery.uniqueId]);
    const adapterTypes = new Set(
      discovered.semanticModels
        .filter((semanticModel) => ancestorIds.has(semanticModel.uniqueId))
        .map((semanticModel) => discovered.nodes.find((node) => node.uniqueId === semanticModel.modelUniqueId))
        .filter((node): node is DbtNode => node !== undefined)
        .map((node) => adapterTypeForNode(node, profile)),
    );
    if (adapterTypes.size > 1) {
      throw new DbtError(`Saved query ${savedQuery.name} references semantic models on multiple adapters`, {
        code: "SAVED_QUERY_CROSS_ADAPTER",
        filePath: savedQuery.originalFilePath,
      });
    }
    return [...adapterTypes][0] ?? adapterTypeForNode(savedQuery, profile);
  };
  const adaptersByType = new Map<string, DbtAdapter>([[profile.adapterType, adapter]]);
  const ownedAdapters: DbtAdapter[] = [];
  const nodeAdapterTypes = new Set<string>([profile.adapterType]);
  for (const node of discovered.nodes) {
    if (adapterResourceIds.has(node.uniqueId)) nodeAdapterTypes.add(adapterTypeForTask(node));
  }
  for (const source of discovered.sources) {
    if (adapterResourceIds.has(source.uniqueId)) nodeAdapterTypes.add(adapterTypeForNode(source, profile));
  }
  for (const unitTest of discovered.unitTests) {
    if (adapterResourceIds.has(unitTest.uniqueId)) nodeAdapterTypes.add(adapterTypeForTask(unitTest));
  }
  for (const savedQuery of savedQueriesToExport) nodeAdapterTypes.add(adapterTypeForSavedQuery(savedQuery));
  const adapterContextForNode = (node: { config?: Record<string, unknown> }) => {
    const adapterType = adapterTypeForNode(node, profile);
    const nodeProfile = adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
    const nodeAdapter = adaptersByType.get(adapterType);
    if (!nodeAdapter) throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not connected for this node`, { code: "ADAPTER_NOT_FOUND" });
    return { adapterType, profile: nodeProfile, adapter: nodeAdapter };
  };
  const stateNodesById = new Map([...discovered.nodes, ...discovered.disabledNodes].map((node) => [node.uniqueId, node] as const));
  const stateModelRequest = async (
    node: DbtNode,
    relation: RelationParts,
    sql: string,
    materialized: string,
    fullRefresh: boolean,
    modelAdapter: DbtAdapter,
    modelProfile: DbtProfile,
    incrementalStrategy?: string,
  ) => {
    const stateService = options.stateService;
    const nodeHash = stateNodeHashes.get(node.uniqueId);
    if (!stateService || !nodeHash || args.stateMode === "noop") return undefined;
    if (
      node.dependsOn.some((dependencyId) => discovered.nodes.some((candidate) => candidate.uniqueId === dependencyId && candidate.resourceType === "function"))
    )
      return undefined;

    const references = stateSqlTableReferences(sql, modelProfile);
    if (!references) return undefined;
    if (references.length > 0 && !modelAdapter.getRelationLastModifiedAt) return undefined;

    const candidates = new Map<string, DbtNode | DbtSourceNode>();
    const rememberCandidate = (candidate: DbtNode | DbtSourceNode, candidateRelation: RelationParts): void => {
      candidates.set(modelAdapter.renderRelation(candidateRelation).toLowerCase(), candidate);
    };
    for (const candidate of discovered.nodes) {
      if (
        !["model", "seed", "snapshot"].includes(candidate.resourceType) ||
        (candidate.resourceType === "model" && candidate.config.materialized === "ephemeral")
      )
        continue;
      const candidateProfile = profileForAdapterType(modelProfile, adapterTypeForNode(candidate, modelProfile));
      rememberCandidate(candidate, relationFor(candidate, candidateProfile));
    }
    for (const source of discovered.sources) {
      rememberCandidate(source, { database: source.database, schema: source.schema, identifier: source.identifier });
    }

    const tables: Array<{ name: string; last_modified_epoch?: string; kind: string }> = [];
    const queryDependencies: Array<{ name: string; query: string; default_catalog: string; default_schema: string }> = [];
    const pendingReferences = [...references];
    const visited = new Set<string>();
    while (pendingReferences.length > 0) {
      const reference = pendingReferences.shift();
      if (!reference) continue;
      const dependencyRelation: RelationParts = {
        database: reference.catalog ?? modelProfile.database ?? null,
        schema: reference.schema ?? modelProfile.schema,
        identifier: reference.name,
      };
      const relationName = modelAdapter.renderRelation(dependencyRelation);
      const relationKey = relationName.toLowerCase();
      if (visited.has(relationKey)) continue;
      visited.add(relationKey);

      let metadata: Awaited<ReturnType<DbtAdapter["getRelationMetadata"]>>;
      let lastModified: Date | undefined;
      try {
        metadata = await modelAdapter.getRelationMetadata(dependencyRelation);
        if (!metadata) return undefined;
        const modifiedValue = await modelAdapter.getRelationLastModifiedAt?.(dependencyRelation);
        lastModified = parsedDate(modifiedValue);
      } catch {
        return undefined;
      }
      if (!lastModified) return undefined;

      const dependency = candidates.get(relationKey);
      const kind =
        dependency?.resourceType === "source"
          ? "SOURCE"
          : dependency?.resourceType === "seed"
            ? "SEED"
            : dependency?.resourceType === "model" || dependency?.resourceType === "snapshot"
              ? "MODEL"
              : "UNKNOWN";
      tables.push({ name: relationName, last_modified_epoch: String(Math.floor(lastModified.getTime() / 1000)), kind });

      const isView =
        metadata.type.toLowerCase().includes("view") ||
        (dependency?.resourceType === "model" && ["view", "materialized_view"].includes(String(dependency.config.materialized)));
      if (isView) {
        const viewQuery = dependency?.resourceType === "model" ? dependency.compiledCode : undefined;
        if (!viewQuery) return undefined;
        queryDependencies.push({
          name: relationName,
          query: viewQuery,
          default_catalog: dependencyRelation.database ?? "",
          default_schema: dependencyRelation.schema ?? modelProfile.schema,
        });
        const viewReferences = stateSqlTableReferences(viewQuery, modelProfile);
        if (!viewReferences) return undefined;
        pendingReferences.push(...viewReferences);
      }
    }

    return buildStateSqlRequest({
      node,
      profile: modelProfile,
      project,
      targetTable: modelAdapter.renderRelation(relation),
      materialized,
      fullRefresh,
      ...(incrementalStrategy ? { incrementalStrategy } : {}),
      sql,
      tables,
      queryDependencies,
      nodeHash,
      resolveNode: (uniqueId) => stateNodesById.get(uniqueId),
      defaultCompareUnrenderedCode: stateService.config.compareUnrenderedCode,
      ...(stateService.config.cloneTimeTravelLimitSeconds === undefined
        ? {}
        : { cloneTimeTravelLimitSeconds: stateService.config.cloneTimeTravelLimitSeconds }),
      ...(stateService.config.platformProjectId ? { projectId: stateService.config.platformProjectId } : {}),
      deferTo: stateService.config.deferTo,
      deferEnabled: args.defer === true,
    });
  };
  const createSqlNodeWithStateCache = async (modelOptions: {
    node: DbtNode;
    adapter: DbtAdapter;
    profile: DbtProfile;
    relation: RelationParts;
    materialized: string;
    fullRefresh: boolean;
    sql: string;
    incrementalStrategy?: string;
    create: () => Promise<void>;
  }): Promise<{ reused: boolean }> => {
    const stateService = options.stateService;
    if (!stateService || args.stateMode === "noop" || modelOptions.node.language !== "sql") {
      await modelOptions.create();
      return { reused: false };
    }

    const request = await stateModelRequest(
      modelOptions.node,
      modelOptions.relation,
      modelOptions.sql,
      modelOptions.materialized,
      modelOptions.fullRefresh,
      modelOptions.adapter,
      modelOptions.profile,
      modelOptions.incrementalStrategy,
    );
    if (!request) {
      await modelOptions.create();
      return { reused: false };
    }

    const hasResourceHooks = hasConfiguredResourceHooks(modelOptions.node);
    const readCache =
      (args.stateMode === undefined || args.stateMode === "read-write") && !modelOptions.fullRefresh && !args.empty && !options.retrying && !hasResourceHooks;

    const stateWarning = (operation: string, error: unknown): void => {
      const detail = error instanceof Error ? error.message : String(error);
      const message = `dbt State ${operation} failed: ${detail}; continuing without dbt State`;
      emitDbtWarningOnce("StateServiceWarn", message, `[WARNING][StateServiceWarn]: ${message}`);
    };
    const executionOutcome = async (startedAt: number): Promise<{ lastModifiedEpoch?: string; tableType?: string; executionRuntimeMs: string }> => {
      let lastModifiedEpoch: string | undefined;
      let tableType: string | undefined;
      try {
        const metadata = await modelOptions.adapter.getRelationMetadata(modelOptions.relation);
        if (metadata?.type) tableType = metadata.type;
        const modifiedValue = await modelOptions.adapter.getRelationLastModifiedAt?.(modelOptions.relation);
        const modifiedAt = parsedDate(modifiedValue);
        if (modifiedAt) lastModifiedEpoch = String(Math.floor(modifiedAt.getTime() / 1000));
      } catch {
        // The execution is already successful; the service can record it without optional metadata.
      }
      return {
        ...(lastModifiedEpoch ? { lastModifiedEpoch } : {}),
        ...(tableType ? { tableType } : {}),
        executionRuntimeMs: String(Math.max(0, Date.now() - startedAt)),
      };
    };
    const recordSuccessfulExecution = async (startedAt: number): Promise<void> => {
      try {
        const outcome = await executionOutcome(startedAt);
        await stateService.client.recordExecutions({ records: [stateSqlExecutionRecord(request, outcome)] });
      } catch (error) {
        stateWarning("execution recording", error);
      }
    };
    const confirmSuccessfulExecution = async (requestId: string, startedAt: number): Promise<void> => {
      try {
        const outcome = await executionOutcome(startedAt);
        await stateService.client.confirmExecution({
          request_id: requestId,
          failed_to_clone: false,
          ...(outcome.lastModifiedEpoch ? { last_modified_epoch: outcome.lastModifiedEpoch } : {}),
          ...(outcome.tableType ? { table_type: outcome.tableType } : {}),
          execution_runtime_ms: outcome.executionRuntimeMs,
          ...(request.labels ? { labels: request.labels } : {}),
        });
      } catch (error) {
        stateWarning("execution confirmation", error);
      }
    };

    const executeAndRecord = async (): Promise<void> => {
      const startedAt = Date.now();
      await modelOptions.create();
      if (!args.empty) await recordSuccessfulExecution(startedAt);
    };

    if (!readCache) {
      await executeAndRecord();
      return { reused: false };
    }

    let response: SubmitSQLResponse;
    try {
      response = await stateService.client.submitEnrichedSQL(request);
    } catch (error) {
      stateWarning("SQL submission", error);
      await executeAndRecord();
      return { reused: false };
    }

    if (response.response === "skip_execution" && response.skip_execution) {
      dbtConsole.log(`OK reused ${modelOptions.adapter.renderRelation(modelOptions.relation)} from dbt State`);
      return { reused: true };
    }

    const readyToClone = response.response === "ready_to_clone" ? response.ready_to_clone : undefined;
    if (readyToClone) {
      const startedAt = Date.now();
      try {
        if (readyToClone.clone_sqls.length === 0) throw new DbtError("dbt State returned no clone statements", { code: "STATE_CLONE_EMPTY" });
        for (const cloneSql of readyToClone.clone_sqls) await modelOptions.adapter.execute(cloneSql, { fetch: false });
        await confirmSuccessfulExecution(readyToClone.request_id, startedAt);
        dbtConsole.log(`OK cloned ${modelOptions.adapter.renderRelation(modelOptions.relation)} from dbt State`);
        return { reused: true };
      } catch (error) {
        try {
          await stateService.client.confirmExecution({
            request_id: readyToClone.request_id,
            failed_to_clone: true,
            ...(request.labels ? { labels: request.labels } : {}),
          });
        } catch (confirmError) {
          stateWarning("clone failure confirmation", confirmError);
        }
        stateWarning("clone application", error);
        await executeAndRecord();
        return { reused: false };
      }
    }

    const readyToExecute = response.response === "ready_to_execute" ? response.ready_to_execute : undefined;
    if (readyToExecute?.request_id) {
      const startedAt = Date.now();
      await modelOptions.create();
      await confirmSuccessfulExecution(readyToExecute.request_id, startedAt);
      return { reused: false };
    }

    await executeAndRecord();
    return { reused: false };
  };
  const adapterContextForSavedQuery = (savedQuery: SavedQueryDefinition) => {
    const adapterType = adapterTypeForSavedQuery(savedQuery);
    const nodeProfile = adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
    const nodeAdapter = adaptersByType.get(adapterType);
    if (!nodeAdapter) throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not connected for this saved query`, { code: "ADAPTER_NOT_FOUND" });
    return { adapterType, profile: nodeProfile, adapter: nodeAdapter };
  };
  const adapterContextForTask = (task: DbtNode | UnitTestDefinition) => {
    const adapterType = adapterTypeForTask(task);
    const nodeProfile = adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
    const nodeAdapter = adaptersByType.get(adapterType);
    if (!nodeAdapter) throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not connected for this task`, { code: "ADAPTER_NOT_FOUND" });
    return { adapterType, profile: nodeProfile, adapter: nodeAdapter };
  };
  let modelCount = 0;
  const clickhouseManagedMaterializedViews = discovered.nodes
    .filter(
      (candidate) =>
        candidate.resourceType === "model" && candidate.config.materialized === "materialized_view" && adapterTypeForNode(candidate, profile) === "clickhouse",
    )
    .flatMap((candidate) => {
      const names = new Set([candidate.alias]);
      const externalTarget = /^[ \t]*--[ \t]*materialization_target_table:/im.test(candidate.rawCode);
      if (!externalTarget) {
        const markerNames = [...candidate.rawCode.matchAll(/--\s*([^:\s]+):begin\b/g)].map((match) => match[1]).filter((name): name is string => Boolean(name));
        if (markerNames.length > 0) {
          for (const name of markerNames) names.add(`${candidate.alias}_${name}`);
        } else {
          names.add(`${candidate.alias}_mv`);
        }
      }
      return [...names].map((name) => ({ schema: candidate.schema, name }));
    });
  let functionCount = 0;
  let snapshotCount = 0;
  let manifestPath = path.resolve(project.root, project.config.targetPath, "manifest.json");
  const testResult = { passed: 0, warned: 0, failed: 0 };
  try {
    await adapter.connect(profile, discovered.catalogs);
    for (const adapterType of nodeAdapterTypes) {
      if (adapterType === profile.adapterType) continue;
      const nodeProfile = profileForAdapterType(profile, adapterType);
      const nodeAdapter = await createAdapterForProfile(nodeProfile, {
        baseDirectory: project.root,
        project,
        ...(args.userSettingsFlags ? { userSettingsFlags: args.userSettingsFlags } : {}),
      });
      if (!nodeAdapter) throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not installed`, { code: "ADAPTER_NOT_FOUND" });
      adaptersByType.set(adapterType, nodeAdapter);
      ownedAdapters.push(nodeAdapter);
      await nodeAdapter.connect(nodeProfile, discovered.catalogs);
    }
    const incrementalModels = new Set<string>();
    for (const node of discovered.nodes) {
      if (
        !selectedIds.has(node.uniqueId) ||
        node.resourceType !== "model" ||
        (node.config.materialized !== "incremental" && node.config.materialized !== "distributed_incremental")
      )
        continue;
      const fullRefresh = typeof node.config.fullRefresh === "boolean" ? node.config.fullRefresh : args.fullRefresh;
      if (fullRefresh) continue;
      const context = adapterContextForNode(node);
      if (await context.adapter.relationExists(relationFor(node, context.profile))) incrementalModels.add(node.uniqueId);
    }
    const result = await compileProject({
      discovered,
      project,
      ...(args.stateSelectors ? { stateSelectors: args.stateSelectors } : {}),
      ...(args.namedSelectors ? { namedSelectors: args.namedSelectors } : {}),
      ...stateRenderingOptions(args),
      ...staticAnalysisOptions(args),
      profile,
      adapter,
      adapters: adaptersByType,
      ...(args.select ? { select: args.select } : {}),
      ...(args.exclude ? { exclude: args.exclude } : {}),
      ...(selectedResourceTypes === undefined ? {} : { resourceTypes: selectedResourceTypes }),
      ...(args.vars ? { variables: args.vars } : {}),
      selectedIds: compiledIds,
      selectedResources: selectedIds,
      incrementalModels,
      fullRefresh: args.fullRefresh,
      empty: args.empty,
      which: args.command,
      ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
    });
    manifestPath = result.manifestPath;
    const buildNodes = result.selected.filter(
      (node) =>
        (node.resourceType === "seed" && args.command === "build") ||
        (node.resourceType === "snapshot" && (args.command === "build" || args.command === "snapshot")) ||
        (node.resourceType === "function" && args.command === "build") ||
        (node.resourceType === "model" && (args.command === "build" || args.command === "run")),
    );
    if (
      args.eventTimeStart &&
      !buildNodes.some(
        (node) => node.resourceType === "model" && node.config.materialized === "incremental" && node.config.incrementalStrategy === "microbatch",
      )
    ) {
      throw new DbtError("--event-time-start and --event-time-end require a selected microbatch incremental model", { code: "CLI_USAGE" });
    }
    const dataTestNodes =
      isBuild && allowsDataTests
        ? discovered.nodes.filter(
            (node) =>
              node.resourceType === "test" &&
              !excludedIds.has(node.uniqueId) &&
              (selectedIds.has(node.uniqueId) || (!options.retrying && indirectlySelectedTest(node.dependsOn, selection, selectionGraph))),
          )
        : [];
    const unitTestNodes =
      isBuild && allowsUnitTests
        ? discovered.unitTests.filter(
            (unitTest) =>
              unitTest.config.enabled !== false &&
              !excludedIds.has(unitTest.uniqueId) &&
              (selectedIds.has(unitTest.uniqueId) || (!options.retrying && indirectlySelectedTest(unitTest.dependsOn, selection, selectionGraph))),
          )
        : [];
    const batchTestsEnabled = isBuild && shouldBatchTests(args, project);
    const batchGroupsByKey = batchTestsEnabled ? batchTestGroups(dataTestNodes, args.storeFailures) : new Map<string, DbtNode[]>();
    const batchPromises = new Map<string, Promise<{ results: Map<string, DataTestResult>; errors: Map<string, unknown> }>>();
    type BuildTask = DbtNode | UnitTestDefinition;
    const scheduledNodes = new Map<string, BuildTask>([
      ...buildNodes.map((node) => [node.uniqueId, node] as const),
      ...dataTestNodes.map((node) => [node.uniqueId, node] as const),
      ...unitTestNodes.map((unitTest) => [unitTest.uniqueId, unitTest] as const),
    ]);
    const pendingNodes = new Set(scheduledNodes.keys());
    const nodeStates = new Map<string, "succeeded" | "failed" | "skipped">();
    let firstBuildError: unknown;
    let buildFailed = false;
    const continuesAfterFailure = (node: BuildTask): boolean =>
      node.resourceType !== "unit_test" && (node.config.onError === "continue" || node.config.on_error === "continue");
    const taskDependencies = new Map<string, Set<string>>();
    for (const [uniqueId, task] of scheduledNodes) {
      if (task.resourceType === "unit_test") {
        taskDependencies.set(uniqueId, new Set());
      } else {
        taskDependencies.set(uniqueId, new Set(task.dependsOn));
      }
    }
    if (isBuild) {
      for (const unitTest of unitTestNodes) {
        taskDependencies.get(unitTest.modelUniqueId)?.add(unitTest.uniqueId);
      }

      const buildGraph = new DependencyGraph<GraphResource>([...discovered.nodes, ...discovered.sources, ...discovered.unitTests]);
      if (args.useFastTestEdges === true) {
        const buildNodeIds = new Set(buildNodes.map((node) => node.uniqueId));
        const ancestorsByBuildNode = new Map(buildNodes.map((node) => [node.uniqueId, buildGraph.ancestors([node.uniqueId])] as const));
        for (const testNode of dataTestNodes) {
          const testParents = testNode.dependsOn.filter((dependency) => buildGraph.nodes.has(dependency));
          if (testParents.length === 0) continue;
          const downstreamBuildNodeIds = new Set(
            buildNodes
              .filter(
                (node) =>
                  !testNode.dependsOn.includes(node.uniqueId) && testParents.every((dependency) => ancestorsByBuildNode.get(node.uniqueId)?.has(dependency)),
              )
              .map((node) => node.uniqueId),
          );
          for (const nodeId of downstreamBuildNodeIds) {
            const hasDownstreamBuildParent = [...(buildGraph.parents.get(nodeId) ?? [])].some(
              (parentId) => buildNodeIds.has(parentId) && downstreamBuildNodeIds.has(parentId),
            );
            if (!hasDownstreamBuildParent) taskDependencies.get(nodeId)?.add(testNode.uniqueId);
          }
        }
      } else {
        for (const node of buildNodes) {
          const ancestors = buildGraph.ancestors([node.uniqueId]);
          for (const testNode of dataTestNodes) {
            if (testNode.dependsOn.includes(node.uniqueId)) continue;
            const testParents = testNode.dependsOn.filter((dependency) => buildGraph.nodes.has(dependency));
            if (testParents.length > 0 && testParents.every((dependency) => ancestors.has(dependency))) {
              taskDependencies.get(node.uniqueId)?.add(testNode.uniqueId);
            }
          }
        }
      }
    }

    const taskRelationName = (task: BuildTask): string | null => {
      if (task.resourceType === "unit_test" || task.resourceType === "test") return null;
      if (task.resourceType === "model" && task.config.materialized === "ephemeral") return null;
      const context = adapterContextForTask(task);
      return context.adapter.renderRelation(relationFor(task, context.profile));
    };
    const executionSqlById = new Map<string, string>();
    const executionSqlHeaderById = new Map<string, string>();
    const executionModelSqlHeaderByKey = new Map<string, string>();
    const executionSqlByKey = new Map<string, string>();
    const executionRenderPromises = new Map<string, Promise<string>>();
    const executionCompileTimings = new Map<string, { startedAt: Date; completedAt: Date; compiled: boolean }>();
    const taskCompiledCode = (task: BuildTask): string | null =>
      task.resourceType === "unit_test" || task.resourceType === "seed" ? null : (executionSqlById.get(task.uniqueId) ?? task.compiledCode ?? null);
    const taskTimings = (task: BuildTask, completedAt: Date) => {
      const compileTiming = executionCompileTimings.get(task.uniqueId);
      if (!compileTiming) return undefined;
      if (!compileTiming.compiled) return [makeRunResultTiming("compile", compileTiming.startedAt, completedAt)];
      return [
        makeRunResultTiming("compile", compileTiming.startedAt, compileTiming.completedAt),
        makeRunResultTiming("execute", compileTiming.completedAt, completedAt),
      ];
    };

    const executionRenderKey = (node: DbtNode, microbatch?: DbtMicrobatchExecution, threadId = "Thread-1"): string =>
      microbatch ? `${node.uniqueId}\u0000${microbatch.id}\u0000${threadId}` : `${node.uniqueId}\u0000${threadId}`;

    const renderForExecution = async (
      node: DbtNode,
      microbatch?: DbtMicrobatchExecution,
      threadId = "Thread-1",
      isolateMicrobatchNodes = false,
    ): Promise<string> => {
      const renderKey = executionRenderKey(node, microbatch, threadId);
      const existingSql = executionSqlByKey.get(renderKey);
      if (existingSql !== undefined) return existingSql;
      const existingRender = executionRenderPromises.get(renderKey);
      if (existingRender) return existingRender;
      const rendering = (async () => {
        const compileStartedAt = new Date();
        if (!executionCompileTimings.has(node.uniqueId)) {
          executionCompileTimings.set(node.uniqueId, { startedAt: compileStartedAt, completedAt: compileStartedAt, compiled: false });
        }
        const ephemeralSqlById = new Map<string, string>();
        for (const dependencyId of node.dependsOn) {
          const ephemeralParent = discovered.nodes.find((candidate) => candidate.uniqueId === dependencyId && candidate.config.materialized === "ephemeral");
          if (ephemeralParent) {
            const ephemeralExecutionNode = isolateMicrobatchNodes
              ? { ...ephemeralParent, config: { ...(ephemeralParent.unrenderedConfig ?? ephemeralParent.config) }, tags: [...ephemeralParent.tags] }
              : ephemeralParent;
            ephemeralSqlById.set(ephemeralParent.uniqueId, await renderForExecution(ephemeralExecutionNode, microbatch, threadId, isolateMicrobatchNodes));
          }
        }
        const nodeContext = adapterContextForNode(node);
        const renderer = new TemplateRenderer({
          discovered,
          profile: nodeContext.profile,
          adapter: nodeContext.adapter,
          adapters: adaptersByType,
          ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
          ...(args.vars ? { variables: args.vars } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
          execute: true,
          which: args.command,
          fullRefresh: args.fullRefresh,
          incrementalModels,
          ...(microbatch ? { microbatch } : {}),
        });
        const rendered = await renderer.renderExecuting(node);
        node.config = rendered.config;
        if (node.resourceType === "test") {
          const sqlHeader = await renderConfiguredSqlHeader(renderer, node, "data test");
          if (sqlHeader) executionSqlHeaderById.set(node.uniqueId, sqlHeader);
          else executionSqlHeaderById.delete(node.uniqueId);
        } else if (node.resourceType === "model") {
          const sqlHeader = await renderConfiguredSqlHeader(renderer, node, "model");
          if (sqlHeader) executionModelSqlHeaderByKey.set(renderKey, sqlHeader);
          else executionModelSqlHeaderByKey.delete(renderKey);
        }
        node.tags = [...new Set([...node.tags, ...(rendered.config.tags ?? [])])];
        node.compiledCode = rendered.sql;
        node.compiledCode = injectEphemeralCtes(node, discovered, ephemeralSqlById, nodeContext.adapter, args.sqlParseOptions);
        executionSqlById.set(node.uniqueId, node.compiledCode);
        executionSqlByKey.set(renderKey, node.compiledCode);
        if (node.config.materialized !== "ephemeral") {
          const compiledPath = node.buildPath ? path.resolve(project.root, node.buildPath) : undefined;
          if (compiledPath) {
            await mkdir(path.dirname(compiledPath), { recursive: true });
            await writeFile(compiledPath, `${node.compiledCode}\n`, "utf8");
          }
          await writeRunSql(project, node);
        }
        const compileTiming = executionCompileTimings.get(node.uniqueId);
        if (compileTiming && !compileTiming.compiled) {
          executionCompileTimings.set(node.uniqueId, { ...compileTiming, completedAt: new Date(), compiled: true });
        }
        return node.compiledCode;
      })();
      executionRenderPromises.set(renderKey, rendering);
      return rendering;
    };

    const executeBuildTestBatch = async (
      key: string,
      group: DbtNode[],
      threadId: string,
    ): Promise<{
      results: Map<string, DataTestResult>;
      errors: Map<string, unknown>;
    }> => {
      const results = new Map<string, DataTestResult>();
      const errors = new Map<string, unknown>();
      const prepared: Array<{ node: DbtNode; compiledCode: string }> = [];
      for (const node of group) {
        executionThreadIds.set(node.uniqueId, threadId);
        try {
          const compiledCode = await renderForExecution(node, undefined, threadId);
          if (!compiledCode)
            throw new DbtError(`Singular test ${node.name} compiled to an empty query`, { code: "TEST_NOT_COMPILED", filePath: node.originalFilePath });
          prepared.push({ node, compiledCode });
        } catch (error) {
          errors.set(node.uniqueId, error);
        }
      }

      const batchMembers = prepared.filter(({ node }) => !executionSqlHeaderById.has(node.uniqueId) && batchTestGroupKey(node, args.storeFailures) === key);
      const individualMembers = prepared.filter((entry) => !batchMembers.includes(entry));
      if (batchMembers.length > 1) {
        try {
          const batchContext = adapterContextForTask(batchMembers[0]!.node);
          const batchResults = await executeBatchedDataTests({ tests: batchMembers, adapter: batchContext.adapter });
          for (const { node } of batchMembers) {
            const result = batchResults.get(node.uniqueId);
            if (!result)
              throw new DbtError(`Batch test result is missing for ${node.name}`, { code: "DATA_TEST_RESULT_INVALID", filePath: node.originalFilePath });
            results.set(node.uniqueId, result);
          }
        } catch (error) {
          for (const { node } of batchMembers) errors.set(node.uniqueId, error);
        }
      } else {
        individualMembers.push(...batchMembers);
      }

      for (const { node, compiledCode } of individualMembers) {
        try {
          const context = adapterContextForTask(node);
          const result = await executeDataTest({
            node,
            compiledCode,
            ...(executionSqlHeaderById.has(node.uniqueId) ? { sqlHeader: executionSqlHeaderById.get(node.uniqueId)! } : {}),
            profile: context.profile,
            adapter: context.adapter,
            adapters: adaptersByType,
            discovered,
            storeFailuresFlag: args.storeFailures,
            failFast,
            runtimeFlags: runtimeFlagsForCli(args),
          });
          results.set(node.uniqueId, result);
        } catch (error) {
          errors.set(node.uniqueId, error);
        }
      }
      return { results, errors };
    };

    const buildTestBatch = (
      key: string,
      group: DbtNode[],
      threadId: string,
    ): Promise<{
      results: Map<string, DataTestResult>;
      errors: Map<string, unknown>;
    }> => {
      const existing = batchPromises.get(key);
      if (existing) return existing;
      const pending = executeBuildTestBatch(key, group, threadId);
      batchPromises.set(key, pending);
      return pending;
    };

    const latestVersionPointerRelation = (node: DbtNode, relation: RelationParts, threadId: string): RelationParts | undefined => {
      if (node.version === undefined || node.latestVersion === undefined || String(node.version) !== String(node.latestVersion)) return;
      const pointerConfigValue: unknown = node.config.latestVersionPointer;
      if (pointerConfigValue !== undefined && (typeof pointerConfigValue !== "object" || pointerConfigValue === null || Array.isArray(pointerConfigValue))) {
        throw new DbtError(`Model ${node.name} latest_version_pointer must be a mapping`, { code: "INVALID_MODEL_VERSION", filePath: node.originalFilePath });
      }
      const pointerConfig = pointerConfigValue as DbtNode["config"]["latestVersionPointer"];
      if (pointerConfig?.enabled !== undefined && typeof pointerConfig.enabled !== "boolean") {
        throw new DbtError(`Model ${node.name} latest_version_pointer.enabled must be a boolean`, {
          code: "INVALID_MODEL_VERSION",
          filePath: node.originalFilePath,
        });
      }
      if (pointerConfig?.alias !== undefined && (typeof pointerConfig.alias !== "string" || pointerConfig.alias.trim().length === 0)) {
        throw new DbtError(`Model ${node.name} latest_version_pointer.alias must be a non-empty string`, {
          code: "INVALID_MODEL_VERSION",
          filePath: node.originalFilePath,
        });
      }
      if (!pointerConfig?.enabled || node.config.materialized === "ephemeral") return;
      const renderer = new TemplateRenderer({
        discovered,
        profile,
        adapter,
        adapters: adaptersByType,
        ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
        ...(args.vars ? { variables: args.vars } : {}),
        ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        execute: true,
        disableEmptyRelationRewrite: true,
        which: args.command,
        fullRefresh: args.fullRefresh,
        incrementalModels,
      });
      const alias = renderer.renderLatestVersionPointerAlias(node, pointerConfig.alias);
      if (!alias)
        throw new DbtError(`generate_latest_version_pointer_alias returned an empty name for ${node.uniqueId}`, {
          code: "INVALID_LATEST_VERSION_POINTER_ALIAS",
          filePath: node.originalFilePath,
        });
      const pointerRelation: RelationParts = { ...relation, identifier: alias };
      if (adapter.renderRelation(pointerRelation) === adapter.renderRelation(relation)) {
        throw new DbtError(`Cannot create latest version pointer: the latest version of '${node.name}' is already aliased to '${alias}'`, {
          code: "DBT1005",
          filePath: node.originalFilePath,
        });
      }
      return pointerRelation;
    };

    const createLatestVersionPointer = async (pointerRelation: RelationParts | undefined, relation: RelationParts): Promise<void> => {
      if (!pointerRelation) return;
      await adapter.createModel({
        relation: pointerRelation,
        sql: `SELECT * FROM ${adapter.renderRelation(relation)}`,
        materialized: "view",
        fullRefresh: true,
      });
      dbtConsole.log(`OK created latest version pointer ${adapter.renderRelation(pointerRelation)}`);
    };

    const pythonModelRelations = (node: DbtNode): { refs: Record<string, string>; sources: Record<string, string> } =>
      resolvePythonModelRelations(node, discovered, adapterContextForNode);

    const executionThreadIds = new Map<string, string>();
    const buildNode = async (
      task: BuildTask,
      threadId: string,
    ): Promise<{
      status: "success" | "no-op" | "pass" | "fail" | "warn";
      relationName: string | null;
      timings?: ReturnType<typeof makeRunResultTiming>[];
      failures?: number;
      adapterResponse?: Record<string, unknown>;
      message?: string;
    }> => {
      const { profile, adapter } = adapterContextForTask(task);
      if (task.resourceType === "unit_test") {
        const result = await executeUnitTest({
          unitTest: task,
          discovered,
          project,
          profile,
          adapter,
          adapters: adaptersByType,
          threadId,
          storeFailures: args.storeFailures,
          ...(args.vars ? { variables: args.vars } : {}),
          ...(args.staticAnalysis ? { staticAnalysis: args.staticAnalysis } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        });
        const timings = result.timing
          ? [
              makeRunResultTiming("compile", result.timing.compileStartedAt, result.timing.compileCompletedAt),
              makeRunResultTiming("execute", result.timing.executeStartedAt, result.timing.completedAt),
            ]
          : undefined;
        if (result.passed) {
          dbtConsole.log(`PASS ${unitTestDisplayName(task)}`);
          return { status: "pass", relationName: null, ...(timings ? { timings } : {}), failures: 0 };
        }
        writeCliError(`FAIL ${unitTestDisplayName(task)} (${result.detail ?? "output did not match"})`);
        return { status: "fail", relationName: null, ...(timings ? { timings } : {}), failures: 1, message: result.detail ?? "output did not match" };
      }
      if (task.resourceType === "test") {
        let compiledCode: string;
        let result: DataTestResult;
        const batchKey = batchTestsEnabled ? batchTestGroupKey(task, args.storeFailures) : undefined;
        const batchGroup = batchKey ? batchGroupsByKey.get(batchKey) : undefined;
        if (batchKey && batchGroup) {
          const batchOutcome = await buildTestBatch(batchKey, batchGroup, threadId);
          const batchError = batchOutcome.errors.get(task.uniqueId);
          if (batchError !== undefined) throw batchError;
          const batchResult = batchOutcome.results.get(task.uniqueId);
          if (!batchResult)
            throw new DbtError(`Batch test result is missing for ${task.name}`, { code: "DATA_TEST_RESULT_INVALID", filePath: task.originalFilePath });
          compiledCode = executionSqlById.get(task.uniqueId) ?? task.compiledCode ?? "";
          result = batchResult;
        } else {
          compiledCode = await renderForExecution(task, undefined, threadId);
          if (!compiledCode)
            throw new DbtError(`Singular test ${task.name} compiled to an empty query`, { code: "TEST_NOT_COMPILED", filePath: task.originalFilePath });
          result = await executeDataTest({
            node: task,
            compiledCode,
            ...(executionSqlHeaderById.has(task.uniqueId) ? { sqlHeader: executionSqlHeaderById.get(task.uniqueId)! } : {}),
            profile,
            adapter,
            adapters: adaptersByType,
            discovered,
            storeFailuresFlag: args.storeFailures,
            failFast,
            runtimeFlags: runtimeFlagsForCli(args),
          });
        }
        if (result.status === "pass") dbtConsole.log(`PASS ${task.name}`);
        else if (result.status === "warn") {
          emitDbtWarning("LogTestResult", `${task.name} (${result.failures} failures)`, `WARN ${task.name} (${result.failures} failures)`);
        } else dbtConsole.error(`FAIL ${task.name} (${result.failures} failures)`);
        return {
          status: result.status,
          relationName: result.relationName,
          failures: result.failures,
          adapterResponse: result.adapterResponse,
          ...(result.failures > 0 ? { message: `${result.failures} failures` } : {}),
        };
      }
      const node = task;
      if (node.resourceType === "seed") {
        const relation = relationFor(node, profile);
        await executeResourceHooks({
          phase: "pre",
          project,
          profile,
          adapter,
          adapters: adaptersByType,
          discovered,
          node,
          ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
          which: args.command,
          fullRefresh: args.fullRefresh,
          ...(args.vars ? { variables: args.vars } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        });
        const stateCacheResult = await createSeedWithStateCache({
          args,
          ...(options.stateService ? { stateService: options.stateService } : {}),
          node,
          ...(stateNodeHashes.get(node.uniqueId) ? { nodeHash: stateNodeHashes.get(node.uniqueId)! } : {}),
          profile,
          project,
          adapter,
          relation,
          fullRefresh: args.fullRefresh,
          retrying: options.retrying === true,
          empty: args.empty,
          hasResourceHooks: hasConfiguredResourceHooks(node),
          create: () =>
            adapter.loadSeed({
              relation,
              filePath: path.resolve(node.rootPath, node.originalFilePath),
              config: node.config,
              empty: args.empty,
              fullRefresh: typeof node.config.fullRefresh === "boolean" ? node.config.fullRefresh : args.fullRefresh,
            }),
        });
        await executeResourceHooks({
          phase: "post",
          project,
          profile,
          adapter,
          adapters: adaptersByType,
          discovered,
          node,
          ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
          which: args.command,
          fullRefresh: args.fullRefresh,
          ...(args.vars ? { variables: args.vars } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        });
        await applyResourceLakeFormationTags({ adapter, node, relation });
        await applyResourceGrants({ adapter, profile, node, relation });
        await persistResourceDocs({ adapter, node, relation, project: project.config });
        dbtConsole.log(
          stateCacheResult.result === "reused"
            ? `OK reused ${adapter.renderRelation(relation)} from dbt State`
            : stateCacheResult.result === "cloned"
              ? `OK cloned ${adapter.renderRelation(relation)} from dbt State`
              : args.empty
                ? `OK created empty seed ${adapter.renderRelation(relation)}`
                : `OK loaded ${adapter.renderRelation(relation)}`,
        );
        return { status: "success", relationName: adapter.renderRelation(relation) };
      }
      if (node.resourceType === "snapshot") {
        const relation = relationFor(node, profile);
        await executeResourceHooks({
          phase: "pre",
          project,
          profile,
          adapter,
          adapters: adaptersByType,
          discovered,
          node,
          ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
          which: args.command,
          fullRefresh: args.fullRefresh,
          ...(args.vars ? { variables: args.vars } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        });
        const compiledCode = await renderForExecution(node, undefined, threadId);
        const stateCacheResult = await createSqlNodeWithStateCache({
          node,
          adapter,
          profile,
          relation,
          materialized: "snapshot",
          fullRefresh: args.fullRefresh,
          sql: compiledCode,
          create: () => adapter.createSnapshot({ relation, sql: compiledCode, config: node.config, nullSafeKeyEquality: projectNullSafeKeyEquality(project) }),
        });
        await executeResourceHooks({
          phase: "post",
          project,
          profile,
          adapter,
          adapters: adaptersByType,
          discovered,
          node,
          ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
          which: args.command,
          fullRefresh: args.fullRefresh,
          ...(args.vars ? { variables: args.vars } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        });
        await applyResourceLakeFormationTags({ adapter, node, relation });
        await applyResourceGrants({ adapter, profile, node, relation });
        await persistResourceDocs({ adapter, node, relation, project: project.config });
        dbtConsole.log(
          stateCacheResult.reused ? `OK reused ${adapter.renderRelation(relation)} from dbt State` : `OK snapshotted ${adapter.renderRelation(relation)}`,
        );
        snapshotCount += 1;
        return { status: "success", relationName: adapter.renderRelation(relation) };
      }
      if (node.resourceType === "function") {
        if (!node.functionMetadata)
          throw new DbtError(`Function ${node.uniqueId} is missing arguments or return metadata`, {
            code: "INVALID_FUNCTION",
            filePath: node.originalFilePath,
          });
        if (!adapter.createFunction) throw new DbtError(`${adapter.type} adapter does not implement user-defined functions`, { code: "UNSUPPORTED_FUNCTION" });
        const overloads = node.functionOverloads ?? [];
        if (overloads.length > 0) {
          const language = node.functionMetadata.language;
          const supportsOverloads = language === "sql" ? adapter.type === "snowflake" || adapter.type === "postgres" : adapter.type === "snowflake";
          if (!supportsOverloads)
            throw new DbtError(`${adapter.type} does not support ${language} function overloads`, {
              code: "UNSUPPORTED_FUNCTION_OVERLOAD",
              filePath: node.originalFilePath,
            });
        }
        const relation = relationFor(node, profile);
        await executeResourceHooks({
          phase: "pre",
          project,
          profile,
          adapter,
          adapters: adaptersByType,
          discovered,
          node,
          ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
          which: args.command,
          fullRefresh: args.fullRefresh,
          ...(args.vars ? { variables: args.vars } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        });
        const rootDefinedIn = path.posix.basename(node.path, path.extname(node.path));
        const definitions = [
          { definedIn: rootDefinedIn, metadata: node.functionMetadata, overload: undefined as (typeof overloads)[number] | undefined },
          ...overloads.map((overload) => ({ definedIn: overload.definedIn, metadata: overload.metadata, overload })),
        ];
        const retryStatuses = args.functionRetryStatuses?.[node.uniqueId];
        const previousStatusByName = new Map(retryStatuses?.map((entry) => [entry.definedIn, entry.status]));
        const functionOverloadStatuses: Array<{ defined_in: string; status: "success" | "error" }> = [];
        const functionErrors: unknown[] = [];
        for (const definition of definitions) {
          if (previousStatusByName.get(definition.definedIn) === "success") {
            functionOverloadStatuses.push({ defined_in: definition.definedIn, status: "success" });
            continue;
          }
          try {
            let body: string;
            let config = node.config;
            if (!definition.overload) {
              body = await renderForExecution(node, undefined, threadId);
              config = node.config;
            } else {
              const renderer = new TemplateRenderer({
                discovered,
                profile,
                adapter,
                ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
                ...(args.vars ? { variables: args.vars } : {}),
                ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
                execute: true,
                which: args.command,
                fullRefresh: args.fullRefresh,
                incrementalModels,
              });
              const rendered = await renderer.renderExecuting(node, definition.overload.rawCode);
              body = rendered.sql;
              config = { ...node.config, ...rendered.config };
              definition.overload.compiledCode = body;
              const compiledPath = path.resolve(project.root, project.config.targetPath, "compiled", node.packageName, "functions", definition.overload.path);
              await mkdir(path.dirname(compiledPath), { recursive: true });
              await writeFile(compiledPath, `${body}\n`, "utf8");
              const runPath = path.resolve(project.root, project.config.targetPath, "run", node.packageName, "functions", definition.overload.path);
              await mkdir(path.dirname(runPath), { recursive: true });
              await writeFile(runPath, `${body}\n`, "utf8");
            }
            await adapter.createFunction({ relation, body, metadata: definition.metadata, config, description: node.description });
            functionOverloadStatuses.push({ defined_in: definition.definedIn, status: "success" });
          } catch (error) {
            functionErrors.push(error);
            functionOverloadStatuses.push({ defined_in: definition.definedIn, status: "error" });
          }
        }
        if (functionErrors.length > 0) {
          const error = new DbtError(`${functionErrors.length} of ${definitions.length} overload definitions failed for function ${node.name}`, {
            code: "FUNCTION_BUILD_FAILED",
            filePath: node.originalFilePath,
            cause: functionErrors[0],
          }) as DbtError & { functionOverloadStatuses?: typeof functionOverloadStatuses };
          error.functionOverloadStatuses = functionOverloadStatuses;
          throw error;
        }
        try {
          await executeResourceHooks({
            phase: "post",
            project,
            profile,
            adapter,
            adapters: adaptersByType,
            discovered,
            node,
            ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
            which: args.command,
            fullRefresh: args.fullRefresh,
            ...(args.vars ? { variables: args.vars } : {}),
            ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
          });
        } catch (error) {
          const functionError = error as Error & { functionOverloadStatuses?: typeof functionOverloadStatuses };
          functionError.functionOverloadStatuses = functionOverloadStatuses;
          throw error;
        }
        dbtConsole.log(`OK created function ${adapter.renderRelation(relation)}`);
        functionCount += 1;
        return { status: "success", relationName: adapter.renderRelation(relation) };
      }
      if (node.resourceType !== "model") return { status: "no-op", relationName: null };
      const materialized = node.config.materialized ?? (node.language === "python" ? "table" : "view");
      validateModelContractConfiguration(node, materialized, adapter.type);
      if (materialized === "ephemeral") {
        await renderForExecution(node, undefined, threadId);
        return { status: "no-op", relationName: null };
      }
      const relation = relationFor(node, profile);
      const modelFullRefresh = typeof node.config.fullRefresh === "boolean" ? node.config.fullRefresh : args.fullRefresh;
      const materializationLookup = new TemplateRenderer({
        discovered,
        profile,
        adapter,
        adapters: adaptersByType,
        ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
        ...(args.vars ? { variables: args.vars } : {}),
        ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        execute: true,
        which: args.command,
        fullRefresh: modelFullRefresh,
        incrementalModels,
      });
      const customMaterializationMacro = node.language === "python" ? undefined : materializationLookup.materializationMacroName(node);
      if (!customMaterializationMacro) {
        await executeResourceHooks({
          phase: "pre",
          project,
          profile,
          adapter,
          adapters: adaptersByType,
          discovered,
          node,
          ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
          which: args.command,
          fullRefresh: modelFullRefresh,
          ...(args.vars ? { variables: args.vars } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        });
      }
      const incrementalStrategy = typeof node.config.incrementalStrategy === "string" ? node.config.incrementalStrategy : undefined;
      const builtinIncrementalStrategies = new Set(["append", "merge", "delete+insert", "insert_overwrite", "microbatch", "default", "legacy"]);
      const customMicrobatchMacro =
        incrementalStrategy === "microbatch" && !["bigquery", "spark"].includes(adapter.type)
          ? materializationLookup.incrementalStrategyMacroName(node, "microbatch")
          : undefined;
      const incrementalStrategyMacro =
        incrementalStrategy && (!builtinIncrementalStrategies.has(incrementalStrategy) || customMicrobatchMacro)
          ? (customMicrobatchMacro ?? materializationLookup.incrementalStrategyMacroName(node, incrementalStrategy))
          : undefined;
      const renderIncrementalStrategySql = incrementalStrategyMacro
        ? async (context: DbtIncrementalStrategyContext): Promise<string> => {
            const strategyRenderer = new TemplateRenderer({
              discovered,
              profile,
              adapter,
              adapters: adaptersByType,
              ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
              ...(args.vars ? { variables: args.vars } : {}),
              ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
              execute: true,
              disableEmptyRelationRewrite: true,
              which: args.command,
              fullRefresh: modelFullRefresh,
              incrementalModels,
              ...(context.microbatch ? { microbatch: context.microbatch } : {}),
              captureMacroReturn: true,
            });
            const targetRelation = new DbtRelation(context.targetRelation, { adapter, type: "table" });
            const tempRelation = new DbtRelation(context.tempRelation, {
              adapter,
              type: "table",
              renderedName: adapter.quote(context.tempRelation.identifier),
            });
            const argDict = {
              target_relation: targetRelation,
              temp_relation: tempRelation,
              unique_key: context.uniqueKey ?? null,
              dest_columns: context.destColumns.map((column) => new DbtColumn(column.name, column.type, (name) => adapter.quote(name))),
              incremental_predicates: context.incrementalPredicates,
            };
            const rendered = await strategyRenderer.renderExecuting(node, `{{ ${incrementalStrategyMacro}(arg_dict) }}`, {
              arg_dict: argDict,
              get_quoted_csv: (columns: unknown) => {
                if (!Array.isArray(columns))
                  throw new DbtError("get_quoted_csv requires a list of column names", { code: "INVALID_INCREMENTAL_CONFIG", filePath: node.originalFilePath });
                return columns
                  .map((column) => {
                    const name =
                      typeof column === "string"
                        ? column
                        : typeof column === "object" && column !== null && typeof (column as Record<string, unknown>).name === "string"
                          ? String((column as Record<string, unknown>).name)
                          : undefined;
                    if (name === undefined)
                      throw new DbtError("get_quoted_csv requires column names", { code: "INVALID_INCREMENTAL_CONFIG", filePath: node.originalFilePath });
                    return adapter.quote(name);
                  })
                  .join(", ");
              },
            });
            const sql = typeof rendered.nativeReturnValue === "string" ? rendered.nativeReturnValue : rendered.sql;
            if (!sql.trim())
              throw new DbtError(`Incremental strategy macro ${incrementalStrategyMacro} returned no SQL`, {
                code: "EMPTY_INCREMENTAL_STRATEGY_SQL",
                filePath: node.originalFilePath,
              });
            return sql.trim();
          }
        : undefined;
      if (node.language === "python") {
        if (materialized === "dynamic_table" || materialized === "interactive_table") {
          throw new DbtError(`Snowflake ${materialized} models require SQL model code`, {
            code: "UNSUPPORTED_PYTHON_MATERIALIZATION",
            filePath: node.originalFilePath,
          });
        }
        const supportsExternalPythonModel = materialized === "external" && adapter.type === "duckdb";
        if (materialized !== "table" && materialized !== "incremental" && !supportsExternalPythonModel) {
          throw new DbtError(
            `Python model ${node.name} requires table or incremental materialization${adapter.type === "duckdb" ? " or DuckDB external materialization" : ""}`,
            { code: "UNSUPPORTED_PYTHON_MATERIALIZATION", filePath: node.originalFilePath },
          );
        }
        if (!adapter.createPythonModel)
          throw new DbtError(`${adapter.type} does not provide a native Python model executor`, {
            code: "PYTHON_MODEL_EXECUTOR_UNAVAILABLE",
            filePath: node.originalFilePath,
          });
        const pointerRelation = latestVersionPointerRelation(node, relation, threadId);
        const outputRelation: RelationParts = { ...relation, identifier: `__dbt_python_${randomUUID().replaceAll("-", "")}` };
        const pythonRelations = pythonModelRelations(node);
        const isIncremental = materialized === "incremental" && !modelFullRefresh && (await adapter.relationExists(relation));
        let flightName: string | undefined;
        const configuredSubmission = typeof node.config.submission_method === "string" ? node.config.submission_method.trim().toLowerCase() : undefined;
        const flightProfile = profile.target.flights;
        const flightEnabledByDefault =
          typeof flightProfile === "object" &&
          flightProfile !== null &&
          !Array.isArray(flightProfile) &&
          (flightProfile as Record<string, unknown>).enabled_by_default === true;
        const useFlight = configuredSubmission === "flight" || (configuredSubmission === undefined && flightEnabledByDefault);
        if (adapter.type === "duckdb" && useFlight) {
          const macroName = ["duckdb__flight_name", "flight_name"].find((name) =>
            discovered.macroFiles.some((file) => new RegExp(`\\{%[-+]?\\s*macro\\s+${name}\\s*\\(`).test(file.source)),
          );
          if (macroName) {
            const parsedModelValues: Record<string, unknown> = {
              package_name: node.packageName,
              database: relation.database,
              schema: relation.schema,
              alias: relation.identifier,
              name: node.name,
              unique_id: node.uniqueId,
              config: node.config,
            };
            const parsedModel = Object.assign({ get: (key: string) => parsedModelValues[key] }, parsedModelValues);
            const flightNameRenderer = new TemplateRenderer({
              discovered,
              profile,
              adapter,
              adapters: adaptersByType,
              ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
              ...(args.vars ? { variables: args.vars } : {}),
              ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
              execute: true,
              which: args.command,
              fullRefresh: modelFullRefresh,
              incrementalModels,
              captureMacroReturn: true,
            });
            const renderedFlightName = await flightNameRenderer.renderExecuting(node, `{{ ${macroName}(parsed_model) }}`, { parsed_model: parsedModel });
            flightName = typeof renderedFlightName.nativeReturnValue === "string" ? renderedFlightName.nativeReturnValue.trim() : renderedFlightName.sql.trim();
          }
        }
        try {
          await adapter.createPythonModel({
            relation,
            outputRelation,
            modelPath: path.resolve(node.rootPath, node.originalFilePath),
            modelSourcePath: node.originalFilePath,
            modelUniqueId: node.uniqueId,
            modelPackageName: node.packageName,
            ...(runResults ? { modelInvocationId: runResults.invocationId } : {}),
            ...(flightName ? { flightName } : {}),
            code: node.rawCode,
            config: node.config,
            ...pythonRelations,
            isIncremental,
          });
          const compiledCode = `SELECT * FROM ${adapter.renderRelation(outputRelation)}`;
          const modelSqlHeader = executionModelSqlHeaderByKey.get(executionRenderKey(node, undefined, threadId));
          const modelSql = await prepareModelSqlForContract({
            adapter,
            node,
            relation,
            sql: compiledCode,
            ...(modelSqlHeader ? { sqlHeader: modelSqlHeader } : {}),
            materialized,
            fullRefresh: modelFullRefresh,
          });
          const modelContract = enforcedModelContract(node);
          await adapter.createModel({
            relation,
            sql: modelSql,
            materialized,
            ...(adapter.type === "clickhouse" ? { clickhouseManagedMaterializedViews } : {}),
            ...(modelSqlHeader ? { sqlHeader: modelSqlHeader } : {}),
            ...(adapter.type === "exasol" && (node.config.persistDocs?.relation || node.config.persistDocs?.columns)
              ? {
                  documentation: {
                    ...(node.config.persistDocs.relation ? { description: node.description } : {}),
                    ...(node.config.persistDocs.columns ? { columns: node.columns } : {}),
                  },
                }
              : {}),
            modelConfig:
              node.config.persistDocs?.relation === true && node.description.trim().length > 0
                ? { ...node.config, description: node.description }
                : node.config,
            nullSafeKeyEquality: projectNullSafeKeyEquality(project),
            ...(incrementalStrategy ? { incrementalStrategy } : {}),
            ...(renderIncrementalStrategySql ? { renderIncrementalStrategySql } : {}),
            ...(typeof node.config.onSchemaChange === "string" ? { onSchemaChange: node.config.onSchemaChange } : {}),
            ...(node.config.uniqueKey === undefined ? {} : { uniqueKey: node.config.uniqueKey as string | string[] }),
            fullRefresh: modelFullRefresh,
            ...(hasEnforcedModelContract(node.config) ? { contractEnforced: true } : {}),
            ...(modelContract ? { contract: modelContract } : {}),
          });
          await executeResourceHooks({
            phase: "post",
            project,
            profile,
            adapter,
            adapters: adaptersByType,
            discovered,
            node,
            ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
            which: args.command,
            fullRefresh: modelFullRefresh,
            ...(args.vars ? { variables: args.vars } : {}),
            ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
          });
          await applyResourceLakeFormationTags({ adapter, node, relation });
          await applyResourceGrants({ adapter, profile, node, relation });
          await persistResourceDocs({ adapter, node, relation, project: project.config });
          await createLatestVersionPointer(pointerRelation, relation);
          dbtConsole.log(`OK created ${adapter.renderRelation(relation)} (${materialized}, Python)`);
          modelCount += 1;
          return { status: "success", relationName: adapter.renderRelation(relation) };
        } finally {
          await adapter.dropRelation(outputRelation).catch(() => undefined);
        }
      }
      if (materialized === "incremental" && incrementalStrategy === "microbatch") {
        const eventTime = typeof node.config.eventTime === "string" ? node.config.eventTime.trim() : "";
        if (!eventTime)
          throw new DbtError(`Microbatch model ${node.uniqueId} requires event_time`, { code: "INVALID_MICROBATCH_CONFIG", filePath: node.originalFilePath });
        const resetTarget = modelFullRefresh;
        const retryBatches = options.retrying ? args.microbatchRetryBatches?.[node.uniqueId] : undefined;
        const microbatchStart = args.sampleWindow?.eventTimeStart ?? args.eventTimeStart;
        const microbatchEnd = args.sampleWindow?.eventTimeEnd ?? args.eventTimeEnd;
        let checkpoint: unknown;
        if (!retryBatches && !resetTarget && microbatchStart === undefined && (await adapter.relationExists(relation))) {
          const partitionValue = node.config.partitionBy ?? node.config.partition_by;
          const partition =
            typeof partitionValue === "object" && partitionValue !== null && !Array.isArray(partitionValue) ? (partitionValue as Record<string, unknown>) : {};
          const checkpointColumn =
            adapter.type === "bigquery" &&
            (partition.time_ingestion_partitioning === true || partition.timeIngestionPartitioning === true) &&
            typeof partition.field === "string" &&
            partition.field.toLowerCase() === eventTime.toLowerCase()
              ? "_PARTITIONTIME"
              : eventTime;
          if (checkpointColumn !== "_PARTITIONTIME") {
            const targetColumns = await adapter.getColumnsInRelation(relation);
            if (!targetColumns.some((column) => column.name.toLowerCase() === eventTime.toLowerCase())) {
              throw new DbtError(`Microbatch event_time ${JSON.stringify(eventTime)} does not exist in the target table`, {
                code: "INVALID_INCREMENTAL_CONFIG",
                filePath: node.originalFilePath,
              });
            }
          }
          const checkpointResult = await adapter.execute(`SELECT MAX(${adapter.quote(checkpointColumn)}) FROM ${adapter.renderRelation(relation)}`, {
            fetch: true,
          });
          checkpoint = checkpointResult.rows[0]?.[0];
        }
        const windows =
          retryBatches ??
          buildMicrobatchWindows({
            batchSize: node.config.batchSize,
            begin: node.config.begin,
            lookback: node.config.lookback,
            checkpoint,
            ...(microbatchStart === undefined ? {} : { eventTimeStart: microbatchStart }),
            ...(microbatchEnd === undefined ? {} : { eventTimeEnd: microbatchEnd }),
          });
        type MicrobatchWindow = (typeof windows)[number];
        const configuredConcurrency = Object.hasOwn(node.config, "concurrentBatches") ? node.config.concurrentBatches : node.config.concurrent_batches;
        if (configuredConcurrency !== undefined && typeof configuredConcurrency !== "boolean") {
          throw new DbtError("concurrent_batches must be a boolean", { code: "INVALID_MICROBATCH_CONFIG", filePath: node.originalFilePath });
        }
        const adapterSupportsMicrobatchConcurrency = adapter.supportsMicrobatchConcurrency === true && Boolean(adapter.withMicrobatchExecutionContext);
        const adapterBatchLimit = microbatchConcurrency(profile, adapter);
        const concurrencyEnabled =
          configuredConcurrency === true || (configuredConcurrency === undefined && adapterBatchLimit > 1 && !microbatchModelUsesThis(node, discovered));
        if (configuredConcurrency === true && !adapterSupportsMicrobatchConcurrency && windows.length > 2) {
          emitDbtWarningOnce(
            "ConcurrentMicrobatchExecutionUnsupported",
            `The ${adapter.type} adapter cannot run microbatches concurrently; this model will run sequentially.`,
            `WARN The ${adapter.type} adapter cannot run microbatches concurrently; this model will run sequentially.`,
          );
        }
        const useConcurrentBatches = concurrencyEnabled && adapterBatchLimit > 1 && windows.length > 2;
        const failedBatches: DbtMicrobatchExecution[] = [];
        let firstBatchError: unknown;
        let pointerResolved = false;
        let pointerRelation: RelationParts | undefined;
        const batchForWindow = (window: MicrobatchWindow): DbtMicrobatchExecution => ({
          id: window.id,
          index: window.index,
          total: window.total,
          eventTime,
          eventTimeStart: window.eventTimeStart,
          eventTimeEnd: window.eventTimeEnd,
        });
        const recordBatchFailure = (batch: DbtMicrobatchExecution, error: unknown): void => {
          if (error instanceof DbtError && ["DBT1005", "INVALID_MODEL_VERSION", "INVALID_LATEST_VERSION_POINTER_ALIAS"].includes(error.code)) throw error;
          failedBatches.push(batch);
          firstBatchError ??= error;
          writeCliError(`ERROR ${node.name} batch ${batch.id}: ${error instanceof Error ? error.message : String(error)}`);
        };
        const prepareBatch = async (
          window: MicrobatchWindow,
          batchThreadId: string,
        ): Promise<{
          batch: DbtMicrobatchExecution;
          batchNode: DbtNode;
          compiledCode?: string;
          error?: unknown;
        }> => {
          const batch = batchForWindow(window);
          const batchNode: DbtNode = {
            ...node,
            config: { ...(node.unrenderedConfig ?? node.config) },
            tags: [...node.tags],
          };
          dbtConsole.log(`RUN ${node.name} batch ${batch.id} (${batch.index + 1}/${batch.total})`);
          try {
            const compiledCode = await withQueryCommentContext(adapter, batchNode, batchThreadId, () =>
              renderForExecution(batchNode, batch, batchThreadId, useConcurrentBatches),
            );
            node.config = batchNode.config;
            node.tags = batchNode.tags;
            node.compiledCode = compiledCode;
            if (!pointerResolved) {
              pointerRelation = latestVersionPointerRelation(node, relation, batchThreadId);
              pointerResolved = true;
            }
            return { batch, batchNode, compiledCode };
          } catch (error) {
            return { batch, batchNode, error };
          }
        };
        const executePreparedBatch = async (
          prepared: { batch: DbtMicrobatchExecution; batchNode: DbtNode; compiledCode: string },
          batchThreadId: string,
          concurrent: boolean,
        ): Promise<{ batch: DbtMicrobatchExecution; error?: unknown }> => {
          const { batch, batchNode, compiledCode } = prepared;
          const execute = async (): Promise<void> => {
            const batchFullRefresh = resetTarget && batch.index === 0;
            const modelSqlHeader = executionModelSqlHeaderByKey.get(executionRenderKey(batchNode, batch, batchThreadId));
            const modelSql = await prepareModelSqlForContract({
              adapter,
              node: batchNode,
              relation,
              sql: compiledCode,
              ...(modelSqlHeader ? { sqlHeader: modelSqlHeader } : {}),
              materialized,
              fullRefresh: batchFullRefresh,
            });
            const modelContract = enforcedModelContract(batchNode);
            await adapter.createModel({
              relation,
              sql: modelSql,
              materialized,
              ...(adapter.type === "clickhouse" ? { clickhouseManagedMaterializedViews } : {}),
              ...(modelSqlHeader ? { sqlHeader: modelSqlHeader } : {}),
              modelConfig: batchNode.config,
              nullSafeKeyEquality: projectNullSafeKeyEquality(project),
              incrementalStrategy,
              ...(renderIncrementalStrategySql ? { renderIncrementalStrategySql } : {}),
              ...(typeof batchNode.config.onSchemaChange === "string" ? { onSchemaChange: batchNode.config.onSchemaChange } : {}),
              ...(batchNode.config.uniqueKey === undefined ? {} : { uniqueKey: batchNode.config.uniqueKey as string | string[] }),
              fullRefresh: batchFullRefresh,
              microbatch: batch,
              ...(hasEnforcedModelContract(batchNode.config) ? { contractEnforced: true } : {}),
              ...(modelContract ? { contract: modelContract } : {}),
            });
          };
          try {
            await withQueryCommentContext(adapter, batchNode, batchThreadId, async () => {
              if (concurrent && adapter.withMicrobatchExecutionContext) await adapter.withMicrobatchExecutionContext(execute);
              else await execute();
            });
            return { batch };
          } catch (error) {
            return { batch, error };
          }
        };
        const executeSequentialWindow = async (windowPosition: number): Promise<boolean> => {
          const window = windows[windowPosition];
          if (!window) return true;
          const prepared = await prepareBatch(window, threadId);
          if (prepared.error !== undefined) {
            recordBatchFailure(prepared.batch, prepared.error);
            return false;
          }
          const outcome = await executePreparedBatch(
            { batch: prepared.batch, batchNode: prepared.batchNode, compiledCode: prepared.compiledCode ?? "" },
            threadId,
            false,
          );
          if (outcome.error !== undefined) {
            recordBatchFailure(outcome.batch, outcome.error);
            return false;
          }
          return true;
        };

        if (!useConcurrentBatches) {
          for (const [windowPosition] of windows.entries()) {
            const succeeded = await executeSequentialWindow(windowPosition);
            if (!succeeded && resetTarget) {
              failedBatches.push(...windows.slice(windowPosition + 1).map(batchForWindow));
              break;
            }
          }
        } else {
          const lastPosition = windows.length - 1;
          const firstSucceeded = await executeSequentialWindow(0);
          if (!firstSucceeded && resetTarget) {
            failedBatches.push(...windows.slice(1).map(batchForWindow));
          } else {
            for (let start = 1; start < lastPosition; start += adapterBatchLimit) {
              const positions = Array.from({ length: Math.min(adapterBatchLimit, lastPosition - start) }, (_unused, offset) => start + offset);
              const preparedBatches: Array<{ batch: DbtMicrobatchExecution; batchNode: DbtNode; compiledCode: string; threadId: string }> = [];
              for (const [slot, windowPosition] of positions.entries()) {
                const window = windows[windowPosition];
                if (!window) continue;
                const batchThreadId = `Thread-${slot + 1}`;
                const prepared = await prepareBatch(window, batchThreadId);
                if (prepared.error !== undefined) {
                  recordBatchFailure(prepared.batch, prepared.error);
                  continue;
                }
                preparedBatches.push({
                  batch: prepared.batch,
                  batchNode: prepared.batchNode,
                  compiledCode: prepared.compiledCode ?? "",
                  threadId: batchThreadId,
                });
              }
              const outcomes = await Promise.all(preparedBatches.map((prepared) => executePreparedBatch(prepared, prepared.threadId, true)));
              for (const outcome of outcomes) if (outcome.error !== undefined) recordBatchFailure(outcome.batch, outcome.error);
            }
            if (lastPosition > 0) await executeSequentialWindow(lastPosition);
          }
        }
        failedBatches.sort((left, right) => windows.findIndex((window) => window.id === left.id) - windows.findIndex((window) => window.id === right.id));
        if (failedBatches.length > 0) {
          const error = new DbtError(`${failedBatches.length} microbatch(es) require retry for ${node.name}`, {
            code: "MICROBATCH_FAILED",
            filePath: node.originalFilePath,
            cause: firstBatchError,
          });
          Object.assign(error, { microbatchFailedBatches: failedBatches });
          throw error;
        }
        await executeResourceHooks({
          phase: "post",
          project,
          profile,
          adapter,
          adapters: adaptersByType,
          discovered,
          node,
          ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
          which: args.command,
          fullRefresh: modelFullRefresh,
          ...(args.vars ? { variables: args.vars } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
        });
        await applyResourceLakeFormationTags({ adapter, node, relation });
        await applyResourceGrants({ adapter, profile, node, relation });
        await persistResourceDocs({ adapter, node, relation, project: project.config });
        await createLatestVersionPointer(pointerRelation, relation);
        dbtConsole.log(`OK created ${adapter.renderRelation(relation)} (${materialized}, ${windows.length} batches)`);
        modelCount += 1;
        return { status: "success", relationName: adapter.renderRelation(relation) };
      }
      const compiledCode = await renderForExecution(node, undefined, threadId);
      const pointerRelation = latestVersionPointerRelation(node, relation, threadId);
      const modelSqlHeader = executionModelSqlHeaderByKey.get(executionRenderKey(node, undefined, threadId));
      const modelSql = await prepareModelSqlForContract({
        adapter,
        node,
        relation,
        sql: compiledCode,
        ...(modelSqlHeader ? { sqlHeader: modelSqlHeader } : {}),
        materialized,
        fullRefresh: modelFullRefresh,
      });
      if (customMaterializationMacro) {
        const existingMetadata = await adapter.getRelationMetadata(relation);
        const targetRelationType = materialized === "table_function" ? "view" : materialized;
        const targetRelation = new DbtRelation(relation, { adapter, type: targetRelationType });
        const existingRelation = existingMetadata ? new DbtRelation(relation, { adapter, type: existingMetadata.type }) : null;
        const materializationRenderer = new TemplateRenderer({
          discovered,
          profile,
          adapter,
          adapters: adaptersByType,
          ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
          ...(args.vars ? { variables: args.vars } : {}),
          ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
          execute: true,
          disableEmptyRelationRewrite: true,
          which: args.command,
          fullRefresh: modelFullRefresh,
          incrementalModels,
          captureMacroReturn: true,
        });
        const executeCustomMaterialization = async (): Promise<void> => {
          try {
            const preHooks = node.config.preHook ?? node.config.pre_hook ?? node.config["pre-hook"] ?? [];
            const postHooks = node.config.postHook ?? node.config.post_hook ?? node.config["post-hook"] ?? [];
            const materializationResult = await materializationRenderer.renderExecuting(node, `{{ ${customMaterializationMacro}() }}`, {
              sql: modelSql,
              target_relation: targetRelation,
              existing_relation: existingRelation,
              pre_hooks: preHooks,
              post_hooks: postHooks,
            });
            materializationRenderer.registerMaterializationRelations(materializationResult.nativeReturnValue, targetRelation);
            await materializationRenderer.commitOpenTransaction();
          } catch (error) {
            await adapter.rollbackTransaction?.().catch(() => undefined);
            throw error;
          }
        };
        if (adapter.withExecutionContext) await adapter.withExecutionContext(executeCustomMaterialization);
        else await executeCustomMaterialization();
        await applyResourceLakeFormationTags({ adapter, node, relation });
        await applyResourceGrants({ adapter, profile, node, relation });
        await persistResourceDocs({ adapter, node, relation, project: project.config });
        await createLatestVersionPointer(pointerRelation, relation);
        dbtConsole.log(`OK created ${adapter.renderRelation(relation)} (${materialized}, custom materialization)`);
        modelCount += 1;
        return { status: "success", relationName: adapter.renderRelation(relation) };
      }
      const modelContract = enforcedModelContract(node);
      const stateCacheResult = await createSqlNodeWithStateCache({
        node,
        adapter,
        profile,
        relation,
        materialized,
        fullRefresh: modelFullRefresh,
        sql: modelSql,
        ...(incrementalStrategy ? { incrementalStrategy } : {}),
        create: () =>
          adapter.createModel({
            relation,
            sql: modelSql,
            materialized,
            ...(adapter.type === "clickhouse" ? { clickhouseManagedMaterializedViews } : {}),
            ...(modelSqlHeader ? { sqlHeader: modelSqlHeader } : {}),
            ...(adapter.type === "exasol" && (node.config.persistDocs?.relation || node.config.persistDocs?.columns)
              ? {
                  documentation: {
                    ...(node.config.persistDocs.relation ? { description: node.description } : {}),
                    ...(node.config.persistDocs.columns ? { columns: node.columns } : {}),
                  },
                }
              : {}),
            modelConfig:
              node.config.persistDocs?.relation === true && node.description.trim().length > 0
                ? { ...node.config, description: node.description }
                : node.config,
            nullSafeKeyEquality: projectNullSafeKeyEquality(project),
            ...(incrementalStrategy ? { incrementalStrategy } : {}),
            ...(renderIncrementalStrategySql ? { renderIncrementalStrategySql } : {}),
            ...(typeof node.config.onSchemaChange === "string" ? { onSchemaChange: node.config.onSchemaChange } : {}),
            ...(node.config.uniqueKey === undefined ? {} : { uniqueKey: node.config.uniqueKey as string | string[] }),
            fullRefresh: modelFullRefresh,
            ...(hasEnforcedModelContract(node.config) ? { contractEnforced: true } : {}),
            ...(modelContract ? { contract: modelContract } : {}),
            ...(projectSnowflakeDefaultTransientDynamicTables(project, args.userSettingsFlags) ? { snowflakeDefaultTransientDynamicTables: true } : {}),
          }),
      });
      await executeResourceHooks({
        phase: "post",
        project,
        profile,
        adapter,
        adapters: adaptersByType,
        discovered,
        node,
        ...stateRenderingOptions(args, compiledIds, selectedIds, threadId),
        which: args.command,
        fullRefresh: modelFullRefresh,
        ...(args.vars ? { variables: args.vars } : {}),
        ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
      });
      await applyResourceLakeFormationTags({ adapter, node, relation });
      await applyResourceGrants({ adapter, profile, node, relation });
      if (adapter.type === "clickhouse" && (materialized === "distributed_table" || materialized === "distributed_incremental")) {
        await applyResourceGrants({ adapter, profile, node, relation: clickhouseDistributedLocalRelation(relation, profile) });
      }
      await persistResourceDocs({ adapter, node, relation, project: project.config });
      await createLatestVersionPointer(pointerRelation, relation);
      if (!stateCacheResult.reused) dbtConsole.log(`OK created ${adapter.renderRelation(relation)} (${materialized})`);
      modelCount += 1;
      return { status: "success", relationName: adapter.renderRelation(relation) };
    };

    let failFastTriggered = false;
    while (pendingNodes.size > 0) {
      if (options.isCancellationRequested?.() === true) {
        for (const uniqueId of pendingNodes) {
          const node = scheduledNodes.get(uniqueId);
          if (!node) continue;
          const skippedAt = new Date();
          runResults?.add(
            makeRunResultEntry({
              status: "skipped",
              uniqueId: node.uniqueId,
              startedAt: skippedAt,
              completedAt: skippedAt,
              compiledCode: taskCompiledCode(node),
              relationName: taskRelationName(node),
              message: "Skipped because the command was interrupted",
            }),
          );
        }
        pendingNodes.clear();
        break;
      }
      let skippedAny = false;
      for (const uniqueId of pendingNodes) {
        const node = scheduledNodes.get(uniqueId);
        if (!node) continue;
        const failedParent = [...(taskDependencies.get(uniqueId) ?? [])]
          .map((dependency) => scheduledNodes.get(dependency))
          .find((parent) => {
            if (!parent) return false;
            const state = nodeStates.get(parent.uniqueId);
            return state === "skipped" || (state === "failed" && !continuesAfterFailure(parent));
          });
        if (!failedParent) continue;
        pendingNodes.delete(uniqueId);
        nodeStates.set(uniqueId, "skipped");
        dbtConsole.log(`SKIP ${node.resourceType} ${node.name} because ${failedParent.name} did not complete`);
        const skippedAt = new Date();
        runResults?.add(
          makeRunResultEntry({
            status: "skipped",
            uniqueId: node.uniqueId,
            startedAt: skippedAt,
            completedAt: skippedAt,
            compiledCode: taskCompiledCode(node),
            relationName: taskRelationName(node),
            message: `Skipped because ${failedParent.name} did not complete`,
          }),
        );
        skippedAny = true;
      }

      const unitTestPhasePending = isBuild && unitTestNodes.some((unitTest) => pendingNodes.has(unitTest.uniqueId));
      const readyCandidates = [...pendingNodes]
        .map((uniqueId) => scheduledNodes.get(uniqueId))
        .filter((node): node is BuildTask => node !== undefined)
        .filter((node) => !unitTestPhasePending || node.resourceType === "unit_test")
        .filter((node) =>
          [...(taskDependencies.get(node.uniqueId) ?? [])].every((dependency) => {
            const parent = scheduledNodes.get(dependency);
            if (!parent) return true;
            const state = nodeStates.get(dependency);
            return state === "succeeded" || (state === "failed" && continuesAfterFailure(parent));
          }),
        );
      const readyNodes: BuildTask[] = [];
      const activeByAdapter = new Map<string, number>();
      const globalConcurrency = profile.threads > 0 ? profile.threads : executionThreadLimit(profile, adapter);
      for (const candidate of readyCandidates) {
        const context = adapterContextForTask(candidate);
        const active = activeByAdapter.get(context.adapterType) ?? 0;
        if (active >= executionConcurrency(context.profile, context.adapter)) continue;
        readyNodes.push(candidate);
        activeByAdapter.set(context.adapterType, active + 1);
        if (readyNodes.length >= globalConcurrency) break;
      }

      if (readyNodes.length === 0) {
        if (pendingNodes.size === 0) break;
        if (skippedAny) continue;
        throw new DbtError(`The selected build resources could not be scheduled: ${[...pendingNodes].join(", ")}`, { code: "BUILD_SCHEDULING_FAILED" });
      }

      const outcomes = await Promise.all(
        readyNodes.map(async (node, index) => {
          const startedAt = new Date();
          const threadId = `Thread-${index + 1}`;
          try {
            const context = adapterContextForTask(node);
            const result = await withQueryCommentContext(context.adapter, node.resourceType === "unit_test" ? null : node, threadId, () =>
              withAdapterExecutionContext(context.adapter, () => buildNode(node, threadId)),
            );
            return { node, result, startedAt, completedAt: new Date(), threadId: executionThreadIds.get(node.uniqueId) ?? threadId, succeeded: true as const };
          } catch (error) {
            return { node, startedAt, completedAt: new Date(), threadId: executionThreadIds.get(node.uniqueId) ?? threadId, succeeded: false as const, error };
          }
        }),
      );
      for (const outcome of outcomes) {
        pendingNodes.delete(outcome.node.uniqueId);
        if (outcome.succeeded) {
          const resultStatus = outcome.result.status;
          const timings = outcome.result.timings ?? taskTimings(outcome.node, outcome.completedAt);
          const testFailed = resultStatus === "fail";
          if (failFast && testFailed) failFastTriggered = true;
          if (resultStatus === "pass") testResult.passed += 1;
          else if (resultStatus === "warn") testResult.warned += 1;
          else if (testFailed) testResult.failed += 1;
          nodeStates.set(outcome.node.uniqueId, testFailed ? "failed" : "succeeded");
          runResults?.add(
            makeRunResultEntry({
              status: resultStatus,
              uniqueId: outcome.node.uniqueId,
              startedAt: outcome.startedAt,
              completedAt: outcome.completedAt,
              threadId: outcome.threadId,
              compiledCode: taskCompiledCode(outcome.node),
              relationName: outcome.result.relationName,
              ...(timings ? { timings } : {}),
              ...(outcome.result.failures === undefined ? {} : { failures: outcome.result.failures }),
              ...(outcome.result.adapterResponse === undefined ? {} : { adapterResponse: outcome.result.adapterResponse }),
              ...(outcome.result.message === undefined ? {} : { message: outcome.result.message }),
            }),
          );
        } else {
          if (failFast) failFastTriggered = true;
          nodeStates.set(outcome.node.uniqueId, "failed");
          const isTest = outcome.node.resourceType === "test" || outcome.node.resourceType === "unit_test";
          if (isTest) testResult.failed += 1;
          else {
            buildFailed = true;
            firstBuildError ??= outcome.error;
          }
          const failedBatchDetails =
            typeof outcome.error === "object" && outcome.error !== null
              ? (outcome.error as { microbatchFailedBatches?: unknown }).microbatchFailedBatches
              : undefined;
          const failedFunctionStatuses =
            typeof outcome.error === "object" && outcome.error !== null
              ? (outcome.error as { functionOverloadStatuses?: unknown }).functionOverloadStatuses
              : undefined;
          const hasFunctionSuccess =
            Array.isArray(failedFunctionStatuses) &&
            failedFunctionStatuses.some(
              (entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry) && (entry as Record<string, unknown>).status === "success",
            );
          const hasFunctionFailure =
            Array.isArray(failedFunctionStatuses) &&
            failedFunctionStatuses.some(
              (entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry) && (entry as Record<string, unknown>).status === "error",
            );
          const adapterResponse: Record<string, unknown> = {
            ...(Array.isArray(failedBatchDetails) ? { microbatch_failed_batches: failedBatchDetails } : {}),
            ...(Array.isArray(failedFunctionStatuses) ? { function_overload_statuses: failedFunctionStatuses } : {}),
          };
          const timings = taskTimings(outcome.node, outcome.completedAt);
          runResults?.add(
            makeRunResultEntry({
              status: hasFunctionSuccess && hasFunctionFailure ? "partial success" : "error",
              uniqueId: outcome.node.uniqueId,
              startedAt: outcome.startedAt,
              completedAt: outcome.completedAt,
              threadId: outcome.threadId,
              compiledCode: taskCompiledCode(outcome.node),
              relationName: taskRelationName(outcome.node),
              ...(timings ? { timings } : {}),
              message: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
              ...(Object.keys(adapterResponse).length > 0 ? { adapterResponse } : {}),
            }),
          );
          writeCliError(
            `ERROR ${outcome.node.resourceType} ${outcome.node.name}: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`,
          );
        }
      }
      if (options.isCancellationRequested?.() === true) failFastTriggered = true;
      if (failFastTriggered) {
        const skipReason = options.isCancellationRequested?.() === true ? "the command was interrupted" : "fail-fast stopped execution";
        for (const uniqueId of pendingNodes) {
          const node = scheduledNodes.get(uniqueId);
          if (!node) continue;
          const skippedAt = new Date();
          dbtConsole.log(`SKIP ${node.resourceType} ${node.name} because ${skipReason}`);
          runResults?.add(
            makeRunResultEntry({
              status: "skipped",
              uniqueId: node.uniqueId,
              startedAt: skippedAt,
              completedAt: skippedAt,
              compiledCode: taskCompiledCode(node),
              relationName: taskRelationName(node),
              message: `Skipped because ${skipReason}`,
            }),
          );
        }
        pendingNodes.clear();
        break;
      }
    }
    for (const savedQuery of savedQueriesToExport) {
      const startedAt = new Date();
      const threadId = "Thread-1";
      const ancestors = selectionGraph.ancestors([savedQuery.uniqueId]);
      const failedAncestor = [...ancestors]
        .map((uniqueId) => scheduledNodes.get(uniqueId))
        .find((parent) => {
          if (!parent) return false;
          const state = nodeStates.get(parent.uniqueId);
          return state === "skipped" || (state === "failed" && !continuesAfterFailure(parent));
        });
      const interrupted = options.isCancellationRequested?.() === true;
      if (interrupted || failFastTriggered || failedAncestor) {
        const reason = interrupted
          ? "the command was interrupted"
          : failFastTriggered
            ? "fail-fast stopped execution"
            : `${failedAncestor!.name} did not complete`;
        dbtConsole.log(`SKIP saved_query ${savedQuery.name} because ${reason}`);
        runResults?.add(
          makeRunResultEntry({
            status: "skipped",
            uniqueId: savedQuery.uniqueId,
            startedAt,
            completedAt: new Date(),
            threadId,
            message: `Skipped because ${reason}`,
          }),
        );
        continue;
      }

      let compiledCode: string | undefined;
      const relationNames: string[] = [];
      try {
        const context = adapterContextForSavedQuery(savedQuery);
        const plan = planMetricFlowQuery(savedQueryRequest(savedQuery, {}), discovered, context.adapter);
        compiledCode = plan.sql;
        const schemaRenderer = new TemplateRenderer({
          discovered,
          profile: context.profile,
          adapter: context.adapter,
          adapters: adaptersByType,
          ...(args.vars ? { variables: args.vars } : {}),
          runtimeFlags: runtimeFlagsForCli(args),
          execute: false,
          which: "build",
        });
        const queryAncestors = selectionGraph.ancestors([savedQuery.uniqueId]);
        const semanticModel = discovered.semanticModels.find((candidate) => queryAncestors.has(candidate.uniqueId));
        const sourceModel = semanticModel
          ? discovered.nodes.find((candidate) => candidate.uniqueId === semanticModel.modelUniqueId && candidate.resourceType === "model")
          : undefined;
        const schemaNode: DbtNode | undefined = sourceModel
          ? {
              ...sourceModel,
              name: savedQuery.name,
              uniqueId: savedQuery.uniqueId,
              resourceType: "model",
              packageName: savedQuery.packageName,
              path: savedQuery.path,
              originalFilePath: savedQuery.originalFilePath,
              rootPath: savedQuery.rootPath,
              fqn: savedQuery.fqn,
              alias: savedQuery.name,
              config: { ...sourceModel.config, ...savedQuery.config },
            }
          : undefined;

        for (const exportDefinition of savedQuery.exports) {
          const exportConfig = exportDefinition.config;
          const schemaValue = exportConfig.schema_name ?? exportConfig.schema ?? savedQuery.config.schema;
          const customSchema = typeof schemaValue === "string" ? schemaValue : undefined;
          const schema = schemaNode
            ? schemaRenderer.renderSchemaName(schemaNode, customSchema, context.profile.schema)
            : customSchema?.trim()
              ? `${context.profile.schema}_${customSchema.trim()}`
              : context.profile.schema;
          const database = typeof savedQuery.config.database === "string" ? savedQuery.config.database : (context.profile.database ?? null);
          const alias = typeof exportConfig.alias === "string" && exportConfig.alias.trim().length > 0 ? exportConfig.alias.trim() : exportDefinition.name;
          const relation = { database, schema, identifier: alias };
          const materialized = (exportConfig.export_as ?? savedQuery.config.export_as) === "table" ? "table" : "view";
          await withQueryCommentContext(context.adapter, null, threadId, () =>
            withAdapterExecutionContext(context.adapter, async () => {
              await context.adapter.createSchema(schema);
              await context.adapter.createModel({ relation, sql: plan.sql, materialized, fullRefresh: true });
            }),
          );
          const relationName = context.adapter.renderRelation(relation);
          relationNames.push(relationName);
          dbtConsole.log(`OK exported saved query ${savedQuery.name} (${materialized}) ${relationName}`);
        }
        runResults?.add(
          makeRunResultEntry({
            status: "success",
            uniqueId: savedQuery.uniqueId,
            startedAt,
            completedAt: new Date(),
            threadId,
            compiledCode,
            relationName: relationNames.join(", "),
          }),
        );
      } catch (error) {
        buildFailed = true;
        firstBuildError ??= error;
        if (failFast) failFastTriggered = true;
        const completedAt = new Date();
        const message = error instanceof Error ? error.message : String(error);
        writeCliError(`ERROR saved_query ${savedQuery.name}: ${message}`);
        runResults?.add(
          makeRunResultEntry({
            status: "error",
            uniqueId: savedQuery.uniqueId,
            startedAt,
            completedAt,
            threadId,
            ...(compiledCode === undefined ? {} : { compiledCode }),
            relationName: relationNames.join(", "),
            message,
          }),
        );
      }
    }
    const finalManifest = buildManifest(discovered, {
      adapterType: profile.adapterType,
      ...(profile.database === undefined ? {} : { targetDatabase: profile.database }),
      targetSchema: profile.schema,
      ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
    });
    if (writeJsonEnabled(args, project, profile)) {
      await writeFile(manifestPath, `${JSON.stringify(finalManifest, null, 2)}\n`, "utf8");
    }
    if (buildFailed) throw firstBuildError;
  } finally {
    try {
      for (const nodeAdapter of ownedAdapters.reverse()) await nodeAdapter.close();
    } finally {
      await adapter.close();
    }
  }
  return { modelCount, functionCount, snapshotCount, manifestPath, testResult };
}

export async function cloneSelectedModels(options: {
  args: CliArguments;
  project: DbtProject;
  profile: DbtProfile;
  adapter: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  runResults: RunResultsCollector;
  isCancellationRequested?: () => boolean;
}): Promise<number> {
  const { args, project, profile, adapter, discovered, runResults } = options;
  const failFast = shouldFailFast(args, project);
  if (!args.stateDirectory || !args.stateRelations) throw new DbtError("clone requires --state with a manifest or artifact directory", { code: "CLI_USAGE" });
  const requestedTypes = resourceTypeValues(args.resourceType);
  if (requestedTypes.some((resourceType) => resourceType !== "model")) {
    throw new DbtError("clone selects model resources", { code: "CLI_USAGE" });
  }
  const selectedTypes = resourceTypes(args, ["model"]);
  const graph = new DependencyGraph<GraphResource>([
    ...discovered.nodes,
    ...discovered.sources,
    ...discovered.unitTests,
    ...discovered.exposures,
    ...discovered.semanticModels,
    ...discovered.metrics,
    ...discovered.savedQueries,
  ]);
  const selectedIds = graph.select(args.select ?? "", args.exclude, selectedTypes ?? ["model"], args.stateSelectors, args.namedSelectors);
  const selectedModels = graph.topologicalSort(selectedIds).filter((node): node is DbtNode => node.resourceType === "model");
  await parseProject({
    discovered,
    project,
    profile,
    adapter,
    ...(args.vars ? { variables: args.vars } : {}),
    fullRefresh: args.fullRefresh,
    failFast,
    which: args.command,
    runtimeFlags: runtimeFlagsForCli(args),
    invocationId: runResults.invocationId,
    invocationStartedAt: runResults.startedAt,
  });
  if (selectedModels.length === 0) {
    dbtConsole.log("No models selected for clone");
    return 0;
  }

  await adapter.connect(profile, discovered.catalogs);
  let cloned = 0;
  let firstError: unknown;
  let nextIndex = 0;
  let stopScheduling = false;
  const processedIds = new Set<string>();
  let activeWorkers = 0;
  const waitingWorkers: Array<() => void> = [];
  const wakeWaitingWorkers = (): void => {
    for (const wake of waitingWorkers.splice(0)) wake();
  };
  const takeNextNode = async (): Promise<DbtNode | undefined> => {
    while (
      !stopScheduling &&
      !(options.isCancellationRequested?.() === true) &&
      nextIndex < selectedModels.length &&
      activeWorkers >= executionConcurrency(profile, adapter)
    ) {
      await new Promise<void>((resolve) => waitingWorkers.push(resolve));
    }
    if (stopScheduling || options.isCancellationRequested?.() === true || nextIndex >= selectedModels.length) return undefined;
    const node = selectedModels[nextIndex++];
    if (!node) return undefined;
    activeWorkers += 1;
    return node;
  };
  const worker = async (workerIndex: number): Promise<void> => {
    const threadId = `Thread-${workerIndex + 1}`;
    while (true) {
      const node = await takeNextNode();
      if (!node) return;
      processedIds.add(node.uniqueId);
      const startedAt = new Date();
      const targetRelation = relationFor(node, profile);
      const targetName = adapter.renderRelation(targetRelation);
      const stateRelation = args.stateRelations?.get(node.uniqueId);
      try {
        if (!stateRelation || node.config.materialized === "ephemeral") {
          dbtConsole.log(`SKIP ${node.name} because it has no relation in the state manifest`);
          runResults.add(
            makeRunResultEntry({ status: "no-op", uniqueId: node.uniqueId, startedAt, completedAt: new Date(), compiledCode: null, relationName: targetName }),
          );
          continue;
        }
        if (node.config.materialized === "metric_view" || stateRelation.type === "metric_view") {
          dbtConsole.log(`SKIP ${node.name} because metric views are not clone candidates`);
          runResults.add(
            makeRunResultEntry({ status: "no-op", uniqueId: node.uniqueId, startedAt, completedAt: new Date(), compiledCode: null, relationName: targetName }),
          );
          continue;
        }
        const sourceName = adapter.renderRelation(stateRelation.relation);
        if (sourceName === targetName) {
          dbtConsole.log(`SKIP ${node.name} because its state relation is already the target`);
          runResults.add(
            makeRunResultEntry({ status: "no-op", uniqueId: node.uniqueId, startedAt, completedAt: new Date(), compiledCode: null, relationName: targetName }),
          );
          continue;
        }
        if (
          !args.fullRefresh &&
          (await withQueryCommentContext(adapter, node, threadId, () => withAdapterExecutionContext(adapter, () => adapter.relationExists(targetRelation))))
        ) {
          dbtConsole.log(`SKIP ${node.name} because ${targetName} already exists`);
          runResults.add(
            makeRunResultEntry({ status: "no-op", uniqueId: node.uniqueId, startedAt, completedAt: new Date(), compiledCode: null, relationName: targetName }),
          );
          continue;
        }
        if (
          !(await withQueryCommentContext(adapter, node, threadId, () =>
            withAdapterExecutionContext(adapter, () => adapter.relationExists(stateRelation.relation)),
          ))
        ) {
          throw new DbtError(`State relation ${sourceName} for ${node.name} was not found`, {
            code: "STATE_RELATION_NOT_FOUND",
            filePath: node.originalFilePath,
          });
        }
        await withQueryCommentContext(adapter, node, threadId, () =>
          withAdapterExecutionContext(adapter, () =>
            adapter.createModel({ relation: targetRelation, sql: `SELECT * FROM ${sourceName}`, materialized: "view", fullRefresh: args.fullRefresh }),
          ),
        );
        cloned += 1;
        dbtConsole.log(`OK cloned ${sourceName} to ${targetName}`);
        runResults.add(
          makeRunResultEntry({
            status: "success",
            uniqueId: node.uniqueId,
            startedAt,
            completedAt: new Date(),
            compiledCode: `SELECT * FROM ${sourceName}`,
            relationName: targetName,
          }),
        );
      } catch (error) {
        if (firstError === undefined) firstError = error;
        if (failFast || options.isCancellationRequested?.() === true) stopScheduling = true;
        const message = error instanceof Error ? error.message : String(error);
        writeCliError(`ERROR clone ${node.name}: ${message}`);
        runResults.add(
          makeRunResultEntry({
            status: "error",
            uniqueId: node.uniqueId,
            startedAt,
            completedAt: new Date(),
            compiledCode: null,
            relationName: targetName,
            message,
          }),
        );
      } finally {
        activeWorkers -= 1;
        wakeWaitingWorkers();
      }
    }
  };
  try {
    const workerCount = Math.max(1, Math.min(selectedModels.length, executionConcurrencyCeiling(profile, adapter)));
    await Promise.all(Array.from({ length: workerCount }, (_unused, index) => worker(index)));
  } finally {
    await adapter.close();
  }
  if ((failFast && firstError !== undefined) || options.isCancellationRequested?.() === true) {
    const skipReason = options.isCancellationRequested?.() === true ? "the command was interrupted" : "fail-fast stopped execution";
    for (const node of selectedModels) {
      if (processedIds.has(node.uniqueId)) continue;
      const skippedAt = new Date();
      dbtConsole.log(`SKIP model ${node.name} because ${skipReason}`);
      runResults.add(
        makeRunResultEntry({
          status: "skipped",
          uniqueId: node.uniqueId,
          startedAt: skippedAt,
          completedAt: skippedAt,
          compiledCode: null,
          relationName: adapter.renderRelation(relationFor(node, profile)),
          message: `Skipped because ${skipReason}`,
        }),
      );
    }
  }
  if (firstError !== undefined) throw firstError;
  dbtConsole.log(`Cloned ${cloned} models`);
  return cloned;
}

interface DataTestResult {
  status: "pass" | "warn" | "fail";
  failures: number;
  relationName: string | null;
  adapterResponse: Record<string, unknown>;
}

function dataTestConfigString(config: DbtNode["config"], snakeCase: string, camelCase: string, fallback: string, filePath: string): string {
  const value = config[snakeCase] ?? config[camelCase];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DbtError(`Data test ${snakeCase} must be a non-empty SQL expression`, { code: "INVALID_DATA_TEST_CONFIG", filePath });
  }
  return value;
}

function dataTestBoolean(value: unknown): boolean {
  return value === true || value === 1 || (typeof value === "string" && value.toLowerCase() === "true");
}

async function renderConfiguredSqlHeader(renderer: TemplateRenderer, node: DbtNode, resource: "model" | "data test"): Promise<string | undefined> {
  const sqlHeader = node.config.sql_header ?? node.config.sqlHeader;
  if (sqlHeader === undefined || sqlHeader === null) return undefined;
  if (typeof sqlHeader !== "string") {
    const resourceName = resource === "data test" ? "Data test" : "Model";
    throw new DbtError(`${resourceName} ${node.name} sql_header must be a SQL string`, {
      code: resource === "data test" ? "INVALID_DATA_TEST_CONFIG" : "INVALID_MODEL_CONFIG",
      filePath: node.originalFilePath,
    });
  }
  const rendered = await renderer.renderExecuting({ ...node, unrenderedConfig: node.config }, sqlHeader);
  return rendered.sql.trim() || undefined;
}

async function executeDataTest(options: {
  node: DbtNode;
  compiledCode: string;
  sqlHeader?: string;
  profile: DbtProfile;
  adapter: DbtAdapter;
  adapters?: ReadonlyMap<string, DbtAdapter>;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  storeFailuresFlag: boolean;
  failFast?: boolean;
  runtimeFlags?: Readonly<Record<string, unknown>>;
}): Promise<DataTestResult> {
  const { node, profile, adapter } = options;
  let testSql = options.compiledCode.trim().replace(/;+\s*$/, "");
  if (!testSql) throw new DbtError(`Data test ${node.name} compiled to an empty query`, { code: "TEST_NOT_COMPILED", filePath: node.originalFilePath });

  const configuredLimit = node.config.limit;
  if (configuredLimit !== undefined && configuredLimit !== null) {
    const limit = typeof configuredLimit === "number" ? configuredLimit : Number(configuredLimit);
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new DbtError(`Data test ${node.name} limit must be a non-negative integer`, { code: "INVALID_DATA_TEST_CONFIG", filePath: node.originalFilePath });
    testSql = `SELECT * FROM (\n${testSql}\n) AS __dbt_limited_test_rows LIMIT ${limit}`;
  }

  const failCalc = dataTestConfigString(node.config, "fail_calc", "failCalc", "count(*)", node.originalFilePath);
  const severity = typeof node.config.severity === "string" ? node.config.severity.toLowerCase() : "error";
  if (severity !== "warn" && severity !== "error")
    throw new DbtError(`Data test ${node.name} severity must be warn or error`, { code: "INVALID_DATA_TEST_CONFIG", filePath: node.originalFilePath });
  const errorIf = severity === "error" ? dataTestConfigString(node.config, "error_if", "errorIf", "!= 0", node.originalFilePath) : "!= 0";
  const warnIf = dataTestConfigString(node.config, "warn_if", "warnIf", "!= 0", node.originalFilePath);

  const storeValue = node.config.store_failures ?? node.config.storeFailures;
  const storeAsValue = node.config.store_failures_as ?? node.config.storeFailuresAs;
  if (storeValue !== undefined && storeValue !== null && typeof storeValue !== "boolean") {
    throw new DbtError(`Data test ${node.name} store_failures must be a boolean`, { code: "INVALID_DATA_TEST_CONFIG", filePath: node.originalFilePath });
  }
  if (storeAsValue !== undefined && storeAsValue !== null && !["ephemeral", "table", "view"].includes(String(storeAsValue))) {
    throw new DbtError(`Data test ${node.name} store_failures_as must be ephemeral, table, or view`, {
      code: "INVALID_DATA_TEST_CONFIG",
      filePath: node.originalFilePath,
    });
  }
  const hasStoreAs = storeAsValue !== undefined && storeAsValue !== null;
  const shouldStoreFailures =
    storeAsValue === "table" ||
    storeAsValue === "view" ||
    (storeAsValue !== "ephemeral" && (storeValue === true || (!hasStoreAs && (storeValue === undefined || storeValue === null) && options.storeFailuresFlag)));
  let statsQuery = testSql;
  let relationName: string | null = null;
  if (shouldStoreFailures) {
    const materialized = storeAsValue === "view" ? "view" : "table";
    const schemaRenderer = new TemplateRenderer({
      discovered: options.discovered,
      profile,
      adapter,
      ...(options.adapters ? { adapters: options.adapters } : {}),
      ...(options.runtimeFlags ? { runtimeFlags: options.runtimeFlags } : {}),
      ...(options.failFast === undefined ? {} : { failFast: options.failFast }),
      storeFailures: options.storeFailuresFlag,
      execute: false,
      which: "test",
    });
    const customSchema = typeof node.config.schema === "string" ? node.config.schema : "dbt_test__audit";
    const schema = schemaRenderer.renderSchemaName(node, customSchema, profile.schema);
    const database = typeof node.config.database === "string" ? node.config.database : (profile.database ?? null);
    const alias = typeof node.config.alias === "string" && node.config.alias.length > 0 ? node.config.alias : node.alias;
    const relation = { database, schema, identifier: alias };
    await adapter.createSchema(schema);
    await adapter.createModel({ relation, sql: testSql, materialized, fullRefresh: true, ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}) });
    relationName = adapter.renderRelation(relation);
    statsQuery = `SELECT * FROM ${relationName}`;
  }

  const errorExpression = severity === "error" ? `CASE WHEN COALESCE(__dbt_test_result.failures, 0) ${errorIf} THEN TRUE ELSE FALSE END` : "FALSE";
  const resultSql = `
SELECT __dbt_test_result.failures AS failures,
       ${errorExpression} AS should_error,
       CASE WHEN COALESCE(__dbt_test_result.failures, 0) ${warnIf} THEN TRUE ELSE FALSE END AS should_warn
FROM (
  SELECT ${failCalc} AS failures
  FROM (${statsQuery}) AS __dbt_test_rows
) AS __dbt_test_result`;
  const result = await adapter.execute(options.sqlHeader ? `${options.sqlHeader}\n${resultSql}` : resultSql, { fetch: true });
  const row = result.rows[0];
  if (!row)
    throw new DbtError(`Data test ${node.name} did not return a failure summary`, { code: "DATA_TEST_RESULT_INVALID", filePath: node.originalFilePath });
  const failures = Number(row[0] ?? 0);
  if (!Number.isFinite(failures) || failures < 0)
    throw new DbtError(`Data test ${node.name} fail_calc must return a non-negative number`, {
      code: "DATA_TEST_RESULT_INVALID",
      filePath: node.originalFilePath,
    });
  const shouldError = severity === "error" && dataTestBoolean(row[1]);
  const shouldWarn = !shouldError && dataTestBoolean(row[2]);
  return {
    status: shouldError ? "fail" : shouldWarn ? "warn" : "pass",
    failures,
    relationName,
    adapterResponse: {
      failures,
      error_if_matched: shouldError,
      warn_if_matched: shouldWarn,
      ...(relationName ? { stored_failures_relation: relationName } : {}),
    },
  };
}

async function executeBatchedDataTests(options: {
  tests: Array<{ node: DbtNode; compiledCode: string }>;
  adapter: DbtAdapter;
}): Promise<Map<string, DataTestResult>> {
  const firstTest = options.tests[0]?.node;
  const testType = firstTest?.testMetadata?.name;
  if (!testType || options.tests.length < 2 || options.tests.some(({ node }) => node.testMetadata?.name !== testType)) {
    throw new DbtError("Batch tests must contain at least two tests of the same type", { code: "INVALID_BATCH_TEST_GROUP" });
  }
  const statements = options.tests.map(({ node, compiledCode }, index) => {
    const testSql = compiledCode.trim().replace(/;+\s*$/, "");
    if (!testSql) throw new DbtError(`Data test ${node.name} compiled to an empty query`, { code: "TEST_NOT_COMPILED", filePath: node.originalFilePath });
    const uniqueId = `'${node.uniqueId.replaceAll("'", "''")}'`;
    return `SELECT ${uniqueId} AS unique_id, COUNT(*) AS failures FROM (\n${testSql}\n) AS __dbt_batch_test_${index}`;
  });
  const result = await options.adapter.execute(statements.join("\nUNION ALL\n"), { fetch: true });
  const failuresById = new Map<string, number>();
  for (const row of result.rows) {
    const uniqueId = String(row[0] ?? "");
    const failures = Number(row[1] ?? 0);
    if (!uniqueId || !Number.isFinite(failures) || failures < 0) {
      throw new DbtError("Batch data test query returned an invalid result row", { code: "DATA_TEST_RESULT_INVALID" });
    }
    failuresById.set(uniqueId, failures);
  }
  const batchResults = new Map<string, DataTestResult>();
  for (const { node } of options.tests) {
    const failures = failuresById.get(node.uniqueId);
    if (failures === undefined)
      throw new DbtError(`Batch data test query did not return ${node.name}`, { code: "DATA_TEST_RESULT_INVALID", filePath: node.originalFilePath });
    batchResults.set(node.uniqueId, {
      status: failures === 0 ? "pass" : "fail",
      failures,
      relationName: null,
      adapterResponse: { failures, batch_test_type: testType, batch_test_count: options.tests.length },
    });
  }
  return batchResults;
}

export async function runDataTests(options: {
  project: DbtProject;
  profile: DbtProfile;
  adapter: DbtAdapter;
  adapters?: ReadonlyMap<string, DbtAdapter>;
  nodes: DbtNode[];
  sourceNodes: DbtSourceNode[];
  unitTests?: UnitTestDefinition[];
  discovered?: Awaited<ReturnType<typeof discoverProject>>;
  variables?: Record<string, unknown>;
  fullRefresh?: boolean;
  runResults?: RunResultsCollector;
  select?: string;
  exclude?: string;
  resourceTypes?: string[];
  stateOptions?: StateRenderingOptions;
  stateSelectors?: CliArguments["stateSelectors"];
  namedSelectors?: CliArguments["namedSelectors"];
  indirectSelection?: CliArguments["indirectSelection"];
  storeFailuresFlag?: boolean;
  batchTests?: boolean;
  failFast?: boolean;
  staticAnalysis?: StaticAnalysisMode;
  isCancellationRequested?: () => boolean;
}): Promise<{ passed: number; warned: number; failed: number }> {
  const unitTests = options.unitTests ?? [];
  const exposures = options.discovered?.exposures ?? [];
  const graph = new DependencyGraph<GraphResource>([
    ...options.nodes,
    ...options.sourceNodes,
    ...unitTests,
    ...exposures,
    ...(options.discovered?.semanticModels ?? []),
    ...(options.discovered?.metrics ?? []),
    ...(options.discovered?.savedQueries ?? []),
  ]);
  const selected = graph.selectDetailed(
    options.select ?? "",
    options.exclude,
    options.resourceTypes,
    options.stateSelectors,
    options.namedSelectors,
    options.indirectSelection,
  );
  const selectedIds = selected.ids;
  const excludedIds = options.exclude
    ? new Set(graph.select(options.exclude, undefined, undefined, options.stateSelectors, options.namedSelectors))
    : new Set<string>();
  const allowsDataTests = options.resourceTypes === undefined || options.resourceTypes.includes("test");
  const allowsUnitTests = options.resourceTypes === undefined || options.resourceTypes.includes("unit_test");
  const singularTests = allowsDataTests
    ? options.nodes.filter(
        (node) =>
          node.resourceType === "test" &&
          !excludedIds.has(node.uniqueId) &&
          (selectedIds.has(node.uniqueId) || indirectlySelectedTest(node.dependsOn, selected, graph)),
      )
    : [];
  const selectedUnitTests = allowsUnitTests
    ? unitTests.filter(
        (unitTest) =>
          unitTest.config.enabled !== false &&
          !excludedIds.has(unitTest.uniqueId) &&
          (selectedIds.has(unitTest.uniqueId) || indirectlySelectedTest(unitTest.dependsOn, selected, graph)),
      )
    : [];
  let passed = 0;
  let warned = 0;
  let failed = 0;
  const completedTestIds = new Set<string>();
  const renderedTestSqlHeaders = new Map<string, string>();
  const failFast = options.failFast === true;
  const adapters = options.adapters ?? new Map<string, DbtAdapter>([[options.profile.adapterType, options.adapter]]);
  const closeAdapters = await connectAdapterMap(options.profile, adapters, options.discovered?.catalogs ?? []);
  try {
    const batchGroups = options.batchTests ? batchTestGroups(singularTests, options.storeFailuresFlag ?? false) : new Map<string, DbtNode[]>();
    const completedBatchTests = new Set<string>();
    const requireTestDiscovery = (node: DbtNode): Awaited<ReturnType<typeof discoverProject>> => {
      if (!options.discovered)
        throw new DbtError("Project discovery is required to execute singular tests", { code: "TEST_CONTEXT_MISSING", filePath: node.originalFilePath });
      return options.discovered;
    };
    const renderDataTest = async (node: DbtNode): Promise<string> => {
      const discovered = requireTestDiscovery(node);
      const context = adapterContextForResource(node, options.profile, adapters, discovered);
      const renderer = new TemplateRenderer({
        discovered,
        profile: context.profile,
        adapter: context.adapter,
        adapters,
        ...(options.stateOptions ? rendererStateOptions(options.stateOptions) : {}),
        ...(options.variables ? { variables: options.variables } : {}),
        ...(options.runResults ? { invocationId: options.runResults.invocationId, invocationStartedAt: options.runResults.startedAt } : {}),
        ...(options.fullRefresh ? { fullRefresh: true } : {}),
        execute: true,
        which: "test",
      });
      const rendered = await renderer.renderExecuting(node);
      node.config = rendered.config;
      node.tags = [...new Set([...node.tags, ...(rendered.config.tags ?? [])])];
      node.compiledCode = rendered.sql;
      node.compiledCode = injectEphemeralCtes(
        node,
        discovered,
        new Map(),
        context.adapter,
        options.stateOptions?.runtimeFlags?.SQLPARSE as SqlParseSettings | undefined,
      );
      if (!node.compiledCode)
        throw new DbtError(`Singular test ${node.name} compiled to an empty query`, { code: "TEST_NOT_COMPILED", filePath: node.originalFilePath });
      const sqlHeader = await renderConfiguredSqlHeader(renderer, node, "data test");
      if (sqlHeader) renderedTestSqlHeaders.set(node.uniqueId, sqlHeader);
      else renderedTestSqlHeaders.delete(node.uniqueId);
      if (node.buildPath) {
        const compiledPath = path.resolve(options.project.root, node.buildPath);
        await mkdir(path.dirname(compiledPath), { recursive: true });
        await writeFile(compiledPath, `${node.compiledCode}\n`, "utf8");
      }
      await writeRunSql(options.project, node);
      return node.compiledCode;
    };
    const recordTestResult = (
      node: DbtNode,
      startedAt: Date,
      compiledCode: string,
      result: DataTestResult,
      compileCompletedAt?: Date,
      executeStartedAt?: Date,
    ): void => {
      completedTestIds.add(node.uniqueId);
      if (result.status === "pass") {
        passed += 1;
        dbtConsole.log(`PASS ${node.name}`);
      } else if (result.status === "warn") {
        emitDbtWarning("LogTestResult", `${node.name} (${result.failures} failures)`, `WARN ${node.name} (${result.failures} failures)`);
        warned += 1;
      } else {
        failed += 1;
        dbtConsole.error(`FAIL ${node.name} (${result.failures} failures)`);
      }
      const completedAt = new Date();
      const timings = compileCompletedAt
        ? [makeRunResultTiming("compile", startedAt, compileCompletedAt), makeRunResultTiming("execute", executeStartedAt ?? compileCompletedAt, completedAt)]
        : undefined;
      options.runResults?.add(
        makeRunResultEntry({
          status: result.status,
          uniqueId: node.uniqueId,
          startedAt,
          completedAt,
          compiledCode,
          failures: result.failures,
          relationName: result.relationName,
          adapterResponse: result.adapterResponse,
          ...(timings ? { timings } : {}),
          message: result.failures > 0 ? `${result.failures} failures` : null,
        }),
      );
    };
    const recordTestError = (
      node: DbtNode,
      startedAt: Date,
      compiledCode: string | null,
      error: unknown,
      compileCompletedAt?: Date,
      executeStartedAt?: Date,
    ): void => {
      completedTestIds.add(node.uniqueId);
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      const completedAt = new Date();
      const timings = compileCompletedAt
        ? [makeRunResultTiming("compile", startedAt, compileCompletedAt), makeRunResultTiming("execute", executeStartedAt ?? compileCompletedAt, completedAt)]
        : [makeRunResultTiming("compile", startedAt, completedAt)];
      options.runResults?.add(makeRunResultEntry({ status: "error", uniqueId: node.uniqueId, startedAt, completedAt, compiledCode, timings, message }));
      writeCliError(`ERROR ${node.name}: ${message}`);
    };

    for (const node of singularTests) {
      if (options.isCancellationRequested?.() === true || (failFast && failed > 0)) break;
      const batchKey = batchTestGroupKey(node, options.storeFailuresFlag ?? false);
      const batchGroup = batchKey ? batchGroups.get(batchKey) : undefined;
      if (batchGroup) {
        if (completedBatchTests.has(batchKey!)) continue;
        completedBatchTests.add(batchKey!);
        const prepared: Array<{ node: DbtNode; startedAt: Date; compiledCode: string; compileCompletedAt: Date }> = [];
        for (const batchNode of batchGroup) {
          if (options.isCancellationRequested?.() === true) break;
          const startedAt = new Date();
          try {
            const context = adapterContextForResource(batchNode, options.profile, adapters, requireTestDiscovery(batchNode));
            const compiledCode = await withQueryCommentContext(context.adapter, batchNode, "Thread-1", () => renderDataTest(batchNode));
            prepared.push({ node: batchNode, startedAt, compiledCode, compileCompletedAt: new Date() });
          } catch (error) {
            recordTestError(batchNode, startedAt, batchNode.compiledCode ?? null, error);
          }
        }
        const batchMembers = prepared.filter(
          (entry) => !renderedTestSqlHeaders.has(entry.node.uniqueId) && batchTestGroupKey(entry.node, options.storeFailuresFlag ?? false) === batchKey,
        );
        const individualMembers = prepared.filter((entry) => !batchMembers.includes(entry));
        if (batchMembers.length > 1 && !(options.isCancellationRequested?.() === true)) {
          let results: Map<string, DataTestResult> | undefined;
          let batchExecuteStartedAt: Date | undefined;
          try {
            batchExecuteStartedAt = new Date();
            const context = adapterContextForResource(batchMembers[0]!.node, options.profile, adapters, requireTestDiscovery(batchMembers[0]!.node));
            results = await withQueryCommentContext(context.adapter, batchMembers[0]?.node ?? null, "Thread-1", () =>
              executeBatchedDataTests({ tests: batchMembers, adapter: context.adapter }),
            );
          } catch (error) {
            for (const entry of batchMembers)
              recordTestError(entry.node, entry.startedAt, entry.compiledCode, error, entry.compileCompletedAt, batchExecuteStartedAt);
          }
          if (results) {
            for (const entry of batchMembers) {
              const result = results.get(entry.node.uniqueId);
              try {
                if (!result)
                  throw new DbtError(`Batch test result is missing for ${entry.node.name}`, {
                    code: "DATA_TEST_RESULT_INVALID",
                    filePath: entry.node.originalFilePath,
                  });
                recordTestResult(entry.node, entry.startedAt, entry.compiledCode, result, entry.compileCompletedAt, batchExecuteStartedAt);
              } catch (error) {
                recordTestError(entry.node, entry.startedAt, entry.compiledCode, error, entry.compileCompletedAt, batchExecuteStartedAt);
              }
            }
          }
        } else individualMembers.push(...batchMembers);
        for (const entry of individualMembers) {
          if (options.isCancellationRequested?.() === true) break;
          let executeStartedAt: Date | undefined;
          try {
            executeStartedAt = new Date();
            const context = adapterContextForResource(entry.node, options.profile, adapters, requireTestDiscovery(entry.node));
            const result = await withQueryCommentContext(context.adapter, entry.node, "Thread-1", () =>
              executeDataTest({
                node: entry.node,
                compiledCode: entry.compiledCode,
                ...(renderedTestSqlHeaders.has(entry.node.uniqueId) ? { sqlHeader: renderedTestSqlHeaders.get(entry.node.uniqueId)! } : {}),
                profile: context.profile,
                adapter: context.adapter,
                adapters,
                discovered: options.discovered!,
                storeFailuresFlag: options.storeFailuresFlag ?? false,
                failFast,
                ...(options.stateOptions?.runtimeFlags ? { runtimeFlags: options.stateOptions.runtimeFlags } : {}),
              }),
            );
            recordTestResult(entry.node, entry.startedAt, entry.compiledCode, result, entry.compileCompletedAt, executeStartedAt);
          } catch (error) {
            recordTestError(entry.node, entry.startedAt, entry.compiledCode, error, entry.compileCompletedAt, executeStartedAt);
          }
        }
        if (options.isCancellationRequested?.() === true || (failFast && failed > 0)) break;
        continue;
      }
      const startedAt = new Date();
      let compiledCode = node.compiledCode ?? null;
      let compileCompletedAt: Date | undefined;
      let executeStartedAt: Date | undefined;
      try {
        const context = adapterContextForResource(node, options.profile, adapters, requireTestDiscovery(node));
        const compiledSql = await withQueryCommentContext(context.adapter, node, "Thread-1", () => renderDataTest(node));
        compiledCode = compiledSql;
        compileCompletedAt = new Date();
        executeStartedAt = new Date();
        const result = await withQueryCommentContext(context.adapter, node, "Thread-1", () =>
          executeDataTest({
            node,
            compiledCode: compiledSql,
            ...(renderedTestSqlHeaders.has(node.uniqueId) ? { sqlHeader: renderedTestSqlHeaders.get(node.uniqueId)! } : {}),
            profile: context.profile,
            adapter: context.adapter,
            adapters,
            discovered: options.discovered!,
            storeFailuresFlag: options.storeFailuresFlag ?? false,
            failFast,
            ...(options.stateOptions?.runtimeFlags ? { runtimeFlags: options.stateOptions.runtimeFlags } : {}),
          }),
        );
        recordTestResult(node, startedAt, compiledCode, result, compileCompletedAt, executeStartedAt);
      } catch (error) {
        recordTestError(node, startedAt, compiledCode, error, compileCompletedAt, executeStartedAt);
      }
    }
    if (selectedUnitTests.length > 0 && !options.discovered)
      throw new DbtError("Project discovery is required to execute unit tests", { code: "UNIT_TEST_CONTEXT_MISSING" });
    for (const unitTest of selectedUnitTests) {
      if (options.isCancellationRequested?.() === true || (failFast && failed > 0)) break;
      const startedAt = new Date();
      try {
        const context = adapterContextForResource(unitTest, options.profile, adapters, options.discovered!);
        const result = await withQueryCommentContext(context.adapter, null, "Thread-1", () =>
          executeUnitTest({
            unitTest,
            discovered: options.discovered!,
            project: options.project,
            profile: context.profile,
            adapter: context.adapter,
            adapters,
            storeFailures: options.storeFailuresFlag ?? false,
            ...(options.variables ? { variables: options.variables } : {}),
            ...(options.staticAnalysis ? { staticAnalysis: options.staticAnalysis } : {}),
            ...(options.runResults ? { invocationId: options.runResults.invocationId, invocationStartedAt: options.runResults.startedAt } : {}),
          }),
        );
        completedTestIds.add(unitTest.uniqueId);
        const completedAt = result.timing?.completedAt ?? new Date();
        const timings = result.timing
          ? [
              makeRunResultTiming("compile", result.timing.compileStartedAt, result.timing.compileCompletedAt),
              makeRunResultTiming("execute", result.timing.executeStartedAt, result.timing.completedAt),
            ]
          : undefined;
        if (result.passed) {
          passed += 1;
          dbtConsole.log(`PASS ${unitTestDisplayName(unitTest)}`);
          options.runResults?.add(
            makeRunResultEntry({ status: "pass", uniqueId: unitTest.uniqueId, startedAt, completedAt, ...(timings ? { timings } : {}), failures: 0 }),
          );
        } else {
          failed += 1;
          writeCliError(`FAIL ${unitTestDisplayName(unitTest)} (${result.detail ?? "output did not match"})`);
          options.runResults?.add(
            makeRunResultEntry({
              status: "fail",
              uniqueId: unitTest.uniqueId,
              startedAt,
              completedAt,
              ...(timings ? { timings } : {}),
              failures: 1,
              message: result.detail ?? "output did not match",
            }),
          );
        }
      } catch (error) {
        completedTestIds.add(unitTest.uniqueId);
        failed += 1;
        const message = error instanceof Error ? error.message : String(error);
        options.runResults?.add(makeRunResultEntry({ status: "error", uniqueId: unitTest.uniqueId, startedAt, completedAt: new Date(), message }));
        writeCliError(`FAIL ${unitTestDisplayName(unitTest)} (${message})`);
      }
    }
    if ((failFast && failed > 0) || options.isCancellationRequested?.() === true) {
      const skipReason = options.isCancellationRequested?.() === true ? "the command was interrupted" : "fail-fast stopped execution";
      for (const node of [...singularTests, ...selectedUnitTests]) {
        if (completedTestIds.has(node.uniqueId)) continue;
        const skippedAt = new Date();
        dbtConsole.log(`SKIP ${node.resourceType} ${node.name} because ${skipReason}`);
        options.runResults?.add(
          makeRunResultEntry({
            status: "skipped",
            uniqueId: node.uniqueId,
            startedAt: skippedAt,
            completedAt: skippedAt,
            compiledCode: node.resourceType === "unit_test" ? null : (node.compiledCode ?? null),
            message: `Skipped because ${skipReason}`,
          }),
        );
      }
    }
  } finally {
    await closeAdapters();
  }
  return { passed, warned, failed };
}

export function parsedDate(value: unknown): Date | undefined {
  const date = value instanceof Date ? value : typeof value === "number" || typeof value === "string" ? new Date(value) : undefined;
  return date && Number.isFinite(date.getTime()) ? date : undefined;
}
