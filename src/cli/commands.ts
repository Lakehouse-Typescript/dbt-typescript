import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DbtError } from "../core/errors.js";
import { relationTypeForMaterialization } from "../core/relation.js";
import { dbtJinjaModules } from "../compiler/jinja-modules.js";
import {
  beginCliLogging,
  configureCliLogging,
  finishCliTelemetry,
  getCliInvocationId,
  getCliInvocationStartedAt,
  writeCliError,
  writeCliOutput,
  writeDbtLog,
} from "../core/logging.js";
import { showDbtHint } from "../core/hints.js";
import { prepareModelSqlForContract } from "../core/model-contract.js";
import type {
  CheckDefinition,
  DbtAdapter,
  DbtManifest,
  DbtNode,
  DbtProfile,
  DbtProject,
  DbtSourceNode,
  DeferredRelation,
  PythonModelOptions,
  RelationParts,
} from "../core/types.js";
import { configureAdapterProjectFlags, createAdapterForProfile } from "../adapter/registry.js";
import { adapterTypeForNode, loadProfile, profileForAdapterType, requireExperimentalMultiAdapter, resolveProfilesDirectory } from "../config/profile.js";
import {
  checkDbtVersionRequirements,
  configuredProjectDirectory,
  findProjectFile,
  loadProject,
  projectQuotingPolicyForAdapter,
  warnDeprecatedProjectConfig,
} from "../config/project.js";
import { redactDbtSecretData } from "../config/environment.js";
import { loadUserSettingsFlags } from "../config/user-settings.js";
import { FeatureFlagSnapshot, currentFeatureFlags, withFeatureFlagSnapshot } from "../config/feature-flags.js";
import { resolveManageStateEnabled } from "../config/state.js";
import { compileProject, injectEphemeralCtes, parseProject, propagationTargetForNode } from "../compiler/compiler.js";
import { TemplateRenderer } from "../compiler/renderer.js";
import { DependencyGraph } from "../graph/dependency-graph.js";
import type { GraphResource, IndirectSelectionMode } from "../graph/dependency-graph.js";
import { discoverProject, getProjectParsePerformance, loadInstalledProjectConfigs } from "../project/discover.js";
import { writeParsePerformanceArtifact } from "../project/perf-info.js";
import { buildSampleWindow } from "../project/sample.js";
import { installProjectPackages } from "../project/package-manager.js";
import { installProjectSkills, loadInstalledSkillProjects, removeManagedProjectSkills, skillOutputDirectories } from "../project/skills.js";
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
import { StateServiceClient } from "../project/state-service-client.js";
import { runDbtLoginCommand } from "../project/platform-auth.js";
import { buildStateSelectorNodeData } from "../project/state-hash.js";
import type { StateSelectorNodeData } from "../project/state-hash.js";
import { buildManifest } from "../project/manifest.js";
import { buildCatalogArtifact, writeCatalogArtifact } from "../project/catalog.js";
import type { CatalogArtifact } from "../project/catalog.js";
import { queryInformationSchema, writeInformationSchemaArtifact } from "../project/info-schema.js";
import { persistResourceDocs } from "../project/persist-docs.js";
import { applyResourceGrants } from "../project/grants.js";
import { applyResourceLakeFormationTags } from "../project/lakeformation.js";
import { executeProjectChecks } from "../checks/runner.js";
import type { CliArguments } from "./arguments.js";
import { commandHelpText, COMPLETION_SHELLS, generateShellCompletions, HELP_TEXT } from "./arguments.js";
import { runSystemCommand } from "./system.js";
import { runInitCommand } from "./init.js";
import {
  copyDocumentationArtifacts,
  copyProjectAssets,
  docsAppHtml,
  documentationHtml,
  refreshDocumentationAssets,
  serveDocumentation,
  syncDocumentationIndex,
  type DocumentationSiteOptions,
} from "./docs.js";
import {
  adapterTypeForResource,
  adapterContextForResource,
  createAdaptersForTypes,
  connectAdapterMap,
  hasConfiguredResourceHooks,
  createSeedWithStateCache,
  type ActiveStateService,
  shouldFailFast,
  shouldBatchTests,
  relationFor,
  resolvePythonModelRelations,
  runtimeFlagsForCli,
  writeJsonEnabled,
  createRunResultsCollector,
  stateRenderingOptions,
  staticAnalysisOptions,
  type StateRenderingOptions,
  indirectlySelectedTest,
  stateInvocationArgs,
  threadInvocationArgs,
  discoveredResourceTypes,
  resourceTypes,
  listResourceTypes,
  resourceTypeInvocationArgs,
  hookSqlValues,
  executeHooks,
  executeResourceHooks,
  parsedDate,
  executeSelectedModels,
  cloneSelectedModels,
  runDataTests,
} from "./model-execution.js";
import { runSourceFreshness } from "./source-freshness.js";
import { readRetryPlan } from "./retry-plan.js";
import { DBT_VERSION, ENGINE_VERSION } from "../core/version.js";
import { makeRunResultEntry, makeRunResultTiming, type RunResultsCollector } from "../project/run-results.js";
import { runSqlQualityCommand } from "./sql-quality.js";
import { runDbtLanguageServer } from "../lsp/server.js";
import { DBT_MAN_SCHEMA_NAMES, getDbtManSchema } from "../project/man-schemas.js";
import { emitDbtWarningOnce, getDbtWarningPolicy, resolveDbtWarningPolicy, setDbtWarningPolicy, shouldPromoteDbtWarning } from "../core/warnings.js";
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
      const type = relationTypeForMaterialization(materialized);
      deferred.set(uniqueId, {
        relation,
        relationName,
        ...(materialized === undefined ? {} : { type }),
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
    return `dbt_dict(${entries.flatMap(([key, entry]) => [operationArgument(key), operationArgument(entry)]).join(", ")})`;
  }
  const display = typeof value === "number" ? String(value) : (JSON.stringify(value) ?? String(value));
  throw new DbtError(`Unsupported run-operation argument ${display}`, { code: "CLI_USAGE" });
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

async function regenerateDocumentationSite(options: DocumentationSiteOptions, artifactDirectory: string): Promise<void> {
  const { args, project, profile, discovered } = options;
  await generateDocumentation({
    ...options,
    args: { ...args, positional: ["generate"], generateInfoSchema: true, outputDirectory: artifactDirectory },
  });
  await writeInfoSchemaForCommand({
    args: { ...args, positional: ["generate"], generateInfoSchema: true },
    project,
    discovered,
    ...(profile ? { profile } : {}),
    invocationCommand: "docs generate",
  });
  await copyDocumentationArtifacts(path.resolve(project.root, project.config.targetPath), artifactDirectory, writeJsonEnabled(args, project, profile));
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
  if (args.command === "init") return runInitCommand(args, projectDirectory);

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
  if (args.sample !== undefined && args.sampleWindow === undefined) {
    args.sampleWindow = buildSampleWindow(args.sample, getCliInvocationStartedAt() ?? new Date());
  }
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
    return runSourceFreshness(
      { args, project, profile: profile!, adapter: executionAdapter, discovered, legacy: legacyFreshness },
      {
        runtimeFlagsForCli,
        shouldFailFast,
        withProjectRunHooks,
        stateRenderingOptions,
        selectedIdsForRendering,
        discoveredResourceTypes,
        resourceTypes,
        createAdaptersForTypes,
        connectAdapterMap,
        shouldGenerateInfoSchema,
        resourceTypeInvocationArgs,
        syncDocumentationIndex,
        parsedDate,
        relationFor,
      },
    );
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
      await cloneSelectedModels({
        args,
        project,
        profile: executionProfile,
        adapter: executionAdapter,
        discovered,
        runResults,
        isCancellationRequested: commandCancellationRequested,
      });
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
      return serveDocumentation(
        { args, project, ...(profile ? { profile } : {}), ...(adapter ? { adapter } : {}), discovered },
        { regenerate: regenerateDocumentationSite, writeJsonEnabled },
      );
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
              if (profile && adapter) {
                closeAdapters = () => adapter.close();
                await adapter.connect(profile, discovered.catalogs);
              }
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
            isCancellationRequested: commandCancellationRequested,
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
              isCancellationRequested: commandCancellationRequested,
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
