import { copyFile, cp, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createReadStream } from "node:fs";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { parseDocument, stringify } from "yaml";
import { DbtError } from "../core/errors.js";
import { dbtJinjaModules } from "../compiler/jinja-modules.js";
import { freshnessPeriodSeconds } from "../core/freshness.js";
import { yamlToJS } from "../core/yaml.js";
import {
  beginCliLogging,
  configureCliLogging,
  endCliTelemetrySpan,
  finishCliTelemetry,
  getCliInvocationId,
  getCliInvocationStartedAt,
  startCliTelemetrySpan,
  writeCliError,
  writeCliOutput,
  writeDbtLog,
} from "../core/logging.js";
import { showDbtHint } from "../core/hints.js";
import { enforcedModelContract, hasEnforcedModelContract, prepareModelSqlForContract, validateModelContractConfiguration } from "../core/model-contract.js";
import type {
  CheckDefinition,
  DbtAdapter,
  DbtCatalogDefinition,
  DbtIncrementalStrategyContext,
  DbtManifest,
  DbtMicrobatchExecution,
  DbtNode,
  DbtProfile,
  DbtProject,
  DbtSampleWindow,
  DbtSourceNode,
  DeferredRelation,
  PythonModelOptions,
  RelationParts,
  SavedQueryDefinition,
  StaticAnalysisMode,
  UnitTestDefinition,
} from "../core/types.js";
import { ADBC_ADAPTER_TYPES, configureAdapterProjectFlags, createAdapterForProfile, findAdapterProfileTemplateFile } from "../adapter/registry.js";
import { adapterTypeForNode, loadProfile, profileForAdapterType, requireExperimentalMultiAdapter, resolveProfilesDirectory } from "../config/profile.js";
import {
  checkDbtVersionRequirements,
  configuredProjectDirectory,
  findProjectFile,
  loadProject,
  projectQuotingPolicyForAdapter,
  warnDeprecatedProjectConfig,
} from "../config/project.js";
import { resolveWriteJsonFlag } from "../config/flags.js";
import { dbtMetadataEnvs, redactDbtSecretData } from "../config/environment.js";
import { loadUserSettingsFlags } from "../config/user-settings.js";
import { FeatureFlagSnapshot, currentFeatureFlags, withFeatureFlagSnapshot } from "../config/feature-flags.js";
import { resolveManageStateEnabled } from "../config/state.js";
import { DEFAULT_SQL_PARSE_SETTINGS } from "../config/sql-parse.js";
import type { SqlParseSettings } from "../config/sql-parse.js";
import { compileProject, injectEphemeralCtes, parseProject, propagationTargetForNode, runArtifactPath } from "../compiler/compiler.js";
import { TemplateRenderer } from "../compiler/renderer.js";
import { DependencyGraph } from "../graph/dependency-graph.js";
import type { DetailedSelection, GraphResource, IndirectSelectionMode } from "../graph/dependency-graph.js";
import { discoverProject, getProjectParsePerformance, loadInstalledProjectConfigs, macroSignaturesInSource } from "../project/discover.js";
import { writeParsePerformanceArtifact } from "../project/perf-info.js";
import { buildMicrobatchWindows } from "../project/microbatch.js";
import { buildSampleWindow } from "../project/sample.js";
import { installProjectPackages } from "../project/package-manager.js";
import { installProjectSkills, loadInstalledSkillProjects, removeManagedProjectSkills, skillOutputDirectories } from "../project/skills.js";
import { isDbtPathIgnored, loadDbtIgnore } from "../project/dbt-ignore.js";
import {
  installQueryCommentRuntime,
  installRegisteredQueryCommentRuntime,
  projectAdapterQueries,
  QueryCommentRuntime,
  registerProjectQueryCommentRuntime,
  withQueryCommentContext,
} from "../project/query-comment.js";
import { loadState, loadSourceFreshnessTimestamps, buildStateSelectors } from "../project/state.js";
import { explainDbtState } from "../project/state-explain.js";
import { resolveStateServiceConfig } from "../project/state-service-config.js";
import { StateServiceClient, type SubmitSQLResponse } from "../project/state-service-client.js";
import { runDbtLoginCommand } from "../project/platform-auth.js";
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
import { buildCatalogArtifact, writeCatalogArtifact } from "../project/catalog.js";
import type { CatalogArtifact } from "../project/catalog.js";
import { queryInformationSchema, writeInformationSchemaArtifact } from "../project/info-schema.js";
import { persistResourceDocs } from "../project/persist-docs.js";
import { applyResourceGrants } from "../project/grants.js";
import { applyResourceLakeFormationTags } from "../project/lakeformation.js";
import { executeUnitTest } from "../testing/unit-tests.js";
import { executeProjectChecks } from "../checks/runner.js";
import type { CliArguments } from "./arguments.js";
import { commandHelpText, COMPLETION_SHELLS, generateShellCompletions, HELP_TEXT } from "./arguments.js";
import { runSystemCommand } from "./system.js";
import { DBT_VERSION, ENGINE_VERSION } from "../core/version.js";
import { DbtColumn, DbtRelation } from "../core/relation.js";
import { makeRunResultEntry, makeRunResultTiming, RunResultsCollector } from "../project/run-results.js";
import { runSqlQualityCommand } from "./sql-quality.js";
import { runDbtLanguageServer } from "../lsp/server.js";
import { DBT_MAN_SCHEMA_NAMES, getDbtManSchema } from "../project/man-schemas.js";
import {
  emitDbtWarning,
  emitDbtWarningOnce,
  getDbtWarningPolicy,
  resolveDbtWarningPolicy,
  setDbtWarningPolicy,
  shouldPromoteDbtWarning,
  validateWarnErrorOptions,
} from "../core/warnings.js";
import { planMetricFlowQuery, savedQueryRequest } from "../metricflow/planner.js";
import { captureRunCatalog } from "../project/run-results.js";
import { queryRowsForJson, queryRowsForTable } from "./query-output.js";

const execFile = promisify(execFileCallback);

interface ActiveCommandCancellation {
  requested: boolean;
  signalCount: number;
  adapter?: DbtAdapter;
  cancelPromise?: Promise<boolean>;
}

let activeCommandCancellation: ActiveCommandCancellation | undefined;

function commandCancellationRequested(): boolean {
  return activeCommandCancellation?.requested === true;
}

function attachCommandAdapter(adapter: DbtAdapter | undefined): void {
  const cancellation = activeCommandCancellation;
  if (!cancellation || !adapter) return;
  cancellation.adapter = adapter;
  if (cancellation.requested && !cancellation.cancelPromise && adapter.cancelActiveQuery) {
    cancellation.cancelPromise = adapter.cancelActiveQuery().catch(() => false);
  }
}

async function optionalProfile(project: DbtProject, args: CliArguments): Promise<DbtProfile | undefined> {
  try {
    return await loadProfile(project, {
      ...(args.profilesDirectory ? { profilesDirectory: args.profilesDirectory } : {}),
      ...(args.profileName ? { profileName: args.profileName } : {}),
      ...(args.targetName ? { targetName: args.targetName } : {}),
      ...(args.threads === undefined ? {} : { threads: args.threads }),
      ...(args.vars ? { variables: args.vars } : {}),
    });
  } catch (error) {
    if (error instanceof DbtError && error.code === "PROFILES_NOT_FOUND") return undefined;
    throw error;
  }
}

function targetContext(profile: DbtProfile): Record<string, unknown> {
  const target: Record<string, unknown> = {
    ...profile.target,
    profile_name: profile.profileName,
    name: profile.targetName,
    type: profile.adapterType,
    schema: profile.schema,
    threads: profile.threads,
  };
  if (profile.database !== undefined && target.database === undefined) target.database = profile.database;
  if (profile.adapterType === "bigquery") {
    if (target.dataset === undefined) target.dataset = profile.schema;
    if (target.project === undefined && profile.database !== undefined) target.project = profile.database;
  }
  return target;
}

function shouldGenerateInfoSchema(args: CliArguments): boolean {
  if (args.generateInfoSchema !== undefined) return args.generateInfoSchema;
  const environmentValue = process.env.DBT_ENGINE_GENERATE_INFO_SCHEMA;
  if (environmentValue !== undefined) return ["1", "true", "yes"].includes(environmentValue.trim().toLowerCase());
  if (args.docsNoCompile) return false;
  return args.command === "run" || args.command === "build" || (args.command === "docs" && args.positional[0] === "generate");
}

async function writeInfoSchemaForCommand(options: {
  args: CliArguments;
  project: DbtProject;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  profile?: DbtProfile;
  runResults?: RunResultsCollector;
  invocationCommand?: string;
  catalog?: CatalogArtifact;
}): Promise<string | undefined> {
  if (!shouldGenerateInfoSchema(options.args)) return undefined;
  const invocationCommand = options.invocationCommand ?? (options.args.command === "docs" ? "docs generate" : options.args.command);
  const outputDirectory = await writeInformationSchemaArtifact({
    project: options.project,
    discovered: options.discovered,
    ...(options.profile ? { adapterType: options.profile.adapterType } : {}),
    ...(options.args.infoSchemaDirectory ? { directory: options.args.infoSchemaDirectory } : {}),
    ...(options.catalog ? { catalog: options.catalog } : {}),
    ...(options.runResults
      ? {
          runtime: {
            invocationId: options.runResults.invocationId,
            startedAt: options.runResults.startedAt,
            command: invocationCommand,
            ...(options.args.select ? { selector: options.args.select } : {}),
            args: {
              which: invocationCommand,
              ...(options.args.select ? { select: options.args.select } : {}),
              ...(options.args.exclude ? { exclude: options.args.exclude } : {}),
              ...resourceTypeInvocationArgs(options.args),
              ...(options.args.vars ? { vars: options.args.vars } : {}),
              ...(options.args.fullRefresh ? { full_refresh: true } : {}),
              ...(options.args.empty ? { empty: true } : {}),
            },
            ...(options.profile ? { profile: options.profile } : {}),
            ...(options.args.vars ? { variables: options.args.vars } : {}),
            results: options.runResults.results,
            adapterQueries: projectAdapterQueries(options.project.root),
          },
        }
      : {}),
  });
  await syncDocumentationIndex(outputDirectory, path.resolve(options.project.root, options.project.config.targetPath));
  console.log(`Wrote Information Schema to ${path.relative(options.project.root, outputDirectory) || "."}`);
  return outputDirectory;
}

async function makeAdapter(
  profile: DbtProfile | undefined,
  projectRoot: string,
  project?: DbtProject,
  userSettingsFlags?: Readonly<Record<string, unknown>>,
): Promise<DbtAdapter | undefined> {
  if (!profile) return undefined;
  const adapter = await createAdapterForProfile(profile, {
    baseDirectory: projectRoot,
    ...(project ? { project } : {}),
    ...(userSettingsFlags ? { userSettingsFlags } : {}),
  });
  installRegisteredQueryCommentRuntime(adapter, projectRoot);
  return adapter;
}

type AdapterRoutedResource = DbtNode | UnitTestDefinition;

function adapterTypeForResource(resource: AdapterRoutedResource, profile: DbtProfile, discovered: Awaited<ReturnType<typeof discoverProject>>): string {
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

function adapterContextForResource(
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

async function createAdaptersForTypes(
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

async function connectAdapterMap(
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

function loadCommandProject(
  args: Pick<CliArguments, "projectDirectory" | "targetPath">,
  options: NonNullable<Parameters<typeof loadProject>[1]> = {},
): ReturnType<typeof loadProject> {
  return loadProject(args.projectDirectory, {
    ...options,
    ...(args.targetPath === undefined ? {} : { targetPath: args.targetPath }),
  });
}

async function loadProjectWithAdapterFlags(
  args: CliArguments,
  options: { ignoreProfileErrors?: boolean } = {},
): Promise<{ project: DbtProject; profile?: DbtProfile; adapter?: DbtAdapter }> {
  const projectOptions = args.vars ? { variables: args.vars } : {};
  const preliminaryProject = await loadCommandProject(args, {
    ...projectOptions,
    deferTarget: true,
    deferUnknownProjectFlags: true,
  });
  let profile: DbtProfile | undefined;
  try {
    profile = await optionalProfile(preliminaryProject, args);
  } catch (error) {
    if (!options.ignoreProfileErrors) throw error;
  }
  let adapter: DbtAdapter | undefined;
  if (profile) {
    try {
      adapter = await makeAdapter(profile, preliminaryProject.root, preliminaryProject, args.userSettingsFlags);
    } catch (error) {
      if (!options.ignoreProfileErrors) throw error;
    }
  }
  const project = await loadCommandProject(args, {
    ...projectOptions,
    deferTarget: true,
    ...(adapter?.projectFlagTypes ? { projectFlagTypes: adapter.projectFlagTypes } : {}),
  });
  adapter?.setProjectQuotingPolicy?.(
    projectQuotingPolicyForAdapter(project.config, adapter.type, profile?.defaultAdapterType ?? profile?.adapterType ?? adapter.type),
  );
  if (adapter) configureAdapterProjectFlags(adapter, project, args.userSettingsFlags);
  configureProjectLogging(args, project, profile);
  activateDbtWarningPolicy(args, project);
  checkDbtVersionRequirements([project], dbtVersionCheckOptions(args));
  return { project, ...(profile ? { profile } : {}), ...(adapter ? { adapter } : {}) };
}

function dbtVersionCheckOptions(args: Pick<CliArguments, "noVersionCheck" | "versionCheck" | "userSettingsFlags">): {
  noVersionCheck?: boolean;
  versionCheck?: boolean;
  userSettingsFlags?: Readonly<Record<string, unknown>>;
} {
  return {
    ...(args.noVersionCheck === undefined ? {} : { noVersionCheck: args.noVersionCheck }),
    ...(args.versionCheck === undefined ? {} : { versionCheck: args.versionCheck }),
    ...(args.userSettingsFlags === undefined ? {} : { userSettingsFlags: args.userSettingsFlags }),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runDebugCommand(args: CliArguments): Promise<number> {
  if (args.configDir) {
    const { project } = await loadProjectWithAdapterFlags(args, { ignoreProfileErrors: true });
    console.log(`Profiles directory: ${await resolveProfilesDirectory(project, args.profilesDirectory)}`);
    return 0;
  }

  let failed = false;
  const report = (label: string, success: boolean, detail: string): void => {
    if (success) console.log(`${label}: ${detail}`);
    else {
      writeCliError(`${label}: ${detail}`);
      failed = true;
    }
  };

  const projectOptions = args.vars ? { variables: args.vars } : {};
  let preliminaryProject: DbtProject;
  try {
    preliminaryProject = await loadCommandProject(args, {
      ...projectOptions,
      deferTarget: true,
      deferUnknownProjectFlags: true,
    });
  } catch (error) {
    report("Project", false, errorText(error));
    return 1;
  }
  configureProjectLogging(args, preliminaryProject);

  let profile: DbtProfile | undefined;
  try {
    profile = await optionalProfile(preliminaryProject, args);
    configureProjectLogging(args, preliminaryProject, profile);
    if (profile) {
      report(
        "Profile",
        true,
        `${profile.profileName} target ${profile.targetName} loaded from ${profile.profilesPath ?? path.join(await resolveProfilesDirectory(preliminaryProject, args.profilesDirectory), "profiles.yml")}`,
      );
    } else {
      report("Profile", false, "no profiles.yml file was found");
    }
  } catch (error) {
    report("Profile", false, errorText(error));
  }

  let adapter: DbtAdapter | undefined;
  if (profile) {
    try {
      adapter = await makeAdapter(profile, preliminaryProject.root, preliminaryProject, args.userSettingsFlags);
      attachCommandAdapter(adapter);
    } catch (error) {
      report("Adapter", false, errorText(error));
    }
  }

  let project: DbtProject;
  try {
    project = profile
      ? await loadCommandProject(args, {
          ...projectOptions,
          target: targetContext(profile),
          ...(adapter?.projectFlagTypes ? { projectFlagTypes: adapter.projectFlagTypes } : {}),
        })
      : await loadCommandProject(args, { ...projectOptions, deferTarget: true });
    if (adapter) configureAdapterProjectFlags(adapter, project, args.userSettingsFlags);
    configureProjectLogging(args, project, profile);
    activateDbtWarningPolicy(args, project);
    checkDbtVersionRequirements([project], dbtVersionCheckOptions(args));
    if (!args.connection) {
      console.log(`dbt version: ${ENGINE_VERSION}`);
      console.log(`Runtime: Node.js ${process.version} on ${process.platform} ${os.release()}`);
      try {
        const { stdout } = await execFile("git", ["--version"]);
        report("Git", true, stdout.trim());
      } catch (error) {
        report("Git", false, `could not be found: ${errorText(error)}`);
      }
    }
    if (!args.connection) report("Project", true, `configuration is valid at ${project.configPath}`);
  } catch (error) {
    report("Project", false, errorText(error));
    return 1;
  }

  activateDbtWarningPolicy(args, project);

  if (!profile) return 1;

  if (adapter) report("Adapter", true, `${adapter.type} adapter is available`);
  else report("Adapter", false, `adapter ${JSON.stringify(profile.adapterType)} is not installed`);
  if (!adapter) return 1;

  let connectionError: unknown;
  try {
    await adapter.connect(profile);
    await adapter.execute("SELECT 1", { fetch: true });
  } catch (error) {
    connectionError = error;
  } finally {
    try {
      await adapter.close();
    } catch (error) {
      connectionError ??= error;
    }
  }
  if (connectionError === undefined) report("Connection", true, `test passed for ${profile.adapterType} target ${profile.targetName}`);
  else report("Connection", false, errorText(connectionError));
  return failed ? 1 : 0;
}

const warnedDeprecatedFlagArguments = new WeakSet<CliArguments>();
const warnedFeatureFlagArguments = new WeakSet<CliArguments>();
const warnedLegacyRunCacheModeArguments = new WeakSet<CliArguments>();

function emitFeatureFlagWarnings(args: CliArguments): void {
  if (warnedFeatureFlagArguments.has(args)) return;
  warnedFeatureFlagArguments.add(args);
  for (const warning of currentFeatureFlags().warnings) {
    emitDbtWarningOnce("FeatureFlag", warning, `[WARNING][FeatureFlag]: ${warning}`);
  }
}

function emitLegacyRunCacheModeWarning(args: CliArguments): void {
  if (!args.legacyRunCacheModeFlagUsed || warnedLegacyRunCacheModeArguments.has(args)) return;
  warnedLegacyRunCacheModeArguments.add(args);
  const message =
    "The `--run-cache-mode` flag has been renamed to `--state-mode` and will be removed in a future release. Please update your invocation to use `--state-mode` instead.";
  emitDbtWarningOnce("DeprecatedOption", message, `[WARNING][DeprecatedOption]: ${message}`);
}

function activateDbtWarningPolicy(args: CliArguments, project: DbtProject): void {
  setDbtWarningPolicy(resolveDbtWarningPolicy(args, project.config.raw, process.env, args.userSettingsFlags));
  warnDeprecatedProjectConfig(project);
  const rawProjectFlags = project.config.raw.flags;
  const projectFlags =
    typeof rawProjectFlags === "object" && rawProjectFlags !== null && !Array.isArray(rawProjectFlags)
      ? (rawProjectFlags as Record<string, unknown>)
      : undefined;
  args.manageStateEnabled = resolveManageStateEnabled({
    ...(args.manageState === undefined ? {} : { manageState: args.manageState }),
    ...(args.noManageState === undefined ? {} : { noManageState: args.noManageState }),
    ...(projectFlags === undefined ? {} : { projectFlags }),
    ...(args.userSettingsFlags === undefined ? {} : { userSettingsFlags: args.userSettingsFlags }),
  });
  emitFeatureFlagWarnings(args);
  emitLegacyRunCacheModeWarning(args);
  if (args.deprecatedCliFlags && args.deprecatedCliFlags.length > 0 && !warnedDeprecatedFlagArguments.has(args)) {
    warnedDeprecatedFlagArguments.add(args);
    const flags = [...new Set(args.deprecatedCliFlags)];
    const joinedFlags =
      flags.length === 1 ? flags[0] : flags.length === 2 ? `${flags[0]} and ${flags[1]}` : `${flags.slice(0, -1).join(", ")}, and ${flags.at(-1)}`;
    const message = `The deprecated CLI flag${flags.length === 1 ? "" : "s"} ${joinedFlags} ${flags.length === 1 ? "has" : "have"} no effect in dbt v2.`;
    emitDbtWarningOnce("dbt1700", message, `[WARNING][dbt1700]: ${message}`);
  }
}

const stateServiceCommands = new Set(["run", "build", "test", "snapshot", "seed", "clone", "freshness", "source", "compile", "show", "list", "ls"]);
const stateRemoteDeferCommands = new Set(["run", "build", "test", "snapshot", "seed", "compile", "show"]);
const stateRemoteSelectorCriteria = new Map([
  ["modified", "MODIFIED"],
  ["new", "NEW"],
  ["unmodified", "UNMODIFIED"],
  ["old", "OLD"],
  ["modified.body", "BODY"],
  ["modified.configs", "CONFIGS"],
  ["modified.relation", "RELATION"],
  ["modified.persisted_descriptions", "PERSISTED_DESCRIPTIONS"],
  ["modified.macros", "MACROS"],
  ["modified.contract", "CONTRACT"],
]);
const stateServiceActionableAuthErrors = new Set([
  "INVALID_STATE_CONFIG",
  "STATE_SERVICE_AUTH_FAILED",
  "STATE_SERVICE_AUTH_REJECTED",
  "STATE_AUTH_INTERACTIVE_REQUIRED",
  "STATE_AUTH_TIMEOUT",
  "STATE_ORGANIZATION_DISABLED",
  "STATE_PLATFORM_ACCOUNT_UNAVAILABLE",
]);

type ActiveStateService = {
  client: StateServiceClient;
  config: NonNullable<ReturnType<typeof resolveStateServiceConfig>>;
};

function hasConfiguredResourceHooks(node: DbtNode): boolean {
  const hasHooks = (value: unknown): boolean =>
    Array.isArray(value) ? value.length > 0 : typeof value === "string" ? value.trim().length > 0 : value !== undefined && value !== null;
  return [node.config.preHook, node.config.pre_hook, node.config["pre-hook"], node.config.postHook, node.config.post_hook, node.config["post-hook"]].some(
    hasHooks,
  );
}

async function createSeedWithStateCache(options: {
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

async function prepareStateServiceForCommand(args: CliArguments, project: DbtProject): Promise<ActiveStateService | undefined> {
  if (!stateServiceCommands.has(args.command) || !args.manageStateEnabled) return undefined;
  const config = resolveStateServiceConfig({ project, manageStateEnabled: args.manageStateEnabled });
  if (!config) return undefined;
  const invocationId = getCliInvocationId() ?? process.env.DBT_INVOCATION_ID;
  const client = new StateServiceClient({
    ...config,
    ...(invocationId ? { invocationId } : {}),
  });
  try {
    const result = await client.validateClientVersion();
    for (const warning of result.warnings) {
      emitDbtWarningOnce("StateServiceWarn", warning, `[WARNING][StateServiceWarn]: ${warning}`);
    }
    if (!result.supported) {
      const message = "This dbt version is not supported by the dbt State service; continuing without dbt State features.";
      emitDbtWarningOnce("StateServiceWarn", message, `[WARNING][StateServiceWarn]: ${message}`);
      client.close();
      return undefined;
    }
    return { client, config };
  } catch (error) {
    client.close();
    if (error instanceof DbtError && stateServiceActionableAuthErrors.has(error.code)) throw error;
    const message = `dbt State client validation failed: ${error instanceof Error ? error.message : String(error)}; executing normally`;
    emitDbtWarningOnce("StateServiceWarn", message, `[WARNING][StateServiceWarn]: ${message}`);
    return undefined;
  }
}

function remoteStateSelectorRequest(args: CliArguments): { selectors: Set<string>; resultSelector: boolean; sourceStatusSelector: boolean } {
  const selectors = new Set<string>();
  const namedSelectorReferences = new Set<string>();
  let resultSelector = false;
  let sourceStatusSelector = false;
  const visit = (value: unknown, seen: Set<object>): void => {
    if (typeof value === "string") {
      const statePattern = /(?:^|[^A-Za-z0-9_])state:([A-Za-z0-9_.-]+)/g;
      for (const match of value.matchAll(statePattern)) if (match[1]) selectors.add(match[1]);
      if (/(?:^|[^A-Za-z0-9_])result:[A-Za-z0-9_.-]+/.test(value)) resultSelector = true;
      if (/(?:^|[^A-Za-z0-9_])source_status:[A-Za-z0-9_.-]+/.test(value)) sourceStatusSelector = true;
      const namedPattern = /(?:^|[^A-Za-z0-9_])selector:([A-Za-z0-9_.-]+)/g;
      for (const match of value.matchAll(namedPattern)) if (match[1]) namedSelectorReferences.add(match[1]);
      return;
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) return;
      seen.add(value);
      for (const entry of value) visit(entry, seen);
      return;
    }
    const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
    if (!record || seen.has(record)) return;
    seen.add(record);
    if (record.method === "state" && typeof record.value === "string") selectors.add(record.value);
    if (record.method === "result") resultSelector = true;
    if (record.method === "source_status") sourceStatusSelector = true;
    if (record.method === "selector" && typeof record.value === "string") namedSelectorReferences.add(record.value);
    for (const entry of Object.values(record)) visit(entry, seen);
  };

  visit(args.select, new Set());
  visit(args.exclude, new Set());
  if (args.namedSelector) namedSelectorReferences.add(args.namedSelector);
  const visitedSelectors = new Set<string>();
  const pending = [...namedSelectorReferences];
  while (pending.length > 0) {
    const name = pending.shift();
    if (!name || visitedSelectors.has(name)) continue;
    visitedSelectors.add(name);
    const named = args.namedSelectors?.get(name);
    if (named === undefined) continue;
    const record = typeof named === "object" && named !== null ? (named as Record<string, unknown>) : undefined;
    const definition = record && Object.hasOwn(record, "definition") ? record.definition : named;
    const before = new Set(namedSelectorReferences);
    visit(definition, new Set());
    for (const reference of namedSelectorReferences) if (!before.has(reference)) pending.push(reference);
  }
  return { selectors, resultSelector, sourceStatusSelector };
}

async function resolveRemoteStateSelectors(options: {
  args: CliArguments;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  adapterType?: string;
  stateService?: ActiveStateService;
}): Promise<void> {
  const { args, discovered, stateService } = options;
  if (args.stateDirectory) return;
  const request = remoteStateSelectorRequest(args);
  if (request.selectors.size === 0 || !stateService) return;
  if (request.resultSelector || request.sourceStatusSelector) {
    throw new DbtError("Result and source status selectors require a local --state artifact", { code: "STATE_REQUIRED" });
  }
  const supportedSelectors = [...request.selectors].filter((selector) => stateRemoteSelectorCriteria.has(selector));
  if (supportedSelectors.length === 0) {
    args.stateSelectors = new Map(args.stateSelectors ?? []);
    return;
  }
  const projectId = stateService.config.platformProjectId;
  if (!projectId) {
    throw new DbtError("Remote State selectors require a dbt Cloud project ID", { code: "STATE_PROJECT_ID_REQUIRED" });
  }
  const nodes = await buildStateSelectorNodeData(discovered, undefined, options.adapterType ? { adapterType: options.adapterType } : {});
  const selectors = new Map(args.stateSelectors ?? []);
  for (const selector of supportedSelectors) {
    const selectorCriteria = stateRemoteSelectorCriteria.get(selector);
    if (!selectorCriteria) continue;
    selectors.set(
      selector,
      await stateService.client.getStateSelection({
        target: stateService.config.deferTo,
        selectorCriteria,
        projectId,
        nodes,
      }),
    );
  }
  args.stateSelectors = selectors;
}

async function resolveRemoteDeferredRelations(options: {
  args: CliArguments;
  project: DbtProject;
  profile?: DbtProfile;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  stateService?: ActiveStateService;
}): Promise<void> {
  const { args, project, profile, discovered, stateService } = options;
  if (!args.defer || args.stateDirectory) return;
  if (!stateRemoteDeferCommands.has(args.command) || !args.manageStateEnabled) {
    throw new DbtError("--defer without --state requires dbt State on a run, build, test, snapshot, seed, compile, or show command", { code: "CLI_USAGE" });
  }
  if (!stateService) {
    throw new DbtError("dbt State is unavailable for remote deferral; check State service settings and authentication", {
      code: "STATE_DEFER_SERVICE_UNAVAILABLE",
    });
  }
  if (!profile) throw new DbtError("dbt State deferral requires a profile target", { code: "PROFILE_NOT_FOUND" });

  const nodes = discovered.nodes.filter((node) => {
    if (!["model", "seed", "snapshot"].includes(node.resourceType)) return false;
    return !(node.resourceType === "model" && node.config.materialized === "ephemeral");
  });
  const selected = new Set(selectedIdsForRendering(args, discovered));
  const unselectedNodeIds = nodes.filter((node) => !selected.has(node.uniqueId)).map((node) => node.uniqueId);
  const deferred = new Map<string, DeferredRelation>();
  if (profile.targetName !== stateService.config.deferTo && unselectedNodeIds.length > 0) {
    const fqnByUniqueId = await stateService.client.resolveDeferredRelations({
      profileName: profile.profileName,
      targetName: stateService.config.deferTo,
      projectName: project.config.name,
      ...(stateService.config.platformProjectId ? { projectId: stateService.config.platformProjectId } : {}),
      nodeUniqueIds: unselectedNodeIds,
    });
    const nodesById = new Map(nodes.map((node) => [node.uniqueId, node]));
    for (const [uniqueId, relationName] of fqnByUniqueId) {
      const node = nodesById.get(uniqueId);
      if (!node || !relationName.trim()) continue;
      const relation: DeferredRelation["relation"] = { identifier: node.alias || node.name };
      if (typeof node.database === "string" || node.database === null) relation.database = node.database;
      if (node.schema) relation.schema = node.schema;
      const materialized = node.config.materialized;
      const type =
        materialized === "view" || materialized === "external" || materialized === "table_function"
          ? "view"
          : materialized === "materialized_view"
            ? "materialized_view"
            : materialized === "streaming_table"
              ? "streaming_table"
              : "table";
      deferred.set(uniqueId, {
        relation,
        relationName,
        type,
        description: node.description,
        compiledCode: node.compiledCode ?? null,
        meta:
          typeof node.config.meta === "object" && node.config.meta !== null && !Array.isArray(node.config.meta)
            ? (node.config.meta as Record<string, unknown>)
            : {},
        tags: node.tags,
        config: node.config,
      });
    }
  }
  args.deferredRelations = deferred;
}

function configureProjectLogging(args: CliArguments, project: DbtProject, profile?: DbtProfile): void {
  const rawFlags = project.config.raw.flags;
  const projectFlags = typeof rawFlags === "object" && rawFlags !== null && !Array.isArray(rawFlags) ? (rawFlags as Record<string, unknown>) : undefined;
  configureCliLogging({
    projectRoot: project.root,
    projectName: project.config.name,
    targetPath: project.config.targetPath,
    ...(args.profilesDirectory === undefined && profile?.profilesPath === undefined
      ? {}
      : { profilesDirectory: args.profilesDirectory ?? path.dirname(profile?.profilesPath ?? "") }),
    ...(args.sendAnonymousUsageStats === undefined ? {} : { sendAnonymousUsageStats: args.sendAnonymousUsageStats }),
    ...(args.logPath === undefined ? {} : { logPath: args.logPath }),
    ...(args.logFormat === undefined ? {} : { logFormat: args.logFormat }),
    ...(args.logLevel === undefined ? {} : { logLevel: args.logLevel }),
    ...(args.logFormatFile === undefined ? {} : { logFormatFile: args.logFormatFile }),
    ...(args.logLevelFile === undefined ? {} : { logLevelFile: args.logLevelFile }),
    ...(args.debug === undefined ? {} : { debug: args.debug }),
    ...(args.quiet === undefined ? {} : { quiet: args.quiet }),
    ...(args.useColors === undefined ? {} : { useColors: args.useColors }),
    ...(args.useColorsFile === undefined ? {} : { useColorsFile: args.useColorsFile }),
    ...(projectFlags === undefined ? {} : { projectFlags }),
    ...(args.userSettingsFlags === undefined ? {} : { userSettingsFlags: args.userSettingsFlags }),
    ...(profile?.globalConfig === undefined ? {} : { profileConfig: profile.globalConfig }),
  });
}

function requireExecutionTarget(profile: DbtProfile | undefined, adapter: DbtAdapter | undefined): DbtAdapter {
  if (!profile) throw new DbtError("A profiles.yml target is required for this command", { code: "PROFILE_REQUIRED" });
  if (!adapter) throw new DbtError(`The ${JSON.stringify(profile.adapterType)} adapter is not installed`, { code: "ADAPTER_NOT_FOUND" });
  return adapter;
}

function executionThreadLimit(profile: DbtProfile, adapter?: DbtAdapter): number {
  if (profile.threads > 0) return profile.threads;
  const adapterLimit = adapter?.maxConcurrentNodeLimit;
  return Number.isSafeInteger(adapterLimit) && adapterLimit !== undefined && adapterLimit > 0 ? adapterLimit : Math.max(1, os.availableParallelism());
}

function executionConcurrencyCeiling(profile: DbtProfile, adapter: DbtAdapter): number {
  const threadLimit = executionThreadLimit(profile, adapter);
  const adapterLimit = adapter.maxConcurrentNodeLimit ?? adapter.maxConcurrentNodes;
  return Number.isSafeInteger(adapterLimit) && adapterLimit !== undefined && adapterLimit > 0 ? Math.max(1, Math.min(threadLimit, adapterLimit)) : threadLimit;
}

function executionConcurrency(profile: DbtProfile, adapter: DbtAdapter): number {
  const threadLimit = executionThreadLimit(profile, adapter);
  const adapterLimit = adapter.maxConcurrentNodes;
  return Number.isSafeInteger(adapterLimit) && adapterLimit !== undefined && adapterLimit > 0 ? Math.max(1, Math.min(threadLimit, adapterLimit)) : threadLimit;
}

function withAdapterExecutionContext<T>(adapter: DbtAdapter, action: () => Promise<T>): Promise<T> {
  return adapter.withExecutionContext ? adapter.withExecutionContext(action) : action();
}

function microbatchConcurrency(profile: DbtProfile, adapter: DbtAdapter): number {
  if (adapter.supportsMicrobatchConcurrency !== true || !adapter.withMicrobatchExecutionContext) return 1;
  const adapterLimit = adapter.maxConcurrentMicrobatches;
  const threadLimit = executionThreadLimit(profile, adapter);
  return Number.isSafeInteger(adapterLimit) && adapterLimit !== undefined && adapterLimit > 0 ? Math.max(1, Math.min(threadLimit, adapterLimit)) : threadLimit;
}

function jinjaBlocks(source: string): string[] {
  return [...source.matchAll(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g)].map((match) => match[0] ?? "");
}

function jinjaUsesThis(source: string): boolean {
  return jinjaBlocks(source).some((block) => /\bthis\b/.test(block));
}

function jinjaMacroCalls(source: string): Set<string> {
  const names = new Set<string>();
  for (const block of jinjaBlocks(source)) {
    for (const match of block.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const name = match[1];
      if (name) names.add(name);
    }
  }
  return names;
}

function microbatchModelUsesThis(node: DbtNode, discovered: Awaited<ReturnType<typeof discoverProject>>): boolean {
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

function projectBatchTests(project: DbtProject): boolean | undefined {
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

function projectNullSafeKeyEquality(project: DbtProject): boolean {
  const rawFlags = project.config.raw.flags;
  return (
    typeof rawFlags === "object" &&
    rawFlags !== null &&
    !Array.isArray(rawFlags) &&
    (rawFlags as Record<string, unknown>).enable_truthy_nulls_equals_macro === true
  );
}

function projectSnowflakeDefaultTransientDynamicTables(project: DbtProject, userSettingsFlags?: Record<string, unknown>): boolean {
  const rawFlags = project.config.raw.flags;
  if (typeof rawFlags === "object" && rawFlags !== null && !Array.isArray(rawFlags)) {
    const projectValue = (rawFlags as Record<string, unknown>).snowflake_default_transient_dynamic_tables;
    if (typeof projectValue === "boolean") return projectValue;
  }
  return userSettingsFlags?.snowflake_default_transient_dynamic_tables === true;
}

function unitTestDisplayName(unitTest: UnitTestDefinition): string {
  return unitTest.version === undefined ? unitTest.name : `${unitTest.name} (v${unitTest.version})`;
}

function parseBooleanEnvironment(value: string, name: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes"].includes(normalized)) return true;
  if (["0", "false", "no"].includes(normalized)) return false;
  throw new DbtError(`${name} must be true or false`, { code: "CLI_USAGE" });
}

function projectFailFast(project: DbtProject): boolean | undefined {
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

function shouldFailFast(args: CliArguments, project: DbtProject): boolean {
  if (args.failFast !== undefined) return args.failFast;
  const environmentValue = process.env.DBT_ENGINE_FAIL_FAST;
  if (environmentValue !== undefined) return parseBooleanEnvironment(environmentValue, "DBT_ENGINE_FAIL_FAST");
  return projectFailFast(project) ?? (typeof args.userSettingsFlags?.fail_fast === "boolean" ? args.userSettingsFlags.fail_fast : false);
}

function shouldBatchTests(args: CliArguments, project: DbtProject): boolean {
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

function batchTestGroupKey(node: DbtNode, storeFailuresFlag: boolean): string | undefined {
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

function batchTestGroups(nodes: DbtNode[], storeFailuresFlag: boolean): Map<string, DbtNode[]> {
  const groups = new Map<string, DbtNode[]>();
  for (const node of nodes) {
    const key = batchTestGroupKey(node, storeFailuresFlag);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), node]);
  }
  return new Map([...groups].filter(([, group]) => group.length > 1));
}

interface RetryPlan {
  command: string;
  selectedIds: string[];
  warnedIds: string[];
  targetName?: string;
  adapterOverride?: string;
  threads?: number;
  stateDirectory?: string;
  deferStateDirectory?: string;
  defer: boolean;
  favorState: boolean;
  fullRefresh: boolean;
  empty: boolean;
  storeFailures: boolean;
  batchTests?: boolean;
  failFast?: boolean;
  staticAnalysis?: NonNullable<CliArguments["staticAnalysis"]>;
  stateMode?: NonNullable<CliArguments["stateMode"]>;
  select?: string;
  exclude?: string;
  limit?: string;
  outputDirectory?: string;
  warnError?: boolean;
  warnErrorOptions?: NonNullable<CliArguments["warnErrorOptions"]>;
  resourceType?: string;
  excludeResourceType?: string;
  indirectSelection?: IndirectSelectionMode;
  macroName?: string;
  macroArgs?: Record<string, unknown>;
  operationSql?: string;
  variables?: Record<string, unknown>;
  eventTimeStart?: string;
  eventTimeEnd?: string;
  sample?: string;
  sampleWindow?: DbtSampleWindow;
  microbatchRetryBatches?: Record<string, DbtMicrobatchExecution[]>;
  functionRetryStatuses?: Record<string, Array<{ definedIn: string; status: "success" | "error" }>>;
}

async function readRetryPlan(project: DbtProject): Promise<RetryPlan> {
  const artifactPath = path.resolve(project.root, project.config.targetPath, "run_results.json");
  let source: string;
  try {
    source = await readFile(artifactPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DbtError(`No previous run results were found at ${path.relative(project.root, artifactPath)}`, {
        code: "RETRY_RESULTS_NOT_FOUND",
        filePath: artifactPath,
      });
    }
    throw new DbtError(`Could not read previous run results: ${error instanceof Error ? error.message : String(error)}`, {
      code: "RETRY_RESULTS_INVALID",
      filePath: artifactPath,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    throw new DbtError(`Could not read previous run results: ${error instanceof Error ? error.message : String(error)}`, {
      code: "RETRY_RESULTS_INVALID",
      filePath: artifactPath,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DbtError("Previous run results must contain a JSON object", { code: "RETRY_RESULTS_INVALID", filePath: artifactPath });
  }
  const artifact = parsed as { args?: unknown; results?: unknown };
  if (!Array.isArray(artifact.results)) {
    throw new DbtError("Previous run results do not include a results array", { code: "RETRY_RESULTS_INVALID", filePath: artifactPath });
  }

  const invocationArgs =
    typeof artifact.args === "object" && artifact.args !== null && !Array.isArray(artifact.args) ? (artifact.args as Record<string, unknown>) : {};
  const recordedCommand =
    typeof invocationArgs.retry_command === "string" ? invocationArgs.retry_command : typeof invocationArgs.which === "string" ? invocationArgs.which : "";
  const retryableStatuses = new Set(["error", "partial success", "partial_success", "fail", "skipped"]);
  const microbatchRetryBatches: Record<string, DbtMicrobatchExecution[]> = {};
  const functionRetryStatuses: RetryPlan["functionRetryStatuses"] = {};
  for (const entry of artifact.results) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const result = entry as Record<string, unknown>;
    const response =
      typeof result.adapter_response === "object" && result.adapter_response !== null && !Array.isArray(result.adapter_response)
        ? (result.adapter_response as Record<string, unknown>)
        : {};
    const functionStatuses = response.function_overload_statuses;
    if (typeof result.unique_id === "string" && Array.isArray(functionStatuses)) {
      const statuses = functionStatuses.flatMap((value) => {
        if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
        const status = value as Record<string, unknown>;
        if (typeof status.defined_in !== "string" || (status.status !== "success" && status.status !== "error")) return [];
        return [{ definedIn: status.defined_in, status: status.status as "success" | "error" }];
      });
      if (statuses.length > 0) functionRetryStatuses[result.unique_id] = statuses;
    }
    if (typeof result.unique_id !== "string" || !Array.isArray(response.microbatch_failed_batches)) continue;
    const batches = response.microbatch_failed_batches.flatMap((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
      const batch = value as Record<string, unknown>;
      if (
        typeof batch.id !== "string" ||
        typeof batch.eventTime !== "string" ||
        typeof batch.eventTimeStart !== "string" ||
        typeof batch.eventTimeEnd !== "string" ||
        !Number.isSafeInteger(batch.index) ||
        !Number.isSafeInteger(batch.total)
      )
        return [];
      return [
        {
          id: batch.id,
          index: batch.index as number,
          total: batch.total as number,
          eventTime: batch.eventTime,
          eventTimeStart: batch.eventTimeStart,
          eventTimeEnd: batch.eventTimeEnd,
        },
      ];
    });
    if (batches.length > 0) microbatchRetryBatches[result.unique_id] = batches;
  }
  const selectedIds = [
    ...new Set(
      artifact.results.flatMap((entry) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
        const result = entry as Record<string, unknown>;
        if (typeof result.unique_id !== "string" || result.unique_id.startsWith("operation.")) return [];
        if (result.status === "skipped" && result.message === "Check is disabled") return [];
        return retryableStatuses.has(String(result.status)) ? [result.unique_id] : [];
      }),
    ),
  ];
  const warnedIds = [
    ...new Set(
      artifact.results.flatMap((entry) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
        const result = entry as Record<string, unknown>;
        return result.status === "warn" && typeof result.unique_id === "string" && !result.unique_id.startsWith("operation.") ? [result.unique_id] : [];
      }),
    ),
  ];
  const resourceType = Array.isArray(invocationArgs.resource_type)
    ? invocationArgs.resource_type.filter((value): value is string => typeof value === "string").join(" ")
    : typeof invocationArgs.resource_type === "string"
      ? invocationArgs.resource_type
      : undefined;
  const excludeResourceType = Array.isArray(invocationArgs.exclude_resource_types)
    ? invocationArgs.exclude_resource_types.filter((value): value is string => typeof value === "string").join(" ")
    : typeof invocationArgs.exclude_resource_types === "string"
      ? invocationArgs.exclude_resource_types
      : undefined;
  const macroArgs =
    typeof invocationArgs.macro_args === "object" && invocationArgs.macro_args !== null && !Array.isArray(invocationArgs.macro_args)
      ? (invocationArgs.macro_args as Record<string, unknown>)
      : undefined;
  const variables =
    typeof invocationArgs.vars === "object" && invocationArgs.vars !== null && !Array.isArray(invocationArgs.vars)
      ? (invocationArgs.vars as Record<string, unknown>)
      : undefined;
  const indirectSelection =
    invocationArgs.indirect_selection === "eager" ||
    invocationArgs.indirect_selection === "cautious" ||
    invocationArgs.indirect_selection === "buildable" ||
    invocationArgs.indirect_selection === "empty"
      ? invocationArgs.indirect_selection
      : undefined;
  const batchTests = typeof invocationArgs.batch_tests === "boolean" ? invocationArgs.batch_tests : undefined;
  const failFast = typeof invocationArgs.fail_fast === "boolean" ? invocationArgs.fail_fast : undefined;
  const threads =
    typeof invocationArgs.threads === "number" && Number.isSafeInteger(invocationArgs.threads) && invocationArgs.threads >= 0
      ? invocationArgs.threads
      : undefined;
  const staticAnalysis =
    invocationArgs.static_analysis === "baseline" || invocationArgs.static_analysis === "strict" || invocationArgs.static_analysis === "off"
      ? invocationArgs.static_analysis
      : undefined;
  const runCacheMode =
    invocationArgs.run_cache_mode === "noop" || invocationArgs.run_cache_mode === "read-write" || invocationArgs.run_cache_mode === "write-only"
      ? invocationArgs.run_cache_mode
      : invocationArgs.state_mode === "noop" || invocationArgs.state_mode === "read-write" || invocationArgs.state_mode === "write-only"
        ? invocationArgs.state_mode
        : undefined;
  const warnError = typeof invocationArgs.warn_error === "boolean" ? invocationArgs.warn_error : undefined;
  const warnErrorOptions =
    invocationArgs.warn_error_options === undefined ? undefined : validateWarnErrorOptions(invocationArgs.warn_error_options, "run_results.json");
  const select = typeof invocationArgs.select === "string" ? invocationArgs.select : undefined;
  const exclude = typeof invocationArgs.exclude === "string" ? invocationArgs.exclude : undefined;
  const sample = typeof invocationArgs.sample === "string" ? invocationArgs.sample : undefined;
  let sampleWindow: DbtSampleWindow | undefined;
  if (invocationArgs.sample_window !== undefined) {
    const configuredWindow = invocationArgs.sample_window;
    if (
      typeof configuredWindow !== "object" ||
      configuredWindow === null ||
      Array.isArray(configuredWindow) ||
      typeof (configuredWindow as Record<string, unknown>).start !== "string" ||
      typeof (configuredWindow as Record<string, unknown>).end !== "string"
    ) {
      throw new DbtError("Previous run results contain an invalid sample window", { code: "RETRY_RESULTS_INVALID", filePath: artifactPath });
    }
    try {
      sampleWindow = buildSampleWindow(
        JSON.stringify({
          start: (configuredWindow as Record<string, string>).start,
          end: (configuredWindow as Record<string, string>).end,
        }),
      );
    } catch (error) {
      throw new DbtError("Previous run results contain an invalid sample window", { code: "RETRY_RESULTS_INVALID", filePath: artifactPath, cause: error });
    }
  }
  const limit = typeof invocationArgs.limit === "string" ? invocationArgs.limit : undefined;
  const outputDirectory = typeof invocationArgs.output_dir === "string" ? invocationArgs.output_dir : undefined;

  return {
    command: recordedCommand,
    selectedIds,
    warnedIds,
    ...(typeof invocationArgs.target === "string" ? { targetName: invocationArgs.target } : {}),
    ...(typeof invocationArgs.adapter_override === "string" ? { adapterOverride: invocationArgs.adapter_override } : {}),
    ...(threads === undefined ? {} : { threads }),
    ...(typeof invocationArgs.state === "string" ? { stateDirectory: invocationArgs.state } : {}),
    ...(typeof invocationArgs.defer_state === "string" ? { deferStateDirectory: invocationArgs.defer_state } : {}),
    defer: invocationArgs.defer === true,
    favorState: invocationArgs.favor_state === true,
    fullRefresh: invocationArgs.full_refresh === true,
    empty: invocationArgs.empty === true,
    storeFailures: invocationArgs.store_failures === true,
    ...(batchTests === undefined ? {} : { batchTests }),
    ...(failFast === undefined ? {} : { failFast }),
    ...(staticAnalysis === undefined ? {} : { staticAnalysis }),
    ...(runCacheMode === undefined ? {} : { stateMode: runCacheMode }),
    ...(select === undefined ? {} : { select }),
    ...(exclude === undefined ? {} : { exclude }),
    ...(limit === undefined ? {} : { limit }),
    ...(outputDirectory === undefined ? {} : { outputDirectory }),
    ...(warnError === undefined ? {} : { warnError }),
    ...(warnErrorOptions === undefined ? {} : { warnErrorOptions }),
    ...(resourceType ? { resourceType } : {}),
    ...(excludeResourceType ? { excludeResourceType } : {}),
    ...(indirectSelection ? { indirectSelection } : {}),
    ...(typeof invocationArgs.macro === "string" ? { macroName: invocationArgs.macro } : {}),
    ...(macroArgs ? { macroArgs } : {}),
    ...(typeof invocationArgs.sql === "string" ? { operationSql: invocationArgs.sql } : {}),
    ...(variables ? { variables } : {}),
    ...(typeof invocationArgs.event_time_start === "string" ? { eventTimeStart: invocationArgs.event_time_start } : {}),
    ...(typeof invocationArgs.event_time_end === "string" ? { eventTimeEnd: invocationArgs.event_time_end } : {}),
    ...(sample === undefined ? {} : { sample }),
    ...(sampleWindow === undefined ? {} : { sampleWindow }),
    ...(Object.keys(microbatchRetryBatches).length > 0 ? { microbatchRetryBatches } : {}),
    ...(Object.keys(functionRetryStatuses).length > 0 ? { functionRetryStatuses } : {}),
  };
}

function relationFor(node: Pick<DbtNode, "database" | "schema" | "alias">, profile: DbtProfile): RelationParts {
  return {
    database: node.database ?? profile.database ?? null,
    schema: node.schema || profile.schema,
    identifier: node.alias,
  };
}

function resolvePythonModelRelations(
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

function clickhouseDistributedLocalRelation(relation: RelationParts, profile: DbtProfile): RelationParts {
  const suffix = profile.target.local_suffix ?? profile.target.localSuffix;
  const prefix = profile.target.local_db_prefix ?? profile.target.localDbPrefix;
  return {
    ...relation,
    schema: `${typeof prefix === "string" ? prefix : ""}${relation.schema ?? profile.schema ?? "default"}`,
    identifier: `${relation.identifier}${typeof suffix === "string" ? suffix : "_local"}`,
  };
}

async function writeRunSql(project: DbtProject, node: DbtNode): Promise<void> {
  const outputPath = runArtifactPath(project, node);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${(node.compiledCode ?? node.rawCode).trim()}\n`, "utf8");
}

const INIT_ADAPTER_TYPES = ["duckdb", "postgres", ...ADBC_ADAPTER_TYPES] as const;

interface InitProfileTemplateInput {
  type: "string" | "int" | "float" | "bool" | "infer";
  hint?: string;
  default?: string | number | boolean;
  hideInput: boolean;
}

type InitProfileTemplateNode =
  | { kind: "input"; input: InitProfileTemplateInput }
  | { kind: "fixed"; field: string; value: unknown }
  | { kind: "choice"; choices: Record<string, Record<string, InitProfileTemplateNode>> };

interface InitProfileTemplate {
  filePath: string;
  fixed: Record<string, unknown>;
  prompts: Record<string, InitProfileTemplateNode>;
}

function initTemplateMapping(value: unknown, key: string, filePath: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`${key} in profile_template.yml must be a mapping`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  return value as Record<string, unknown>;
}

async function readInitProfileTemplateFile(filePath: string): Promise<InitProfileTemplate | undefined> {
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  const raw = yamlToJS(() => document.toJS(), { code: "INVALID_PROFILE_TEMPLATE", filePath });
  const root = initTemplateMapping(raw, "profile_template.yml", filePath);
  const unexpectedKeys = Object.keys(root).filter((key) => key !== "fixed" && key !== "prompts");
  if (unexpectedKeys.length > 0) {
    throw new DbtError(
      `Unexpected key${unexpectedKeys.length === 1 ? "" : "s"} ${unexpectedKeys.map((key) => JSON.stringify(key)).join(", ")} in profile_template.yml`,
      { code: "INVALID_PROFILE_TEMPLATE", filePath },
    );
  }
  const fixed = initTemplateMapping(root.fixed, "fixed", filePath);
  const prompts = parseInitProfileTemplateNodes(root.prompts, "prompts", filePath);
  if (fixed.type !== undefined && (typeof fixed.type !== "string" || fixed.type.trim().length === 0)) {
    throw new DbtError("fixed.type in profile_template.yml must be a non-empty adapter name", { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  if (fixed.target !== undefined && (typeof fixed.target !== "string" || fixed.target.trim().length === 0)) {
    throw new DbtError("fixed.target in profile_template.yml must be a non-empty target name", { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  return { filePath, fixed, prompts };
}

function parseInitProfileTemplateNodes(value: unknown, key: string, filePath: string): Record<string, InitProfileTemplateNode> {
  const mapping = initTemplateMapping(value, key, filePath);
  const nodes: Record<string, InitProfileTemplateNode> = {};
  for (const [name, fieldValue] of Object.entries(mapping)) {
    if (name.startsWith("_choose")) {
      const choicesMapping = initTemplateMapping(fieldValue, `${key}.${name}`, filePath);
      const choices: Record<string, Record<string, InitProfileTemplateNode>> = {};
      for (const [choiceName, choiceValue] of Object.entries(choicesMapping)) {
        choices[choiceName] = parseInitProfileTemplateNodes(choiceValue, `${key}.${name}.${choiceName}`, filePath);
      }
      if (Object.keys(choices).length === 0) {
        throw new DbtError(`${key}.${name} in profile_template.yml must define at least one choice`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
      }
      nodes[name] = { kind: "choice", choices };
    } else if (name.startsWith("_fixed")) {
      const field = name.slice(7);
      if (field.length === 0) {
        throw new DbtError(`${key}.${name} in profile_template.yml must name a profile field`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
      }
      nodes[name] = { kind: "fixed", field, value: fieldValue };
    } else {
      nodes[name] = { kind: "input", input: parseInitProfileTemplateInput(fieldValue, `${key}.${name}`, filePath) };
    }
  }
  return nodes;
}

function parseInitProfileTemplateInput(value: unknown, key: string, filePath: string): InitProfileTemplateInput {
  const descriptor = initTemplateMapping(value, key, filePath);
  const unexpectedPromptKeys = Object.keys(descriptor).filter((key) => !["type", "hint", "default", "hide_input"].includes(key));
  if (unexpectedPromptKeys.length > 0) {
    throw new DbtError(
      `Unexpected key${unexpectedPromptKeys.length === 1 ? "" : "s"} in ${key}: ${unexpectedPromptKeys.map((name) => JSON.stringify(name)).join(", ")}`,
      { code: "INVALID_PROFILE_TEMPLATE", filePath },
    );
  }
  const type = descriptor.type ?? "infer";
  if (type !== "string" && type !== "int" && type !== "float" && type !== "bool" && type !== "infer") {
    throw new DbtError(`${key}.type in profile_template.yml must be string, int, float, or bool`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  if (descriptor.hint !== undefined && typeof descriptor.hint !== "string") {
    throw new DbtError(`${key}.hint in profile_template.yml must be a string`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  if (descriptor.hide_input !== undefined && typeof descriptor.hide_input !== "boolean") {
    throw new DbtError(`${key}.hide_input in profile_template.yml must be a boolean`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  const defaultValue = descriptor.default;
  const validDefault =
    defaultValue === undefined ||
    (type === "string" && typeof defaultValue === "string") ||
    (type === "int" && typeof defaultValue === "number" && Number.isInteger(defaultValue)) ||
    (type === "float" && typeof defaultValue === "number" && Number.isFinite(defaultValue)) ||
    (type === "bool" && typeof defaultValue === "boolean") ||
    (type === "infer" && (typeof defaultValue === "string" || typeof defaultValue === "number" || typeof defaultValue === "boolean"));
  if (!validDefault) {
    throw new DbtError(`${key}.default in profile_template.yml must match type ${type}`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  const normalizedDefault = defaultValue as string | number | boolean | undefined;
  return {
    type,
    ...(descriptor.hint === undefined ? {} : { hint: descriptor.hint }),
    ...(normalizedDefault === undefined ? {} : { default: normalizedDefault }),
    hideInput: descriptor.hide_input === true,
  };
}

async function readProjectInitProfileTemplate(projectRoot: string): Promise<InitProfileTemplate | undefined> {
  return readInitProfileTemplateFile(path.join(projectRoot, "profile_template.yml"));
}

async function resolveAdapterInitProfileTemplate(projectRoot: string, adapterType: string): Promise<InitProfileTemplate | undefined> {
  const adapterTemplatePath = await findAdapterProfileTemplateFile(adapterType, projectRoot);
  const adapterTemplate = adapterTemplatePath ? await readInitProfileTemplateFile(adapterTemplatePath) : undefined;
  if (adapterTemplate?.fixed.type !== undefined && adapterTemplate.fixed.type !== adapterType) {
    throw new DbtError(`Adapter template type ${JSON.stringify(adapterTemplate.fixed.type)} does not match ${JSON.stringify(adapterType)}`, {
      code: "INVALID_PROFILE_TEMPLATE",
      filePath: adapterTemplate.filePath,
    });
  }
  return adapterTemplate;
}

async function promptForInitTemplateValue(field: string, prompt: InitProfileTemplateInput, filePath: string): Promise<string | number | boolean> {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let value: string | number | boolean;
  if (!interactive) {
    if (prompt.default === undefined) {
      throw new DbtError(`Cannot prompt for ${JSON.stringify(field)} from ${filePath} without an interactive terminal or a default value`, {
        code: "CLI_USAGE",
        filePath,
      });
    }
    value = prompt.default;
  } else {
    const hint = prompt.hint ? ` (${prompt.hint})` : "";
    const defaultValue = prompt.default === undefined || prompt.hideInput ? "" : ` [${prompt.default}]`;
    const answer = await promptForInitTemplateText(`${field}${hint}${defaultValue}: `, prompt.hideInput);
    const normalized = answer?.trim() ?? "";
    value = normalized.length === 0 && prompt.default !== undefined ? prompt.default : normalized;
  }
  const inferredType =
    prompt.type === "infer"
      ? typeof prompt.default === "boolean"
        ? "bool"
        : typeof prompt.default === "number"
          ? Number.isInteger(prompt.default)
            ? "int"
            : "float"
          : "string"
      : prompt.type;
  if (inferredType === "int" || inferredType === "float") {
    if (typeof value === "string" && value.trim().length === 0) {
      throw new DbtError(`Value for ${JSON.stringify(field)} must be an integer`, { code: "CLI_USAGE", filePath });
    }
    const number = typeof value === "number" ? value : Number(value);
    if ((inferredType === "int" && !Number.isSafeInteger(number)) || (inferredType === "float" && !Number.isFinite(number))) {
      throw new DbtError(`Value for ${JSON.stringify(field)} must be a ${inferredType === "int" ? "integer" : "number"}`, { code: "CLI_USAGE", filePath });
    }
    return number;
  }
  if (inferredType === "bool") {
    if (typeof value === "boolean") return value;
    const normalized = String(value).trim().toLowerCase();
    if (["1", "true", "t", "yes", "y", "on"].includes(normalized)) return true;
    if (["0", "false", "f", "no", "n", "off"].includes(normalized)) return false;
    throw new DbtError(`Value for ${JSON.stringify(field)} must be a boolean`, { code: "CLI_USAGE", filePath });
  }
  return String(value);
}

async function promptForInitTemplateText(question: string, hideInput = false): Promise<string | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  const outputState = { hidden: false };
  const output = new Writable({
    write(chunk: Buffer | string, encoding, callback) {
      if (outputState.hidden) {
        callback();
        return;
      }
      process.stdout.write(chunk, encoding, callback);
    },
  });
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  try {
    if (!hideInput) return await terminal.question(question);
    process.stdout.write(question);
    outputState.hidden = true;
    const answer = await terminal.question("");
    outputState.hidden = false;
    process.stdout.write("\n");
    return answer;
  } finally {
    outputState.hidden = false;
    terminal.close();
    output.end();
  }
}

async function selectInitProfileTemplateChoice(
  field: string,
  choices: Readonly<Record<string, Record<string, InitProfileTemplateNode>>>,
  filePath: string,
): Promise<string> {
  const names = Object.keys(choices);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new DbtError(`Choose a value for ${JSON.stringify(field)} from ${filePath} in an interactive terminal`, { code: "CLI_USAGE", filePath });
  }
  console.log(`Choose ${field.replace(/^_choose_/, "").replaceAll("_", " ")}:`);
  names.forEach((name, index) => {
    console.log(`  ${index + 1}. ${name}`);
  });
  const answer = (await promptForInitTemplateText("Selection [1]: "))?.trim() ?? "";
  if (answer.length === 0) {
    const first = names[0];
    if (first) return first;
  }
  const selected = Number(answer);
  const byNumber = Number.isSafeInteger(selected) && selected > 0 ? names[selected - 1] : undefined;
  const byName = Object.hasOwn(choices, answer) ? answer : undefined;
  const choice = byNumber ?? byName;
  if (!choice) throw new DbtError(`Choose a listed value for ${JSON.stringify(field)}`, { code: "CLI_USAGE", filePath });
  return choice;
}

async function collectInitProfileTemplate(
  template: InitProfileTemplate,
  adapterType?: string,
): Promise<{ targetName: string; target: Record<string, unknown> }> {
  const target = { ...template.fixed };
  const applyPrompts = async (nodes: Record<string, InitProfileTemplateNode>): Promise<void> => {
    for (const [name, node] of Object.entries(nodes)) {
      if (node.kind === "fixed") {
        target[node.field] = node.value;
      } else if (node.kind === "input") {
        target[name] = await promptForInitTemplateValue(name, node.input, template.filePath);
      } else {
        const choiceName = await selectInitProfileTemplateChoice(name, node.choices, template.filePath);
        const choice = node.choices[choiceName];
        if (!choice)
          throw new DbtError(`Profile template choice ${JSON.stringify(choiceName)} was not found`, {
            code: "INVALID_PROFILE_TEMPLATE",
            filePath: template.filePath,
          });
        await applyPrompts(choice);
      }
    }
  };
  await applyPrompts(template.prompts);
  const configuredTargetName = target.target;
  delete target.target;
  const targetName = configuredTargetName === undefined ? "dev" : configuredTargetName;
  if (typeof targetName !== "string" || targetName.trim().length === 0) {
    throw new DbtError("The target value in profile_template.yml must be a non-empty string", {
      code: "INVALID_PROFILE_TEMPLATE",
      filePath: template.filePath,
    });
  }
  if (target.type === undefined && adapterType !== undefined) target.type = adapterType;
  if (typeof target.type !== "string" || target.type.trim().length === 0) {
    throw new DbtError("profile_template.yml must provide an adapter type", { code: "INVALID_PROFILE_TEMPLATE", filePath: template.filePath });
  }
  if (adapterType !== undefined && target.type !== adapterType) {
    throw new DbtError(`Profile template type ${JSON.stringify(target.type)} does not match adapter ${JSON.stringify(adapterType)}`, {
      code: "INVALID_PROFILE_TEMPLATE",
      filePath: template.filePath,
    });
  }
  return { targetName: targetName.trim(), target };
}

function initProfileTarget(adapterType: string, projectName: string): Record<string, unknown> {
  const environmentValue = (name: string): string => `{{ env_var('${name}') }}`;
  const common = { type: adapterType, threads: 4 };
  switch (adapterType) {
    case "exasol":
      return {
        ...common,
        host: environmentValue("EXASOL_HOST"),
        port: 8563,
        user: environmentValue("EXASOL_USER"),
        password: environmentValue("EXASOL_PASSWORD"),
        schema: "DBT",
        encryption: true,
        validate_server_certificate: true,
      };
    case "athena":
      return {
        ...common,
        database: "AwsDataCatalog",
        schema: "default",
        work_group: "primary",
        s3_staging_dir: environmentValue("ATHENA_S3_STAGING_DIR"),
      };
    case "duckdb":
      return { ...common, path: `${projectName}.duckdb`, schema: "main" };
    case "postgres":
      return {
        ...common,
        host: "localhost",
        port: 5432,
        user: environmentValue("DBT_USER"),
        password: environmentValue("DBT_PASSWORD"),
        dbname: environmentValue("DBT_DATABASE"),
        schema: "public",
      };
    case "bigquery":
      return { ...common, project: environmentValue("DBT_GCP_PROJECT"), dataset: "analytics", location: "US" };
    case "clickhouse":
      return {
        ...common,
        host: environmentValue("CLICKHOUSE_HOST"),
        port: 8123,
        user: environmentValue("CLICKHOUSE_USER"),
        password: environmentValue("CLICKHOUSE_PASSWORD"),
        database: "default",
        schema: "default",
      };
    case "lakecompute":
      return { ...common, token: environmentValue("DBT_COMPUTE_AUTH_TOKEN"), schema: "main" };
    case "databricks":
      return {
        ...common,
        host: environmentValue("DATABRICKS_HOST"),
        http_path: environmentValue("DATABRICKS_HTTP_PATH"),
        token: environmentValue("DATABRICKS_TOKEN"),
        catalog: "main",
        schema: "default",
      };
    case "redshift":
      return {
        ...common,
        host: environmentValue("REDSHIFT_HOST"),
        port: 5439,
        user: environmentValue("REDSHIFT_USER"),
        password: environmentValue("REDSHIFT_PASSWORD"),
        dbname: environmentValue("REDSHIFT_DATABASE"),
        schema: "public",
      };
    case "snowflake":
      return {
        ...common,
        account: environmentValue("SNOWFLAKE_ACCOUNT"),
        user: environmentValue("SNOWFLAKE_USER"),
        password: environmentValue("SNOWFLAKE_PASSWORD"),
        warehouse: environmentValue("SNOWFLAKE_WAREHOUSE"),
        role: environmentValue("SNOWFLAKE_ROLE"),
        database: projectName.toUpperCase(),
        schema: "PUBLIC",
      };
    case "spark":
      return {
        ...common,
        host: environmentValue("SPARK_HOST"),
        port: 15002,
        token: environmentValue("SPARK_TOKEN"),
        schema: "default",
      };
    case "trino":
      return {
        ...common,
        host: environmentValue("TRINO_HOST"),
        port: 8443,
        user: environmentValue("TRINO_USER"),
        password: environmentValue("TRINO_PASSWORD"),
        database: environmentValue("TRINO_CATALOG"),
        schema: environmentValue("TRINO_SCHEMA"),
      };
    case "starburst":
      return {
        ...common,
        host: environmentValue("STARBURST_HOST"),
        port: 443,
        user: environmentValue("STARBURST_USER"),
        password: environmentValue("STARBURST_PASSWORD"),
        database: environmentValue("STARBURST_CATALOG"),
        schema: environmentValue("STARBURST_SCHEMA"),
      };
    default:
      throw new DbtError(`Adapter ${JSON.stringify(adapterType)} is not available in dbt-typescript init`, { code: "INVALID_ADAPTER_TYPE" });
  }
}

async function updateOrReuseInitProfile(
  profilesDirectory: string,
  profileName: string,
  target?: Record<string, unknown>,
  targetName = "dev",
  overwriteExisting = false,
): Promise<{ filePath: string; created: boolean }> {
  const filePath = path.join(profilesDirectory, "profiles.yml");
  await mkdir(profilesDirectory, { recursive: true });
  let source = "{}\n";
  try {
    source = await readFile(filePath, "utf8");
    if (source.trim().length === 0) source = "{}\n";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PROFILE_YAML", filePath });
  }
  const raw = yamlToJS(() => document.toJS(), { code: "INVALID_PROFILE_YAML", filePath }) ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DbtError("profiles.yml must contain a YAML mapping", { code: "INVALID_PROFILE", filePath });
  }
  const profileExists = Object.hasOwn(raw, profileName);
  if (profileExists && !overwriteExisting) return { filePath, created: false };
  if (target === undefined) {
    throw new DbtError(`Profile ${JSON.stringify(profileName)} was not found in ${filePath}`, { code: "PROFILE_NOT_FOUND", filePath });
  }
  document.set(profileName, { target: targetName, outputs: { [targetName]: target } });
  await writeFile(filePath, document.toString(), "utf8");
  return { filePath, created: true };
}

async function reuseInitProfileIfPresent(profilesDirectory: string, profileName: string): Promise<{ filePath: string; created: boolean } | undefined> {
  try {
    return await updateOrReuseInitProfile(profilesDirectory, profileName);
  } catch (error) {
    if (error instanceof DbtError && error.code === "PROFILE_NOT_FOUND") return undefined;
    throw error;
  }
}

async function confirmInitProfileOverwrite(profileName: string, filePath: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`Profile ${profileName} already exists in ${filePath}. Overwrite it? [y/N]: `);
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

async function findExistingInitProject(requestedDirectory?: string): Promise<DbtProject | undefined> {
  let projectFile: string;
  if (requestedDirectory !== undefined) {
    projectFile = path.join(path.resolve(requestedDirectory), "dbt_project.yml");
    try {
      await lstat(projectFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  } else {
    try {
      projectFile = await findProjectFile();
    } catch (error) {
      if (error instanceof DbtError && error.code === "PROJECT_NOT_FOUND") return undefined;
      throw error;
    }
  }
  return loadProject(path.dirname(projectFile), { deferTarget: true, deferUnknownProjectFlags: true });
}

async function writeInitGitignore(projectRoot: string): Promise<void> {
  const filePath = path.join(projectRoot, ".gitignore");
  let existing = "";
  try {
    existing = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const lines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const defaults = [".env", "target/", "dbt_packages/", "logs/"];
  const missing = defaults.filter((entry) => !lines.has(entry));
  if (missing.length === 0) return;
  const prefix = existing.trim().length === 0 ? "" : `${existing.trimEnd()}\n\n`;
  await writeFile(filePath, `${prefix}# dbt project files\n${missing.join("\n")}\n`, "utf8");
}

async function createProject(name: string, requestedDirectory: string | undefined, profileName: string): Promise<string> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new DbtError("Project names use lowercase letters, digits, and underscores", { code: "INVALID_PROJECT_NAME" });
  const projectRoot = path.resolve(requestedDirectory ?? path.join(process.cwd(), name));
  const projectFile = path.join(projectRoot, "dbt_project.yml");
  const modelFile = path.join(projectRoot, "models", "example.sql");
  for (const filePath of [projectFile, modelFile]) {
    try {
      await lstat(filePath);
      throw new DbtError(`Project files already exist at ${projectRoot}`, { code: "PROJECT_EXISTS", filePath });
    } catch (error) {
      if (error instanceof DbtError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  for (const directory of ["models", "seeds", "tests", "macros", "analyses", "snapshots", "functions"]) {
    await mkdir(path.join(projectRoot, directory), { recursive: true });
  }
  const projectConfig = {
    name,
    version: "1.0.0",
    "config-version": 2,
    profile: profileName,
    "model-paths": ["models"],
    "seed-paths": ["seeds"],
    "test-paths": ["tests"],
    "macro-paths": ["macros"],
    "analysis-paths": ["analyses"],
    "snapshot-paths": ["snapshots"],
    "target-path": "target",
    "clean-targets": ["target", "dbt_packages"],
    models: { [name]: { "+materialized": "view" } },
  };
  await writeFile(projectFile, stringify(projectConfig), { flag: "wx" });
  await writeFile(modelFile, "select 1 as id, 'dbt-typescript' as engine\n", { flag: "wx" });
  await writeInitGitignore(projectRoot);
  return projectRoot;
}

async function promptForInit(name: string | undefined, adapterPrompt: boolean): Promise<{ name?: string; adapterType?: string }> {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const prompt = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  try {
    if (prompt) {
      if (!name) name = (await prompt.question("Project name: ")).trim() || undefined;
      if (!adapterPrompt) return { ...(name ? { name } : {}) };
      console.log("Choose an adapter:");
      INIT_ADAPTER_TYPES.forEach((adapterType, index) => {
        console.log(`  ${index + 1}. ${adapterType}`);
      });
      const selection = (await prompt.question("Adapter [1]: ")).trim();
      const index = selection.length === 0 ? 0 : Number(selection) - 1;
      if (!Number.isSafeInteger(index) || index < 0 || index >= INIT_ADAPTER_TYPES.length) {
        throw new DbtError(`Choose an adapter number from 1 to ${INIT_ADAPTER_TYPES.length}`, { code: "CLI_USAGE" });
      }
      const adapterType = INIT_ADAPTER_TYPES[index];
      if (!adapterType) throw new DbtError("The selected adapter is not available", { code: "INVALID_ADAPTER_TYPE" });
      return { ...(name ? { name } : {}), adapterType };
    }
    return { ...(name ? { name } : {}), ...(adapterPrompt ? { adapterType: "duckdb" } : {}) };
  } finally {
    prompt?.close();
  }
}

async function loadProjectContext(
  args: CliArguments,
  options: { installSkills?: boolean } = {},
): Promise<{ project: DbtProject; profile?: DbtProfile; adapter?: DbtAdapter; discovered: Awaited<ReturnType<typeof discoverProject>> }> {
  if (args.favorState && !args.defer) throw new DbtError("--favor-state requires --defer", { code: "CLI_USAGE" });
  if (args.deferStateDirectory && (!args.defer || !args.stateDirectory))
    throw new DbtError("--defer-state requires both --defer and --state", { code: "CLI_USAGE" });
  const localChecksOnly = args.command === "check";
  const projectOptions = args.vars ? { variables: args.vars } : {};
  const preliminaryProject = await loadCommandProject(args, {
    ...projectOptions,
    deferTarget: true,
    deferUnknownProjectFlags: true,
  });
  let profile: DbtProfile | undefined;
  if (localChecksOnly) {
    try {
      profile = await optionalProfile(preliminaryProject, args);
    } catch {
      profile = undefined;
    }
  } else {
    profile = await optionalProfile(preliminaryProject, args);
  }
  const configuredAdapter = profile ? await makeAdapter(profile, preliminaryProject.root, preliminaryProject, args.userSettingsFlags) : undefined;
  const project = profile
    ? await loadCommandProject(args, {
        ...projectOptions,
        target: targetContext(profile),
        ...(configuredAdapter?.projectFlagTypes ? { projectFlagTypes: configuredAdapter.projectFlagTypes } : {}),
      })
    : await loadCommandProject(args, {
        ...projectOptions,
        ...(args.command === "show" && (args.infoView !== undefined || (args.inline !== undefined && usesInfoSchemaMacro(args.inline)))
          ? { deferTarget: true }
          : {}),
      });
  configuredAdapter?.setProjectQuotingPolicy?.(
    projectQuotingPolicyForAdapter(project.config, configuredAdapter.type, profile?.defaultAdapterType ?? profile?.adapterType ?? configuredAdapter.type),
  );
  if (configuredAdapter) configureAdapterProjectFlags(configuredAdapter, project, args.userSettingsFlags);
  configureProjectLogging(args, project, profile);
  activateDbtWarningPolicy(args, project);
  const adapter = localChecksOnly || (args.command === "build" && !args.skipChecks) ? undefined : configuredAdapter;
  const projectFlags =
    typeof project.config.raw.flags === "object" && project.config.raw.flags !== null && !Array.isArray(project.config.raw.flags)
      ? (project.config.raw.flags as Record<string, unknown>)
      : {};
  const selectionMode = (value: unknown): IndirectSelectionMode | undefined =>
    value === "eager" || value === "cautious" || value === "buildable" || value === "empty" ? value : undefined;
  args.indirectSelection ??= selectionMode(projectFlags.indirect_selection) ?? selectionMode(args.userSettingsFlags?.indirect_selection) ?? "eager";
  const partialParseSetting =
    args.partialParse ??
    (typeof projectFlags.partial_parse === "boolean" ? projectFlags.partial_parse : undefined) ??
    (typeof args.userSettingsFlags?.partial_parse === "boolean" ? args.userSettingsFlags.partial_parse : undefined) ??
    (typeof profile?.globalConfig?.partial_parse === "boolean" ? profile.globalConfig.partial_parse : undefined) ??
    true;
  args.staticParser =
    args.staticParser ??
    (typeof projectFlags.static_parser === "boolean" ? projectFlags.static_parser : undefined) ??
    (typeof args.userSettingsFlags?.static_parser === "boolean" ? args.userSettingsFlags.static_parser : undefined) ??
    (typeof profile?.globalConfig?.static_parser === "boolean" ? profile.globalConfig.static_parser : undefined) ??
    true;
  const selectionCommands = new Set(["run", "build", "test", "check", "compile", "clone", "seed", "snapshot", "freshness", "source", "list", "ls", "docs"]);
  const selectionCommand = selectionCommands.has(args.command) && (args.command !== "docs" || args.positional[0] === "generate");
  const resolveSelectorDefaults = selectionCommand && args.namedSelector === undefined && args.select === undefined && args.exclude === undefined;
  const discovered = await discoverProject(project, {
    ...(profile ? { schema: profile.schema, database: profile.database, targetName: profile.targetName, target: targetContext(profile) } : {}),
    ...(configuredAdapter?.projectFlagTypes ? { projectFlagTypes: configuredAdapter.projectFlagTypes } : {}),
    ...(args.vars ? { variables: args.vars } : {}),
    partialParse: partialParseSetting,
    resolveSelectorDefaults,
    ...(args.noParallel === undefined ? {} : { noParallel: args.noParallel }),
  });
  checkDbtVersionRequirements(discovered.resourceProjects, dbtVersionCheckOptions(args));
  args.hintsEnabled ??=
    typeof projectFlags.hints_enabled === "boolean"
      ? projectFlags.hints_enabled
      : typeof args.userSettingsFlags?.hints_enabled === "boolean"
        ? args.userSettingsFlags.hints_enabled
        : true;
  args.useColors ??=
    typeof projectFlags.use_colors === "boolean"
      ? projectFlags.use_colors
      : typeof args.userSettingsFlags?.use_colors === "boolean"
        ? args.userSettingsFlags.use_colors
        : typeof profile?.globalConfig?.use_colors === "boolean"
          ? profile.globalConfig.use_colors
          : true;
  args.useColorsFile ??=
    typeof projectFlags.use_colors_file === "boolean"
      ? projectFlags.use_colors_file
      : typeof args.userSettingsFlags?.use_colors_file === "boolean"
        ? args.userSettingsFlags.use_colors_file
        : typeof profile?.globalConfig?.use_colors_file === "boolean"
          ? profile.globalConfig.use_colors_file
          : args.useColors;
  if (
    args.command === "build" &&
    args.hintsEnabled &&
    !args.stateDirectory &&
    !args.defer &&
    !args.deferStateDirectory &&
    discovered.nodes.filter((node) => node.resourceType === "model").length > 100
  ) {
    await showDbtHint("reuse_relations_on_too_many_models");
  }
  const queryCommentRuntime = new QueryCommentRuntime({
    project,
    discovered,
    ...(profile ? { profile } : {}),
    ...(configuredAdapter ? { adapter: configuredAdapter } : {}),
    ...(args.vars ? { variables: args.vars } : {}),
  });
  registerProjectQueryCommentRuntime(project.root, queryCommentRuntime);
  installQueryCommentRuntime(configuredAdapter, queryCommentRuntime);
  if (args.command !== "clean" && options.installSkills !== false) await installProjectSkills(project, discovered.resourceProjects, args.aiProvider);
  args.namedSelectors = new Map(discovered.selectors.map((selector) => [selector.name, selector]));
  if (args.namedSelector !== undefined) {
    if (args.select !== undefined) throw new DbtError("--selector cannot be combined with --select", { code: "CLI_USAGE" });
    args.select = `selector:${args.namedSelector}`;
  }
  if (!args.select && !args.exclude && selectionCommand) {
    const defaultSelector = discovered.selectors.find((selector) => selector.default === true);
    if (defaultSelector) {
      args.select = `selector:${defaultSelector.name}`;
      args.defaultSelectorApplied = true;
    }
  }
  let state: Awaited<ReturnType<typeof loadState>> | undefined;
  if (args.stateDirectory) {
    args.stateDirectory = path.resolve(args.stateDirectory);
    state = await loadState(args.stateDirectory);
    args.stateRelations = state.deferredRelations;
    args.deferredRelations = state.deferredRelations;
    const currentSourceFreshness = await loadSourceFreshnessTimestamps(path.resolve(project.root, project.config.targetPath));
    const sourceFreshness = currentSourceFreshness && state.sourceFreshness ? { current: currentSourceFreshness, previous: state.sourceFreshness } : undefined;
    args.stateSelectors = buildStateSelectors(
      buildManifest(
        discovered,
        profile
          ? {
              adapterType: profile.adapterType,
              ...(profile.database === undefined ? {} : { targetDatabase: profile.database }),
              targetSchema: profile.schema,
            }
          : {},
      ),
      state.manifest,
      state.resultStatuses,
      sourceFreshness,
      { ...(profile ? { adapterType: profile.adapterType } : {}), dispatch: project.config.dispatch },
    );
  }
  if (args.deferStateDirectory) {
    args.deferStateDirectory = path.resolve(args.deferStateDirectory);
    const deferState = await loadState(args.deferStateDirectory);
    args.deferredRelations = deferState.deferredRelations;
  }
  return { project, ...(profile ? { profile } : {}), ...(adapter ? { adapter } : {}), discovered };
}

type StateRenderingOptions = {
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

function runtimeFlagsForCli(args: CliArguments): Readonly<Record<string, unknown>> {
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

function writeJsonEnabled(args: CliArguments, project: DbtProject, profile?: DbtProfile): boolean {
  return resolveWriteJsonFlag({
    runtimeValue: args.writeJson,
    projectFlags: project.config.raw.flags,
    userSettingsFlags: args.userSettingsFlags,
    profileConfig: profile?.globalConfig,
  });
}

function createRunResultsCollector(
  args: CliArguments,
  project: DbtProject,
  command: string,
  runArgs: Record<string, unknown>,
  profile?: DbtProfile,
): RunResultsCollector {
  return new RunResultsCollector(project, command, runArgs, writeJsonEnabled(args, project, profile), profile?.defaultAdapterType ?? profile?.adapterType);
}

function stateRenderingOptions(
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

function staticAnalysisOptions(args: CliArguments): { staticAnalysis?: NonNullable<CliArguments["staticAnalysis"]> } {
  return args.staticAnalysis === undefined ? {} : { staticAnalysis: args.staticAnalysis };
}

function rendererStateOptions(options: StateRenderingOptions): StateRenderingOptions {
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

function selectedIdsForRendering(args: CliArguments, discovered: Awaited<ReturnType<typeof discoverProject>>): ReadonlySet<string> {
  const graph = new DependencyGraph<GraphResource>([
    ...discovered.nodes,
    ...discovered.sources,
    ...discovered.unitTests,
    ...discovered.exposures,
    ...discovered.semanticModels,
    ...discovered.metrics,
    ...discovered.savedQueries,
  ]);
  return graph.select(args.select ?? "", args.exclude, resourceTypes(args, discoveredResourceTypes(discovered)), args.stateSelectors, args.namedSelectors);
}

function selectedIdsForProjectRunHooks(args: CliArguments, discovered: Awaited<ReturnType<typeof discoverProject>>): ReadonlySet<string> {
  const graph = new DependencyGraph<GraphResource>([
    ...discovered.nodes,
    ...discovered.sources,
    ...discovered.unitTests,
    ...discovered.exposures,
    ...discovered.semanticModels,
    ...discovered.metrics,
    ...discovered.savedQueries,
  ]);
  const selectedResourceTypes = resourceTypes(args, discoveredResourceTypes(discovered));
  const selected = graph.selectDetailed(
    args.select ?? "",
    args.exclude,
    selectedResourceTypes,
    args.stateSelectors,
    args.namedSelectors,
    args.indirectSelection,
  );
  const excludedIds = args.exclude ? graph.select(args.exclude, undefined, undefined, args.stateSelectors, args.namedSelectors) : new Set<string>();
  const allows = (resourceType: string): boolean => {
    return selectedResourceTypes === undefined || selectedResourceTypes.includes(resourceType);
  };
  const ids = new Set<string>();
  const addDiscoveredNodes = (resourceTypesToAdd: ReadonlySet<string>): void => {
    for (const node of discovered.nodes) {
      if (resourceTypesToAdd.has(node.resourceType) && selected.ids.has(node.uniqueId)) ids.add(node.uniqueId);
    }
  };
  const addTests = (): void => {
    if (allows("test")) {
      for (const node of discovered.nodes) {
        if (node.resourceType !== "test" || excludedIds.has(node.uniqueId)) continue;
        if (selected.ids.has(node.uniqueId) || indirectlySelectedTest(node.dependsOn, selected, graph)) ids.add(node.uniqueId);
      }
    }
    if (allows("unit_test")) {
      for (const unitTest of discovered.unitTests) {
        if (unitTest.config.enabled === false || excludedIds.has(unitTest.uniqueId)) continue;
        if (selected.ids.has(unitTest.uniqueId) || indirectlySelectedTest(unitTest.dependsOn, selected, graph)) ids.add(unitTest.uniqueId);
      }
    }
  };

  switch (args.command) {
    case "run":
      addDiscoveredNodes(new Set(["model"]));
      break;
    case "build":
      addDiscoveredNodes(new Set(["model", "seed", "snapshot", "function"]));
      addTests();
      break;
    case "snapshot":
      addDiscoveredNodes(new Set(["snapshot"]));
      break;
    case "seed":
      addDiscoveredNodes(new Set(["seed"]));
      break;
    case "test":
      addTests();
      break;
    case "compile":
    case "docs":
      if (args.command === "compile" && args.inline) {
        ids.add(`model.${discovered.project.config.name}.__inline__`);
      } else {
        addDiscoveredNodes(new Set(discovered.nodes.map((node) => node.resourceType)));
      }
      break;
    case "freshness":
    case "source":
      for (const source of discovered.sources) if (selected.ids.has(source.uniqueId)) ids.add(source.uniqueId);
      break;
  }
  return ids;
}

function indirectlySelectedTest(dependencies: readonly string[], selection: DetailedSelection, graph: DependencyGraph<GraphResource>): boolean {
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

function stateInvocationArgs(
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

function threadInvocationArgs(args: Pick<CliArguments, "threads">): Record<string, unknown> {
  return args.threads === undefined ? {} : { threads: args.threads };
}

function resourceTypeValues(value: string | undefined): string[] {
  return value?.trim().split(/\s+/).filter(Boolean) ?? [];
}

function discoveredResourceTypes(discovered: Awaited<ReturnType<typeof discoverProject>>): string[] {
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

function resourceTypes(args: CliArguments, availableTypes: Iterable<string> = []): string[] | undefined {
  const included = resourceTypeValues(args.resourceType);
  const excluded = new Set(resourceTypeValues(args.excludeResourceType));
  if (included.length === 0 && excluded.size === 0) return undefined;
  const values = included.length > 0 ? [...new Set(included)] : [...new Set(availableTypes)];
  return values.filter((resourceType) => !excluded.has(resourceType));
}

function listResourceTypes(args: CliArguments, availableTypes: Iterable<string>): string[] {
  const available = [...new Set(availableTypes)];
  const requested = resourceTypeValues(args.resourceType);
  const excluded = new Set(resourceTypeValues(args.excludeResourceType));
  let included: string[];
  if (requested.includes("all")) included = available;
  else if (requested.length === 0 || requested.includes("default")) included = available.filter((resourceType) => resourceType !== "analysis");
  else included = requested;
  return included.filter((resourceType) => !excluded.has(resourceType));
}

function resourceTypeInvocationArgs(args: Pick<CliArguments, "resourceType" | "excludeResourceType">): Record<string, unknown> {
  const included = resourceTypeValues(args.resourceType);
  const excluded = resourceTypeValues(args.excludeResourceType);
  return {
    ...(included.length > 0 ? { resource_type: included } : {}),
    ...(excluded.length > 0 ? { exclude_resource_types: excluded } : {}),
  };
}

function inlineNode(project: DbtProject, profile: DbtProfile | undefined, sql: string): DbtNode {
  const name = "__inline__";
  return {
    name,
    uniqueId: `model.${project.config.name}.${name}`,
    resourceType: "model",
    packageName: project.config.name,
    path: `${name}.sql`,
    originalFilePath: "<inline>",
    rootPath: project.root,
    fqn: [project.config.name, name],
    database: profile?.database ?? null,
    schema: profile?.schema ?? "main",
    alias: name,
    rawCode: sql,
    config: { materialized: "view" },
    dependsOn: [],
    refs: [],
    sources: [],
    description: "",
    columns: [],
    tags: [],
    checksum: { name: "sha256", checksum: createHash("sha256").update(sql).digest("hex") },
    language: "sql",
  };
}

async function renderInlineSql(options: {
  args: CliArguments;
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  renderProfile?: DbtProfile;
  renderAdapter?: DbtAdapter;
  adapters?: ReadonlyMap<string, DbtAdapter>;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  invocationId?: string;
  invocationStartedAt?: Date;
}): Promise<string> {
  const { args, project, profile, adapter, discovered } = options;
  const renderProfile = options.renderProfile ?? profile;
  const renderAdapter = options.renderAdapter ?? adapter;
  const source = args.inline;
  if (!source) throw new DbtError("--inline requires SQL", { code: "CLI_USAGE" });
  const executeCompile = args.command === "compile" && Boolean(profile && adapter);
  const executeQueries = executeCompile || (args.command === "show" && Boolean(profile && adapter));
  const parseResult = await parseProject({
    discovered,
    project,
    ...(profile ? { profile } : {}),
    ...(adapter ? { adapter } : {}),
    ...(args.vars ? { variables: args.vars } : {}),
    fullRefresh: args.fullRefresh,
    failFast: shouldFailFast(args, project),
    which: args.command,
    runtimeFlags: runtimeFlagsForCli(args),
    ...(options.invocationId ? { invocationId: options.invocationId } : {}),
    ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
  });
  const relationAdapters = new Map(options.adapters ?? []);
  if (adapter && !relationAdapters.has(adapter.type)) relationAdapters.set(adapter.type, adapter);
  const adapterTypes = new Set<string>();
  if (profile) adapterTypes.add(profile.adapterType);
  for (const node of discovered.nodes) adapterTypes.add(profile ? adapterTypeForNode(node, profile) : adapterTypeForNode(node));
  for (const sourceNode of discovered.sources) adapterTypes.add(profile ? adapterTypeForNode(sourceNode, profile) : adapterTypeForNode(sourceNode));
  const ownedAdapters: DbtAdapter[] = [];
  try {
    if (profile) {
      for (const adapterType of adapterTypes) {
        if (relationAdapters.has(adapterType)) continue;
        const adapterProfile = profile.adapterType === adapterType ? profile : profileForAdapterType(profile, adapterType);
        const relationAdapter = await createAdapterForProfile(adapterProfile, {
          baseDirectory: project.root,
          project,
          ...(args.userSettingsFlags ? { userSettingsFlags: args.userSettingsFlags } : {}),
        });
        if (!relationAdapter) throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not installed`, { code: "ADAPTER_NOT_FOUND" });
        installRegisteredQueryCommentRuntime(relationAdapter, project.root);
        relationAdapters.set(adapterType, relationAdapter);
        ownedAdapters.push(relationAdapter);
      }
    }
    if (executeQueries && profile) {
      for (const relationAdapter of ownedAdapters) {
        const adapterProfile = profileForAdapterType(profile, relationAdapter.type);
        await relationAdapter.connect(adapterProfile, discovered.catalogs);
      }
    }
    await compileProject({
      discovered,
      project,
      ...stateRenderingOptions(args),
      ...staticAnalysisOptions(args),
      ...(profile ? { profile } : {}),
      ...(adapter ? { adapter } : {}),
      ...(relationAdapters.size > 0 ? { adapters: relationAdapters } : {}),
      ...(args.vars ? { variables: args.vars } : {}),
      fullRefresh: args.fullRefresh,
      which: args.command,
      execute: executeCompile,
      skipStaticAnalysis: true,
      preparsedGraph: parseResult.graph,
      selectedResources: parseResult.graph.select(
        args.select ?? "",
        args.exclude,
        resourceTypes(args, discoveredResourceTypes(discovered)),
        args.stateSelectors,
        args.namedSelectors,
      ),
      ...(options.invocationId ? { invocationId: options.invocationId } : {}),
      ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
    });
    const node = inlineNode(project, renderProfile, source);
    const renderer = new TemplateRenderer({
      discovered,
      ...stateRenderingOptions(args),
      ...(renderProfile ? { profile: renderProfile } : {}),
      ...(renderAdapter ? { adapter: renderAdapter } : {}),
      ...(relationAdapters.size > 0 ? { adapters: relationAdapters } : {}),
      ...(args.vars ? { variables: args.vars } : {}),
      ...(options.invocationId ? { invocationId: options.invocationId } : {}),
      ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
      fullRefresh: args.fullRefresh,
      which: args.command,
      execute: executeQueries,
    });
    node.compiledCode = executeQueries ? (await renderer.renderExecuting(node, source)).sql : renderer.render(node, source).sql;
    return injectEphemeralCtes(node, discovered, undefined, renderAdapter, args.sqlParseOptions);
  } finally {
    await Promise.allSettled(ownedAdapters.map((relationAdapter) => relationAdapter.close()));
  }
}

function showLimit(args: CliArguments): number {
  if (args.limit === undefined) return 5;
  const limit = Number(args.limit);
  if (!Number.isSafeInteger(limit) || limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
  return limit;
}

function usesInfoSchemaMacro(source: string): boolean {
  return /\{\{[\s\S]*?\binfo_schema\s*\(/i.test(source);
}

function renderInlineInfoSchemaSql(options: {
  args: CliArguments;
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  infoSchemaTables: ReadonlyMap<string, string>;
  invocationId: string;
  invocationStartedAt: Date;
}): string {
  const { args, project, profile, adapter, discovered } = options;
  const source = args.inline;
  if (!source) throw new DbtError("--inline requires SQL", { code: "CLI_USAGE" });
  const node = inlineNode(project, profile, source);
  const renderer = new TemplateRenderer({
    discovered,
    ...stateRenderingOptions(args),
    ...(profile ? { profile } : {}),
    ...(adapter ? { adapter } : {}),
    ...(args.vars ? { variables: args.vars } : {}),
    infoSchemaTables: options.infoSchemaTables,
    fullRefresh: args.fullRefresh,
    which: args.command,
    execute: false,
    invocationId: options.invocationId,
    invocationStartedAt: options.invocationStartedAt,
  });
  node.compiledCode = renderer.render(node, source).sql;
  return injectEphemeralCtes(node, discovered, undefined, adapter, args.sqlParseOptions);
}

function printQueryResult(columns: string[], rows: unknown[][], output: string | undefined, columnTypes?: string[]): void {
  if (output === "json") {
    const normalizedRows = redactDbtSecretData(queryRowsForJson(columns, rows, columnTypes)) as Array<Record<string, unknown>>;
    writeCliOutput(JSON.stringify(normalizedRows, null, 2));
    return;
  }
  if (rows.length === 0) writeCliOutput("(no rows)");
  else {
    const normalizedRows = redactDbtSecretData(queryRowsForTable(columns, rows, columnTypes)) as Array<Record<string, unknown>>;
    console.table(normalizedRows);
  }
}

async function showInformationSchemaCommand(options: {
  args: CliArguments;
  project: DbtProject;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  profile?: DbtProfile;
  runResults: RunResultsCollector;
}): Promise<number> {
  const { args, project, discovered, profile, runResults } = options;
  if (args.output !== undefined && args.output !== "table" && args.output !== "json") {
    throw new DbtError(`Unsupported show output ${JSON.stringify(args.output)}; use table or json`, { code: "CLI_USAGE" });
  }
  if (!args.infoView) throw new DbtError("show --info requires an Information Schema view", { code: "CLI_USAGE" });
  const startedAt = new Date();
  const uniqueId = `model.${project.config.name}.__info_schema__`;
  let sql: string | undefined;
  try {
    const result = await queryInformationSchema({
      project,
      discovered,
      view: args.infoView,
      limit: showLimit(args),
      ...(args.infoSchemaDirectory ? { directory: args.infoSchemaDirectory } : {}),
      ...(profile ? { adapterType: profile.adapterType } : {}),
    });
    sql = result.sql;
    runResults.add(
      makeRunResultEntry({
        status: "success",
        uniqueId,
        startedAt,
        completedAt: new Date(),
        compiledCode: sql,
        adapterResponse: { rows_returned: result.rowCount },
        message: `${result.rowCount} rows returned`,
      }),
    );
    printQueryResult(result.columns, result.rows, args.output, result.columnTypes);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    runResults.add(
      makeRunResultEntry({
        status: "error",
        uniqueId,
        startedAt,
        completedAt: new Date(),
        ...(sql === undefined ? {} : { compiledCode: sql }),
        message,
      }),
    );
    throw error;
  }
}

async function showInformationSchemaInlineCommand(options: {
  args: CliArguments;
  project: DbtProject;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  runResults: RunResultsCollector;
}): Promise<number> {
  const { args, project, discovered, profile, adapter, runResults } = options;
  if (args.output !== undefined && args.output !== "table" && args.output !== "json") {
    throw new DbtError(`Unsupported show output ${JSON.stringify(args.output)}; use table or json`, { code: "CLI_USAGE" });
  }
  if (!args.inline) throw new DbtError("show --inline requires SQL", { code: "CLI_USAGE" });
  if (args.select !== undefined || args.namedSelector !== undefined) throw new DbtError("Use either --inline or --select with show", { code: "CLI_USAGE" });
  const startedAt = new Date();
  const uniqueId = `model.${project.config.name}.__info_schema_inline__`;
  let sql: string | undefined;
  try {
    const result = await queryInformationSchema({
      project,
      discovered,
      renderQuery: (infoSchemaTables) => {
        const rendered = renderInlineInfoSchemaSql({
          args,
          project,
          discovered,
          ...(profile ? { profile } : {}),
          ...(adapter ? { adapter } : {}),
          infoSchemaTables,
          invocationId: runResults.invocationId,
          invocationStartedAt: runResults.startedAt,
        })
          .trim()
          .replace(/;+\s*$/, "");
        if (!rendered) throw new DbtError("The inline query compiled to an empty query", { code: "EMPTY_QUERY" });
        return `SELECT * FROM (\n${rendered}\n) AS __dbt_show LIMIT ${showLimit(args)}`;
      },
      limit: showLimit(args),
      ...(args.infoSchemaDirectory ? { directory: args.infoSchemaDirectory } : {}),
      ...(profile ? { adapterType: profile.adapterType } : {}),
    });
    sql = result.sql;
    runResults.add(
      makeRunResultEntry({
        status: "success",
        uniqueId,
        startedAt,
        completedAt: new Date(),
        compiledCode: sql,
        adapterResponse: { rows_returned: result.rowCount },
        message: `${result.rowCount} rows returned`,
      }),
    );
    printQueryResult(result.columns, result.rows, args.output, result.columnTypes);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    runResults.add(
      makeRunResultEntry({
        status: "error",
        uniqueId,
        startedAt,
        completedAt: new Date(),
        ...(sql === undefined ? {} : { compiledCode: sql }),
        message,
      }),
    );
    throw error;
  }
}

async function showCommand(options: {
  args: CliArguments;
  project: DbtProject;
  profile: DbtProfile;
  adapter: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  runResults?: RunResultsCollector;
}): Promise<number> {
  const { args, project, profile, adapter, discovered, runResults } = options;
  if (args.output !== undefined && args.output !== "table" && args.output !== "json")
    throw new DbtError(`Unsupported show output ${JSON.stringify(args.output)}; use table or json`, { code: "CLI_USAGE" });
  if (args.inline && args.select) throw new DbtError("Use either --inline or --select with show", { code: "CLI_USAGE" });
  if (args.infoView !== undefined && (args.inline !== undefined || args.select !== undefined || args.namedSelector !== undefined)) {
    throw new DbtError("Use --info by itself with show", { code: "CLI_USAGE" });
  }
  const allowedResourceTypes = (resourceTypes(args, discoveredResourceTypes(discovered)) ?? ["model", "analysis", "test"]).filter((resourceType) =>
    ["model", "analysis", "test"].includes(resourceType),
  );
  if (!args.inline && !args.select) throw new DbtError("show requires --select or --inline", { code: "CLI_USAGE" });
  const parseResult = args.inline
    ? undefined
    : await parseProject({
        discovered,
        project,
        profile,
        adapter,
        ...(args.vars ? { variables: args.vars } : {}),
        failFast: shouldFailFast(args, project),
        which: args.command,
        runtimeFlags: runtimeFlagsForCli(args),
        ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
      });
  const selectedIds =
    parseResult?.graph.select(args.select ?? "", args.exclude, allowedResourceTypes, args.stateSelectors, args.namedSelectors) ?? new Set<string>();
  const relationResourceIds = parseResult ? new Set([...selectedIds, ...parseResult.graph.ancestors(selectedIds)]) : new Set<string>();
  const inlineProfile = args.adapter ? profileForAdapterType(profile, args.adapter) : profile;
  const adapterTypes = new Set<string>([profile.adapterType]);
  if (args.inline) adapterTypes.add(inlineProfile.adapterType);
  for (const node of discovered.nodes) {
    if (!relationResourceIds.has(node.uniqueId)) continue;
    adapterTypes.add(node.resourceType === "test" ? adapterTypeForResource(node, profile, discovered) : adapterTypeForNode(node, profile));
  }
  for (const source of discovered.sources) {
    if (relationResourceIds.has(source.uniqueId)) adapterTypes.add(adapterTypeForNode(source, profile));
  }
  const adapters = await createAdaptersForTypes(profile, adapter, adapterTypes, project, args.userSettingsFlags);
  const inlineAdapter = adapters.get(inlineProfile.adapterType);
  if (!inlineAdapter) throw new DbtError(`The ${JSON.stringify(inlineProfile.adapterType)} adapter is not available for show`, { code: "ADAPTER_NOT_FOUND" });
  const closeAdapters = await connectAdapterMap(profile, adapters, discovered.catalogs);
  try {
    let sql: string;
    let pythonPreview: { adapter: DbtAdapter; relation: RelationParts; options: PythonModelOptions; materialized: string; fullRefresh: boolean } | undefined;
    let selectedResource: DbtNode | undefined;
    const startedAt = new Date();
    if (args.inline) {
      sql = await renderInlineSql({
        args,
        project,
        profile,
        adapter,
        renderProfile: inlineProfile,
        renderAdapter: inlineAdapter,
        adapters,
        discovered,
        ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
      });
      selectedResource = inlineNode(project, inlineProfile, args.inline);
    } else {
      const result = await compileProject({
        discovered,
        project,
        ...(args.stateSelectors ? { stateSelectors: args.stateSelectors } : {}),
        ...(args.namedSelectors ? { namedSelectors: args.namedSelectors } : {}),
        ...stateRenderingOptions(args),
        ...staticAnalysisOptions(args),
        profile,
        adapter,
        adapters,
        select: args.select ?? "",
        ...(args.exclude ? { exclude: args.exclude } : {}),
        resourceTypes: allowedResourceTypes,
        ...(args.vars ? { variables: args.vars } : {}),
        fullRefresh: args.fullRefresh,
        which: args.command,
        execute: true,
        selectedIds,
        selectedResources: selectedIds,
        ...(parseResult ? { preparsedGraph: parseResult.graph } : {}),
        ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
      });
      const selected = result.selected.filter((node) => node.resourceType === "model" || node.resourceType === "analysis" || node.resourceType === "test");
      if (selected.length !== 1)
        throw new DbtError(`show requires exactly one selected model, analysis, or test; found ${selected.length}`, { code: "SHOW_SELECTION_COUNT" });
      selectedResource = selected[0];
      if (selectedResource?.language === "python") {
        const pythonNode = selectedResource;
        const pythonContextForNode = (node: DbtNode | DbtSourceNode): { adapter: DbtAdapter; profile: DbtProfile } => {
          const adapterType = adapterTypeForNode(node, profile);
          const nodeProfile = adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
          const nodeAdapter = adapters.get(adapterType);
          if (!nodeAdapter)
            throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not available for ${node.uniqueId}`, { code: "ADAPTER_NOT_FOUND" });
          return { adapter: nodeAdapter, profile: nodeProfile };
        };
        const pythonContext = adapterContextForResource(pythonNode, profile, adapters, discovered);
        if (!pythonContext.adapter.createPythonModel)
          throw new DbtError(`${pythonContext.adapter.type} does not provide a native Python model executor`, {
            code: "PYTHON_MODEL_EXECUTOR_UNAVAILABLE",
            filePath: pythonNode.originalFilePath,
          });
        const materialized = pythonNode.config.materialized ?? "table";
        if (materialized === "dynamic_table" || materialized === "interactive_table") {
          throw new DbtError(`Snowflake ${materialized} models require SQL model code`, {
            code: "UNSUPPORTED_PYTHON_MATERIALIZATION",
            filePath: pythonNode.originalFilePath,
          });
        }
        const supportsExternalPythonModel = materialized === "external" && pythonContext.adapter.type === "duckdb";
        if (materialized !== "table" && materialized !== "incremental" && !supportsExternalPythonModel) {
          throw new DbtError(
            `Python model ${pythonNode.name} requires table or incremental materialization${pythonContext.adapter.type === "duckdb" ? " or DuckDB external materialization" : ""}`,
            { code: "UNSUPPORTED_PYTHON_MATERIALIZATION", filePath: pythonNode.originalFilePath },
          );
        }
        const relation = relationFor(pythonNode, pythonContext.profile);
        const outputRelation: RelationParts = { ...relation, identifier: `__dbt_show_python_${randomUUID().replaceAll("-", "")}` };
        const fullRefresh = typeof pythonNode.config.fullRefresh === "boolean" ? pythonNode.config.fullRefresh : args.fullRefresh;
        const isIncremental = materialized === "incremental" && !fullRefresh && (await pythonContext.adapter.relationExists(relation));
        const pythonRelations = resolvePythonModelRelations(pythonNode, discovered, pythonContextForNode);
        let flightName: string | undefined;
        const configuredSubmission =
          typeof pythonNode.config.submission_method === "string" ? pythonNode.config.submission_method.trim().toLowerCase() : undefined;
        const flightProfile = pythonContext.profile.target.flights;
        const flightEnabledByDefault =
          typeof flightProfile === "object" &&
          flightProfile !== null &&
          !Array.isArray(flightProfile) &&
          (flightProfile as Record<string, unknown>).enabled_by_default === true;
        const useFlight = configuredSubmission === "flight" || (configuredSubmission === undefined && flightEnabledByDefault);
        if (pythonContext.adapter.type === "duckdb" && useFlight) {
          const macroName = ["duckdb__flight_name", "flight_name"].find((name) =>
            discovered.macroFiles.some((file) => new RegExp(`\\{%[-+]?\\s*macro\\s+${name}\\s*\\(`).test(file.source)),
          );
          if (macroName) {
            const parsedModelValues: Record<string, unknown> = {
              package_name: pythonNode.packageName,
              database: relation.database,
              schema: relation.schema,
              alias: relation.identifier,
              name: pythonNode.name,
              unique_id: pythonNode.uniqueId,
              config: pythonNode.config,
            };
            const parsedModel = Object.assign({ get: (key: string) => parsedModelValues[key] }, parsedModelValues);
            const compiledIds = new Set(
              [...selectedIds].filter(
                (id) => discovered.nodes.some((node) => node.uniqueId === id) || discovered.sources.some((source) => source.uniqueId === id),
              ),
            );
            const incrementalModels = new Set(isIncremental ? [pythonNode.uniqueId] : []);
            const flightNameRenderer = new TemplateRenderer({
              discovered,
              profile: pythonContext.profile,
              adapter: pythonContext.adapter,
              adapters,
              ...stateRenderingOptions(args, compiledIds, selectedIds, "Thread-1"),
              ...(args.vars ? { variables: args.vars } : {}),
              ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
              execute: true,
              which: args.command,
              fullRefresh,
              incrementalModels,
              captureMacroReturn: true,
            });
            const renderedFlightName = await flightNameRenderer.renderExecuting(pythonNode, `{{ ${macroName}(parsed_model) }}`, { parsed_model: parsedModel });
            flightName = typeof renderedFlightName.nativeReturnValue === "string" ? renderedFlightName.nativeReturnValue.trim() : renderedFlightName.sql.trim();
          }
        }
        pythonPreview = {
          adapter: pythonContext.adapter,
          relation,
          materialized,
          fullRefresh,
          options: {
            relation,
            outputRelation,
            modelPath: path.resolve(pythonNode.rootPath, pythonNode.originalFilePath),
            modelSourcePath: pythonNode.originalFilePath,
            modelUniqueId: pythonNode.uniqueId,
            modelPackageName: pythonNode.packageName,
            ...(flightName ? { flightName } : {}),
            ...(runResults ? { modelInvocationId: runResults.invocationId } : {}),
            code: pythonNode.rawCode,
            config: pythonNode.config,
            ...pythonRelations,
            isIncremental,
          },
        };
        sql = `SELECT * FROM ${pythonContext.adapter.renderRelation(outputRelation)}`;
      } else {
        sql = selectedResource?.compiledCode ?? selectedResource?.rawCode ?? "";
      }
    }
    let cleanSql = sql.trim().replace(/;+\s*$/, "");
    if (!cleanSql) throw new DbtError("The selected resource compiled to an empty query", { code: "EMPTY_MODEL" });
    const compiledAt = new Date();
    const queryContext =
      selectedResource && !args.inline
        ? adapterContextForResource(selectedResource, profile, adapters, discovered)
        : { adapterType: inlineProfile.adapterType, profile: inlineProfile, adapter: inlineAdapter };
    try {
      if (pythonPreview && selectedResource) {
        await pythonPreview.adapter.createPythonModel!(pythonPreview.options);
        cleanSql = await prepareModelSqlForContract({
          adapter: pythonPreview.adapter,
          node: selectedResource,
          relation: pythonPreview.relation,
          sql: cleanSql,
          materialized: pythonPreview.materialized,
          fullRefresh: pythonPreview.fullRefresh,
        });
      }
      const query = `SELECT * FROM (\n${cleanSql}\n) AS __dbt_show LIMIT ${showLimit(args)}`;
      const result = await withQueryCommentContext(queryContext.adapter, selectedResource ?? null, "Thread-1", () =>
        queryContext.adapter.execute(query, { fetch: true }),
      );
      const completedAt = new Date();
      const relationName =
        !pythonPreview &&
        selectedResource &&
        ["model", "seed", "snapshot"].includes(selectedResource.resourceType) &&
        selectedResource.config.materialized !== "ephemeral"
          ? queryContext.adapter.renderRelation(relationFor(selectedResource, queryContext.profile))
          : null;
      runResults?.add(
        makeRunResultEntry({
          status: "success",
          uniqueId: selectedResource?.uniqueId ?? `model.${project.config.name}.__inline__`,
          startedAt,
          completedAt,
          compiledCode: cleanSql,
          relationName,
          adapterResponse: { rows_returned: result.rows.length },
          timings: [makeRunResultTiming("compile", startedAt, compiledAt), makeRunResultTiming("execute", compiledAt, completedAt)],
        }),
      );
      printQueryResult(result.columns, result.rows, args.output, result.columnTypes);
    } catch (error) {
      const completedAt = new Date();
      runResults?.add(
        makeRunResultEntry({
          status: "error",
          uniqueId: selectedResource?.uniqueId ?? `model.${project.config.name}.__inline__`,
          startedAt,
          completedAt,
          compiledCode: cleanSql,
          timings: [makeRunResultTiming("compile", startedAt, compiledAt), makeRunResultTiming("execute", compiledAt, completedAt)],
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      throw error;
    } finally {
      if (pythonPreview) await pythonPreview.adapter.dropRelation(pythonPreview.options.outputRelation!).catch(() => undefined);
    }
    return 0;
  } finally {
    await closeAdapters();
  }
}

function operationArgument(value: unknown): string {
  if (typeof value === "string") return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
  if (value === null) return "none";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(operationArgument).join(", ")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>);
    return `dbt_dict(${entries.flatMap(([key, entry]) => [`'${key.replaceAll("'", "\\'")}'`, operationArgument(entry)]).join(", ")})`;
  }
  throw new DbtError(`Unsupported run-operation argument ${JSON.stringify(value)}`, { code: "CLI_USAGE" });
}

async function runOperation(options: {
  args: CliArguments;
  project: DbtProject;
  profile: DbtProfile;
  operationProfile: DbtProfile;
  adapter: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  runResults?: RunResultsCollector;
}): Promise<number> {
  const { args, project, profile, operationProfile, adapter, discovered, runResults } = options;
  if (args.select || args.exclude || args.resourceType || args.excludeResourceType)
    throw new DbtError("run-operation does not accept resource selectors", { code: "CLI_USAGE" });
  let source: string;
  let operationName: string;
  let operationUniqueId = `operation.${project.config.name}.inline_query`;
  const startedAt = new Date();
  if (args.operationSql !== undefined) {
    if (args.positional.length > 0 || args.macroArgs !== undefined)
      throw new DbtError("Use either a macro name with --args or --sql with run-operation", { code: "CLI_USAGE" });
    source = args.operationSql;
    operationName = "inline_query";
  } else {
    if (args.positional.length !== 1) throw new DbtError("run-operation requires one macro name or --sql", { code: "CLI_USAGE" });
    const requestedName = args.positional[0] ?? "";
    const separator = requestedName.lastIndexOf(".");
    const requestedPackage = separator < 0 ? undefined : requestedName.slice(0, separator);
    const macroName = separator < 0 ? requestedName : requestedName.slice(separator + 1);
    await compileProject({
      discovered,
      project,
      profile,
      adapter,
      ...stateRenderingOptions(args),
      skipStaticAnalysis: true,
      ...(args.vars ? { variables: args.vars } : {}),
      ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
    });
    const manifest = buildManifest(discovered, {
      adapterType: profile.adapterType,
      ...(profile.database === undefined ? {} : { targetDatabase: profile.database }),
      targetSchema: profile.schema,
      ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
    }) as unknown as { macros?: Record<string, { name?: string; package_name?: string }> };
    const candidates = Object.entries(manifest.macros ?? {}).filter(
      ([, macro]) => macro.name === macroName && (requestedPackage === undefined || macro.package_name === requestedPackage),
    );
    const selected = candidates.find(([, macro]) => macro.package_name === project.config.name) ?? candidates[0];
    if (!selected) throw new DbtError(`Macro ${JSON.stringify(requestedName)} was not found in the project`, { code: "MACRO_NOT_FOUND" });
    operationUniqueId = selected[0];
    const selectedPackage = selected[1].package_name ?? project.config.name;
    const macroReference = selectedPackage === project.config.name ? macroName : `${selectedPackage}.${macroName}`;
    const values = args.macroArgs ?? {};
    const keywordArguments = Object.entries(values).map(([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new DbtError(`Invalid run-operation argument name ${JSON.stringify(name)}`, { code: "CLI_USAGE" });
      return `${name}=${operationArgument(value)}`;
    });
    source = `{{ ${macroReference}(${keywordArguments.join(", ")}) }}`;
    operationName = requestedName;
  }

  if (args.operationSql !== undefined) {
    await compileProject({
      discovered,
      project,
      profile,
      adapter,
      ...stateRenderingOptions(args),
      skipStaticAnalysis: true,
      ...(args.vars ? { variables: args.vars } : {}),
      ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
    });
  }
  const operationAdapterTypes = new Set<string>([profile.adapterType]);
  operationAdapterTypes.add(operationProfile.adapterType);
  for (const node of discovered.nodes) operationAdapterTypes.add(adapterTypeForNode(node, profile));
  for (const source of discovered.sources) operationAdapterTypes.add(adapterTypeForNode(source, profile));
  const operationAdapters = await createAdaptersForTypes(profile, adapter, operationAdapterTypes, project, args.userSettingsFlags);
  const operationAdapter = operationAdapters.get(operationProfile.adapterType);
  if (!operationAdapter)
    throw new DbtError(`The ${JSON.stringify(operationProfile.adapterType)} adapter is not available for run-operation`, { code: "ADAPTER_NOT_FOUND" });
  const operationNode = inlineNode(project, operationProfile, source);
  const renderer = new TemplateRenderer({
    discovered,
    profile: operationProfile,
    adapter: operationAdapter,
    adapters: operationAdapters,
    ...stateRenderingOptions(args),
    ...(args.vars ? { variables: args.vars } : {}),
    ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
    execute: true,
    which: "run-operation",
  });
  let connectAttempted = false;
  let compiledSql = "";
  let statementsExecuted = 0;
  let compiledAt: Date | undefined;
  try {
    connectAttempted = true;
    await operationAdapter.connect(operationProfile, discovered.catalogs);
    const rendered = await renderer.renderExecuting(operationNode, source);
    compiledSql = rendered.sql;
    compiledAt = new Date();
    const statements = [rendered.sql.trim()].filter(Boolean);
    if (statements.length === 0 && rendered.runQueries.length === 0)
      throw new DbtError(`Operation ${JSON.stringify(operationName)} produced no SQL`, { code: "EMPTY_RUN_OPERATION" });
    for (const statement of statements) await operationAdapter.execute(statement, { fetch: false });
    statementsExecuted = rendered.runQueries.length + statements.length;
    const completedAt = new Date();
    runResults?.add(
      makeRunResultEntry({
        status: "success",
        uniqueId: operationUniqueId,
        startedAt,
        completedAt,
        compiledCode: rendered.sql,
        adapterResponse: { statements_executed: statementsExecuted },
        timings: [makeRunResultTiming("compile", startedAt, compiledAt), makeRunResultTiming("execute", compiledAt, completedAt)],
      }),
    );
  } catch (error) {
    const completedAt = new Date();
    runResults?.add(
      makeRunResultEntry({
        status: "error",
        uniqueId: operationUniqueId,
        startedAt,
        completedAt,
        compiledCode: compiledSql,
        timings: compiledAt
          ? [makeRunResultTiming("compile", startedAt, compiledAt), makeRunResultTiming("execute", compiledAt, completedAt)]
          : [makeRunResultTiming("compile", startedAt, completedAt)],
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    throw error;
  } finally {
    if (connectAttempted) await operationAdapter.close();
    await Promise.allSettled(
      [...operationAdapters.entries()].filter(([type]) => type !== operationProfile.adapterType).map(([, mappedAdapter]) => mappedAdapter.close()),
    );
  }
  console.log(`Executed ${operationName}`);
  return 0;
}

function htmlEscape(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function markdownHtml(value: string): string {
  return value
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean)
    .map((block) => {
      const heading = /^(#{1,6})\s+(.+)$/.exec(block.trim());
      if (heading) {
        const level = heading[1]?.length ?? 1;
        return `<h${level}>${htmlEscape(heading[2])}</h${level}>`;
      }
      const lines = block.split("\n");
      if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
        return `<ul>${lines.map((line) => `<li>${htmlEscape(line.replace(/^\s*[-*]\s+/, ""))}</li>`).join("")}</ul>`;
      }
      return `<p>${lines.map(htmlEscape).join("<br>")}</p>`;
    })
    .join("\n");
}

function documentationHtml(project: DbtProject, discovered: Awaited<ReturnType<typeof discoverProject>>): string {
  const overview = discovered.docs.find((doc) => doc.packageName === project.config.name && doc.name === "__overview__");
  const nodes = discovered.nodes.filter((node) => node.resourceType !== "macro");
  const resources: Array<DbtNode | DbtSourceNode> = [...nodes, ...discovered.sources];
  const sections = resources
    .map((node) => {
      const columns = node.columns
        .map(
          (column) =>
            `<li><code>${htmlEscape(column.name)}</code>${column.dataType ? ` <span>${htmlEscape(column.dataType)}</span>` : ""}${column.description ? markdownHtml(column.description) : ""}</li>`,
        )
        .join("");
      const dependencies = "dependsOn" in node ? node.dependsOn : [];
      return `<article id="${htmlEscape(node.uniqueId)}"><p class="kind">${htmlEscape(node.resourceType)} · ${htmlEscape(node.packageName)}</p><h2>${htmlEscape(node.name)}</h2><p class="relation">${htmlEscape(node.database ? `${node.database}.` : "")}${htmlEscape(node.schema)}.${htmlEscape(node.alias)}</p>${node.description ? `<div class="description">${markdownHtml(node.description)}</div>` : ""}${columns ? `<h3>Columns</h3><ul>${columns}</ul>` : ""}${dependencies.length ? `<h3>Dependencies</h3><ul>${dependencies.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("")}</ul>` : ""}</article>`;
    })
    .join("\n");
  const exposureSections = discovered.exposures
    .map((exposure) => {
      const owner = [exposure.owner.name, ...(Array.isArray(exposure.owner.email) ? exposure.owner.email : [exposure.owner.email])]
        .filter((value): value is string => typeof value === "string")
        .join(" · ");
      const details = [exposure.label, exposure.maturity ? `Maturity: ${exposure.maturity}` : undefined, exposure.url]
        .filter(Boolean)
        .map((value) => `<p>${htmlEscape(value)}</p>`)
        .join("");
      const dependencies = exposure.dependsOn.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("");
      return `<article id="${htmlEscape(exposure.uniqueId)}"><p class="kind">exposure · ${htmlEscape(exposure.type)} · ${htmlEscape(exposure.packageName)}</p><h2>${htmlEscape(exposure.name)}</h2>${owner ? `<p class="relation">${htmlEscape(owner)}</p>` : ""}${details}${exposure.description ? `<div class="description">${markdownHtml(exposure.description)}</div>` : ""}${dependencies ? `<h3>Dependencies</h3><ul>${dependencies}</ul>` : ""}</article>`;
    })
    .join("\n");
  const semanticModelSections = discovered.semanticModels
    .map((semanticModel) => {
      const entries = [
        ...semanticModel.entities.map((entity) => ({ kind: "Entity", entry: entity })),
        ...semanticModel.dimensions.map((dimension) => ({ kind: "Dimension", entry: dimension })),
        ...semanticModel.measures.map((measure) => ({ kind: "Measure", entry: measure })),
      ]
        .map(
          ({ kind, entry }) =>
            `<li><strong>${htmlEscape(kind)}</strong> <code>${htmlEscape(String(entry.name ?? ""))}</code>${entry.type ? ` · ${htmlEscape(String(entry.type))}` : ""}${entry.description ? markdownHtml(String(entry.description)) : ""}</li>`,
        )
        .join("");
      const dependencies = semanticModel.dependsOn.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("");
      return `<article id="${htmlEscape(semanticModel.uniqueId)}"><p class="kind">semantic model · ${htmlEscape(semanticModel.packageName)}</p><h2>${htmlEscape(semanticModel.name)}</h2><p class="relation">Model: ${htmlEscape(semanticModel.modelName)}</p>${semanticModel.description ? `<div class="description">${markdownHtml(semanticModel.description)}</div>` : ""}${entries ? `<h3>Entities, dimensions, and measures</h3><ul>${entries}</ul>` : ""}${dependencies ? `<h3>Dependencies</h3><ul>${dependencies}</ul>` : ""}</article>`;
    })
    .join("\n");
  const metricSections = discovered.metrics
    .map((metric) => {
      const details = [metric.type, typeof metric.definition.agg === "string" ? `Aggregation: ${metric.definition.agg}` : undefined, metric.label]
        .filter(Boolean)
        .map((value) => `<p>${htmlEscape(value)}</p>`)
        .join("");
      const dependencies = metric.dependsOn.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("");
      return `<article id="${htmlEscape(metric.uniqueId)}"><p class="kind">metric · ${htmlEscape(metric.packageName)}</p><h2>${htmlEscape(metric.name)}</h2>${details}${metric.description ? `<div class="description">${markdownHtml(metric.description)}</div>` : ""}${dependencies ? `<h3>Dependencies</h3><ul>${dependencies}</ul>` : ""}</article>`;
    })
    .join("\n");
  const savedQuerySections = discovered.savedQueries
    .map((savedQuery) => {
      const metrics = savedQuery.metricNames.map((name) => `<li><code>${htmlEscape(name)}</code></li>`).join("");
      const exports = savedQuery.exports
        .map((entry) => `<li><code>${htmlEscape(entry.name)}</code>${entry.config.export_as ? ` · ${htmlEscape(entry.config.export_as)}` : ""}</li>`)
        .join("");
      const dependencies = savedQuery.dependsOn.map((id) => `<li><a href="#${htmlEscape(id)}">${htmlEscape(id)}</a></li>`).join("");
      return `<article id="${htmlEscape(savedQuery.uniqueId)}"><p class="kind">saved query · ${htmlEscape(savedQuery.packageName)}</p><h2>${htmlEscape(savedQuery.name)}</h2>${savedQuery.label ? `<p>${htmlEscape(savedQuery.label)}</p>` : ""}${savedQuery.description ? `<div class="description">${markdownHtml(savedQuery.description)}</div>` : ""}${metrics ? `<h3>Metrics</h3><ul>${metrics}</ul>` : ""}${exports ? `<h3>Exports</h3><ul>${exports}</ul>` : ""}${dependencies ? `<h3>Dependencies</h3><ul>${dependencies}</ul>` : ""}</article>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(project.config.name)} documentation</title>
<style>body{margin:0;background:#f5f7fa;color:#182230;font:16px/1.55 system-ui,sans-serif}header{background:#14243a;color:#fff;padding:2.5rem max(5vw,1.5rem)}main{max-width:1100px;margin:auto;padding:2rem 1.5rem}article{background:#fff;border:1px solid #dce3eb;border-radius:12px;margin:1rem 0;padding:1.5rem;scroll-margin-top:1rem}h1,h2,h3{line-height:1.2}.kind,.relation{color:#52647a}.kind{text-transform:uppercase;font-size:.78rem;letter-spacing:.08em}code{background:#edf1f6;padding:.1rem .3rem;border-radius:4px}a{color:#1561a9}li{margin:.3rem 0}.overview{max-width:1100px;margin:auto;padding:1rem 1.5rem}.overview section{background:#fff;border-radius:12px;padding:1rem 1.5rem}</style></head>
<body><header><h1>${htmlEscape(project.config.name)}</h1><p>Project documentation</p></header>${overview ? `<div class="overview"><section>${markdownHtml(overview.contents)}</section></div>` : ""}<main><h2>Resources</h2>${sections || "<p>No documented resources were found.</p>"}<h2>Semantic models</h2>${semanticModelSections || "<p>No semantic models were defined.</p>"}<h2>Metrics</h2>${metricSections || "<p>No metrics were defined.</p>"}<h2>Saved queries</h2>${savedQuerySections || "<p>No saved queries were defined.</p>"}<h2>Exposures</h2>${exposureSections || "<p>No exposures were defined.</p>"}</main></body></html>`;
}

function docsAppHtml(project: DbtProject): string {
  const name = htmlEscape(project.config.name);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${name} documentation</title>
<style>
:root{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#172333;background:#f5f7fa;font-synthesis:none;text-rendering:optimizeLegibility}*{box-sizing:border-box}body{margin:0;min-width:320px}header{display:flex;align-items:center;gap:1rem;background:#10233d;color:#fff;padding:.9rem 1.35rem}header h1{font-size:1.15rem;margin:0}header p{margin:0;color:#c8d5e3;font-size:.86rem}.layout{display:grid;grid-template-columns:minmax(250px,340px) minmax(0,1fr);min-height:calc(100vh - 58px)}aside{background:#fff;border-right:1px solid #dce3eb;padding:1rem;min-width:0}main{padding:clamp(1rem,3vw,2.5rem);max-width:1200px;width:100%;margin:0 auto}label{display:block;font-size:.8rem;color:#52647a;font-weight:600}input{display:block;width:100%;margin-top:.4rem;padding:.75rem .85rem;border:1px solid #cbd5e1;border-radius:8px;font:inherit;color:#182230}#status{min-height:2.5rem;margin:.8rem 0;color:#52647a;font-size:.82rem}.filter-list{display:flex;flex-wrap:wrap;gap:.35rem;margin:.65rem 0}.filter{border:0;background:#edf1f6;color:#41546a;padding:.35rem .55rem;border-radius:999px;font:inherit;font-size:.76rem;cursor:pointer}.filter.active{background:#174e85;color:#fff}#result-count{color:#66788b;font-size:.77rem;margin:.85rem 0 .4rem}.resource-list{display:grid;gap:.3rem;max-height:calc(100vh - 245px);overflow:auto}.resource{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.1rem .5rem;text-align:left;background:transparent;border:0;border-radius:7px;padding:.6rem;cursor:pointer;color:inherit}.resource:hover,.resource.active{background:#edf4fb}.resource strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.resource span{color:#52647a;font-size:.75rem}.resource small{grid-column:1/-1;color:#6c7d90;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.detail-section{border-top:1px solid #e1e7ee;padding-top:1.1rem;margin-top:1.5rem}.detail-section h3{margin:.1rem 0 .8rem}.detail-section h4{margin:.8rem 0 .3rem;color:#52647a}.metadata-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(185px,1fr));gap:.2rem 1.1rem;margin:1.2rem 0}.metadata-item{margin:0}.metadata-item dt{font-size:.74rem;color:#6c7d90}.metadata-item dd{margin:.15rem 0 .6rem;overflow-wrap:anywhere}.description-text{white-space:pre-wrap;color:#34465b;line-height:1.65}.table-scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:.86rem}th,td{text-align:left;padding:.55rem .65rem;border-bottom:1px solid #e4e9ef;vertical-align:top}th{color:#52647a;font-weight:600}td{overflow-wrap:anywhere}pre{background:#122033;color:#e8eef5;border-radius:9px;padding:1rem;overflow:auto;white-space:pre-wrap}.related-link{display:inline-block;margin:0 .35rem .4rem 0;padding:.35rem .55rem;border:1px solid #cbd5e1;background:#fff;border-radius:6px;color:#174e85;cursor:pointer}.related-link:disabled{color:#52647a;cursor:default}@media(max-width:760px){.layout{grid-template-columns:1fr}aside{border-right:0;border-bottom:1px solid #dce3eb}.resource-list{max-height:40vh}header{align-items:flex-start;flex-direction:column;gap:.1rem}}
.content-area{max-width:none;min-width:0;margin:0}.content-tabs{display:flex;gap:.35rem;border-bottom:1px solid #dce3eb;margin:0 0 1.2rem}.content-tab{border:0;border-bottom:2px solid transparent;background:transparent;color:#52647a;padding:.65rem .85rem;font:inherit;font-weight:600;cursor:pointer}.content-tab.active{border-bottom-color:#17629f;color:#174e85}.content-tab:focus-visible,.graph-control:focus-visible{outline:2px solid #17629f;outline-offset:2px}#details[hidden],#graph[hidden]{display:none}.graph-controls{display:flex;align-items:center;gap:.45rem;margin:.25rem 0 .7rem}.graph-counts{flex:1;margin:0;color:#52647a;font-size:.85rem}.graph-control{border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#174e85;padding:.35rem .65rem;font:inherit;cursor:pointer}.graph-legend{display:flex;flex-wrap:wrap;gap:.35rem .9rem;margin:0 0 .8rem}.graph-legend span{display:inline-flex;align-items:center;gap:.4rem;color:#52647a;font-size:.76rem}.graph-legend i{width:.65rem;height:.65rem;border-radius:50%}.lineage-canvas{max-height:calc(100vh - 230px);overflow:auto;border:1px solid #dce3eb;border-radius:9px;background:#fff}.lineage-svg{display:block;max-width:none}.graph-node{cursor:pointer}.graph-node:focus{outline:none}.graph-node:focus rect{stroke:#174e85;stroke-width:3}.graph-node-name{fill:#172333;font-size:14px;font-weight:650}.graph-node-type{fill:#52647a;font-size:11px}@media(max-width:760px){.lineage-canvas{max-height:60vh}}
</style><style>.content-tab:disabled{cursor:wait;opacity:.55}</style></head>
<body><header><h1 id="project-name">${name}</h1><p>Project documentation</p></header>
<div class="layout"><aside><label for="search">Find a project resource<input id="search" type="search" autocomplete="off" placeholder="Search names, descriptions, and relations"></label><p id="status" role="status">Opening project index…</p><nav id="filters" class="filter-list" aria-label="Filter resources"></nav><p id="result-count"></p><div id="resources" class="resource-list"></div></aside><main class="content-area"><nav class="content-tabs" role="tablist" aria-label="Documentation views"><button id="details-tab" class="content-tab active" type="button" role="tab" aria-selected="true" aria-controls="details">Details</button><button id="graph-tab" class="content-tab" type="button" role="tab" aria-selected="false" aria-controls="graph">Lineage graph</button></nav><div id="details" role="tabpanel" aria-labelledby="details-tab" aria-live="polite"><h2>Project overview</h2></div><section id="graph" role="tabpanel" aria-labelledby="graph-tab" hidden></section></main></div>
<script src="assets/app.js" defer></script></body></html>`;
}

async function refreshDocumentationAssets(directory: string): Promise<void> {
  const destination = path.join(directory, "assets");
  await rm(destination, { recursive: true, force: true });
  await cp(new URL("../docs-assets/", import.meta.url), destination, { recursive: true, force: true });
}

async function copyProjectAssets(project: DbtProject, targetDirectory: string): Promise<void> {
  const projectRoot = path.resolve(project.root);
  const targetRoot = path.resolve(targetDirectory);
  const ignoreMatcher = await loadDbtIgnore(projectRoot);
  const copyAssetTree = async (source: string, destination: string): Promise<void> => {
    await mkdir(destination, { recursive: true });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      const sourcePath = path.join(source, entry.name);
      const destinationPath = path.join(destination, entry.name);
      if (isDbtPathIgnored(projectRoot, sourcePath, ignoreMatcher, entry.isDirectory())) {
        await rm(destinationPath, { recursive: true, force: true });
        continue;
      }
      if (entry.isDirectory()) await copyAssetTree(sourcePath, destinationPath);
      else if (entry.isFile()) await copyFile(sourcePath, destinationPath);
      else if (entry.isSymbolicLink()) await cp(sourcePath, destinationPath, { recursive: true, force: true });
    }
  };
  for (const assetPath of project.config.assetPaths) {
    const source = path.resolve(projectRoot, assetPath);
    const projectRelativePath = path.relative(projectRoot, source);
    if (
      projectRelativePath.length === 0 ||
      projectRelativePath === ".." ||
      projectRelativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(projectRelativePath)
    ) {
      throw new DbtError(`asset-paths entry ${JSON.stringify(assetPath)} must point to a directory inside the project`, {
        code: "INVALID_ASSET_PATH",
        filePath: project.configPath,
      });
    }
    const destination = path.resolve(targetRoot, projectRelativePath);
    const destinationFromSource = path.relative(source, destination);
    if (
      destinationFromSource.length === 0 ||
      (destinationFromSource !== ".." && !destinationFromSource.startsWith(`..${path.sep}`) && !path.isAbsolute(destinationFromSource))
    ) {
      throw new DbtError(`asset-paths entry ${JSON.stringify(assetPath)} cannot contain the documentation target directory`, {
        code: "INVALID_ASSET_PATH",
        filePath: project.configPath,
      });
    }
    if (isDbtPathIgnored(projectRoot, source, ignoreMatcher, true)) {
      await rm(destination, { recursive: true, force: true });
      continue;
    }
    let sourceStats: Stats;
    try {
      sourceStats = await stat(source);
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!sourceStats.isDirectory()) {
      throw new DbtError(`asset-paths entry ${JSON.stringify(assetPath)} must name a directory`, { code: "INVALID_ASSET_PATH", filePath: project.configPath });
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await copyAssetTree(source, destination);
  }
}

async function syncDocumentationIndex(sourceDirectory: string, targetDirectory: string): Promise<void> {
  const source = path.resolve(sourceDirectory);
  const destination = path.join(targetDirectory, "index");
  if (source === path.resolve(destination)) return;
  const sourceRelativeToIndex = path.relative(destination, source);
  const sourceIsInsideIndex = sourceRelativeToIndex.length > 0 && !sourceRelativeToIndex.startsWith("..") && !path.isAbsolute(sourceRelativeToIndex);
  const copySource = sourceIsInsideIndex ? path.join(targetDirectory, `.index-staging-${randomUUID()}`) : source;
  if (sourceIsInsideIndex) await cp(source, copySource, { recursive: true, force: true });
  await rm(destination, { recursive: true, force: true });
  try {
    await cp(copySource, destination, { recursive: true, force: true });
  } finally {
    if (sourceIsInsideIndex) await rm(copySource, { recursive: true, force: true });
  }
}

async function copyDocumentationArtifacts(sourceDirectory: string, outputDirectory: string, writeJson = true): Promise<void> {
  if (path.resolve(sourceDirectory) === path.resolve(outputDirectory)) return;
  await mkdir(outputDirectory, { recursive: true });
  await rm(path.join(outputDirectory, "assets"), { recursive: true, force: true });
  await rm(path.join(outputDirectory, "index"), { recursive: true, force: true });
  for (const artifactName of ["index.html", "catalog.json", ...(writeJson ? ["manifest.json"] : [])]) {
    try {
      await copyFile(path.join(sourceDirectory, artifactName), path.join(outputDirectory, artifactName));
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT" && artifactName !== "index.html") continue;
      throw error;
    }
  }
  for (const artifactName of ["assets", "index"]) {
    try {
      await cp(path.join(sourceDirectory, artifactName), path.join(outputDirectory, artifactName), { recursive: true, force: true });
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}

async function generateDocumentation(options: {
  args: CliArguments;
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  runResults?: RunResultsCollector;
}): Promise<{ outputDirectory: string; catalog?: CatalogArtifact; failed?: boolean }> {
  const { args, project, profile, adapter, discovered, runResults } = options;
  const targetDirectory = path.resolve(project.root, project.config.targetPath);
  const outputDirectory = args.outputDirectory ? path.resolve(project.root, args.outputDirectory) : targetDirectory;
  if (args.docsNoCompile) {
    const targetIndex = path.join(targetDirectory, "index.html");
    try {
      await readFile(targetIndex);
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DbtError(`Generated documentation index was not found at ${targetIndex}; run docs generate to create it`, {
          code: "DOCS_INDEX_NOT_FOUND",
          filePath: targetIndex,
          cause: error,
        });
      }
      throw error;
    }
    await copyProjectAssets(project, targetDirectory);
    return { outputDirectory };
  }
  const compileStartedAt = new Date();
  const executeQueries = Boolean(profile && adapter);
  const selectedResourceTypes = resourceTypes(args, discoveredResourceTypes(discovered));
  const parseResult = await parseProject({
    discovered,
    project,
    ...(profile ? { profile } : {}),
    ...(adapter ? { adapter } : {}),
    ...(args.vars ? { variables: args.vars } : {}),
    fullRefresh: args.fullRefresh,
    failFast: shouldFailFast(args, project),
    which: args.command,
    runtimeFlags: runtimeFlagsForCli(args),
    continueOnError: true,
    ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
  });
  const selectionGraph = new DependencyGraph<GraphResource>([
    ...discovered.nodes,
    ...discovered.sources,
    ...discovered.unitTests,
    ...discovered.exposures,
    ...discovered.semanticModels,
    ...discovered.metrics,
    ...discovered.savedQueries,
  ]);
  const selectedIds = selectionGraph.select(args.select ?? "", args.exclude, selectedResourceTypes, args.stateSelectors, args.namedSelectors);
  const adapterResourceIds = new Set([...selectedIds, ...selectionGraph.ancestors(selectedIds)]);
  const adapters = new Map<string, DbtAdapter>();
  if (executeQueries && profile && adapter) {
    const adapterTypes = new Set<string>([profile.adapterType]);
    for (const node of discovered.nodes) {
      if (adapterResourceIds.has(node.uniqueId))
        adapterTypes.add(node.resourceType === "test" ? adapterTypeForResource(node, profile, discovered) : adapterTypeForNode(node, profile));
    }
    for (const source of discovered.sources) {
      if (adapterResourceIds.has(source.uniqueId)) adapterTypes.add(adapterTypeForNode(source, profile));
    }
    for (const [type, compileAdapter] of await createAdaptersForTypes(profile, adapter, adapterTypes, project, args.userSettingsFlags))
      adapters.set(type, compileAdapter);
  }
  let closeAdapters: (() => Promise<void>) | undefined;
  let compiled: Awaited<ReturnType<typeof compileProject>>;
  try {
    if (executeQueries && profile && adapters.size > 0) closeAdapters = await connectAdapterMap(profile, adapters, discovered.catalogs);
    compiled = await compileProject({
      discovered,
      project,
      ...(args.stateSelectors ? { stateSelectors: args.stateSelectors } : {}),
      ...(args.namedSelectors ? { namedSelectors: args.namedSelectors } : {}),
      ...stateRenderingOptions(args),
      ...staticAnalysisOptions(args),
      ...(profile ? { profile } : {}),
      ...(adapter ? { adapter } : {}),
      ...(adapters.size > 0 ? { adapters } : {}),
      ...(args.select ? { select: args.select } : {}),
      ...(args.exclude ? { exclude: args.exclude } : {}),
      ...(selectedResourceTypes === undefined ? {} : { resourceTypes: selectedResourceTypes }),
      ...(args.vars ? { variables: args.vars } : {}),
      fullRefresh: args.fullRefresh,
      which: args.command,
      execute: executeQueries,
      continueOnError: true,
      selectedIds,
      selectedResources: selectedIds,
      preparsedGraph: parseResult.graph,
      preparseErrors: parseResult.errors,
      preparseSkippedIds: parseResult.skippedIds,
      ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
    });
  } finally {
    if (closeAdapters) await closeAdapters();
  }
  const compileErrors = new Map(compiled.errors.map(({ node, error }) => [node.uniqueId, error]));
  for (const node of compiled.selected) {
    const hasRelation = ["model", "seed", "snapshot"].includes(node.resourceType) && node.config.materialized !== "ephemeral";
    const relation = { database: node.database, schema: node.schema, identifier: node.alias };
    const nodeAdapterType = node.adapter ?? (profile ? adapterTypeForNode(node, profile) : undefined);
    const nodeAdapter = nodeAdapterType ? (adapters.get(nodeAdapterType) ?? (adapter?.type === nodeAdapterType ? adapter : undefined)) : adapter;
    const relationName = hasRelation
      ? (nodeAdapter?.renderRelation(relation) ??
        [relation.database, relation.schema, relation.identifier]
          .filter((part): part is string => typeof part === "string" && part.length > 0)
          .map((part) => `"${part.replaceAll('"', '""')}"`)
          .join("."))
      : null;
    const compileError = compileErrors.get(node.uniqueId);
    const skipped = compiled.skippedIds.has(node.uniqueId);
    const message = compileError instanceof Error ? compileError.message : compileError === undefined ? undefined : String(compileError);
    const completedAt = new Date();
    if (message) writeCliError(`ERROR ${node.name}: ${message}`);
    else if (skipped) console.log(`SKIP ${node.name} because an upstream resource failed to compile`);
    runResults?.add(
      makeRunResultEntry({
        status: compileError !== undefined ? "error" : skipped ? "skipped" : "success",
        uniqueId: node.uniqueId,
        startedAt: compileStartedAt,
        completedAt,
        compiledCode: compileError !== undefined || skipped || node.resourceType === "seed" ? null : (node.compiledCode ?? null),
        relationName,
        timings:
          compileError !== undefined || skipped
            ? [makeRunResultTiming("compile", compileStartedAt, completedAt)]
            : [makeRunResultTiming("compile", compileStartedAt, completedAt), makeRunResultTiming("execute", completedAt, completedAt)],
        ...(message ? { message } : skipped ? { message: "Skipped because an upstream resource failed to compile" } : {}),
      }),
    );
  }
  if (compiled.errors.length > 0) return { outputDirectory, failed: true };
  const catalog = await buildCatalogArtifact({
    project,
    discovered,
    ...(profile ? { profile } : {}),
    ...(adapter ? { adapter } : {}),
    ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
  });
  await mkdir(targetDirectory, { recursive: true });
  const targetIndex = path.join(targetDirectory, "index.html");
  await writeCatalogArtifact(project, catalog);
  captureRunCatalog(catalog);
  await writeFile(targetIndex, `${shouldGenerateInfoSchema(args) ? docsAppHtml(project) : documentationHtml(project, discovered)}\n`, "utf8");
  await refreshDocumentationAssets(targetDirectory);
  await copyProjectAssets(project, targetDirectory);
  return { outputDirectory, catalog };
}

async function writeCatalogForCommand(options: {
  args: CliArguments;
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  runResults?: RunResultsCollector;
}): Promise<CatalogArtifact> {
  const { args, project, profile, discovered, runResults } = options;
  const adapter = requireExecutionTarget(profile, options.adapter ?? (await makeAdapter(profile, project.root, project, options.args.userSettingsFlags)));
  const catalog = await buildCatalogArtifact({
    project,
    discovered,
    profile: profile!,
    adapter,
    selectedIds: selectedIdsForRendering(args, discovered),
    ...(runResults ? { invocationId: runResults.invocationId, invocationStartedAt: runResults.startedAt } : {}),
  });
  const catalogPath = await writeCatalogArtifact(project, catalog);
  captureRunCatalog(catalog);
  console.log(`Wrote ${path.relative(project.root, catalogPath)}`);
  return catalog;
}

async function serveDocumentation(options: {
  args: CliArguments;
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
}): Promise<number> {
  const { args, project } = options;
  const configuredPort = args.port ?? process.env.DBT_DOCS_PORT?.trim();
  const port = configuredPort === undefined || configuredPort.length === 0 ? 8580 : Number(configuredPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DbtError("--port must be an integer between 1 and 65535", { code: "CLI_USAGE" });
  const host = args.host?.trim() || process.env.DBT_DOCS_HOST?.trim() || "127.0.0.1";
  const targetPath = args.targetPath?.trim() || process.env.DBT_DOCS_TARGET_PATH?.trim() || project.config.targetPath;
  const artifactDirectory = path.resolve(project.root, targetPath);
  const outputDirectory = args.outputDirectory ? path.resolve(project.root, args.outputDirectory) : artifactDirectory;
  const indexPath = path.join(artifactDirectory, "index.html");
  let shouldGenerate = false;
  try {
    const indexStats = await stat(indexPath);
    try {
      const manifestStats = await stat(path.join(artifactDirectory, "manifest.json"));
      shouldGenerate = manifestStats.mtimeMs > indexStats.mtimeMs;
    } catch (error) {
      if (typeof error !== "object" || error === null || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  } catch (error) {
    if (typeof error !== "object" || error === null || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    shouldGenerate = true;
  }
  for (const relativePath of ["assets/app.js", "assets/duckdb-browser-mvp.worker.js", "assets/duckdb-mvp.wasm", "index/dbt.models.parquet"]) {
    try {
      await stat(path.join(artifactDirectory, relativePath));
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") shouldGenerate = true;
      else throw error;
    }
  }
  if (shouldGenerate) {
    await generateDocumentation({ ...options, args: { ...args, positional: ["generate"], generateInfoSchema: true, outputDirectory: artifactDirectory } });
    await writeInfoSchemaForCommand({
      args: { ...args, positional: ["generate"], generateInfoSchema: true },
      project,
      discovered: options.discovered,
      ...(options.profile ? { profile: options.profile } : {}),
      invocationCommand: "docs generate",
    });
    await copyDocumentationArtifacts(
      path.resolve(project.root, project.config.targetPath),
      artifactDirectory,
      writeJsonEnabled(args, project, options.profile),
    );
  }
  if (outputDirectory !== artifactDirectory)
    await copyDocumentationArtifacts(artifactDirectory, outputDirectory, writeJsonEnabled(args, project, options.profile));
  await copyProjectAssets(project, artifactDirectory);
  if (outputDirectory !== artifactDirectory) await copyProjectAssets(project, outputDirectory);
  const root = path.resolve(outputDirectory);
  const server = createServer(async (request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" }).end("Method not allowed");
      return;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
    } catch {
      response.writeHead(400).end("Bad request");
      return;
    }
    const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const filePath = path.resolve(root, relativePath);
    const relation = path.relative(root, filePath);
    if (relation.startsWith("..") || path.isAbsolute(relation)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    try {
      const fileStats = await stat(filePath);
      if (!fileStats.isFile()) {
        response.writeHead(404).end("Not found");
        return;
      }
      const contentType = filePath.endsWith(".html")
        ? "text/html; charset=utf-8"
        : filePath.endsWith(".json")
          ? "application/json; charset=utf-8"
          : filePath.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : filePath.endsWith(".css")
              ? "text/css; charset=utf-8"
              : filePath.endsWith(".wasm")
                ? "application/wasm"
                : "application/octet-stream";
      const headers = { "content-type": contentType, "accept-ranges": "bytes" };
      const rangeHeader = request.headers.range;
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        if (!match || (!match[1] && !match[2]) || fileStats.size === 0) {
          response.writeHead(416, { "content-range": `bytes */${fileStats.size}` }).end();
          return;
        }
        const suffixSize = match[1] ? undefined : Number(match[2]);
        const start = suffixSize === undefined ? Number(match[1]) : Math.max(0, fileStats.size - suffixSize);
        const requestedEnd = suffixSize === undefined && match[2] ? Number(match[2]) : fileStats.size - 1;
        const end = Math.min(requestedEnd, fileStats.size - 1);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= fileStats.size || end < start) {
          response.writeHead(416, { "content-range": `bytes */${fileStats.size}` }).end();
          return;
        }
        response.writeHead(206, {
          ...headers,
          "content-length": end - start + 1,
          "content-range": `bytes ${start}-${end}/${fileStats.size}`,
        });
        if (request.method === "HEAD") response.end();
        else createReadStream(filePath, { start, end }).pipe(response);
        return;
      }
      response.writeHead(200, { ...headers, "content-length": fileStats.size });
      if (request.method === "HEAD") response.end();
      else createReadStream(filePath).pipe(response);
    } catch {
      response.writeHead(404).end("Not found");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const urlHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${urlHost}:${port}`;
  console.log(`Serving documentation at ${url}`);
  if (args.noOpen !== true) openBrowser(url);
  return 0;
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
  const commandArgs = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, commandArgs, { detached: true, stdio: "ignore" });
  child.once("error", () => {
    console.warn("Open this URL in your browser to view documentation:");
    console.warn(url);
  });
  child.unref();
}

function listResourceRecords(manifest: DbtManifest, checks: CheckDefinition[]): Map<string, Record<string, unknown>> {
  const records = new Map<string, Record<string, unknown>>();
  const collections = [
    manifest.nodes,
    manifest.sources,
    manifest.functions ?? {},
    manifest.exposures,
    manifest.semantic_models,
    manifest.metrics,
    manifest.saved_queries,
    manifest.unit_tests,
  ];
  for (const collection of collections) {
    for (const [uniqueId, record] of Object.entries(collection)) {
      if (typeof record === "object" && record !== null) records.set(uniqueId, record as Record<string, unknown>);
    }
  }
  for (const check of checks) {
    records.set(check.uniqueId, {
      name: check.name,
      resource_type: check.resourceType,
      package_name: check.packageName,
      path: check.path,
      original_file_path: check.originalFilePath,
      unique_id: check.uniqueId,
      fqn: check.fqn,
      description: check.description,
      raw_code: check.rawCode,
      config: check.config,
      tags: check.tags,
      meta: check.meta,
      enabled: check.enabled,
      depends_on: { macros: [], nodes: check.dependsOn },
      checksum: check.checksum,
    });
  }
  return records;
}

function selectResourceOutputKeys(record: Record<string, unknown>, outputKeys?: string[]): Record<string, unknown> {
  if (!outputKeys || outputKeys.length === 0) return record;
  const keys = outputKeys.filter((key) => !outputKeys.some((parent) => key.startsWith(`${parent}.`)));
  const output: Record<string, unknown> = {};
  for (const key of keys) {
    const segments = key.split(".");
    let value: unknown = record;
    for (const segment of segments) {
      if (typeof value !== "object" || value === null || !Object.hasOwn(value, segment)) {
        value = undefined;
        break;
      }
      value = (value as Record<string, unknown>)[segment];
    }
    if (value === undefined) continue;
    let target = output;
    for (const segment of segments.slice(0, -1)) {
      const child = target[segment];
      if (typeof child !== "object" || child === null || Array.isArray(child)) target[segment] = {};
      target = target[segment] as Record<string, unknown>;
    }
    target[segments.at(-1)!] = value;
  }
  return output;
}

function nearestPublicModelParents(graph: DependencyGraph<GraphResource>): (node: GraphResource) => string[] {
  const parentsByNode = new Map<string, string[]>();
  const resolving = new Set<string>();
  const resolve = (uniqueId: string): string[] => {
    const cached = parentsByNode.get(uniqueId);
    if (cached) return cached;
    if (resolving.has(uniqueId)) return [];
    resolving.add(uniqueId);
    const publicParents = new Set<string>();
    for (const parentId of graph.parents.get(uniqueId) ?? []) {
      const parent = graph.nodes.get(parentId);
      if (!parent) continue;
      if (parent.resourceType === "model" && parent.config?.access === "public") {
        publicParents.add(parentId);
      } else {
        for (const ancestorId of resolve(parentId)) publicParents.add(ancestorId);
      }
    }
    resolving.delete(uniqueId);
    const result = [...publicParents].sort((left, right) => left.localeCompare(right));
    parentsByNode.set(uniqueId, result);
    return result;
  };
  return (node) => resolve(node.uniqueId);
}

type ResourceListOutputFormat = "json" | "name" | "path" | "selector";

function printResources(
  project: DbtProject,
  nodes: GraphResource[],
  selection?: string,
  exclusion?: string,
  types?: string[],
  stateSelectors?: CliArguments["stateSelectors"],
  namedSelectors?: CliArguments["namedSelectors"],
  indirectSelection: IndirectSelectionMode = "eager",
  output?: { format: ResourceListOutputFormat; records?: ReadonlyMap<string, Record<string, unknown>>; outputKeys?: string[] },
): void {
  const graph = new DependencyGraph(nodes);
  const publicModelParents = output?.format === "json" ? nearestPublicModelParents(graph) : undefined;
  const selected = graph.selectDetailed(selection ?? "", exclusion, types, stateSelectors, namedSelectors, indirectSelection);
  const ids = new Set(selected.ids);
  const excludedIds = exclusion ? graph.select(exclusion, undefined, undefined, stateSelectors, namedSelectors) : new Set<string>();
  for (const node of graph.nodes.values()) {
    if ((node.resourceType !== "test" && node.resourceType !== "unit_test") || excludedIds.has(node.uniqueId)) continue;
    if (types && !types.includes(node.resourceType)) continue;
    if (indirectlySelectedTest(node.dependsOn, selected, graph)) ids.add(node.uniqueId);
  }
  const orderedNodes = graph.topologicalSort(ids);
  if (output) {
    for (const node of orderedNodes) {
      if (output.format === "json") {
        const record = output.records?.get(node.uniqueId);
        if (!record) throw new DbtError(`Could not serialize selected resource ${node.uniqueId}`, { code: "MANIFEST_RESOURCE_NOT_FOUND" });
        const outputRecord = node.resourceType === "model" ? { ...record, direct_parents: publicModelParents?.(node) ?? [] } : record;
        writeCliOutput(JSON.stringify(selectResourceOutputKeys(outputRecord, output.outputKeys)));
      } else if (output.format === "name") {
        writeCliOutput(node.fqn.join("."));
      } else if (output.format === "path") {
        const record = output.records?.get(node.uniqueId);
        const filePath = record?.original_file_path;
        if (typeof filePath !== "string")
          throw new DbtError(`Could not resolve a path for selected resource ${node.uniqueId}`, { code: "MANIFEST_RESOURCE_NOT_FOUND" });
        writeCliOutput(filePath);
      } else {
        writeCliOutput(`${node.resourceType}.${node.packageName}.${node.fqn.slice(1).join(".")}`);
      }
    }
    return;
  }
  for (const node of orderedNodes) writeCliOutput(`${node.resourceType}.${node.packageName}.${node.fqn.slice(1).join(".")}`);
  writeCliOutput(`\n${ids.size} ${ids.size === 1 ? "resource" : "resources"} in ${project.config.name}`);
}

function hookSqlValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(hookSqlValues);
  if (typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).sql === "string") {
    return [String((value as Record<string, unknown>).sql)];
  }
  return [];
}

async function executeHooks(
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
    if (rendered.runQueries.length > 0) console.log(`OK ${options.label} ${index}`);
    if (statement) {
      await options.adapter.execute(statement, { fetch: false });
      console.log(`OK ${options.label} ${index}`);
    }
  }
}

async function executeResourceHooks(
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

function projectHook(project: DbtProject, phase: "on-run-start" | "on-run-end"): unknown {
  return project.config.raw[phase] ?? project.config.raw[phase.replaceAll("-", "_")];
}

function projectHookRunResult(options: {
  project: DbtProject;
  index: number;
  status: "success" | "error" | "skipped";
  startedAt: Date;
  completedAt: Date;
  message?: string;
}): ReturnType<typeof makeRunResultEntry> {
  const name = `${options.project.config.name}-on-run-end-${options.index}`;
  return makeRunResultEntry({
    status: options.status,
    uniqueId: `operation.${options.project.config.name}.${name}`,
    startedAt: options.startedAt,
    completedAt: options.completedAt,
    threadId: "main",
    ...(options.message === undefined ? {} : { message: options.message }),
    timings: [makeRunResultTiming("compile", options.startedAt, options.completedAt), makeRunResultTiming("execute", options.startedAt, options.completedAt)],
  });
}

async function executeProjectHooks(
  options: {
    phase: "on-run-start" | "on-run-end";
    project: DbtProject;
    profile: DbtProfile;
    adapter: DbtAdapter;
    adapters?: ReadonlyMap<string, DbtAdapter>;
    discovered: Awaited<ReturnType<typeof discoverProject>>;
    variables?: Record<string, unknown>;
    invocationId?: string;
    invocationStartedAt?: Date;
    fullRefresh?: boolean;
    failFast?: boolean;
    which?: string;
    runResults?: RunResultsCollector;
    userSettingsFlags?: Readonly<Record<string, unknown>>;
  } & StateRenderingOptions,
): Promise<void> {
  const hookProjects = [...options.discovered.resourceProjects].reverse();
  const contextOverrides = options.phase === "on-run-end" ? runEndContext(options) : undefined;
  if (options.phase === "on-run-end") {
    const hookResults: ReturnType<typeof makeRunResultEntry>[] = [];
    const previousNodeFailure = options.runResults?.results.some((result) => result.status === "error" || result.status === "fail") ?? false;
    let hookFailed = false;
    let firstHookError: unknown;
    for (const hookProject of hookProjects) {
      const scripts = hookSqlValues(projectHook(hookProject, options.phase));
      for (let index = 0; index < scripts.length; index += 1) {
        const startedAt = new Date();
        if (hookFailed) {
          hookResults.push(projectHookRunResult({ project: hookProject, index, status: "skipped", startedAt, completedAt: startedAt }));
          continue;
        }
        try {
          await executeHooks({
            ...options,
            scripts: scripts[index],
            scriptIndexOffset: index,
            node: inlineNode(hookProject, options.profile, ""),
            ...(contextOverrides ? { contextOverrides } : {}),
            label: `on-run-end ${hookProject.config.name}`,
          });
          hookResults.push(projectHookRunResult({ project: hookProject, index, status: "success", startedAt, completedAt: new Date() }));
        } catch (error) {
          hookFailed = true;
          firstHookError = error;
          const errorMessage = error instanceof Error ? error.message : String(error);
          const message = previousNodeFailure ? `Secondary error after an earlier node failure: ${errorMessage}` : errorMessage;
          hookResults.push(projectHookRunResult({ project: hookProject, index, status: "error", startedAt, completedAt: new Date(), message }));
        }
      }
    }
    if (hookFailed) {
      for (const result of hookResults) options.runResults?.add(result);
      throw firstHookError;
    }
    return;
  }
  for (const hookProject of hookProjects) {
    const scripts = projectHook(hookProject, options.phase);
    if (hookSqlValues(scripts).length === 0) continue;
    const node = inlineNode(hookProject, options.profile, "");
    await executeHooks({ ...options, scripts, node, ...(contextOverrides ? { contextOverrides } : {}), label: `${options.phase} ${hookProject.config.name}` });
  }
}

function runEndContext(options: {
  project: DbtProject;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  profile: DbtProfile;
  adapter: DbtAdapter;
  runResults?: RunResultsCollector;
  failFast?: boolean;
  storeFailures?: boolean;
  which?: string;
  runtimeFlags?: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  const resultEntries = options.runResults?.results ?? [];
  const manifest = buildManifest(options.discovered, {
    adapterType: options.profile.adapterType,
    ...(options.profile.database === undefined ? {} : { targetDatabase: options.profile.database }),
    targetSchema: options.profile.schema,
    ...(options.runResults ? { invocationId: options.runResults.invocationId, invocationStartedAt: options.runResults.startedAt } : {}),
  });
  const manifestNodes = {
    ...manifest.nodes,
    ...manifest.sources,
    ...manifest.functions,
    ...manifest.unit_tests,
  };
  const resultObjects = resultEntries.map((result) => {
    const resultWithDateTimes = {
      ...result,
      timing: result.timing.map((timing) => ({
        ...timing,
        started_at: timing.started_at === null ? null : dbtJinjaModules.datetime.datetime.fromisoformat(timing.started_at),
        completed_at: timing.completed_at === null ? null : dbtJinjaModules.datetime.datetime.fromisoformat(timing.completed_at),
      })),
    };
    const node = manifestNodes[result.unique_id];
    if (node) return { ...resultWithDateTimes, node };
    const [resourceType = "model", packageName = options.project.config.name, ...nameParts] = result.unique_id.split(".");
    return {
      ...resultWithDateTimes,
      node: {
        name: nameParts.join("."),
        resource_type: resourceType,
        package_name: packageName,
        unique_id: result.unique_id,
      },
    };
  });
  const exposesRelationSchemas = new Set(["run", "build", "seed", "snapshot", "test"]).has(options.which ?? "");
  const successfulRelationIds = new Set(
    exposesRelationSchemas
      ? resultEntries.filter((result) => result.status === "success" && result.relation_name !== null).map((result) => result.unique_id)
      : [],
  );
  const builtNodes = options.discovered.nodes.filter(
    (node) =>
      successfulRelationIds.has(node.uniqueId) &&
      ["model", "seed", "snapshot", "function"].includes(node.resourceType) &&
      !(node.resourceType === "model" && node.config.materialized === "ephemeral"),
  );
  const storedFailureIds = new Set(
    exposesRelationSchemas
      ? resultEntries.filter((result) => ["pass", "warn", "fail"].includes(result.status) && result.relation_name !== null).map((result) => result.unique_id)
      : [],
  );
  const storedFailureNodes = options.discovered.nodes.filter((node) => node.resourceType === "test" && storedFailureIds.has(node.uniqueId));
  const databaseSchemas: Array<[string | null, string]> = [];
  const databaseSchemaKeys = new Set<string>();
  const addDatabaseSchema = (database: string | null | undefined, schema: string): void => {
    const key = JSON.stringify([database ?? null, schema]);
    if (databaseSchemaKeys.has(key)) return;
    databaseSchemaKeys.add(key);
    databaseSchemas.push([database ?? null, schema]);
  };
  if ((builtNodes.length > 0 || storedFailureNodes.length > 0) && options.profile.schema) {
    addDatabaseSchema(options.profile.database, options.profile.schema);
  }
  for (const node of builtNodes) {
    const schema = node.schema || options.profile.schema;
    if (schema) addDatabaseSchema(node.database ?? options.profile.database, schema);
  }
  if (storedFailureNodes.length > 0) {
    const schemaRenderer = new TemplateRenderer({
      discovered: options.discovered,
      profile: options.profile,
      adapter: options.adapter,
      ...(options.runtimeFlags ? { runtimeFlags: options.runtimeFlags } : {}),
      ...(options.failFast === undefined ? {} : { failFast: options.failFast }),
      ...(options.storeFailures === undefined ? {} : { storeFailures: options.storeFailures }),
      execute: false,
      which: "test",
    });
    for (const node of storedFailureNodes) {
      const customSchema = typeof node.config.schema === "string" ? node.config.schema : "dbt_test__audit";
      const schema = schemaRenderer.renderSchemaName(node, customSchema, options.profile.schema);
      const database = typeof node.config.database === "string" ? node.config.database : (options.profile.database ?? null);
      addDatabaseSchema(database, schema);
    }
  }
  return {
    schemas: [...new Set(databaseSchemas.map(([, schema]) => schema))],
    database_schemas: databaseSchemas,
    results: resultObjects,
  };
}

async function runProjectHookPhase(
  options: {
    phase: "on-run-start" | "on-run-end";
    project: DbtProject;
    profile?: DbtProfile;
    adapter?: DbtAdapter;
    discovered: Awaited<ReturnType<typeof discoverProject>>;
    variables?: Record<string, unknown>;
    invocationId?: string;
    invocationStartedAt?: Date;
    fullRefresh?: boolean;
    failFast?: boolean;
    which?: string;
    runResults?: RunResultsCollector;
    userSettingsFlags?: Readonly<Record<string, unknown>>;
  } & StateRenderingOptions,
): Promise<void> {
  const hasHooks = options.discovered.resourceProjects.some((hookProject) => hookSqlValues(projectHook(hookProject, options.phase)).length > 0);
  if (!hasHooks) return;
  if (!options.profile) throw new DbtError(`A profiles.yml target is required for ${options.phase}`, { code: "PROFILE_REQUIRED" });
  if (!options.adapter) throw new DbtError(`The ${JSON.stringify(options.profile.adapterType)} adapter is not installed`, { code: "ADAPTER_NOT_FOUND" });
  const adapterTypes = new Set<string>([options.profile.adapterType]);
  for (const node of options.discovered.nodes) adapterTypes.add(adapterTypeForNode(node, options.profile));
  for (const source of options.discovered.sources) adapterTypes.add(adapterTypeForNode(source, options.profile));
  const adapters = await createAdaptersForTypes(options.profile, options.adapter, adapterTypes, options.project, options.userSettingsFlags);
  await options.adapter.connect(options.profile, options.discovered.catalogs);
  try {
    await executeProjectHooks({ ...options, profile: options.profile, adapter: options.adapter, adapters });
  } finally {
    try {
      await Promise.allSettled(
        [...adapters.entries()].filter(([adapterType]) => adapterType !== options.profile!.adapterType).map(([, relationAdapter]) => relationAdapter.close()),
      );
    } finally {
      await options.adapter.close();
    }
  }
}

async function withProjectRunHooks<T>(
  options: {
    project: DbtProject;
    profile?: DbtProfile;
    adapter?: DbtAdapter;
    discovered: Awaited<ReturnType<typeof discoverProject>>;
    variables?: Record<string, unknown>;
    invocationId?: string;
    invocationStartedAt?: Date;
    fullRefresh?: boolean;
    failFast?: boolean;
    which?: string;
    runResults?: RunResultsCollector;
    hookSelectedResourceIds?: ReadonlySet<string>;
    userSettingsFlags?: Readonly<Record<string, unknown>>;
  } & StateRenderingOptions,
  action: () => Promise<T>,
): Promise<T> {
  let startHookFailed = false;
  let startHookError: unknown;
  try {
    await runProjectHookPhase({ ...options, phase: "on-run-start" });
  } catch (error) {
    startHookFailed = true;
    startHookError = error;
    if (options.runResults) {
      const now = new Date();
      for (const uniqueId of options.hookSelectedResourceIds ?? options.selectedResources ?? []) {
        const node = options.discovered.nodes.find((candidate) => candidate.uniqueId === uniqueId);
        const unitTest = options.discovered.unitTests.find((candidate) => candidate.uniqueId === uniqueId);
        const name = node?.name ?? unitTest?.name ?? uniqueId;
        const message = "Skipped because an on-run-start hook failed";
        console.log(`SKIP ${name} because an on-run-start hook failed`);
        options.runResults.add(
          makeRunResultEntry({
            status: "skipped",
            uniqueId,
            startedAt: now,
            completedAt: now,
            compiledCode: null,
            message,
          }),
        );
      }
    }
  }
  try {
    if (startHookFailed) throw startHookError;
    return await action();
  } finally {
    await runProjectHookPhase({ ...options, phase: "on-run-end" });
  }
}

async function executeSelectedModels(options: {
  args: CliArguments;
  project: DbtProject;
  profile: DbtProfile;
  adapter: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  runResults?: RunResultsCollector;
  stateService?: ActiveStateService;
  retrying?: boolean;
  preparsed?: boolean;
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
      console.log(`OK reused ${modelOptions.adapter.renderRelation(modelOptions.relation)} from dbt State`);
      return { reused: true };
    }

    const readyToClone = response.response === "ready_to_clone" ? response.ready_to_clone : undefined;
    if (readyToClone) {
      const startedAt = Date.now();
      try {
        if (readyToClone.clone_sqls.length === 0) throw new DbtError("dbt State returned no clone statements", { code: "STATE_CLONE_EMPTY" });
        for (const cloneSql of readyToClone.clone_sqls) await modelOptions.adapter.execute(cloneSql, { fetch: false });
        await confirmSuccessfulExecution(readyToClone.request_id, startedAt);
        console.log(`OK cloned ${modelOptions.adapter.renderRelation(modelOptions.relation)} from dbt State`);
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
      console.log(`OK created latest version pointer ${adapter.renderRelation(pointerRelation)}`);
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
          console.log(`PASS ${unitTestDisplayName(task)}`);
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
        if (result.status === "pass") console.log(`PASS ${task.name}`);
        else if (result.status === "warn") {
          emitDbtWarning("LogTestResult", `${task.name} (${result.failures} failures)`, `WARN ${task.name} (${result.failures} failures)`);
        } else console.error(`FAIL ${task.name} (${result.failures} failures)`);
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
          create: () => adapter.loadSeed({ relation, filePath: path.resolve(node.rootPath, node.originalFilePath), config: node.config, empty: args.empty }),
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
        console.log(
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
        console.log(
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
        console.log(`OK created function ${adapter.renderRelation(relation)}`);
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
          console.log(`OK created ${adapter.renderRelation(relation)} (${materialized}, Python)`);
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
          console.log(`RUN ${node.name} batch ${batch.id} (${batch.index + 1}/${batch.total})`);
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
        console.log(`OK created ${adapter.renderRelation(relation)} (${materialized}, ${windows.length} batches)`);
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
        console.log(`OK created ${adapter.renderRelation(relation)} (${materialized}, custom materialization)`);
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
      if (!stateCacheResult.reused) console.log(`OK created ${adapter.renderRelation(relation)} (${materialized})`);
      modelCount += 1;
      return { status: "success", relationName: adapter.renderRelation(relation) };
    };

    let failFastTriggered = false;
    while (pendingNodes.size > 0) {
      if (commandCancellationRequested()) {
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
        console.log(`SKIP ${node.resourceType} ${node.name} because ${failedParent.name} did not complete`);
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
      if (commandCancellationRequested()) failFastTriggered = true;
      if (failFastTriggered) {
        const skipReason = commandCancellationRequested() ? "the command was interrupted" : "fail-fast stopped execution";
        for (const uniqueId of pendingNodes) {
          const node = scheduledNodes.get(uniqueId);
          if (!node) continue;
          const skippedAt = new Date();
          console.log(`SKIP ${node.resourceType} ${node.name} because ${skipReason}`);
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
      const interrupted = commandCancellationRequested();
      if (interrupted || failFastTriggered || failedAncestor) {
        const reason = interrupted
          ? "the command was interrupted"
          : failFastTriggered
            ? "fail-fast stopped execution"
            : `${failedAncestor!.name} did not complete`;
        console.log(`SKIP saved_query ${savedQuery.name} because ${reason}`);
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
          console.log(`OK exported saved query ${savedQuery.name} (${materialized}) ${relationName}`);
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

async function cloneSelectedModels(options: {
  args: CliArguments;
  project: DbtProject;
  profile: DbtProfile;
  adapter: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  runResults: RunResultsCollector;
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
    console.log("No models selected for clone");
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
    while (!stopScheduling && !commandCancellationRequested() && nextIndex < selectedModels.length && activeWorkers >= executionConcurrency(profile, adapter)) {
      await new Promise<void>((resolve) => waitingWorkers.push(resolve));
    }
    if (stopScheduling || commandCancellationRequested() || nextIndex >= selectedModels.length) return undefined;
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
          console.log(`SKIP ${node.name} because it has no relation in the state manifest`);
          runResults.add(
            makeRunResultEntry({ status: "no-op", uniqueId: node.uniqueId, startedAt, completedAt: new Date(), compiledCode: null, relationName: targetName }),
          );
          continue;
        }
        if (node.config.materialized === "metric_view" || stateRelation.type === "metric_view") {
          console.log(`SKIP ${node.name} because metric views are not clone candidates`);
          runResults.add(
            makeRunResultEntry({ status: "no-op", uniqueId: node.uniqueId, startedAt, completedAt: new Date(), compiledCode: null, relationName: targetName }),
          );
          continue;
        }
        const sourceName = adapter.renderRelation(stateRelation.relation);
        if (sourceName === targetName) {
          console.log(`SKIP ${node.name} because its state relation is already the target`);
          runResults.add(
            makeRunResultEntry({ status: "no-op", uniqueId: node.uniqueId, startedAt, completedAt: new Date(), compiledCode: null, relationName: targetName }),
          );
          continue;
        }
        if (
          !args.fullRefresh &&
          (await withQueryCommentContext(adapter, node, threadId, () => withAdapterExecutionContext(adapter, () => adapter.relationExists(targetRelation))))
        ) {
          console.log(`SKIP ${node.name} because ${targetName} already exists`);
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
        console.log(`OK cloned ${sourceName} to ${targetName}`);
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
        if (failFast || commandCancellationRequested()) stopScheduling = true;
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
  if ((failFast && firstError !== undefined) || commandCancellationRequested()) {
    const skipReason = commandCancellationRequested() ? "the command was interrupted" : "fail-fast stopped execution";
    for (const node of selectedModels) {
      if (processedIds.has(node.uniqueId)) continue;
      const skippedAt = new Date();
      console.log(`SKIP model ${node.name} because ${skipReason}`);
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
  console.log(`Cloned ${cloned} models`);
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

async function runDataTests(options: {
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
    const renderDataTest = async (node: DbtNode): Promise<string> => {
      if (!options.discovered)
        throw new DbtError("Project discovery is required to execute singular tests", { code: "TEST_CONTEXT_MISSING", filePath: node.originalFilePath });
      const context = adapterContextForResource(node, options.profile, adapters, options.discovered);
      const renderer = new TemplateRenderer({
        discovered: options.discovered,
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
        options.discovered,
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
        console.log(`PASS ${node.name}`);
      } else if (result.status === "warn") {
        emitDbtWarning("LogTestResult", `${node.name} (${result.failures} failures)`, `WARN ${node.name} (${result.failures} failures)`);
        warned += 1;
      } else {
        failed += 1;
        console.error(`FAIL ${node.name} (${result.failures} failures)`);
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
      if (commandCancellationRequested() || (failFast && failed > 0)) break;
      const batchKey = batchTestGroupKey(node, options.storeFailuresFlag ?? false);
      const batchGroup = batchKey ? batchGroups.get(batchKey) : undefined;
      if (batchGroup) {
        if (completedBatchTests.has(batchKey!)) continue;
        completedBatchTests.add(batchKey!);
        const prepared: Array<{ node: DbtNode; startedAt: Date; compiledCode: string; compileCompletedAt: Date }> = [];
        for (const batchNode of batchGroup) {
          if (commandCancellationRequested()) break;
          const startedAt = new Date();
          try {
            const context = adapterContextForResource(batchNode, options.profile, adapters, options.discovered!);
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
        if (batchMembers.length > 1 && !commandCancellationRequested()) {
          let results: Map<string, DataTestResult> | undefined;
          let batchExecuteStartedAt: Date | undefined;
          try {
            batchExecuteStartedAt = new Date();
            const context = adapterContextForResource(batchMembers[0]!.node, options.profile, adapters, options.discovered!);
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
          if (commandCancellationRequested()) break;
          let executeStartedAt: Date | undefined;
          try {
            executeStartedAt = new Date();
            const context = adapterContextForResource(entry.node, options.profile, adapters, options.discovered!);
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
        if (commandCancellationRequested() || (failFast && failed > 0)) break;
        continue;
      }
      const startedAt = new Date();
      let compiledCode = node.compiledCode ?? null;
      let compileCompletedAt: Date | undefined;
      let executeStartedAt: Date | undefined;
      try {
        const context = adapterContextForResource(node, options.profile, adapters, options.discovered!);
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
      if (commandCancellationRequested() || (failFast && failed > 0)) break;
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
          console.log(`PASS ${unitTestDisplayName(unitTest)}`);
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
    if ((failFast && failed > 0) || commandCancellationRequested()) {
      const skipReason = commandCancellationRequested() ? "the command was interrupted" : "fail-fast stopped execution";
      for (const node of [...singularTests, ...selectedUnitTests]) {
        if (completedTestIds.has(node.uniqueId)) continue;
        const skippedAt = new Date();
        console.log(`SKIP ${node.resourceType} ${node.name} because ${skipReason}`);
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

function freshnessTime(value: unknown): { count: number | null; period: string | null } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { count: null, period: null };
  const entry = value as Record<string, unknown>;
  return {
    count: typeof entry.count === "number" && Number.isFinite(entry.count) ? entry.count : null,
    period: typeof entry.period === "string" ? entry.period : null,
  };
}

function cleanPathIsWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function filesystemErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined;
}

async function canonicalCleanPath(candidate: string): Promise<string> {
  let current = path.resolve(candidate);
  const missingSegments: string[] = [];
  while (true) {
    try {
      return path.resolve(await realpath(current), ...missingSegments);
    } catch (error) {
      const code = filesystemErrorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}

async function canonicalCleanBoundaryPath(targetPath: string): Promise<string> {
  try {
    const target = await lstat(targetPath);
    if (target.isSymbolicLink()) {
      return path.resolve(await canonicalCleanPath(path.dirname(targetPath)), path.basename(targetPath));
    }
  } catch (error) {
    const code = filesystemErrorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  return canonicalCleanPath(targetPath);
}

async function removeUnprotectedCleanPath(targetPath: string, protectedPaths: readonly string[]): Promise<"removed" | "partial" | "preserved"> {
  const absolutePath = path.resolve(targetPath);
  const [canonicalPath, target] = await Promise.all([
    canonicalCleanPath(targetPath),
    lstat(targetPath).then(
      (stats) => stats,
      (error: unknown) => {
        if (filesystemErrorCode(error) === "ENOENT" || filesystemErrorCode(error) === "ENOTDIR") return undefined;
        throw error;
      },
    ),
  ]);
  if (protectedPaths.some((protectedPath) => cleanPathIsWithin(protectedPath, absolutePath) || cleanPathIsWithin(protectedPath, canonicalPath))) {
    return "preserved";
  }
  const containsProtectedPath = protectedPaths.some(
    (protectedPath) => cleanPathIsWithin(absolutePath, protectedPath) || cleanPathIsWithin(canonicalPath, protectedPath),
  );
  if (!containsProtectedPath) {
    await rm(targetPath, { recursive: true, force: true });
    return "removed";
  }
  if (!target?.isDirectory() || target.isSymbolicLink()) return "preserved";

  let preservedChild = false;
  for (const entry of await readdir(targetPath)) {
    const result = await removeUnprotectedCleanPath(path.join(targetPath, entry), protectedPaths);
    if (result !== "removed") preservedChild = true;
  }
  if (preservedChild) return "partial";
  await rm(targetPath, { recursive: true, force: true });
  return "removed";
}

function configuredResourcePaths(project: DbtProject): string[] {
  const configuredPaths = Object.entries(project.config.raw)
    .filter(([key]) => key.endsWith("-paths"))
    .flatMap(([, value]) =>
      typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [],
    );
  const defaultedPaths = [
    ...project.config.modelPaths,
    ...project.config.seedPaths,
    ...project.config.testPaths,
    ...project.config.macroPaths,
    ...project.config.analysisPaths,
    ...project.config.snapshotPaths,
    ...project.config.functionPaths,
    ...project.config.checkPaths,
    ...project.config.docsPaths,
    ...project.config.skillPaths,
  ];
  return [...new Set([...configuredPaths, ...defaultedPaths])].map((resourcePath) => path.resolve(project.root, resourcePath));
}

function parsedDate(value: unknown): Date | undefined {
  const date = value instanceof Date ? value : typeof value === "number" || typeof value === "string" ? new Date(value) : undefined;
  return date && Number.isFinite(date.getTime()) ? date : undefined;
}

interface SourceFreshnessOptions {
  args: CliArguments;
  project: DbtProject;
  profile: DbtProfile;
  adapter: DbtAdapter;
  discovered: Awaited<ReturnType<typeof discoverProject>>;
  legacy: boolean;
}

interface PreparedSourceFreshnessOptions extends SourceFreshnessOptions {
  invocationId: string;
  invocationStartedAt: Date;
}

async function runSourceFreshnessInternal(options: PreparedSourceFreshnessOptions, phaseSpan: ReturnType<typeof startCliTelemetrySpan>): Promise<number> {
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
        if (status !== "warn") console.log(`${status.toUpperCase()} ${resource.resourceType} ${resource.label} (last loaded ${readableAge} ago)`);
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
    console.log(`Wrote Information Schema to ${path.relative(project.root, outputDirectory) || "."}`);
  }
  return failed ? 1 : 0;
}

async function runSourceFreshness(options: SourceFreshnessOptions): Promise<number> {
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
    const runFreshness = () => runSourceFreshnessInternal(prepared, phaseSpan);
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

export async function runCommand(args: CliArguments, retrying = false): Promise<number> {
  warnedFeatureFlagArguments.delete(args);
  warnedLegacyRunCacheModeArguments.delete(args);
  const projectDirectory = configuredProjectDirectory(args.projectDirectory);
  if (args.command === "lsp" && !args.help && !args.version) {
    if (args.adapter !== undefined) throw new DbtError("--adapter is supported by run-operation and inline show", { code: "CLI_USAGE" });
    if (args.positional.length > 0) throw new DbtError("lsp does not accept positional arguments", { code: "CLI_USAGE" });
    const userSettingsFlags = args.userSettingsFlags ?? (await loadUserSettingsFlags());
    const featureSnapshot = new FeatureFlagSnapshot(args.features ?? [], userSettingsFlags);
    for (const warning of featureSnapshot.warnings) console.warn(`[WARNING][FeatureFlag]: ${warning}`);
    emitLegacyRunCacheModeWarning(args);
    return withFeatureFlagSnapshot(featureSnapshot, () =>
      runDbtLanguageServer({
        ...(projectDirectory === undefined ? {} : { projectDirectory }),
        ...(args.targetPath === undefined ? {} : { targetPath: args.targetPath }),
        ...(args.profilesDirectory ? { profilesDirectory: args.profilesDirectory } : {}),
        ...(args.profileName ? { profileName: args.profileName } : {}),
        ...(args.targetName ? { targetName: args.targetName } : {}),
        ...(args.staticAnalysis ? { staticAnalysis: args.staticAnalysis } : {}),
        ...(args.vars ? { variables: args.vars } : {}),
        ...(args.noVersionCheck === undefined ? {} : { noVersionCheck: args.noVersionCheck }),
        ...(args.versionCheck === undefined ? {} : { versionCheck: args.versionCheck }),
        ...(userSettingsFlags === undefined ? {} : { userSettingsFlags }),
      }),
    );
  }
  const invocation = invocationQueue.then(async () => {
    warnedDeprecatedFlagArguments.delete(args);
    const helpOrVersion = args.help || args.version || args.command === "help" || args.command === "man" || args.command === "completions";
    if (!helpOrVersion && args.userSettingsFlags === undefined) args.userSettingsFlags = await loadUserSettingsFlags();
    const previousWarningPolicy = setDbtWarningPolicy(undefined);
    const featureSnapshot = new FeatureFlagSnapshot(args.features ?? [], args.userSettingsFlags ?? {});
    let projectRoot = path.resolve(projectDirectory ?? process.cwd());
    if (projectDirectory === undefined) {
      try {
        projectRoot = path.dirname(await findProjectFile(projectRoot));
      } catch {
        // Commands such as init and system install can run without a project.
      }
    }
    const restoreLogging = helpOrVersion
      ? () => undefined
      : beginCliLogging({
          projectRoot,
          command: args.command,
          ...(args.userSettingsFlags === undefined ? {} : { userSettingsFlags: args.userSettingsFlags }),
          ...(args.logPath ? { logPath: args.logPath } : {}),
          ...(args.logFormat ? { logFormat: args.logFormat } : {}),
          ...(args.logLevel ? { logLevel: args.logLevel } : {}),
          ...(args.logFormatFile ? { logFormatFile: args.logFormatFile } : {}),
          ...(args.logLevelFile ? { logLevelFile: args.logLevelFile } : {}),
          ...(args.otelFileName ? { otelFileName: args.otelFileName } : {}),
          ...(args.otelParquetFileName ? { otelParquetFileName: args.otelParquetFileName } : {}),
          ...(args.exportToOtlp === undefined ? {} : { exportToOtlp: args.exportToOtlp }),
          ...(args.sendAnonymousUsageStats === undefined ? {} : { sendAnonymousUsageStats: args.sendAnonymousUsageStats }),
          ...(args.profilesDirectory === undefined ? {} : { profilesDirectory: args.profilesDirectory }),
          ...(args.debug === undefined ? {} : { debug: args.debug }),
          ...(args.quiet === undefined ? {} : { quiet: args.quiet }),
          ...(args.useColors === undefined ? {} : { useColors: args.useColors }),
          ...(args.useColorsFile === undefined ? {} : { useColorsFile: args.useColorsFile }),
        });
    const cancellation: ActiveCommandCancellation = { requested: false, signalCount: 0 };
    activeCommandCancellation = cancellation;
    const handleInterrupt = (): void => {
      cancellation.signalCount += 1;
      if (cancellation.signalCount > 1) process.exit(2);
      if (cancellation.requested) return;
      cancellation.requested = true;
      console.error("Interrupt received; stopping the current dbt command.");
      attachCommandAdapter(cancellation.adapter);
    };
    process.on("SIGINT", handleInterrupt);
    let exitCode = 1;
    const stateServiceClients = new Set<StateServiceClient>();
    try {
      exitCode = await withFeatureFlagSnapshot(featureSnapshot, async () => {
        try {
          return await runCommandInternal(args, retrying, stateServiceClients);
        } finally {
          emitFeatureFlagWarnings(args);
          emitLegacyRunCacheModeWarning(args);
        }
      });
      if (cancellation.requested) exitCode = 2;
      return exitCode;
    } catch (error) {
      if (cancellation.requested) {
        exitCode = 2;
        return exitCode;
      }
      if (!helpOrVersion) {
        const detail = error instanceof DbtError ? `${error.code}: ${error.message}` : errorText(error);
        writeDbtLog(detail, "error", projectRoot, "Error");
      }
      exitCode = 2;
      throw error;
    } finally {
      await cancellation.cancelPromise?.catch(() => false);
      for (const client of stateServiceClients) client.close();
      process.off("SIGINT", handleInterrupt);
      if (activeCommandCancellation === cancellation) activeCommandCancellation = undefined;
      setDbtWarningPolicy(previousWarningPolicy);
      await finishCliTelemetry(exitCode);
      restoreLogging();
    }
  });
  invocationQueue = invocation.then(
    () => undefined,
    () => undefined,
  );
  return invocation;
}

let invocationQueue: Promise<void> = Promise.resolve();

async function runCommandInternal(args: CliArguments, retrying = false, stateServiceClients = new Set<StateServiceClient>()): Promise<number> {
  const commandStartedAt = performance.now();
  const projectDirectory = configuredProjectDirectory(args.projectDirectory);
  if (args.command === "fmt") args.command = "format";
  if (args.showAllDeprecations && args.command !== "parse") {
    throw new DbtError("--show-all-deprecations is supported by parse", { code: "CLI_USAGE" });
  }
  if ((args.connection || args.configDir) && args.command !== "debug") {
    throw new DbtError("--connection and --config-dir can only be used with debug", { code: "CLI_USAGE" });
  }
  const skillInstallCommands = new Set([
    "deps",
    "parse",
    "compile",
    "run",
    "build",
    "test",
    "retry",
    "run-operation",
    "docs",
    "freshness",
    "source",
    "show",
    "list",
    "ls",
    "seed",
    "snapshot",
    "clone",
    "check",
  ]);
  if (args.aiProvider !== undefined && !skillInstallCommands.has(args.command)) {
    throw new DbtError("--ai-provider is supported by deps and project commands", { code: "CLI_USAGE" });
  }
  if (args.version) {
    if (args.output !== undefined && args.output !== "json") {
      throw new DbtError("Version output format must be json when --format is used with --version", { code: "CLI_USAGE" });
    }
    console.log(args.output === "json" ? JSON.stringify({ version: DBT_VERSION }) : `dbt ${DBT_VERSION}`);
    return 0;
  }
  if (args.help || args.command === "help") {
    console.log(commandHelpText(args.command, args.positional));
    return 0;
  }
  if (args.command === "login") return runDbtLoginCommand(args.positional);
  if (args.command === "completions") {
    if (args.positional.length !== 1) {
      throw new DbtError(`completions requires one shell name: ${COMPLETION_SHELLS.join(", ")}`, { code: "CLI_USAGE" });
    }
    const script = generateShellCompletions(args.positional[0]!);
    if (!script)
      throw new DbtError(`Unsupported shell ${JSON.stringify(args.positional[0])}. Choose one of: ${COMPLETION_SHELLS.join(", ")}`, { code: "CLI_USAGE" });
    process.stdout.write(script);
    return 0;
  }
  if (args.command === "man") {
    if (args.positional.length > 0) throw new DbtError("man does not accept positional arguments; use --schema or --pre-schema", { code: "CLI_USAGE" });
    const requests = [
      ...(args.schema ?? []).map((name) => ({ name, preTransformation: false })),
      ...(args.preSchema ?? []).map((name) => ({ name, preTransformation: true })),
    ];
    if (requests.length === 0) {
      throw new DbtError(`Please provide a --schema <SCHEMA>, where <SCHEMA> is one of ${DBT_MAN_SCHEMA_NAMES.join(", ")}`, { code: "CLI_USAGE" });
    }
    for (const request of requests) {
      const schema = getDbtManSchema(request.name, request.preTransformation);
      if (!schema) {
        throw new DbtError(`Unknown schema ${JSON.stringify(request.name)}. Available schemas: ${DBT_MAN_SCHEMA_NAMES.join(", ")}`, { code: "CLI_USAGE" });
      }
      console.log(JSON.stringify(schema, null, 2));
    }
    return 0;
  }
  if (args.adapter !== undefined && args.command !== "run-operation" && args.command !== "show") {
    throw new DbtError("--adapter is supported by run-operation and inline show", { code: "CLI_USAGE" });
  }
  if (args.adapter !== undefined && args.command === "show" && args.inline === undefined) {
    throw new DbtError("show --adapter requires --inline", { code: "CLI_USAGE" });
  }
  if (args.adapter !== undefined) requireExperimentalMultiAdapter("Using --adapter");
  const stateExplainCommand = args.command === "state" && args.positional[0] === "explain";
  if (args.command === "state" && !stateExplainCommand) {
    throw new DbtError(`Unknown state command ${JSON.stringify(args.positional[0] ?? "")}`, { code: "CLI_USAGE" });
  }
  if (stateExplainCommand) {
    if (args.positional.length > 1) throw new DbtError("state explain does not accept positional arguments; use --select and --exclude", { code: "CLI_USAGE" });
    const stateProjectDirectory = path.resolve(projectDirectory ?? process.cwd());
    let projectRoot = stateProjectDirectory;
    if (projectDirectory === undefined) {
      try {
        projectRoot = path.dirname(await findProjectFile(stateProjectDirectory));
      } catch {
        // Explicit --log-file works without loading a dbt project.
      }
    }
    const output = await explainDbtState({
      projectDirectory: projectRoot,
      ...(args.logPath ? { logPath: args.logPath } : {}),
      ...(args.stateLogFile ? { logFile: args.stateLogFile } : {}),
      ...(args.select ? { select: args.select } : {}),
      ...(args.exclude ? { exclude: args.exclude } : {}),
      ...(args.verbose === true ? { verbose: true } : {}),
    });
    console.log(output);
    return 0;
  }
  if (args.stateLogFile !== undefined) throw new DbtError("--log-file is supported by state explain", { code: "CLI_USAGE" });
  if (args.verbose === true) throw new DbtError("--verbose is supported by state explain", { code: "CLI_USAGE" });
  if (args.eventTimeStart && !["run", "build", "retry"].includes(args.command)) {
    throw new DbtError("--event-time-start and --event-time-end are supported by run, build, and retry", { code: "CLI_USAGE" });
  }
  if (args.empty && !["run", "build", "seed", "retry"].includes(args.command)) {
    throw new DbtError("--empty is supported by run, build, seed, and retry", { code: "CLI_USAGE" });
  }
  if (args.writeCatalog && !["build", "run", "parse", "compile"].includes(args.command)) {
    throw new DbtError("--write-catalog is supported by build, run, parse, and compile", { code: "CLI_USAGE" });
  }
  if (args.batchTests === true && !["build", "test", "retry"].includes(args.command)) {
    throw new DbtError("--batch-tests is supported by build and test", { code: "CLI_USAGE" });
  }
  const infoSchemaOutputCommand =
    ["build", "run", "parse", "compile", "retry"].includes(args.command) ||
    (args.command === "docs" && args.positional[0] === "generate") ||
    args.command === "freshness" ||
    (args.command === "source" && args.positional[0] === "freshness");
  const infoSchemaShowQuery = args.command === "show" && (args.infoView !== undefined || (args.inline !== undefined && usesInfoSchemaMacro(args.inline)));
  if (args.generateInfoSchema !== undefined && !infoSchemaOutputCommand) {
    throw new DbtError("--generate-info-schema is supported by build, run, parse, compile, docs generate, and freshness", { code: "CLI_USAGE" });
  }
  if (args.infoSchemaDirectory !== undefined && !infoSchemaOutputCommand && !infoSchemaShowQuery) {
    throw new DbtError("--info-schema-dir is supported by Information Schema generation and show queries", { code: "CLI_USAGE" });
  }
  if (args.command === "init") {
    if (args.positional.length > 1) throw new DbtError("init accepts one project name", { code: "CLI_USAGE" });
    const requestedName = args.positional[0];
    const existingProject = requestedName === undefined ? await findExistingInitProject(projectDirectory) : undefined;
    const profilesDirectory = existingProject
      ? await resolveProfilesDirectory(existingProject, args.profilesDirectory)
      : path.resolve(args.profilesDirectory ?? path.join(os.homedir(), ".dbt"));
    if (existingProject) {
      if (args.profileName !== undefined) {
        throw new DbtError("--profile can only be used when creating a new project; existing projects use their dbt_project.yml profile", {
          code: "CLI_USAGE",
        });
      }
      const profileName = existingProject.config.profile ?? existingProject.config.name;
      if (args.skipProfileSetup === true) {
        console.log(`Profile setup skipped for existing project at ${existingProject.root}`);
        return 0;
      }
      let profileResult = await reuseInitProfileIfPresent(profilesDirectory, profileName);
      let overwriteExistingProfile = false;
      if (profileResult) {
        overwriteExistingProfile = await confirmInitProfileOverwrite(profileName, profileResult.filePath);
        if (overwriteExistingProfile) profileResult = undefined;
      }
      if (!profileResult) {
        let projectTemplate: InitProfileTemplate | undefined;
        try {
          projectTemplate = await readProjectInitProfileTemplate(existingProject.root);
        } catch (error) {
          if (!(error instanceof DbtError) || error.code !== "INVALID_PROFILE_TEMPLATE") throw error;
          console.warn("Project profile_template.yml could not be used; continuing with adapter profile setup.");
        }
        if (projectTemplate) {
          const profile = await collectInitProfileTemplate(projectTemplate);
          profileResult = await updateOrReuseInitProfile(profilesDirectory, profileName, profile.target, profile.targetName, overwriteExistingProfile);
        } else {
          const adapterType = (await promptForInit(existingProject.config.name, true)).adapterType ?? "duckdb";
          const template = await resolveAdapterInitProfileTemplate(existingProject.root, adapterType);
          if (template) {
            const profile = await collectInitProfileTemplate(template, adapterType);
            profileResult = await updateOrReuseInitProfile(profilesDirectory, profileName, profile.target, profile.targetName, overwriteExistingProfile);
          } else {
            profileResult = await updateOrReuseInitProfile(
              profilesDirectory,
              profileName,
              initProfileTarget(adapterType, existingProject.config.name),
              "dev",
              overwriteExistingProfile,
            );
          }
        }
      }
      console.log(
        profileResult.created
          ? `Wrote profile ${profileName} to ${profileResult.filePath}`
          : `Using existing profile ${profileName} in ${profileResult.filePath}`,
      );
      console.log(`Configured profile for ${existingProject.root}`);
      return 0;
    }

    let name = requestedName ?? (projectDirectory ? path.basename(path.resolve(projectDirectory)) : undefined);
    if (!name) name = (await promptForInit(undefined, false)).name;
    if (!name) throw new DbtError("init requires a project name when input is not interactive", { code: "CLI_USAGE" });
    const environmentProfileName = process.env.DBT_ENGINE_PROFILE?.trim() || undefined;
    const selectedProfileName = args.profileName ?? environmentProfileName;
    const hasExplicitProfile = selectedProfileName !== undefined;
    const shouldSetupProfile = !hasExplicitProfile && args.skipProfileSetup !== true;
    const profileName = selectedProfileName ?? name;
    let profileResult = hasExplicitProfile ? await updateOrReuseInitProfile(profilesDirectory, profileName) : undefined;
    let overwriteExistingProfile = false;
    if (shouldSetupProfile && !profileResult) {
      profileResult = await reuseInitProfileIfPresent(profilesDirectory, profileName);
      if (profileResult) {
        overwriteExistingProfile = await confirmInitProfileOverwrite(profileName, profileResult.filePath);
        if (overwriteExistingProfile) profileResult = undefined;
      }
    }
    const root = await createProject(name, projectDirectory, profileName);
    if (shouldSetupProfile) {
      if (!profileResult) {
        const prompted = await promptForInit(name, true);
        const adapterType = prompted.adapterType ?? "duckdb";
        const template = await resolveAdapterInitProfileTemplate(root, adapterType);
        if (template) {
          const profile = await collectInitProfileTemplate(template, adapterType);
          profileResult = await updateOrReuseInitProfile(profilesDirectory, profileName, profile.target, profile.targetName, overwriteExistingProfile);
        } else {
          profileResult = await updateOrReuseInitProfile(profilesDirectory, profileName, initProfileTarget(adapterType, name), "dev", overwriteExistingProfile);
        }
      }
    }
    if (profileResult)
      console.log(
        profileResult.created
          ? `Wrote profile ${profileName} to ${profileResult.filePath}`
          : `Using existing profile ${profileName} in ${profileResult.filePath}`,
      );
    console.log(`Created ${name} at ${root}`);
    return 0;
  }

  if (args.command === "system") return runSystemCommand(args.positional);

  if (args.command === "deps") {
    const { project, profile, adapter } = await loadProjectWithAdapterFlags(args, { ignoreProfileErrors: true });
    activateDbtWarningPolicy(args, project);
    const result = await installProjectPackages(project, {
      upgrade: args.upgrade,
      lockOnly: args.lockOnly,
      ...(args.addPackages ? { addPackages: args.addPackages } : {}),
      ...(args.packageSource ? { packageSource: args.packageSource } : {}),
      ...(args.vars ? { variables: args.vars } : {}),
    });
    const packageProjects = await loadInstalledProjectConfigs(project, {
      ...(args.vars ? { variables: args.vars } : {}),
      ...(profile ? { target: targetContext(profile) } : {}),
      ...(adapter?.projectFlagTypes ? { projectFlagTypes: adapter.projectFlagTypes } : {}),
    });
    checkDbtVersionRequirements([project, ...packageProjects], dbtVersionCheckOptions(args));
    if (!args.lockOnly) {
      const packageProjects = await loadInstalledSkillProjects(project);
      await installProjectSkills(project, [project, ...packageProjects], args.aiProvider);
    }
    if (result.installed) console.log(`Installed ${result.count} packages; wrote ${path.relative(project.root, result.lockPath)}`);
    else console.log(`Wrote ${path.relative(project.root, result.lockPath)} for ${result.count} packages`);
    return 0;
  }
  if (args.command === "format" || args.command === "lint") {
    const { project, profile, adapter } = await loadProjectWithAdapterFlags(args, { ignoreProfileErrors: true });
    activateDbtWarningPolicy(args, project);
    const discovered =
      args.command === "lint"
        ? await discoverProject(project, {
            ...(profile ? { schema: profile.schema, database: profile.database, targetName: profile.targetName, target: targetContext(profile) } : {}),
            ...(adapter?.projectFlagTypes ? { projectFlagTypes: adapter.projectFlagTypes } : {}),
            ...(args.vars ? { variables: args.vars } : {}),
            ...(args.noParallel === undefined ? {} : { noParallel: args.noParallel }),
            resolveSelectorDefaults: false,
          })
        : undefined;
    return runSqlQualityCommand(args, project, discovered, profile, adapter);
  }
  if (args.configPath || args.rules || args.excludeRules || args.layout?.length || args.check || args.fix || args.changed) {
    throw new DbtError("SQL style options are supported by format and lint", { code: "CLI_USAGE" });
  }

  if (args.command === "retry" && !retrying) {
    const hasSelectionOverride = args.select !== undefined || args.exclude !== undefined || args.namedSelector !== undefined;
    if (args.positional.length > 0 || args.resourceType || args.excludeResourceType || args.operationSql !== undefined || args.macroArgs !== undefined) {
      throw new DbtError("retry uses the previous invocation's failed and skipped resources", { code: "CLI_USAGE" });
    }
    const { project, profile } = await loadProjectWithAdapterFlags(args, { ignoreProfileErrors: true });
    const plan = await readRetryPlan(project);
    const environmentWarnError = (process.env.WARN_ERROR ?? "").trim().toLowerCase();
    const environmentWarnErrorEnabled = ["1", "true", "yes"].includes(environmentWarnError);
    const useSavedWarnError =
      args.warnError === undefined &&
      process.env.WARN_ERROR === undefined &&
      args.warnErrorOptions === undefined &&
      process.env.DBT_WARN_ERROR_OPTIONS === undefined;
    const useSavedWarnErrorOptions =
      args.warnErrorOptions === undefined && process.env.DBT_WARN_ERROR_OPTIONS === undefined && args.warnError !== true && !environmentWarnErrorEnabled;
    activateDbtWarningPolicy(
      {
        ...args,
        ...(useSavedWarnError && plan.warnError !== undefined ? { warnError: plan.warnError } : {}),
        ...(useSavedWarnErrorOptions && plan.warnErrorOptions !== undefined ? { warnErrorOptions: plan.warnErrorOptions } : {}),
      },
      project,
    );
    const retryWarningCategory = plan.command === "check" ? "LogCheckResult" : "LogTestResult";
    if (shouldPromoteDbtWarning(getDbtWarningPolicy(), retryWarningCategory)) {
      plan.selectedIds = [...new Set([...plan.selectedIds, ...plan.warnedIds])];
    }
    if (args.empty && !["run", "build", "seed"].includes(plan.command)) {
      throw new DbtError("--empty can only be retried for a previous run, build, or seed", { code: "CLI_USAGE" });
    }
    if (args.sample && plan.command !== "run" && plan.command !== "build") {
      throw new DbtError("--sample can only be retried for a previous run or build", { code: "CLI_USAGE" });
    }
    const targetName = args.targetName ?? plan.targetName;
    if (hasSelectionOverride && plan.command === "run-operation") {
      throw new DbtError("Resource selectors cannot be used when retrying run-operation", { code: "CLI_USAGE" });
    }
    if (plan.selectedIds.length === 0) {
      const runResults = createRunResultsCollector(
        args,
        project,
        "retry",
        {
          ...(targetName ? { target: targetName } : {}),
          retry_command: plan.command,
          ...stateInvocationArgs(plan),
          ...threadInvocationArgs(plan),
        },
        profile,
      );
      await runResults.write();
      console.log("Nothing to retry from the previous invocation");
      return 0;
    }

    const supportedCommands = new Set(["build", "check", "clone", "compile", "docs generate", "run", "seed", "snapshot", "test", "run-operation"]);
    if (!supportedCommands.has(plan.command)) {
      throw new DbtError(`Cannot retry the previous ${JSON.stringify(plan.command)} command`, { code: "RETRY_COMMAND_UNSUPPORTED" });
    }
    let retrySelectedIds = plan.selectedIds;
    if (hasSelectionOverride && plan.command !== "check") {
      const { discovered } = await loadProjectContext(args, { installSkills: false });
      const candidates = selectedIdsForRendering(args, discovered);
      retrySelectedIds = plan.selectedIds.filter((id) => candidates.has(id));
    }
    if (retrySelectedIds.length === 0) {
      const runResults = createRunResultsCollector(
        args,
        project,
        "retry",
        {
          ...(targetName ? { target: targetName } : {}),
          retry_command: plan.command,
          ...stateInvocationArgs(plan),
          ...threadInvocationArgs(plan),
        },
        profile,
      );
      await runResults.write();
      console.log("Nothing to retry from the previous invocation");
      return 0;
    }
    const retryOptions = { ...args };
    delete retryOptions.select;
    delete retryOptions.exclude;
    delete retryOptions.namedSelector;
    delete retryOptions.limit;
    delete retryOptions.outputDirectory;
    delete retryOptions.resourceType;
    delete retryOptions.excludeResourceType;
    delete retryOptions.operationSql;
    delete retryOptions.macroArgs;
    const staticAnalysis = args.staticAnalysis ?? plan.staticAnalysis;
    const retryCommand = plan.command === "docs generate" ? "docs" : plan.command;
    const outputDirectory = args.outputDirectory ?? plan.outputDirectory;
    const retrySample = args.sampleOptionProvided
      ? args.sample
      : (plan.sample ?? (plan.sampleWindow ? JSON.stringify({ start: plan.sampleWindow.eventTimeStart, end: plan.sampleWindow.eventTimeEnd }) : args.sample));
    const retrySampleWindow = args.sampleOptionProvided ? undefined : plan.sampleWindow;
    const retryArgs: CliArguments = {
      ...retryOptions,
      command: retryCommand,
      positional:
        plan.command === "run-operation" && !plan.operationSql && plan.macroName
          ? [plan.macroName]
          : plan.command === "docs generate"
            ? ["generate"]
            : plan.command === "check"
              ? retrySelectedIds
              : [],
      fullRefresh: args.fullRefresh || plan.fullRefresh,
      empty: args.empty || plan.empty,
      ...(args.batchTests !== undefined ? { batchTests: args.batchTests } : plan.batchTests === undefined ? {} : { batchTests: plan.batchTests }),
      ...(args.warnError !== undefined ? { warnError: args.warnError } : plan.warnError === undefined ? {} : { warnError: plan.warnError }),
      ...(args.warnErrorOptions !== undefined
        ? { warnErrorOptions: args.warnErrorOptions }
        : plan.warnErrorOptions === undefined
          ? {}
          : { warnErrorOptions: plan.warnErrorOptions }),
      ...(args.failFast !== undefined ? { failFast: args.failFast } : plan.failFast === undefined ? {} : { failFast: plan.failFast }),
      ...(args.aiProvider !== undefined ? { aiProvider: args.aiProvider } : {}),
      ...(args.threads !== undefined ? { threads: args.threads } : plan.threads === undefined ? {} : { threads: plan.threads }),
      ...(plan.excludeResourceType ? { excludeResourceType: plan.excludeResourceType } : {}),
      ...(staticAnalysis ? { staticAnalysis } : {}),
      ...((args.stateMode ?? plan.stateMode) ? { stateMode: args.stateMode ?? plan.stateMode } : {}),
      ...((args.stateDirectory ?? plan.stateDirectory) ? { stateDirectory: args.stateDirectory ?? plan.stateDirectory } : {}),
      ...((args.deferStateDirectory ?? plan.deferStateDirectory) ? { deferStateDirectory: args.deferStateDirectory ?? plan.deferStateDirectory } : {}),
      defer: args.defer || plan.defer,
      favorState: args.favorState || plan.favorState,
      storeFailures: args.storeFailures || plan.storeFailures,
      ...(args.indirectSelection ? { indirectSelection: args.indirectSelection } : plan.indirectSelection ? { indirectSelection: plan.indirectSelection } : {}),
      ...(targetName ? { targetName } : {}),
      ...(args.vars ? { vars: args.vars } : plan.variables ? { vars: plan.variables } : {}),
      ...(plan.command === "check"
        ? {
            ...(hasSelectionOverride
              ? {
                  ...(args.select ? { select: args.select } : args.namedSelector ? { select: `selector:${args.namedSelector}` } : {}),
                  ...(args.exclude ? { exclude: args.exclude } : {}),
                }
              : {
                  ...(plan.select ? { select: plan.select } : {}),
                  ...(plan.exclude ? { exclude: plan.exclude } : {}),
                }),
            ...(plan.resourceType ? { resourceType: plan.resourceType } : {}),
            ...(args.limit ? { limit: args.limit } : plan.limit ? { limit: plan.limit } : {}),
          }
        : plan.command === "docs generate" && outputDirectory !== undefined
          ? { outputDirectory }
          : {}),
      ...((args.eventTimeStart ?? plan.eventTimeStart) ? { eventTimeStart: args.eventTimeStart ?? plan.eventTimeStart } : {}),
      ...((args.eventTimeEnd ?? plan.eventTimeEnd) ? { eventTimeEnd: args.eventTimeEnd ?? plan.eventTimeEnd } : {}),
      ...(retrySample === undefined ? {} : { sample: retrySample }),
      ...(retrySampleWindow === undefined ? {} : { sampleWindow: retrySampleWindow }),
      ...(plan.microbatchRetryBatches ? { microbatchRetryBatches: plan.microbatchRetryBatches } : {}),
      ...(plan.functionRetryStatuses ? { functionRetryStatuses: plan.functionRetryStatuses } : {}),
      ...(plan.command === "run-operation"
        ? {
            ...(plan.adapterOverride ? { adapter: plan.adapterOverride } : {}),
            ...(plan.operationSql ? { operationSql: plan.operationSql } : {}),
            ...(plan.macroArgs ? { macroArgs: plan.macroArgs } : {}),
          }
        : plan.command === "check"
          ? {}
          : {
              select: retrySelectedIds.join(" "),
              ...(plan.resourceType ? { resourceType: plan.resourceType } : {}),
            }),
    };
    return runCommandInternal(retryArgs, true, stateServiceClients);
  }

  if (args.command === "debug") return runDebugCommand(args);

  const context = await loadProjectContext(args);
  const { project, profile, adapter, discovered } = context;
  if (args.sample !== undefined) args.sampleWindow = buildSampleWindow(args.sample, getCliInvocationStartedAt() ?? new Date());
  attachCommandAdapter(adapter);
  const stateService = await prepareStateServiceForCommand(args, project);
  if (stateService) stateServiceClients.add(stateService.client);
  await resolveRemoteStateSelectors({ args, discovered, ...(profile ? { adapterType: profile.adapterType } : {}), ...(stateService ? { stateService } : {}) });
  await resolveRemoteDeferredRelations({
    args,
    project,
    ...(profile ? { profile } : {}),
    discovered,
    ...(stateService ? { stateService } : {}),
  });
  const failFast = shouldFailFast(args, project);
  args.failFast = failFast;
  const selectedResourceTypes = resourceTypes(args, discoveredResourceTypes(discovered));
  const legacyFreshness = args.command === "source" && args.positional[0] === "freshness";
  if (args.command === "freshness" || legacyFreshness) {
    const executionAdapter = requireExecutionTarget(profile, adapter);
    return runSourceFreshness({ args, project, profile: profile!, adapter: executionAdapter, discovered, legacy: legacyFreshness });
  }
  if ((args.operationSql !== undefined || args.macroArgs !== undefined) && args.command !== "run-operation") {
    throw new DbtError("--sql and --args are supported by run-operation", { code: "CLI_USAGE" });
  }
  if ((args.outputDirectory !== undefined || args.port !== undefined || args.host !== undefined || args.noOpen === true) && args.command !== "docs") {
    throw new DbtError("--output-dir, --port, --host, and --no-open are supported by docs commands", { code: "CLI_USAGE" });
  }
  if (args.docsNoCompile !== undefined && (args.command !== "docs" || args.positional[0] !== "generate")) {
    throw new DbtError("--compile and --no-compile are supported by docs generate", { code: "CLI_USAGE" });
  }
  if ((args.host !== undefined || args.noOpen === true || args.port !== undefined) && (args.command !== "docs" || args.positional[0] !== "serve")) {
    throw new DbtError("--host, --port, and --no-open are supported by docs serve", { code: "CLI_USAGE" });
  }
  if (args.command === "run-operation") {
    const executionAdapter = requireExecutionTarget(profile, adapter);
    const executionProfile = profile!;
    const operationProfile = args.adapter ? profileForAdapterType(executionProfile, args.adapter) : executionProfile;
    const runResults = createRunResultsCollector(
      args,
      project,
      retrying ? "retry" : args.command,
      {
        target: operationProfile.targetName,
        ...(args.adapter ? { adapter_override: operationProfile.adapterType } : {}),
        ...stateInvocationArgs(args),
        ...threadInvocationArgs(args),
        ...(retrying ? { retry_command: args.command } : {}),
        ...(args.positional[0] ? { macro: args.positional[0] } : {}),
        ...(args.operationSql ? { sql: args.operationSql } : {}),
        ...(args.macroArgs ? { macro_args: args.macroArgs } : {}),
        ...(args.vars ? { vars: args.vars } : {}),
      },
      operationProfile,
    );
    try {
      return await runOperation({ args, project, profile: executionProfile, operationProfile, adapter: executionAdapter, discovered, runResults });
    } finally {
      await runResults.write();
    }
  }
  if (args.command === "clone") {
    const executionAdapter = requireExecutionTarget(profile, adapter);
    const executionProfile = profile!;
    const runResults = createRunResultsCollector(
      args,
      project,
      retrying ? "retry" : args.command,
      {
        target: executionProfile.targetName,
        ...stateInvocationArgs(args),
        ...threadInvocationArgs(args),
        full_refresh: args.fullRefresh,
        ...(args.empty ? { empty: true } : {}),
        ...(args.eventTimeStart ? { event_time_start: args.eventTimeStart } : {}),
        ...(args.eventTimeEnd ? { event_time_end: args.eventTimeEnd } : {}),
        fail_fast: shouldFailFast(args, project),
        ...(retrying ? { retry_command: args.command } : {}),
        ...(args.select ? { select: args.select } : {}),
        ...(args.exclude ? { exclude: args.exclude } : {}),
        ...resourceTypeInvocationArgs(args),
      },
      executionProfile,
    );
    try {
      await cloneSelectedModels({ args, project, profile: executionProfile, adapter: executionAdapter, discovered, runResults });
      return 0;
    } finally {
      await runResults.write();
    }
  }
  if (args.command === "docs") {
    if (!retrying && ((args.select && !args.defaultSelectorApplied) || args.exclude || args.resourceType || args.excludeResourceType || args.inline))
      throw new DbtError("docs commands do not accept SQL or resource selectors", { code: "CLI_USAGE" });
    if (args.positional.length !== 1) throw new DbtError("Use `docs generate` or `docs serve`", { code: "CLI_USAGE" });
    if (args.positional[0] === "generate") {
      const runResults = createRunResultsCollector(
        args,
        project,
        retrying ? "retry" : "docs generate",
        {
          ...(profile ? { target: profile.targetName } : {}),
          ...stateInvocationArgs(args),
          ...threadInvocationArgs(args),
          ...(retrying ? { retry_command: "docs generate" } : {}),
          ...(args.select ? { select: args.select } : {}),
          ...(args.exclude ? { exclude: args.exclude } : {}),
          ...(args.vars ? { vars: args.vars } : {}),
          ...(args.fullRefresh ? { full_refresh: true } : {}),
          ...(args.outputDirectory ? { output_dir: args.outputDirectory } : {}),
        },
        profile,
      );
      try {
        const generate = () =>
          generateDocumentation({ args, project, ...(profile ? { profile } : {}), ...(adapter ? { adapter } : {}), discovered, runResults });
        const documentation = args.docsNoCompile
          ? await generate()
          : await withProjectRunHooks(
              {
                project,
                ...(profile ? { profile } : {}),
                ...(adapter ? { adapter } : {}),
                discovered,
                ...stateRenderingOptions(args, selectedIdsForRendering(args, discovered)),
                hookSelectedResourceIds: selectedIdsForProjectRunHooks(args, discovered),
                which: args.command,
                fullRefresh: args.fullRefresh,
                invocationId: runResults.invocationId,
                invocationStartedAt: runResults.startedAt,
                runResults,
                ...(args.userSettingsFlags ? { userSettingsFlags: args.userSettingsFlags } : {}),
                ...(args.vars ? { variables: args.vars } : {}),
              },
              generate,
            );
        if (documentation.failed) return 1;
        await writeInfoSchemaForCommand({
          args,
          project,
          discovered,
          ...(profile ? { profile } : {}),
          runResults,
          invocationCommand: retrying ? "retry" : "docs generate",
          ...(profile && adapter && documentation.catalog ? { catalog: documentation.catalog } : {}),
        });
        await copyDocumentationArtifacts(
          path.resolve(project.root, project.config.targetPath),
          documentation.outputDirectory,
          writeJsonEnabled(args, project, profile),
        );
        console.log(`Generated documentation in ${path.relative(project.root, documentation.outputDirectory) || "."}`);
        return 0;
      } finally {
        await runResults.write();
      }
    }
    if (args.positional[0] === "serve")
      return serveDocumentation({ args, project, ...(profile ? { profile } : {}), ...(adapter ? { adapter } : {}), discovered });
    throw new DbtError(`Unknown docs command ${JSON.stringify(args.positional[0] ?? "")}`, { code: "CLI_USAGE" });
  }
  if (args.inline && args.command !== "compile" && args.command !== "show")
    throw new DbtError("--inline is supported by compile and show", { code: "CLI_USAGE" });
  if (args.infoView !== undefined && args.command !== "show") throw new DbtError("--info is supported by show", { code: "CLI_USAGE" });
  if (args.infoView !== undefined && (args.inline !== undefined || args.select !== undefined || args.namedSelector !== undefined)) {
    throw new DbtError("Use --info by itself with show", { code: "CLI_USAGE" });
  }
  if (args.limit !== undefined && args.command !== "show" && args.command !== "check")
    throw new DbtError("--limit is supported by show and check", { code: "CLI_USAGE" });
  const isResourceListCommand = args.command === "list" || args.command === "ls";
  const listOutputFormats = new Set<ResourceListOutputFormat>(["json", "name", "path", "selector"]);
  if (args.output !== undefined && args.command !== "show" && !(isResourceListCommand && listOutputFormats.has(args.output as ResourceListOutputFormat))) {
    throw new DbtError("--output is supported by show and list", { code: "CLI_USAGE" });
  }
  if (args.outputKeys !== undefined) {
    if (!isResourceListCommand) throw new DbtError("--output-keys is supported by list and ls", { code: "CLI_USAGE" });
    if (args.output !== "json") throw new DbtError("--output-keys requires --output json", { code: "CLI_USAGE" });
    if (args.outputKeys.length === 0 || args.outputKeys.some((key) => key.split(".").some((segment) => !segment.trim()))) {
      throw new DbtError("--output-keys requires non-empty field names", { code: "CLI_USAGE" });
    }
  }
  if (args.skipChecks && args.command !== "build") throw new DbtError("--skip-checks is supported by build", { code: "CLI_USAGE" });
  if (args.storeFailures && args.command !== "build" && args.command !== "test" && args.command !== "retry")
    throw new DbtError("--store-failures is supported by build and test", { code: "CLI_USAGE" });
  if (args.command === "show") {
    if (args.infoView !== undefined) {
      const runResults = createRunResultsCollector(
        args,
        project,
        args.command,
        {
          ...(profile ? { target: profile.targetName } : {}),
          info: args.infoView,
          ...(args.limit ? { limit: args.limit } : {}),
          ...(args.output ? { output: args.output } : {}),
        },
        profile,
      );
      try {
        return await showInformationSchemaCommand({ args, project, discovered, ...(profile ? { profile } : {}), runResults });
      } finally {
        await runResults.write();
      }
    }
    if (args.inline && usesInfoSchemaMacro(args.inline)) {
      if (args.adapter !== undefined && !profile) throw new DbtError("A profiles.yml target is required for --adapter", { code: "PROFILE_REQUIRED" });
      const inlineProfile = args.adapter && profile ? profileForAdapterType(profile, args.adapter) : profile;
      const inlineAdapter =
        args.adapter && inlineProfile?.adapterType !== profile?.adapterType
          ? await makeAdapter(inlineProfile, project.root, project, args.userSettingsFlags)
          : adapter;
      if (args.adapter) requireExecutionTarget(inlineProfile, inlineAdapter);
      const runResults = createRunResultsCollector(
        args,
        project,
        args.command,
        {
          ...(inlineProfile ? { target: inlineProfile.targetName } : {}),
          ...(args.adapter && inlineProfile ? { adapter_override: inlineProfile.adapterType } : {}),
          inline: args.inline,
          ...(args.limit ? { limit: args.limit } : {}),
          ...(args.output ? { output: args.output } : {}),
        },
        inlineProfile,
      );
      try {
        return await showInformationSchemaInlineCommand({
          args,
          project,
          discovered,
          ...(inlineProfile ? { profile: inlineProfile } : {}),
          ...(inlineAdapter ? { adapter: inlineAdapter } : {}),
          runResults,
        });
      } finally {
        if (inlineAdapter && inlineAdapter !== adapter) await inlineAdapter.close();
        await runResults.write();
      }
    }
    const executionAdapter = requireExecutionTarget(profile, adapter);
    const executionProfile = profile!;
    const showProfile = args.adapter ? profileForAdapterType(executionProfile, args.adapter) : executionProfile;
    const runResults = createRunResultsCollector(
      args,
      project,
      args.command,
      {
        target: showProfile.targetName,
        ...(args.adapter ? { adapter_override: showProfile.adapterType } : {}),
        ...stateInvocationArgs(args),
        ...threadInvocationArgs(args),
        ...(args.select ? { select: args.select } : {}),
        ...resourceTypeInvocationArgs(args),
        ...(args.inline ? { inline: args.inline } : {}),
        ...(args.limit ? { limit: args.limit } : {}),
      },
      showProfile,
    );
    try {
      return await showCommand({ args, project, profile: executionProfile, adapter: executionAdapter, discovered, runResults });
    } finally {
      await runResults.write();
    }
  }
  if (args.command === "source") throw new DbtError("Use `source freshness` to evaluate source freshness", { code: "CLI_USAGE" });
  if (args.command === "check") {
    const runResults = createRunResultsCollector(
      args,
      project,
      retrying ? "retry" : args.command,
      {
        ...(profile ? { target: profile.targetName } : {}),
        ...stateInvocationArgs(args),
        ...threadInvocationArgs(args),
        ...(retrying ? { retry_command: args.command } : {}),
        ...(args.select ? { select: args.select } : {}),
        ...(args.exclude ? { exclude: args.exclude } : {}),
        ...resourceTypeInvocationArgs(args),
        ...(args.vars ? { vars: args.vars } : {}),
        ...(args.limit ? { limit: args.limit } : {}),
      },
      profile,
    );
    try {
      await parseProject({
        discovered,
        project,
        ...(args.vars ? { variables: args.vars } : {}),
        failFast,
        which: args.command,
        runtimeFlags: runtimeFlagsForCli(args),
        invocationId: runResults.invocationId,
        invocationStartedAt: runResults.startedAt,
      });
      const resourceGraph = new DependencyGraph<GraphResource>([
        ...discovered.nodes,
        ...discovered.sources,
        ...discovered.unitTests,
        ...discovered.exposures,
        ...discovered.semanticModels,
        ...discovered.metrics,
        ...discovered.savedQueries,
      ]);
      const selectedResourceIds = resourceGraph.select(args.select ?? "", args.exclude, selectedResourceTypes, args.stateSelectors, args.namedSelectors);
      const result = await executeProjectChecks({
        project,
        discovered,
        selectedResourceIds,
        ...(args.vars ? { variables: args.vars } : {}),
        ...(args.positional.length > 0 ? { checkNames: args.positional } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        runtimeFlags: runtimeFlagsForCli(args),
        runResults,
      });
      console.log(
        `${result.passed} checks passed, ${result.warned} checks warned, ${result.failed} checks failed${result.skipped ? `, ${result.skipped} checks skipped` : ""}`,
      );
      return result.failed === 0 ? 0 : 1;
    } finally {
      await runResults.write();
    }
  }
  if (args.command === "list" || args.command === "ls") {
    await parseProject({
      discovered,
      project,
      ...(profile ? { profile } : {}),
      ...(adapter ? { adapter } : {}),
      ...(args.vars ? { variables: args.vars } : {}),
      failFast,
      which: args.command,
      runtimeFlags: runtimeFlagsForCli(args),
    });
    const outputFormat: ResourceListOutputFormat = args.output === undefined ? "name" : (args.output as ResourceListOutputFormat);
    const needsRecords = outputFormat === "json" || outputFormat === "path";
    const records = needsRecords
      ? listResourceRecords(
          buildManifest(
            discovered,
            profile
              ? {
                  adapterType: profile.adapterType,
                  ...(profile.database === undefined ? {} : { targetDatabase: profile.database }),
                  targetSchema: profile.schema,
                }
              : {},
          ),
          discovered.checks,
        )
      : undefined;
    const output = {
      format: outputFormat,
      ...(records ? { records } : {}),
      ...(args.outputKeys ? { outputKeys: args.outputKeys } : {}),
    };
    printResources(
      project,
      [
        ...discovered.nodes,
        ...discovered.sources,
        ...discovered.unitTests,
        ...discovered.exposures,
        ...discovered.semanticModels,
        ...discovered.metrics,
        ...discovered.savedQueries,
        ...discovered.checks,
      ],
      args.select,
      args.exclude,
      listResourceTypes(args, discoveredResourceTypes(discovered)),
      args.stateSelectors,
      args.namedSelectors,
      args.indirectSelection,
      output,
    );
    return 0;
  }
  if (args.command === "parse") {
    const parseStartedAt = performance.now();
    const result = await parseProject({
      discovered,
      project,
      ...(profile ? { profile } : {}),
      ...(adapter ? { adapter } : {}),
      ...(args.vars ? { variables: args.vars } : {}),
      failFast,
      which: args.command,
      runtimeFlags: runtimeFlagsForCli(args),
    });
    const parsePerformance = getProjectParsePerformance(discovered);
    if (!parsePerformance) throw new DbtError("Project parsing did not return performance information", { code: "PARSE_PERFORMANCE_UNAVAILABLE" });
    const perfInfoPath = await writeParsePerformanceArtifact(project, {
      ...parsePerformance,
      process_manifest_elapsed: (performance.now() - parseStartedAt) / 1_000,
      load_all_elapsed: (performance.now() - commandStartedAt) / 1_000,
    });
    console.log(
      `Parsed ${result.resourceCount} resources${writeJsonEnabled(args, project, profile) ? `; wrote ${path.relative(project.root, result.manifestPath)}` : ""}`,
    );
    console.log(`Performance info: ${path.relative(project.root, perfInfoPath)}`);
    const catalog = args.writeCatalog
      ? await writeCatalogForCommand({ args, project, ...(profile ? { profile } : {}), ...(adapter ? { adapter } : {}), discovered })
      : undefined;
    await writeInfoSchemaForCommand({ args, project, discovered, ...(profile ? { profile } : {}), ...(catalog ? { catalog } : {}) });
    return 0;
  }
  if (args.command === "compile") {
    const runResults = createRunResultsCollector(
      args,
      project,
      retrying ? "retry" : args.command,
      {
        ...(profile ? { target: profile.targetName } : {}),
        ...stateInvocationArgs(args),
        ...threadInvocationArgs(args),
        ...(retrying ? { retry_command: args.command } : {}),
        ...(args.select ? { select: args.select } : {}),
        ...(args.exclude ? { exclude: args.exclude } : {}),
        ...(args.vars ? { vars: args.vars } : {}),
        full_refresh: args.fullRefresh,
        ...resourceTypeInvocationArgs(args),
      },
      profile,
    );
    try {
      const exitCode = await withProjectRunHooks(
        {
          project,
          ...(profile ? { profile } : {}),
          ...(adapter ? { adapter } : {}),
          discovered,
          ...stateRenderingOptions(args, selectedIdsForRendering(args, discovered)),
          hookSelectedResourceIds: selectedIdsForProjectRunHooks(args, discovered),
          which: args.command,
          fullRefresh: args.fullRefresh,
          invocationId: runResults.invocationId,
          invocationStartedAt: runResults.startedAt,
          runResults,
          ...(args.userSettingsFlags ? { userSettingsFlags: args.userSettingsFlags } : {}),
          ...(args.vars ? { variables: args.vars } : {}),
        },
        async () => {
          const connected = Boolean(profile && adapter);
          let closeAdapters: (() => Promise<void>) | undefined;
          try {
            const compileStartedAt = new Date();
            if (args.inline) {
              if (args.select) throw new DbtError("Use either --inline or --select with compile", { code: "CLI_USAGE" });
              const sql = await renderInlineSql({
                args,
                project,
                ...(profile ? { profile } : {}),
                ...(adapter ? { adapter } : {}),
                discovered,
                invocationId: runResults.invocationId,
                invocationStartedAt: runResults.startedAt,
              });
              const node = inlineNode(project, profile, args.inline);
              runResults.add(
                makeRunResultEntry({
                  status: "success",
                  uniqueId: node.uniqueId,
                  startedAt: compileStartedAt,
                  completedAt: new Date(),
                  compiledCode: sql,
                  timingName: "compile",
                }),
              );
              writeCliOutput(sql);
              return 0;
            }
            const parseResult = await parseProject({
              discovered,
              project,
              ...(profile ? { profile } : {}),
              ...(adapter ? { adapter } : {}),
              ...(args.vars ? { variables: args.vars } : {}),
              fullRefresh: args.fullRefresh,
              failFast,
              which: args.command,
              runtimeFlags: runtimeFlagsForCli(args),
              continueOnError: true,
              invocationId: runResults.invocationId,
              invocationStartedAt: runResults.startedAt,
            });
            const selectionGraph = new DependencyGraph<GraphResource>([
              ...discovered.nodes,
              ...discovered.sources,
              ...discovered.unitTests,
              ...discovered.exposures,
              ...discovered.semanticModels,
              ...discovered.metrics,
              ...discovered.savedQueries,
            ]);
            const selectionIds = selectionGraph.select(args.select ?? "", args.exclude, selectedResourceTypes, args.stateSelectors, args.namedSelectors);
            const compiledIds = new Set(
              [...selectionIds].filter(
                (id) => discovered.nodes.some((node) => node.uniqueId === id) || discovered.sources.some((source) => source.uniqueId === id),
              ),
            );
            const relationResourceIds = new Set([...selectionIds, ...selectionGraph.ancestors(selectionIds)]);
            const compileAdapters = new Map<string, DbtAdapter>();
            if (connected && profile && adapter) {
              const adapterTypes = new Set<string>([profile.adapterType]);
              for (const node of discovered.nodes) {
                if (relationResourceIds.has(node.uniqueId)) adapterTypes.add(adapterTypeForNode(node, profile));
              }
              for (const source of discovered.sources) {
                if (relationResourceIds.has(source.uniqueId)) adapterTypes.add(adapterTypeForNode(source, profile));
              }
              const adaptersByType = await createAdaptersForTypes(profile, adapter, adapterTypes, project, args.userSettingsFlags);
              closeAdapters = await connectAdapterMap(profile, adaptersByType, discovered.catalogs);
              for (const [type, compileAdapter] of adaptersByType) compileAdapters.set(type, compileAdapter);
            }
            const result = await compileProject({
              discovered,
              project,
              ...(args.stateSelectors ? { stateSelectors: args.stateSelectors } : {}),
              ...(args.namedSelectors ? { namedSelectors: args.namedSelectors } : {}),
              ...stateRenderingOptions(args),
              ...staticAnalysisOptions(args),
              ...(profile ? { profile } : {}),
              ...(adapter ? { adapter } : {}),
              ...(compileAdapters.size > 0 ? { adapters: compileAdapters } : {}),
              ...(args.select ? { select: args.select } : {}),
              ...(args.exclude ? { exclude: args.exclude } : {}),
              ...(selectedResourceTypes === undefined ? {} : { resourceTypes: selectedResourceTypes }),
              ...(args.vars ? { variables: args.vars } : {}),
              selectedIds: compiledIds,
              selectedResources: selectionIds,
              fullRefresh: args.fullRefresh,
              which: args.command,
              execute: connected,
              preparsedGraph: parseResult.graph,
              continueOnError: true,
              preparseErrors: parseResult.errors,
              preparseSkippedIds: parseResult.skippedIds,
              invocationId: runResults.invocationId,
              invocationStartedAt: runResults.startedAt,
            });
            const compileErrors = new Map(result.errors.map(({ node, error }) => [node.uniqueId, error]));
            for (const node of result.selected) {
              const hasRelation = ["model", "seed", "snapshot"].includes(node.resourceType) && node.config.materialized !== "ephemeral";
              const relationName = hasRelation
                ? [node.database, node.schema, node.alias]
                    .filter((part): part is string => typeof part === "string" && part.length > 0)
                    .map((part) => `"${part.replaceAll('"', '""')}"`)
                    .join(".")
                : null;
              const compileError = compileErrors.get(node.uniqueId);
              const skipped = result.skippedIds.has(node.uniqueId);
              const message = compileError instanceof Error ? compileError.message : compileError === undefined ? undefined : String(compileError);
              const completedAt = new Date();
              if (message) writeCliError(`ERROR ${node.name}: ${message}`);
              else if (skipped) console.log(`SKIP ${node.name} because an upstream resource failed to compile`);
              runResults.add(
                makeRunResultEntry({
                  status: compileError !== undefined ? "error" : skipped ? "skipped" : "success",
                  uniqueId: node.uniqueId,
                  startedAt: compileStartedAt,
                  completedAt,
                  compiledCode: compileError !== undefined || skipped || node.resourceType === "seed" ? null : (node.compiledCode ?? null),
                  relationName,
                  timings:
                    compileError !== undefined || skipped
                      ? [makeRunResultTiming("compile", compileStartedAt, completedAt)]
                      : [makeRunResultTiming("compile", compileStartedAt, completedAt), makeRunResultTiming("execute", completedAt, completedAt)],
                  ...(message ? { message } : skipped ? { message: "Skipped because an upstream resource failed to compile" } : {}),
                }),
              );
            }
            for (const { node, error } of result.errors) {
              if (compiledIds.has(node.uniqueId)) continue;
              writeCliError(`ERROR ${node.name}: ${error instanceof Error ? error.message : String(error)}`);
            }
            console.log(
              `Compiled ${result.compiled.length} resources${writeJsonEnabled(args, project, profile) ? `; wrote ${path.relative(project.root, result.manifestPath)}` : ""}`,
            );
            return result.errors.length > 0 ? 1 : 0;
          } finally {
            if (closeAdapters) await closeAdapters();
          }
        },
      );
      const catalog = args.writeCatalog
        ? await writeCatalogForCommand({ args, project, ...(profile ? { profile } : {}), ...(adapter ? { adapter } : {}), discovered, runResults })
        : undefined;
      await writeInfoSchemaForCommand({ args, project, discovered, ...(profile ? { profile } : {}), ...(catalog ? { catalog } : {}) });
      return exitCode;
    } finally {
      await runResults.write();
    }
  }
  if (args.command === "run" || args.command === "build" || args.command === "snapshot") {
    const batchTests = args.command === "build" ? shouldBatchTests(args, project) : false;
    const failFast = shouldFailFast(args, project);
    const runResults = createRunResultsCollector(
      args,
      project,
      retrying ? "retry" : args.command,
      {
        ...(profile ? { target: profile.targetName } : {}),
        ...stateInvocationArgs(args),
        ...threadInvocationArgs(args),
        full_refresh: args.fullRefresh,
        ...(args.empty ? { empty: true } : {}),
        ...(args.sample === undefined ? {} : { sample: args.sample }),
        ...(args.sampleWindow === undefined
          ? {}
          : {
              sample_window: {
                start: args.sampleWindow.eventTimeStart,
                end: args.sampleWindow.eventTimeEnd,
              },
            }),
        ...(args.vars ? { vars: args.vars } : {}),
        ...(retrying ? { retry_command: args.command } : {}),
        ...(args.select ? { select: args.select } : {}),
        ...(args.exclude ? { exclude: args.exclude } : {}),
        ...resourceTypeInvocationArgs(args),
        ...(args.indirectSelection ? { indirect_selection: args.indirectSelection } : {}),
        fail_fast: failFast,
        ...(args.storeFailures ? { store_failures: true } : {}),
        ...(args.command === "build" ? { batch_tests: batchTests } : {}),
      },
      profile,
    );
    try {
      let preparsed = false;
      if (args.command === "build" && !args.skipChecks && discovered.checks.length > 0) {
        await parseProject({
          discovered,
          project,
          ...(profile ? { profile } : {}),
          ...(args.vars ? { variables: args.vars } : {}),
          fullRefresh: args.fullRefresh,
          failFast,
          storeFailures: args.storeFailures,
          which: args.command,
          runtimeFlags: runtimeFlagsForCli(args),
          invocationId: runResults.invocationId,
          invocationStartedAt: runResults.startedAt,
        });
        preparsed = true;
        const resourceGraph = new DependencyGraph<GraphResource>([
          ...discovered.nodes,
          ...discovered.sources,
          ...discovered.unitTests,
          ...discovered.exposures,
          ...discovered.semanticModels,
          ...discovered.metrics,
          ...discovered.savedQueries,
        ]);
        const selectedResourceIds = resourceGraph.select(args.select ?? "", args.exclude, selectedResourceTypes, args.stateSelectors, args.namedSelectors);
        const checkResult = await executeProjectChecks({
          project,
          discovered,
          selectedResourceIds,
          ...(profile ? { target: profile } : {}),
          ...(args.vars ? { variables: args.vars } : {}),
          runtimeFlags: runtimeFlagsForCli(args),
          runResults,
        });
        console.log(
          `${checkResult.passed} checks passed, ${checkResult.warned} checks warned, ${checkResult.failed} checks failed${checkResult.skipped ? `, ${checkResult.skipped} checks skipped` : ""}`,
        );
        if (checkResult.failed > 0) {
          await writeInfoSchemaForCommand({
            args,
            project,
            discovered,
            ...(profile ? { profile } : {}),
            runResults,
            invocationCommand: retrying ? "retry" : args.command,
          });
          return 1;
        }
      }
      const executionAdapter = requireExecutionTarget(profile, adapter ?? (await makeAdapter(profile, project.root, project, args.userSettingsFlags)));
      const executionProfile = profile!;
      const exitCode = await withProjectRunHooks(
        {
          project,
          profile: executionProfile,
          adapter: executionAdapter,
          discovered,
          ...stateRenderingOptions(args, selectedIdsForRendering(args, discovered)),
          hookSelectedResourceIds: selectedIdsForProjectRunHooks(args, discovered),
          which: args.command,
          fullRefresh: args.fullRefresh,
          invocationId: runResults.invocationId,
          invocationStartedAt: runResults.startedAt,
          runResults,
          ...(args.userSettingsFlags ? { userSettingsFlags: args.userSettingsFlags } : {}),
          ...(args.vars ? { variables: args.vars } : {}),
        },
        async () => {
          const result = await executeSelectedModels({
            args,
            project,
            profile: executionProfile,
            adapter: executionAdapter,
            discovered,
            runResults,
            ...(stateService ? { stateService } : {}),
            retrying,
            preparsed,
          });
          if (args.command === "snapshot") {
            console.log(`Executed ${result.snapshotCount} snapshots`);
            return 0;
          }
          console.log(
            `Built ${result.modelCount} models${result.functionCount > 0 ? ` and created ${result.functionCount} functions` : ""}${result.snapshotCount > 0 ? ` and executed ${result.snapshotCount} snapshots` : ""}`,
          );
          if (args.command === "build") {
            console.log(`${result.testResult.passed} tests passed, ${result.testResult.warned} tests warned, ${result.testResult.failed} tests failed`);
            if (result.testResult.failed > 0) return 1;
          }
          return 0;
        },
      );
      const catalog = args.writeCatalog
        ? await writeCatalogForCommand({ args, project, profile: executionProfile, adapter: executionAdapter, discovered, runResults })
        : undefined;
      await writeInfoSchemaForCommand({
        args,
        project,
        discovered,
        profile: executionProfile,
        runResults,
        invocationCommand: retrying ? "retry" : args.command,
        ...(catalog ? { catalog } : {}),
      });
      return exitCode;
    } finally {
      await runResults.write();
    }
  }
  if (args.command === "test") {
    const executionAdapter = requireExecutionTarget(profile, adapter);
    const executionProfile = profile!;
    const batchTests = shouldBatchTests(args, project);
    const failFast = shouldFailFast(args, project);
    const runResults = createRunResultsCollector(
      args,
      project,
      retrying ? "retry" : args.command,
      {
        target: executionProfile.targetName,
        ...stateInvocationArgs(args),
        ...threadInvocationArgs(args),
        ...(args.vars ? { vars: args.vars } : {}),
        ...(retrying ? { retry_command: args.command } : {}),
        ...(args.select ? { select: args.select } : {}),
        ...(args.exclude ? { exclude: args.exclude } : {}),
        ...resourceTypeInvocationArgs(args),
        ...(args.indirectSelection ? { indirect_selection: args.indirectSelection } : {}),
        fail_fast: failFast,
        ...(args.storeFailures ? { store_failures: true } : {}),
        batch_tests: batchTests,
      },
      executionProfile,
    );
    try {
      const result = await withProjectRunHooks(
        {
          project,
          profile: executionProfile,
          adapter: executionAdapter,
          discovered,
          ...stateRenderingOptions(args, selectedIdsForRendering(args, discovered)),
          hookSelectedResourceIds: selectedIdsForProjectRunHooks(args, discovered),
          which: args.command,
          fullRefresh: args.fullRefresh,
          invocationId: runResults.invocationId,
          invocationStartedAt: runResults.startedAt,
          runResults,
          ...(args.userSettingsFlags ? { userSettingsFlags: args.userSettingsFlags } : {}),
          ...(args.vars ? { variables: args.vars } : {}),
        },
        async () => {
          await parseProject({
            discovered,
            project,
            profile: executionProfile,
            adapter: executionAdapter,
            ...(args.vars ? { variables: args.vars } : {}),
            fullRefresh: args.fullRefresh,
            failFast,
            storeFailures: args.storeFailures,
            which: args.command,
            runtimeFlags: runtimeFlagsForCli(args),
            invocationId: runResults.invocationId,
            invocationStartedAt: runResults.startedAt,
          });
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
          const selectionIds = selection.ids;
          const compiledIds = new Set(
            [...selectionIds].filter(
              (id) => discovered.nodes.some((node) => node.uniqueId === id) || discovered.sources.some((source) => source.uniqueId === id),
            ),
          );
          const excludedIds = args.exclude
            ? new Set(selectionGraph.select(args.exclude, undefined, undefined, args.stateSelectors, args.namedSelectors))
            : new Set<string>();
          const allowsDataTests = selectedResourceTypes === undefined || selectedResourceTypes.includes("test");
          const allowsUnitTests = selectedResourceTypes === undefined || selectedResourceTypes.includes("unit_test");
          const adapterResourceIds = new Set([...selectionIds, ...selectionGraph.ancestors(selectionIds)]);
          const singularTests = allowsDataTests
            ? discovered.nodes.filter(
                (node) =>
                  node.resourceType === "test" &&
                  !excludedIds.has(node.uniqueId) &&
                  (selectionIds.has(node.uniqueId) || (!retrying && indirectlySelectedTest(node.dependsOn, selection, selectionGraph))),
              )
            : [];
          const selectedUnitTests = allowsUnitTests
            ? discovered.unitTests.filter(
                (unitTest) =>
                  unitTest.config.enabled !== false &&
                  !excludedIds.has(unitTest.uniqueId) &&
                  (selectionIds.has(unitTest.uniqueId) || (!retrying && indirectlySelectedTest(unitTest.dependsOn, selection, selectionGraph))),
              )
            : [];
          for (const node of singularTests) adapterResourceIds.add(node.uniqueId);
          for (const unitTest of selectedUnitTests) adapterResourceIds.add(unitTest.uniqueId);
          const adapterTypes = new Set<string>([executionProfile.adapterType]);
          for (const node of discovered.nodes) {
            if (!adapterResourceIds.has(node.uniqueId)) continue;
            adapterTypes.add(
              node.resourceType === "test" ? adapterTypeForResource(node, executionProfile, discovered) : adapterTypeForNode(node, executionProfile),
            );
          }
          for (const source of discovered.sources) {
            if (adapterResourceIds.has(source.uniqueId)) adapterTypes.add(adapterTypeForNode(source, executionProfile));
          }
          for (const unitTest of selectedUnitTests) adapterTypes.add(adapterTypeForResource(unitTest, executionProfile, discovered));
          const adaptersByType = await createAdaptersForTypes(executionProfile, executionAdapter, adapterTypes, project, args.userSettingsFlags);
          let adaptersTransferred = false;
          try {
            await compileProject({
              discovered,
              project,
              profile: executionProfile,
              adapter: executionAdapter,
              adapters: adaptersByType,
              ...(args.stateSelectors ? { stateSelectors: args.stateSelectors } : {}),
              ...(args.namedSelectors ? { namedSelectors: args.namedSelectors } : {}),
              ...stateRenderingOptions(args),
              ...staticAnalysisOptions(args),
              ...(args.select ? { select: args.select } : {}),
              ...(args.exclude ? { exclude: args.exclude } : {}),
              ...(selectedResourceTypes === undefined ? {} : { resourceTypes: selectedResourceTypes }),
              ...(args.vars ? { variables: args.vars } : {}),
              selectedIds: compiledIds,
              selectedResources: selectionIds,
              fullRefresh: args.fullRefresh,
              which: args.command,
              invocationId: runResults.invocationId,
              invocationStartedAt: runResults.startedAt,
            });
            adaptersTransferred = true;
            return runDataTests({
              project,
              profile: executionProfile,
              adapter: executionAdapter,
              adapters: adaptersByType,
              nodes: discovered.nodes,
              sourceNodes: discovered.sources,
              unitTests: discovered.unitTests,
              discovered,
              runResults,
              fullRefresh: args.fullRefresh,
              storeFailuresFlag: args.storeFailures,
              batchTests,
              failFast,
              ...(args.staticAnalysis ? { staticAnalysis: args.staticAnalysis } : {}),
              stateOptions: stateRenderingOptions(args, selectionIds),
              ...(args.stateSelectors ? { stateSelectors: args.stateSelectors } : {}),
              ...(args.namedSelectors ? { namedSelectors: args.namedSelectors } : {}),
              ...(args.indirectSelection ? { indirectSelection: args.indirectSelection } : {}),
              ...(args.vars ? { variables: args.vars } : {}),
              ...(args.select ? { select: args.select } : {}),
              ...(args.exclude ? { exclude: args.exclude } : {}),
              ...(selectedResourceTypes === undefined ? {} : { resourceTypes: selectedResourceTypes }),
            });
          } finally {
            if (!adaptersTransferred) {
              await Promise.allSettled(
                [...adaptersByType.entries()].filter(([type]) => type !== executionProfile.adapterType).map(([, nodeAdapter]) => nodeAdapter.close()),
              );
            }
          }
        },
      );
      console.log(`${result.passed} tests passed, ${result.warned} tests warned, ${result.failed} tests failed`);
      return result.failed === 0 ? 0 : 1;
    } finally {
      await runResults.write();
    }
  }
  if (args.command === "seed") {
    const executionAdapter = requireExecutionTarget(profile, adapter);
    const executionProfile = profile!;
    const failFast = shouldFailFast(args, project);
    const runResults = createRunResultsCollector(
      args,
      project,
      retrying ? "retry" : args.command,
      {
        target: executionProfile.targetName,
        ...stateInvocationArgs(args),
        ...threadInvocationArgs(args),
        full_refresh: args.fullRefresh,
        empty: args.empty,
        ...(args.vars ? { vars: args.vars } : {}),
        ...(retrying ? { retry_command: args.command } : {}),
        ...(args.select ? { select: args.select } : {}),
        ...(args.exclude ? { exclude: args.exclude } : {}),
        ...resourceTypeInvocationArgs(args),
        fail_fast: failFast,
      },
      executionProfile,
    );
    await parseProject({
      discovered,
      project,
      profile: executionProfile,
      adapter: executionAdapter,
      ...(args.vars ? { variables: args.vars } : {}),
      failFast,
      empty: args.empty,
      which: args.command,
      runtimeFlags: runtimeFlagsForCli(args),
      invocationId: runResults.invocationId,
      invocationStartedAt: runResults.startedAt,
    });
    const graph = new DependencyGraph<GraphResource>([
      ...discovered.nodes,
      ...discovered.exposures,
      ...discovered.semanticModels,
      ...discovered.metrics,
      ...discovered.savedQueries,
    ]);
    const selected = graph.select(args.select ?? "", args.exclude, selectedResourceTypes, args.stateSelectors, args.namedSelectors);
    const seeds = graph.topologicalSort(selected).filter((node): node is DbtNode => node.resourceType === "seed");
    const seedStateHashes =
      stateService && args.stateMode !== "noop" && !args.empty && seeds.length > 0
        ? new Map(
            (await buildStateSelectorNodeData(discovered, new Set(seeds.map((node) => node.uniqueId)), { adapterType: executionProfile.adapterType })).map(
              (entry) => [entry.node_unique_id, entry],
            ),
          )
        : new Map<string, StateSelectorNodeData>();
    try {
      for (const node of seeds) {
        const target = propagationTargetForNode(node, executionProfile, discovered);
        if (target === undefined) delete node.effectivePropagationTarget;
        else node.effectivePropagationTarget = target;
        if (target === "bigquery" || target === "databricks") node.canonicalRelationAdapter = target;
        else delete node.canonicalRelationAdapter;
      }
      const adapterTypes = new Set([executionProfile.adapterType, ...seeds.map((node) => adapterTypeForNode(node, executionProfile))]);
      const adaptersByType = await createAdaptersForTypes(executionProfile, executionAdapter, adapterTypes, project, args.userSettingsFlags);
      return await withProjectRunHooks(
        {
          project,
          profile: executionProfile,
          adapter: executionAdapter,
          discovered,
          ...stateRenderingOptions(args, selectedIdsForRendering(args, discovered)),
          hookSelectedResourceIds: selectedIdsForProjectRunHooks(args, discovered),
          which: args.command,
          fullRefresh: args.fullRefresh,
          invocationId: runResults.invocationId,
          invocationStartedAt: runResults.startedAt,
          runResults,
          ...(args.userSettingsFlags ? { userSettingsFlags: args.userSettingsFlags } : {}),
          ...(args.vars ? { variables: args.vars } : {}),
        },
        async () => {
          const closeAdapters = await connectAdapterMap(executionProfile, adaptersByType, discovered.catalogs);
          let failed = false;
          try {
            for (let seedIndex = 0; seedIndex < seeds.length; seedIndex += 1) {
              const node = seeds[seedIndex];
              if (!node) continue;
              const startedAt = new Date();
              const context = adapterContextForResource(node, executionProfile, adaptersByType, discovered);
              const relation = relationFor(node, context.profile);
              const relationName = context.adapter.renderRelation(relation);
              try {
                const filePath = path.resolve(node.rootPath, node.originalFilePath);
                let seedCacheResult: Awaited<ReturnType<typeof createSeedWithStateCache>> = { result: "loaded" };
                await withQueryCommentContext(context.adapter, node, `Thread-${seedIndex + 1}`, async () => {
                  await executeResourceHooks({
                    phase: "pre",
                    project,
                    profile: context.profile,
                    adapter: context.adapter,
                    adapters: adaptersByType,
                    discovered,
                    node,
                    ...stateRenderingOptions(args, selectedIdsForRendering(args, discovered)),
                    which: args.command,
                    fullRefresh: args.fullRefresh,
                    invocationId: runResults.invocationId,
                    invocationStartedAt: runResults.startedAt,
                    ...(args.vars ? { variables: args.vars } : {}),
                  });
                  seedCacheResult = await createSeedWithStateCache({
                    args,
                    ...(stateService ? { stateService } : {}),
                    node,
                    ...(seedStateHashes.get(node.uniqueId) ? { nodeHash: seedStateHashes.get(node.uniqueId)! } : {}),
                    profile: context.profile,
                    project,
                    adapter: context.adapter,
                    relation,
                    fullRefresh: args.fullRefresh,
                    retrying,
                    empty: args.empty,
                    hasResourceHooks: hasConfiguredResourceHooks(node),
                    create: () => context.adapter.loadSeed({ relation, filePath, config: node.config, empty: args.empty }),
                  });
                  await executeResourceHooks({
                    phase: "post",
                    project,
                    profile: context.profile,
                    adapter: context.adapter,
                    adapters: adaptersByType,
                    discovered,
                    node,
                    ...stateRenderingOptions(args, selectedIdsForRendering(args, discovered)),
                    which: args.command,
                    fullRefresh: args.fullRefresh,
                    invocationId: runResults.invocationId,
                    invocationStartedAt: runResults.startedAt,
                    ...(args.vars ? { variables: args.vars } : {}),
                  });
                  await applyResourceLakeFormationTags({ adapter: context.adapter, node, relation });
                  await applyResourceGrants({ adapter: context.adapter, profile: context.profile, node, relation });
                  await persistResourceDocs({ adapter: context.adapter, node, relation, project: project.config });
                });
                runResults.add(
                  makeRunResultEntry({ status: "success", uniqueId: node.uniqueId, startedAt, completedAt: new Date(), compiledCode: null, relationName }),
                );
                console.log(
                  seedCacheResult.result === "reused"
                    ? `OK reused ${relationName} from dbt State`
                    : seedCacheResult.result === "cloned"
                      ? `OK cloned ${relationName} from dbt State`
                      : args.empty
                        ? `OK created empty seed ${relationName}`
                        : `OK loaded ${relationName}`,
                );
              } catch (error) {
                failed = true;
                const message = error instanceof Error ? error.message : String(error);
                runResults.add(
                  makeRunResultEntry({
                    status: "error",
                    uniqueId: node.uniqueId,
                    startedAt,
                    completedAt: new Date(),
                    compiledCode: null,
                    relationName,
                    message,
                  }),
                );
                writeCliError(`ERROR seed ${node.name}: ${message}`);
                if (failFast) {
                  for (const skippedNode of seeds.slice(seedIndex + 1)) {
                    const skippedAt = new Date();
                    const skippedContext = adapterContextForResource(skippedNode, executionProfile, adaptersByType, discovered);
                    const skippedRelationName = skippedContext.adapter.renderRelation(relationFor(skippedNode, skippedContext.profile));
                    console.log(`SKIP seed ${skippedNode.name} because fail-fast stopped execution`);
                    runResults.add(
                      makeRunResultEntry({
                        status: "skipped",
                        uniqueId: skippedNode.uniqueId,
                        startedAt: skippedAt,
                        completedAt: skippedAt,
                        compiledCode: null,
                        relationName: skippedRelationName,
                        message: "Skipped because fail-fast stopped execution",
                      }),
                    );
                  }
                  break;
                }
              }
            }
          } finally {
            await closeAdapters();
          }
          return failed ? 1 : 0;
        },
      );
    } finally {
      await runResults.write();
    }
  }
  if (args.command === "clean") {
    const projectRoot = path.resolve(project.root);
    const canonicalProjectRoot = await canonicalCleanPath(projectRoot);
    const removedSkills = await removeManagedProjectSkills(project);
    for (const skillPath of removedSkills) console.log(`Removed managed skill ${skillPath}`);
    const protectedPaths = await Promise.all([...configuredResourcePaths(project), ...skillOutputDirectories(project)].map(canonicalCleanBoundaryPath));
    const cleanTargets = [...new Set([...project.config.cleanTargets, project.config.targetPath].map((target) => path.resolve(project.root, target)))];
    for (const targetPath of cleanTargets) {
      const canonicalTargetPath = await canonicalCleanBoundaryPath(targetPath);
      const targetInsideProject = cleanPathIsWithin(projectRoot, targetPath) && cleanPathIsWithin(canonicalProjectRoot, canonicalTargetPath);
      const targetContainsProject = cleanPathIsWithin(targetPath, projectRoot) || cleanPathIsWithin(canonicalTargetPath, canonicalProjectRoot);
      if (!targetInsideProject) {
        const message = `dbt will not clean ${JSON.stringify(targetPath)} because it is outside the project directory or contains the project directory.`;
        throw new DbtError(message, { code: "CLEAN_TARGET_OUTSIDE_PROJECT" });
      }
      if (targetContainsProject) {
        const message = `dbt will not clean ${JSON.stringify(targetPath)} because it contains the project directory.`;
        emitDbtWarningOnce("CleanTargetContainsProject", message, `[WARNING][CleanTargetContainsProject]: ${message}`);
        continue;
      }
      const result = await removeUnprotectedCleanPath(targetPath, protectedPaths);
      const displayPath = path.relative(projectRoot, targetPath) || ".";
      if (result === "removed") console.log(`Removed ${displayPath}`);
      else if (result === "partial") console.log(`Removed unprotected files under ${displayPath}; preserved configured resource paths`);
      else console.log(`Preserved configured resource path ${displayPath}`);
    }
    return 0;
  }

  throw new DbtError(`Unknown command ${JSON.stringify(args.command)}\n\n${HELP_TEXT}`, { code: "CLI_USAGE" });
}
