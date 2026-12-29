import { dbtName } from "./command-name.js";
import { parseDocument } from "yaml";
import { DbtError } from "../core/errors.js";
import { yamlToJS } from "../core/yaml.js";
import { parseWarnErrorOptions } from "../core/warnings.js";
import type { DbtWarnErrorOptions } from "../core/warnings.js";
import { parseSqlParseSettings, type SqlParseSettings } from "../config/sql-parse.js";
import type { DbtMicrobatchExecution, DbtSampleWindow, DeferredRelation, StaticAnalysisMode } from "../core/types.js";
import type { IndirectSelectionMode, NamedSelectorMap, StateSelectorMap } from "../graph/dependency-graph.js";

export type LogFormat = "default" | "text" | "json" | "otel";
export type LogFormatFile = Exclude<LogFormat, "otel">;
export type LogLevel = "debug" | "info" | "warn" | "error" | "none";
export type LogLevelFile = LogLevel | "trace";
export type StateMode = "noop" | "read-write" | "write-only";
export type JinjaRenderMode = "symbolic" | "rendered" | "turbo";

export interface CliArguments {
  command: string;
  positional: string[];
  projectDirectory?: string;
  profilesDirectory?: string;
  stateDirectory?: string;
  deferStateDirectory?: string;
  stateRelations?: ReadonlyMap<string, DeferredRelation>;
  deferredRelations?: ReadonlyMap<string, DeferredRelation>;
  stateSelectors?: StateSelectorMap;
  namedSelectors?: NamedSelectorMap;
  defaultSelectorApplied?: boolean;
  indirectSelection?: IndirectSelectionMode;
  targetName?: string;
  profileName?: string;
  adapter?: string;
  aiProvider?: string;
  features?: string[];
  stateMode?: StateMode;
  legacyRunCacheModeFlagUsed?: boolean;
  manageState?: boolean;
  noManageState?: boolean;
  manageStateEnabled?: boolean;
  skipProfileSetup?: boolean;
  threads?: number;
  noParallel?: boolean;
  select?: string;
  schema?: string[];
  preSchema?: string[];
  namedSelector?: string;
  exclude?: string;
  resourceType?: string;
  excludeResourceType?: string;
  inline?: string;
  infoView?: string;
  limit?: string;
  output?: string;
  outputKeys?: string[];
  infoSchemaDirectory?: string;
  vars?: Record<string, unknown>;
  macroArgs?: Record<string, unknown>;
  operationSql?: string;
  outputDirectory?: string;
  targetPath?: string;
  logPath?: string;
  stateLogFile?: string;
  verbose?: boolean;
  logFormat?: LogFormat;
  logLevel?: LogLevel;
  logFormatFile?: LogFormatFile;
  logLevelFile?: LogLevelFile;
  otelFileName?: string;
  otelParquetFileName?: string;
  exportToOtlp?: boolean;
  sendAnonymousUsageStats?: boolean;
  debug?: boolean;
  quiet?: boolean;
  useColors?: boolean;
  useColorsFile?: boolean;
  hintsEnabled?: boolean;
  useFastTestEdges?: boolean;
  print?: boolean;
  writeJson?: boolean;
  introspect?: boolean;
  cacheSelectedOnly?: boolean;
  populateCache?: boolean;
  partialParse?: boolean;
  deprecatedCliFlags?: string[];
  staticParser?: boolean;
  userSettingsFlags?: Record<string, unknown>;
  port?: string;
  host?: string;
  noOpen?: boolean;
  connection?: boolean;
  configDir?: boolean;
  docsNoCompile?: boolean;
  eventTimeStart?: string;
  eventTimeEnd?: string;
  sample?: string;
  sampleWindow?: DbtSampleWindow;
  sampleOptionProvided?: boolean;
  microbatchRetryBatches?: Record<string, DbtMicrobatchExecution[]>;
  functionRetryStatuses?: Record<string, Array<{ definedIn: string; status: "success" | "error" }>>;
  configPath?: string;
  rules?: string;
  excludeRules?: string;
  layout?: string[];
  failFast?: boolean;
  fullRefresh: boolean;
  empty: boolean;
  skipChecks: boolean;
  storeFailures: boolean;
  check: boolean;
  fix: boolean;
  changed: boolean;
  writeCatalog: boolean;
  generateInfoSchema?: boolean;
  batchTests?: boolean;
  staticAnalysis?: StaticAnalysisMode;
  sqlParseOptions?: SqlParseSettings;
  jinjaRenderMode?: JinjaRenderMode;
  warnError?: boolean;
  warnErrorOptions?: DbtWarnErrorOptions;
  showAllDeprecations?: boolean;
  noVersionCheck?: boolean;
  versionCheck?: boolean;
  defer: boolean;
  favorState: boolean;
  upgrade: boolean;
  lockOnly: boolean;
  addPackages?: string[];
  packageSource?: "git" | "local";
  help: boolean;
  version: boolean;
}

const VALUE_OPTIONS = new Map<string, keyof CliArguments>([
  ["--project-dir", "projectDirectory"],
  ["-p", "projectDirectory"],
  ["--profiles-dir", "profilesDirectory"],
  ["--state", "stateDirectory"],
  ["--defer-state", "deferStateDirectory"],
  ["--target", "targetName"],
  ["--profile", "profileName"],
  ["--adapter", "adapter"],
  ["--ai-provider", "aiProvider"],
  ["--threads", "threads"],
  ["--select", "select"],
  ["-s", "select"],
  ["--selector", "namedSelector"],
  ["--exclude", "exclude"],
  ["--resource-type", "resourceType"],
  ["--resource-types", "resourceType"],
  ["--exclude-resource-type", "excludeResourceType"],
  ["--exclude-resource-types", "excludeResourceType"],
  ["--indirect-selection", "indirectSelection"],
  ["--inline", "inline"],
  ["--info", "infoView"],
  ["--limit", "limit"],
  ["--output", "output"],
  ["-o", "output"],
  ["--format", "output"],
  ["--output-keys", "outputKeys"],
  ["--info-schema-dir", "infoSchemaDirectory"],
  ["--vars", "vars"],
  ["--args", "macroArgs"],
  ["--sql", "operationSql"],
  ["--output-dir", "outputDirectory"],
  ["--target-path", "targetPath"],
  ["--log-path", "logPath"],
  ["--log-file", "stateLogFile"],
  ["--log-format", "logFormat"],
  ["--log-level", "logLevel"],
  ["--log-format-file", "logFormatFile"],
  ["--log-level-file", "logLevelFile"],
  ["--otel-file-name", "otelFileName"],
  ["--otel-parquet-file-name", "otelParquetFileName"],
  ["--port", "port"],
  ["--host", "host"],
  ["--event-time-start", "eventTimeStart"],
  ["--event-time-end", "eventTimeEnd"],
  ["--sample", "sample"],
  ["--config", "configPath"],
  ["--rules", "rules"],
  ["--exclude-rules", "excludeRules"],
  ["--layout", "layout"],
  ["-l", "layout"],
  ["--static-analysis", "staticAnalysis"],
  ["--sqlparse", "sqlParseOptions"],
  ["--jinja-render-mode", "jinjaRenderMode"],
  ["--warn-error-options", "warnErrorOptions"],
  ["--add-package", "addPackages"],
  ["--source", "packageSource"],
]);

const DEPRECATED_NO_EFFECT_FLAGS = new Set([
  "--inline-direct",
  "--log-cache-events",
  "--no-log-cache-events",
  "--partial-parse-file-diff",
  "--no-partial-parse-file-diff",
  "--partial-parse",
  "--no-partial-parse",
  "--show-resource-report",
  "--no-show-resource-report",
  "--single-threaded",
  "--no-single-threaded",
  "--use-experimental-parser",
  "--no-use-experimental-parser",
  "--empty-catalog",
  "--inject-ephemeral-ctes",
  "--no-inject-ephemeral-ctes",
]);

function staticAnalysisMode(value: string, source: string): StaticAnalysisMode {
  if (value === "baseline" || value === "strict" || value === "off") return value;
  throw new DbtError(`${source} must be baseline, strict, or off`, { code: "CLI_USAGE" });
}

function indirectSelectionMode(value: string, source: string): IndirectSelectionMode {
  const normalized = value.trim().toLowerCase();
  if (normalized === "eager" || normalized === "cautious" || normalized === "buildable" || normalized === "empty") return normalized;
  throw new DbtError(`${source} must be eager, cautious, buildable, or empty`, { code: "CLI_USAGE" });
}

function stateMode(value: string, source: string): StateMode {
  const normalized = value.trim().toLowerCase();
  if (normalized === "noop" || normalized === "read-write" || normalized === "write-only") return normalized;
  throw new DbtError(`${source} must be noop, read-write, or write-only`, { code: "CLI_USAGE" });
}

function logFormatFile(value: string, source: string): LogFormatFile {
  const normalized = value.trim().toLowerCase();
  if (normalized === "default" || normalized === "text" || normalized === "json") return normalized;
  throw new DbtError(`${source} must be default, text, or json`, { code: "CLI_USAGE" });
}

function logFormat(value: string, source: string): LogFormat {
  const normalized = value.trim().toLowerCase();
  if (normalized === "default" || normalized === "text" || normalized === "json" || normalized === "otel") return normalized;
  throw new DbtError(`${source} must be default, text, json, or otel`, { code: "CLI_USAGE" });
}

function logLevelFile(value: string, source: string): LogLevelFile {
  const normalized = value.trim().toLowerCase();
  if (normalized === "trace" || normalized === "debug" || normalized === "info" || normalized === "warn" || normalized === "error" || normalized === "none")
    return normalized;
  throw new DbtError(`${source} must be trace, debug, info, warn, error, or none`, { code: "CLI_USAGE" });
}

function logLevel(value: string, source: string): LogLevel {
  const normalized = value.trim().toLowerCase();
  if (normalized === "debug" || normalized === "info" || normalized === "warn" || normalized === "error" || normalized === "none") return normalized;
  throw new DbtError(`${source} must be debug, info, warn, error, or none`, { code: "CLI_USAGE" });
}

function booleanEnvironment(value: string | undefined, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes"].includes(normalized)) return true;
  if (["0", "false", "no"].includes(normalized)) return false;
  throw new DbtError(`${name} must be true or false`, { code: "CLI_USAGE" });
}

export function parseArguments(args: string[]): CliArguments {
  const positional: string[] = [];
  const deferFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_DEFER, "DBT_ENGINE_DEFER") ?? false;
  const profilesDirectoryFromEnvironment = process.env.DBT_ENGINE_PROFILES_DIR?.trim() || undefined;
  const targetNameFromEnvironment = process.env.DBT_ENGINE_TARGET?.trim() || undefined;
  const indirectSelectionFromEnvironment =
    process.env.DBT_ENGINE_INDIRECT_SELECTION === undefined
      ? undefined
      : indirectSelectionMode(process.env.DBT_ENGINE_INDIRECT_SELECTION, "DBT_ENGINE_INDIRECT_SELECTION");
  const fullRefreshFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_FULL_REFRESH, "DBT_ENGINE_FULL_REFRESH");
  const emptyFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_EMPTY, "DBT_ENGINE_EMPTY");
  const favorStateFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_FAVOR_STATE, "DBT_ENGINE_FAVOR_STATE");
  const storeFailuresFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_STORE_FAILURES, "DBT_ENGINE_STORE_FAILURES");
  const staticAnalysisFromEnvironment = process.env.DBT_STATIC_ANALYSIS?.trim() || undefined;
  const sampleFromEnvironment = process.env.DBT_ENGINE_SAMPLE?.trim() || undefined;
  const eventTimeStartFromEnvironment = process.env.DBT_ENGINE_EVENT_TIME_START?.trim() || undefined;
  const eventTimeEndFromEnvironment = process.env.DBT_ENGINE_EVENT_TIME_END?.trim() || undefined;
  const debugFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_DEBUG, "DBT_ENGINE_DEBUG");
  const quietFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_QUIET, "DBT_ENGINE_QUIET");
  const useColorsFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_USE_COLORS, "DBT_ENGINE_USE_COLORS");
  const useColorsFileFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_USE_COLORS_FILE, "DBT_ENGINE_USE_COLORS_FILE");
  booleanEnvironment(process.env.DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS, "DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS");
  const hintsEnabledFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_HINTS_ENABLED, "DBT_ENGINE_HINTS_ENABLED");
  const useFastTestEdgesFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_USE_FAST_TEST_EDGES, "DBT_ENGINE_USE_FAST_TEST_EDGES");
  const printFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_PRINT ?? process.env.DBT_PRINT, "DBT_PRINT");
  const writeJsonFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_WRITE_JSON ?? process.env.DBT_WRITE_JSON, "DBT_WRITE_JSON");
  const introspectFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_INTROSPECT ?? process.env.DBT_INTROSPECT, "DBT_INTROSPECT");
  const cacheSelectedOnlyFromEnvironment = booleanEnvironment(
    process.env.DBT_ENGINE_CACHE_SELECTED_ONLY ?? process.env.DBT_CACHE_SELECTED_ONLY,
    "DBT_CACHE_SELECTED_ONLY",
  );
  const populateCacheFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_POPULATE_CACHE ?? process.env.DBT_POPULATE_CACHE, "DBT_POPULATE_CACHE");
  const batchTestsFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_BATCH_TESTS, "DBT_ENGINE_BATCH_TESTS");
  const partialParseFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_PARTIAL_PARSE ?? process.env.DBT_PARTIAL_PARSE, "DBT_ENGINE_PARTIAL_PARSE");
  const sqlParseFromEnvironment =
    process.env.DBT_ENGINE_SQLPARSE === undefined ? undefined : parseSqlParseSettings(process.env.DBT_ENGINE_SQLPARSE, "DBT_ENGINE_SQLPARSE");
  const staticParserFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_STATIC_PARSER ?? process.env.DBT_STATIC_PARSER, "DBT_ENGINE_STATIC_PARSER");
  const warnErrorFromEnvironment = booleanEnvironment(process.env.DBT_ENGINE_WARN_ERROR ?? process.env.WARN_ERROR, "WARN_ERROR");
  const warnErrorOptionsFromEnvironment =
    process.env.DBT_WARN_ERROR_OPTIONS === undefined ? undefined : parseWarnErrorOptions(process.env.DBT_WARN_ERROR_OPTIONS, "DBT_WARN_ERROR_OPTIONS");
  const output: CliArguments = {
    command: "help",
    positional,
    ...(process.env.DBT_ENGINE_LOG_PATH?.trim() ? { logPath: process.env.DBT_ENGINE_LOG_PATH } : {}),
    ...(process.env.DBT_ENGINE_LOG_FORMAT?.trim() ? { logFormat: logFormat(process.env.DBT_ENGINE_LOG_FORMAT, "DBT_ENGINE_LOG_FORMAT") } : {}),
    ...(process.env.DBT_ENGINE_LOG_LEVEL?.trim() ? { logLevel: logLevel(process.env.DBT_ENGINE_LOG_LEVEL, "DBT_ENGINE_LOG_LEVEL") } : {}),
    ...(process.env.DBT_ENGINE_LOG_FORMAT_FILE?.trim()
      ? { logFormatFile: logFormatFile(process.env.DBT_ENGINE_LOG_FORMAT_FILE, "DBT_ENGINE_LOG_FORMAT_FILE") }
      : {}),
    ...(process.env.DBT_ENGINE_LOG_LEVEL_FILE?.trim()
      ? { logLevelFile: logLevelFile(process.env.DBT_ENGINE_LOG_LEVEL_FILE, "DBT_ENGINE_LOG_LEVEL_FILE") }
      : {}),
    ...(debugFromEnvironment === undefined ? {} : { debug: debugFromEnvironment }),
    ...(quietFromEnvironment === undefined ? {} : { quiet: quietFromEnvironment }),
    ...(useColorsFromEnvironment === undefined ? {} : { useColors: useColorsFromEnvironment }),
    ...(useColorsFileFromEnvironment === undefined ? {} : { useColorsFile: useColorsFileFromEnvironment }),
    ...(hintsEnabledFromEnvironment === undefined ? {} : { hintsEnabled: hintsEnabledFromEnvironment }),
    ...(useFastTestEdgesFromEnvironment === undefined ? {} : { useFastTestEdges: useFastTestEdgesFromEnvironment }),
    ...(printFromEnvironment === undefined ? {} : { print: printFromEnvironment }),
    ...(writeJsonFromEnvironment === undefined ? {} : { writeJson: writeJsonFromEnvironment }),
    ...(introspectFromEnvironment === undefined ? {} : { introspect: introspectFromEnvironment }),
    ...(cacheSelectedOnlyFromEnvironment === undefined ? {} : { cacheSelectedOnly: cacheSelectedOnlyFromEnvironment }),
    ...(populateCacheFromEnvironment === undefined ? {} : { populateCache: populateCacheFromEnvironment }),
    ...(batchTestsFromEnvironment === undefined ? {} : { batchTests: batchTestsFromEnvironment }),
    ...(partialParseFromEnvironment === undefined ? {} : { partialParse: partialParseFromEnvironment }),
    ...(sqlParseFromEnvironment === undefined ? {} : { sqlParseOptions: sqlParseFromEnvironment }),
    ...(staticParserFromEnvironment === undefined ? {} : { staticParser: staticParserFromEnvironment }),
    ...(warnErrorFromEnvironment === undefined ? {} : { warnError: warnErrorFromEnvironment }),
    ...(warnErrorOptionsFromEnvironment === undefined ? {} : { warnErrorOptions: warnErrorOptionsFromEnvironment }),
    ...(profilesDirectoryFromEnvironment === undefined ? {} : { profilesDirectory: profilesDirectoryFromEnvironment }),
    ...(targetNameFromEnvironment === undefined ? {} : { targetName: targetNameFromEnvironment }),
    ...(indirectSelectionFromEnvironment === undefined ? {} : { indirectSelection: indirectSelectionFromEnvironment }),
    ...(process.env.DBT_ENGINE_STATE ? { stateDirectory: process.env.DBT_ENGINE_STATE } : {}),
    ...(sampleFromEnvironment ? { sample: sampleFromEnvironment } : {}),
    ...(eventTimeStartFromEnvironment ? { eventTimeStart: eventTimeStartFromEnvironment } : {}),
    ...(eventTimeEndFromEnvironment ? { eventTimeEnd: eventTimeEndFromEnvironment } : {}),
    ...(staticAnalysisFromEnvironment === undefined ? {} : { staticAnalysis: staticAnalysisMode(staticAnalysisFromEnvironment, "DBT_STATIC_ANALYSIS") }),
    fullRefresh: fullRefreshFromEnvironment ?? false,
    empty: emptyFromEnvironment ?? false,
    skipChecks: false,
    storeFailures: storeFailuresFromEnvironment ?? false,
    check: false,
    fix: false,
    changed: false,
    writeCatalog: false,
    defer: deferFromEnvironment,
    favorState: favorStateFromEnvironment ?? false,
    upgrade: false,
    lockOnly: false,
    help: false,
    version: false,
  };
  let commandFound = false;
  const providedOptions = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg.startsWith("-")) {
      const equalsIndex = arg.indexOf("=");
      providedOptions.add(equalsIndex > 0 ? arg.slice(0, equalsIndex) : arg);
    }
    const legacySelectionFlag = ["--models", "--model", "-m"].find((flag) => arg === flag || arg.startsWith(`${flag}=`));
    if (legacySelectionFlag) {
      throw new DbtError(`Option ${legacySelectionFlag} is not supported in dbt v2; use --select (-s) instead`, { code: "CLI_USAGE" });
    }
    if (arg === "--help" || arg === "-h") {
      output.help = true;
      continue;
    }
    if (arg === "--version" || arg === "-V") {
      output.version = true;
      continue;
    }
    if (arg === "--show-all-deprecations") {
      output.showAllDeprecations = true;
      continue;
    }
    if (arg === "--feature" || arg.startsWith("--feature=")) {
      let value: string;
      if (arg.startsWith("--feature=")) {
        value = arg.slice("--feature=".length);
      } else {
        const next = args[index + 1];
        if (!next || next.startsWith("--")) throw new DbtError("Option --feature requires a value", { code: "CLI_USAGE" });
        value = next;
        index += 1;
      }
      (output.features ??= []).push(value);
      continue;
    }
    if (arg === "--sample" || arg.startsWith("--sample=")) {
      let value: string;
      if (arg.startsWith("--sample=")) {
        value = arg.slice("--sample=".length);
      } else {
        const next = args[index + 1];
        if (!next || next.startsWith("--")) throw new DbtError("Option --sample requires a value", { code: "CLI_USAGE" });
        value = next;
        index += 1;
      }
      if (!value.trim()) throw new DbtError("Option --sample requires a non-empty value", { code: "CLI_USAGE" });
      output.sample = value;
      output.sampleOptionProvided = true;
      continue;
    }
    const stateModeOption = ["--state-mode", "--run-cache-mode"].find((option) => arg === option || arg.startsWith(`${option}=`));
    if (stateModeOption) {
      const equalsIndex = arg.indexOf("=");
      let value: string;
      if (equalsIndex >= 0) {
        value = arg.slice(equalsIndex + 1);
      } else {
        const next = args[index + 1];
        if (!next || next.startsWith("--")) throw new DbtError(`Option ${stateModeOption} requires a value`, { code: "CLI_USAGE" });
        value = next;
        index += 1;
      }
      output.stateMode = stateMode(value, stateModeOption);
      if (stateModeOption === "--run-cache-mode") output.legacyRunCacheModeFlagUsed = true;
      continue;
    }
    if (arg === "--version-check") {
      output.versionCheck = true;
      output.noVersionCheck = false;
      continue;
    }
    if (arg === "--no-version-check") {
      output.versionCheck = false;
      output.noVersionCheck = true;
      continue;
    }
    if (arg === "--no-parallel") {
      output.noParallel = true;
      continue;
    }
    if (arg === "--manage-state") {
      output.manageState = true;
      continue;
    }
    if (arg === "--no-manage-state") {
      output.noManageState = true;
      continue;
    }
    if (arg === "--send-anonymous-usage-stats") {
      output.sendAnonymousUsageStats = true;
      continue;
    }
    if (arg === "--no-send-anonymous-usage-stats") {
      output.sendAnonymousUsageStats = false;
      continue;
    }
    if (arg === "--debug" || arg === "-d") {
      output.debug = true;
      continue;
    }
    if (arg === "--no-debug") {
      output.debug = false;
      continue;
    }
    if (arg === "--quiet" || arg === "-q") {
      output.quiet = true;
      continue;
    }
    if (DEPRECATED_NO_EFFECT_FLAGS.has(arg)) {
      (output.deprecatedCliFlags ??= []).push(arg);
      continue;
    }
    if (arg === "--show" && output.command === "seed") {
      (output.deprecatedCliFlags ??= []).push(arg);
      continue;
    }
    if (arg === "-r" || arg === "--record-timing-info" || arg.startsWith("-r=") || arg.startsWith("--record-timing-info=")) {
      const equalsIndex = arg.indexOf("=");
      if (equalsIndex >= 0) {
        if (!arg.slice(equalsIndex + 1)) throw new DbtError(`Option ${arg.slice(0, equalsIndex)} requires a value`, { code: "CLI_USAGE" });
      } else {
        const value = args[index + 1];
        if (!value || value.startsWith("--")) throw new DbtError(`Option ${arg} requires a value`, { code: "CLI_USAGE" });
        index += 1;
      }
      (output.deprecatedCliFlags ??= []).push(arg.startsWith("-r") ? "-r" : "--record-timing-info");
      continue;
    }
    if (
      arg === "--printer-width" ||
      arg.startsWith("--printer-width=") ||
      arg === "--partial-parse-file-path" ||
      arg.startsWith("--partial-parse-file-path=")
    ) {
      const optionName = arg.startsWith("--printer-width") ? "--printer-width" : "--partial-parse-file-path";
      const equalsIndex = arg.indexOf("=");
      let value = equalsIndex < 0 ? undefined : arg.slice(equalsIndex + 1);
      if (equalsIndex < 0) {
        value = args[index + 1];
        if (!value || value.startsWith("--")) throw new DbtError(`Option ${optionName} requires a value`, { code: "CLI_USAGE" });
        index += 1;
      }
      if (!value) throw new DbtError(`Option ${optionName} requires a value`, { code: "CLI_USAGE" });
      if (optionName === "--printer-width" && !/^[+-]?\d+$/.test(value)) {
        throw new DbtError("--printer-width must be an integer", { code: "CLI_USAGE" });
      }
      (output.deprecatedCliFlags ??= []).push(optionName);
      continue;
    }
    if (arg === "--print") {
      (output.deprecatedCliFlags ??= []).push(arg);
      continue;
    }
    if (arg === "--no-print") {
      (output.deprecatedCliFlags ??= []).push(arg);
      continue;
    }
    if (arg === "--write-json") {
      output.writeJson = true;
      continue;
    }
    if (arg === "--no-write-json") {
      output.writeJson = false;
      continue;
    }
    if (arg === "--introspect") {
      output.introspect = true;
      continue;
    }
    if (arg === "--no-introspect") {
      output.introspect = false;
      continue;
    }
    if (arg === "--cache-selected-only") {
      output.cacheSelectedOnly = true;
      continue;
    }
    if (arg === "--no-cache-selected-only") {
      output.cacheSelectedOnly = false;
      continue;
    }
    if (arg === "--populate-cache") {
      output.populateCache = true;
      continue;
    }
    if (arg === "--no-populate-cache") {
      output.populateCache = false;
      continue;
    }
    if (arg === "--verbose") {
      output.verbose = true;
      continue;
    }
    if (arg === "--no-verbose") {
      output.verbose = false;
      continue;
    }
    if (arg === "--no-quiet") {
      output.quiet = false;
      continue;
    }
    if (arg === "--use-colors") {
      output.useColors = true;
      continue;
    }
    if (arg === "--no-use-colors") {
      output.useColors = false;
      continue;
    }
    if (arg === "--use-colors-file") {
      output.useColorsFile = true;
      continue;
    }
    if (arg === "--no-use-colors-file") {
      output.useColorsFile = false;
      continue;
    }
    if (arg === "--hints-enabled") {
      output.hintsEnabled = true;
      continue;
    }
    if (arg === "--no-hints-enabled") {
      output.hintsEnabled = false;
      continue;
    }
    if (arg === "--use-fast-test-edges") {
      output.useFastTestEdges = true;
      continue;
    }
    if (arg === "--no-use-fast-test-edges") {
      output.useFastTestEdges = false;
      continue;
    }
    if (arg === "--static-parser") {
      output.staticParser = true;
      continue;
    }
    if (arg === "--no-static-parser") {
      output.staticParser = false;
      continue;
    }
    if (arg === "--export-to-otlp") {
      output.exportToOtlp = true;
      continue;
    }
    if (arg === "--no-export-to-otlp") {
      output.exportToOtlp = false;
      continue;
    }
    if (arg === "--connection") {
      output.connection = true;
      continue;
    }
    if (arg === "--config-dir") {
      output.configDir = true;
      continue;
    }
    if (arg === "--full-refresh") {
      output.fullRefresh = true;
      continue;
    }
    if (arg === "--no-full-refresh") {
      output.fullRefresh = false;
      continue;
    }
    if (arg === "--no-compile") {
      output.docsNoCompile = true;
      continue;
    }
    if (arg === "--compile") {
      output.docsNoCompile = false;
      continue;
    }
    if (arg === "--fail-fast" || arg === "-x") {
      output.failFast = true;
      continue;
    }
    if (arg === "--warn-error") {
      output.warnError = true;
      continue;
    }
    if (arg === "--no-warn-error") {
      output.warnError = false;
      continue;
    }
    if (arg === "--no-fail-fast") {
      output.failFast = false;
      continue;
    }
    if (arg === "--clean-project-files-only") {
      (output.deprecatedCliFlags ??= []).push(arg);
      continue;
    }
    if (arg === "--no-clean-project-files-only") {
      (output.deprecatedCliFlags ??= []).push(arg);
      continue;
    }
    if (arg === "--empty") {
      output.empty = true;
      continue;
    }
    if (arg === "--no-empty") {
      output.empty = false;
      continue;
    }
    if (arg === "--skip-checks") {
      output.skipChecks = true;
      continue;
    }
    if (arg === "--store-failures") {
      output.storeFailures = true;
      continue;
    }
    if (arg === "--no-store-failures") {
      output.storeFailures = false;
      continue;
    }
    if (arg === "--defer") {
      output.defer = true;
      continue;
    }
    if (arg === "--no-defer") {
      output.defer = false;
      continue;
    }
    if (arg === "--favor-state") {
      output.favorState = true;
      continue;
    }
    if (arg === "--no-favor-state") {
      output.favorState = false;
      continue;
    }
    if (arg === "--upgrade") {
      output.upgrade = true;
      continue;
    }
    if (arg === "--lock") {
      output.lockOnly = true;
      continue;
    }
    if (arg === "--check") {
      output.check = true;
      continue;
    }
    if (arg === "--fix") {
      output.fix = true;
      continue;
    }
    if (arg === "--changed") {
      output.changed = true;
      continue;
    }
    if (arg === "--write-catalog") {
      output.writeCatalog = true;
      continue;
    }
    if (arg === "--no-open") {
      output.noOpen = true;
      continue;
    }
    if (arg === "--skip-profile-setup") {
      output.skipProfileSetup = true;
      continue;
    }
    if (arg === "-s" && output.command === "init") {
      output.skipProfileSetup = true;
      continue;
    }
    if (arg === "--write-index" || arg === "--generate-info-schema") {
      output.generateInfoSchema = true;
      continue;
    }
    if (arg === "--no-write-index" || arg === "--no-generate-info-schema") {
      output.generateInfoSchema = false;
      continue;
    }
    if (arg === "--batch-tests") {
      output.batchTests = true;
      continue;
    }
    const manSchemaOption =
      arg === "--schema" || arg.startsWith("--schema=") ? "schema" : arg === "--pre-schema" || arg.startsWith("--pre-schema=") ? "preSchema" : undefined;
    if (manSchemaOption) {
      const inlineValue = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : undefined;
      const values = output[manSchemaOption] ?? (output[manSchemaOption] = []);
      if (inlineValue !== undefined) values.push(inlineValue);
      while (index + 1 < args.length && !args[index + 1]!.startsWith("-")) {
        values.push(args[index + 1]!);
        index += 1;
      }
      continue;
    }
    if (arg === "--models" || arg === "--model" || arg === "-m") {
      throw new DbtError(`Option ${arg} was removed in dbt v2; use --select or -s instead`, { code: "CLI_USAGE" });
    }
    const equalsIndex = arg.indexOf("=");
    const optionName = equalsIndex > 0 ? arg.slice(0, equalsIndex) : arg;
    const option = optionName === "-l" && output.command === "state" ? "stateLogFile" : VALUE_OPTIONS.get(optionName);
    if (option) {
      const inlineValue = equalsIndex > 0 ? arg.slice(equalsIndex + 1) : undefined;
      let value = inlineValue ?? args[index + 1];
      if (!value || (inlineValue === undefined && value.startsWith("--"))) throw new DbtError(`Option ${optionName} requires a value`, { code: "CLI_USAGE" });
      if (inlineValue === undefined) index += 1;
      if (commandFound && (option === "select" || option === "exclude")) {
        while (index + 1 < args.length && !args[index + 1]!.startsWith("-")) {
          value += ` ${args[++index]!}`;
        }
      }
      if (option === "warnErrorOptions") {
        output.warnErrorOptions = parseWarnErrorOptions(value, optionName);
      } else if (option === "vars" || option === "macroArgs") {
        const document = parseDocument(value, { uniqueKeys: true, prettyErrors: true });
        if (document.errors.length > 0)
          throw new DbtError(`Invalid YAML passed to ${arg}: ${document.errors.map((error) => error.message).join("; ")}`, { code: "CLI_USAGE" });
        const parsed = yamlToJS(() => document.toJS(), { code: "CLI_USAGE" });
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new DbtError(`${arg} must be a YAML mapping`, { code: "CLI_USAGE" });
        if (option === "vars") output.vars = parsed as Record<string, unknown>;
        else output.macroArgs = parsed as Record<string, unknown>;
      } else if (option === "indirectSelection") {
        output.indirectSelection = indirectSelectionMode(value, optionName);
      } else if (option === "layout") {
        (output.layout ??= []).push(value);
      } else if (option === "outputKeys") {
        (output.outputKeys ??= []).push(...value.trim().split(/\s+/).filter(Boolean));
      } else if (option === "staticAnalysis") {
        output.staticAnalysis = staticAnalysisMode(value, optionName);
      } else if (option === "sqlParseOptions") {
        output.sqlParseOptions = parseSqlParseSettings(value, optionName);
      } else if (option === "jinjaRenderMode") {
        const normalized = value.trim().toLowerCase();
        if (normalized !== "symbolic" && normalized !== "rendered" && normalized !== "turbo") {
          throw new DbtError(`${optionName} must be symbolic, rendered, or turbo`, { code: "CLI_USAGE" });
        }
        output.jinjaRenderMode = normalized;
      } else if (option === "threads") {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 0) throw new DbtError("--threads must be a non-negative integer", { code: "CLI_USAGE" });
        output.threads = parsed;
      } else if (option === "addPackages") {
        (output.addPackages ??= []).push(value);
      } else if (option === "packageSource") {
        if (value !== "git" && value !== "local") throw new DbtError(`${optionName} must be git or local`, { code: "CLI_USAGE" });
        output.packageSource = value;
      } else if (option === "namedSelector") {
        if (output.namedSelector !== undefined || output.select !== undefined) {
          throw new DbtError("--selector cannot be combined with another --selector or --select", { code: "CLI_USAGE" });
        }
        output.namedSelector = value;
      } else if (option === "logFormatFile") {
        output.logFormatFile = logFormatFile(value, optionName);
      } else if (option === "logLevelFile") {
        output.logLevelFile = logLevelFile(value, optionName);
      } else if (option === "logFormat") {
        output.logFormat = logFormat(value, optionName);
      } else if (option === "logLevel") {
        output.logLevel = logLevel(value, optionName);
      } else {
        const previous = output[option];
        if (option === "select" && output.namedSelector !== undefined) {
          throw new DbtError("--selector cannot be combined with --select", { code: "CLI_USAGE" });
        }
        (output as unknown as Record<string, unknown>)[option] =
          previous && (option === "select" || option === "exclude" || option === "resourceType" || option === "excludeResourceType")
            ? `${String(previous)} ${value}`
            : value;
      }
      continue;
    }
    if (arg.startsWith("-")) throw new DbtError(`Unknown option ${arg}`, { code: "CLI_USAGE" });
    if (!commandFound) {
      output.command = arg;
      commandFound = true;
    } else {
      positional.push(arg);
    }
  }
  if (output.defer && !output.deferStateDirectory && process.env.DBT_ENGINE_DEFER_STATE) {
    output.deferStateDirectory = process.env.DBT_ENGINE_DEFER_STATE;
  }
  if (output.warnError === true && output.warnErrorOptions !== undefined) {
    throw new DbtError("--warn-error and --warn-error-options cannot be used together", { code: "CLI_USAGE" });
  }
  if (output.exportToOtlp && !process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) {
    throw new DbtError("--export-to-otlp requires OTEL_EXPORTER_OTLP_ENDPOINT", { code: "CLI_USAGE" });
  }
  if (Boolean(output.eventTimeStart) !== Boolean(output.eventTimeEnd)) {
    throw new DbtError("--event-time-start and --event-time-end must be supplied together", { code: "CLI_USAGE" });
  }
  if (output.sample !== undefined && output.command !== "run" && output.command !== "build" && output.command !== "retry") {
    throw new DbtError("--sample is supported by run, build, and retry of those commands", { code: "CLI_USAGE" });
  }
  if (output.command === "fmt") output.command = "format";
  if (commandOptionTarget(output) === "source freshness") {
    const deprecatedOutputFlags = ["--output", "-o"].filter((flag) => providedOptions.has(flag));
    if (deprecatedOutputFlags.length > 0) {
      delete output.output;
      (output.deprecatedCliFlags ??= []).push(...deprecatedOutputFlags);
    }
  }
  validateCommandOptions(output, providedOptions);
  if (output.jinjaRenderMode !== undefined && output.command !== "format" && output.command !== "lint") {
    throw new DbtError("--jinja-render-mode is supported by format and lint", { code: "CLI_USAGE" });
  }
  if ((output.schema !== undefined || output.preSchema !== undefined) && output.command !== "man") {
    throw new DbtError("--schema and --pre-schema can only be used with man", { code: "CLI_USAGE" });
  }
  const resourceTypeFilterCommands = new Set([
    "build",
    "check",
    "clone",
    "compile",
    "freshness",
    "list",
    "ls",
    "run",
    "seed",
    "show",
    "snapshot",
    "source",
    "test",
  ]);
  if (resourceTypeFilterCommands.has(output.command)) {
    const resourceTypes = process.env.DBT_RESOURCE_TYPES?.trim() || process.env.DBT_ENGINE_RESOURCE_TYPES?.trim();
    const excludeResourceTypes = process.env.DBT_EXCLUDE_RESOURCE_TYPES?.trim() || process.env.DBT_ENGINE_EXCLUDE_RESOURCE_TYPES?.trim();
    if (output.resourceType === undefined && resourceTypes) {
      output.resourceType = resourceTypes;
    }
    if (output.excludeResourceType === undefined && excludeResourceTypes) {
      output.excludeResourceType = excludeResourceTypes;
    }
  }
  if (output.skipProfileSetup === true && output.command !== "init") {
    throw new DbtError("--skip-profile-setup can only be used with init", { code: "CLI_USAGE" });
  }
  if ((output.connection || output.configDir) && output.command !== "debug") {
    throw new DbtError("--connection and --config-dir can only be used with debug", { code: "CLI_USAGE" });
  }
  if (output.addPackages?.length && output.command !== "deps") {
    throw new DbtError("--add-package can only be used with deps", { code: "CLI_USAGE" });
  }
  if (output.packageSource && (!output.addPackages?.length || output.command !== "deps")) {
    throw new DbtError("--source requires --add-package with deps", { code: "CLI_USAGE" });
  }
  if (output.limit !== undefined && (output.command === "show" || output.command === "check")) {
    const all = output.command === "check" && output.limit === "-1";
    if (!all && (!/^\d+$/.test(output.limit) || !Number.isSafeInteger(Number(output.limit)))) {
      const range = output.command === "check" ? "a non-negative integer or -1" : "a non-negative integer";
      throw new DbtError(`--limit must be ${range}`, { code: "CLI_USAGE" });
    }
  }
  return output;
}

export const HELP_TEXT = `${dbtName}

Usage: ${dbtName} <command> [options]

Commands:
  init [<name>]     Create a dbt project and configure an adapter profile
  login [status]    Sign in to dbt Platform or view authentication status
  state explain     Explain decisions from the most recent dbt State log
  deps              Install packages and update package-lock.yml
  clone             Create pointer views for selected models from --state
  debug             Check project configuration, dependencies, and the warehouse connection
  parse             Discover resources and write target/manifest.json
  compile           Render selected model SQL into target/compiled
  run               Build selected models in the configured warehouse
  build             Build selected models and execute their data tests
  check             Execute project checks against parse-time metadata
  test              Execute model data tests
  retry             Resume the previous command from failed and skipped resources
  run-operation     Invoke a project macro against the target database
  sl <command>      Query and inspect the dbt Semantic Layer
  docs generate     Build the project documentation site and Parquet index
  docs serve        Serve the generated documentation site locally
  freshness         Evaluate configured source and model freshness
  show              Preview a model, analysis, test, or inline query
  source freshness   Evaluate source freshness and write sources.json
  ls, list           List project resources
  seed              Load CSV files from the seed paths
  snapshot          Execute selected snapshot definitions
  system install-drivers  Preinstall supported ADBC warehouse drivers
  clean             Remove configured project build directories
  format, fmt       Format SQL files in place using project layout settings
  lint              Check SQL formatting and dbt-specific SQL patterns
  lsp               Start the project-aware language server over stdio
  completions <shell> Generate shell completion scripts
  man               Print JSON schemas for dbt project configuration files
  help              Display this help

Examples:
  ${dbtName} ls --resource-type model
  ${dbtName} compile --select orders
  ${dbtName} build --help

Options:
  --project-dir, -p <path>   Project directory
  --schema <name>            Print post-Jinja JSON schema (repeatable): selector, schema, project, profile, dbt_cloud, packages, dependencies, telemetry, catalogs
  --pre-schema <name>        Print pre-Jinja JSON schema (repeatable)
  --profiles-dir <path>      Directory containing profiles.yml
  --profile <name>           Profile to load; init uses an existing profile
  --ai-provider <providers>  Install skills for a comma-separated provider list
  --skip-profile-setup, -s   Skip profile setup for init
  --target <name>            Connection target
  --adapter <type>           Use a declared non-default adapter for run-operation or inline show
  --threads <count>          Maximum concurrent warehouse work (0: adapter managed)
  --no-parallel              Disable parallel project YAML parsing
  --state <path>             State manifest file or artifact directory
  --state-mode <mode>        dbt State cache mode: noop, read-write, or write-only
  --manage-state             Enable dbt State for this invocation
  --no-manage-state          Disable dbt State for this invocation
  --feature <name[=value]>   Set a feature flag for this invocation (repeatable)
  --defer-state <path>       Manifest used only to resolve deferred relations
  --defer, --no-defer        Resolve unselected refs with state relations
  --favor-state              Prefer state relations when deferring
  --no-favor-state           Prefer current project relations when deferring
  --select, -s <selector>    Select resources by name, file, unit_test, tag, saved_query, metric, test, config, state, result, source_status, and graph
  --selector <name>          Select resources with a named selector from selectors.yml
  --exclude <selector>       Exclude resources from the selection
  --fail-fast, -x            Stop scheduling after the first failure
  --no-fail-fast             Continue scheduling independent resources
  --warn-error               Treat every dbt warning as an error
  --warn-error-options <yml> Promote, retain, or silence named warnings
  --resource-type <type>       Restrict selection to resource types
  --exclude-resource-type <type> Exclude resource types from selection
  --indirect-selection <mode> Select tests indirectly (eager, cautious, buildable, empty)
  --inline <sql>              Compile an inline dbt-SQL query
  --info <view>               Query a dbt Information Schema view locally
  --limit <count>             Limit show rows (default: 5) or check rows (default: 10; -1: all)
  --output <format>           Show: table/json; list: json/name/path/selector
  --output-keys <keys>        Select list JSON fields; quote and space-separate keys
  --vars <yaml>              Project variables as a YAML mapping
  --args <yaml>              Macro arguments for run-operation
  --sql <sql>                SQL or Jinja for run-operation
  --output-dir <path>        Documentation site output directory
  --target-path <path>       Artifact directory (default: target)
  --log-path <path>          Log directory (default: logs)
  --log-file, -l <path>      State explain JSONL log file
  --verbose                  Show state explain details and run configuration
  --log-format <format>      Console and file format: default, text, json, or otel
  --log-level <level>        Minimum log level: debug, info, warn, error, or none
  --log-format-file <format> Log file format: text (default), default, or json
  --log-level-file <level>   Minimum file log level: trace, debug (default), info, warn, error, or none
  --otel-file-name <path>    Write OpenTelemetry records as JSONL under logs/
  --otel-parquet-file-name <path> Write OpenTelemetry records as Parquet under target/metadata/
  --export-to-otlp           Export OpenTelemetry records to OTEL_EXPORTER_OTLP_ENDPOINT
  --send-anonymous-usage-stats / --no-send-anonymous-usage-stats  Choose whether anonymous usage events are sent
  --debug, -d                Include debug-level logs in console output
  --quiet, -q                Suppress non-error logs and keep printed/list output
  --use-colors / --no-use-colors Colorize text log output
  --use-colors-file / --no-use-colors-file  Override color setting for file logs
  --hints-enabled / --no-hints-enabled  Show actionable project hints
  --write-json / --no-write-json  Write or suppress manifest.json and run_results.json
  --introspect / --no-introspect  Allow or reject introspective queries during compile
  --cache-selected-only / --no-cache-selected-only  Limit initial relation cache to selected schemas
  --populate-cache / --no-populate-cache  Populate adapter relation cache before execution
  --static-parser / --no-static-parser  Use static SQL parsing where available
  --port <port>              Local documentation server port (default: 8580)
  --host <host>              Documentation server bind address (default: 127.0.0.1)
  --no-open                  Print the URL for manual browser access
  --connection               Test the warehouse connection without other debug checks
  --config-dir               Print the profiles.yml search directory and exit
  --no-compile               Export existing docs artifacts without compiling
  --config <path>             SQL style configuration file
  --rules <codes>             SQL lint rule codes to enable
  --exclude-rules <codes>     SQL lint rule codes to disable
  --layout KEY=VALUE          Format layout override; repeat for multiple options
  --jinja-render-mode <mode>  Render Jinja as symbolic, rendered, or turbo
  --check                     Check formatting without writing files
  --fix                       Apply available SQL lint fixes
  --changed                   Restrict SQL linting to changed files
  --write-catalog             Write catalog.json and warehouse column metadata
  --write-index               Write the project Information Schema as Parquet files
  --no-write-index            Configure default Information Schema generation
  --show-all-deprecations     Show every deprecation found during project parsing
  --generate-info-schema      Alias for --write-index
  --no-generate-info-schema   Alias for --no-write-index
  --info-schema-dir <path>    Information Schema output directory
  --full-refresh / --no-full-refresh  Rebuild incremental models from their query
  --empty / --no-empty         Limit model inputs and create seed tables with zero rows
  --sample <window>           Limit event-time inputs to a relative or fixed UTC window
  --event-time-start <time>   First event-time boundary for a microbatch backfill
  --event-time-end <time>     Exclusive event-time end for a microbatch backfill
  --skip-checks               Skip project checks during build
  --store-failures / --no-store-failures  Save failing data-test rows to audit tables
  --batch-tests               Batch compatible unique and not_null data tests
  --use-fast-test-edges / --no-use-fast-test-edges  Reduce dbt build scheduling edges
  --static-analysis <mode>    Analyze SQL in baseline, strict, or off mode
  --sqlparse <mapping>        Configure SQL grouping depth and token limits
  --add-package <package>      Add or update a Hub, Git, or local package
  --source <git|local>         Select a non-Hub package source
  --upgrade                    Resolve package versions again during deps
  --lock                       Update package-lock.yml without installing packages
  --version-check              Check project and package dbt version compatibility
  --no-version-check           Skip project and package dbt version compatibility checks
  --help, -h                  Display this help
  --version, -V               Display the version
`;

const SHARED_HELP_OPTIONS = [
  "--project-dir",
  "--profiles-dir",
  "--profile",
  "--target",
  "--target-path",
  "--threads",
  "--vars",
  "--feature",
  "--version-check",
  "--no-version-check",
  "--no-parallel",
  "--log-path",
  "--log-format",
  "--log-level",
  "--log-format-file",
  "--log-level-file",
  "--otel-file-name",
  "--otel-parquet-file-name",
  "--export-to-otlp",
  "--send-anonymous-usage-stats",
  "--no-send-anonymous-usage-stats",
  "--fail-fast",
  "--warn-error",
  "--warn-error-options",
  "--write-json",
  "--no-write-json",
  "--debug",
  "--quiet",
  "--use-colors",
  "--use-colors-file",
  "--hints-enabled",
  "--cache-selected-only",
  "--populate-cache",
  "--static-parser",
  "--help",
  "--version",
] as const;

const COMMAND_HELP_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  help: [],
  init: ["--skip-profile-setup"],
  login: [],
  "login status": [],
  "state explain": ["--log-file", "--select", "--exclude", "--verbose"],
  deps: ["--upgrade", "--lock", "--add-package", "--source", "--ai-provider"],
  clone: [
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--select",
    "--exclude",
    "--selector",
    "--resource-type",
    "--exclude-resource-type",
    "--full-refresh",
    "--defer",
    "--favor-state",
    "--ai-provider",
  ],
  debug: ["--connection", "--config-dir"],
  parse: ["--write-catalog", "--write-index", "--no-write-index", "--show-all-deprecations", "--info-schema-dir", "--ai-provider"],
  compile: [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--inline",
    "--full-refresh",
    "--defer-state",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--defer",
    "--favor-state",
    "--introspect",
    "--static-analysis",
    "--sqlparse",
    "--write-catalog",
    "--write-index",
    "--no-write-index",
    "--info-schema-dir",
    "--ai-provider",
  ],
  run: [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--indirect-selection",
    "--full-refresh",
    "--empty",
    "--sample",
    "--event-time-start",
    "--event-time-end",
    "--defer-state",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--defer",
    "--favor-state",
    "--sqlparse",
    "--write-catalog",
    "--write-index",
    "--no-write-index",
    "--info-schema-dir",
    "--ai-provider",
  ],
  build: [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--indirect-selection",
    "--full-refresh",
    "--empty",
    "--sample",
    "--event-time-start",
    "--event-time-end",
    "--defer-state",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--defer",
    "--favor-state",
    "--skip-checks",
    "--store-failures",
    "--batch-tests",
    "--use-fast-test-edges",
    "--static-analysis",
    "--sqlparse",
    "--write-catalog",
    "--write-index",
    "--no-write-index",
    "--info-schema-dir",
    "--ai-provider",
  ],
  check: ["--select", "--selector", "--exclude", "--resource-type", "--exclude-resource-type", "--limit", "--ai-provider"],
  test: [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--indirect-selection",
    "--full-refresh",
    "--store-failures",
    "--batch-tests",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--defer-state",
    "--defer",
    "--favor-state",
    "--static-analysis",
    "--sqlparse",
    "--ai-provider",
  ],
  retry: [
    "--select",
    "--selector",
    "--exclude",
    "--full-refresh",
    "--empty",
    "--sample",
    "--event-time-start",
    "--event-time-end",
    "--store-failures",
    "--batch-tests",
    "--static-analysis",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--defer-state",
    "--defer",
    "--favor-state",
    "--write-index",
    "--no-write-index",
    "--info-schema-dir",
    "--ai-provider",
  ],
  "run-operation": ["--args", "--sql", "--adapter", "--full-refresh", "--ai-provider"],
  docs: [
    "--output-dir",
    "--compile",
    "--no-compile",
    "--target-path",
    "--host",
    "--port",
    "--no-open",
    "--full-refresh",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--write-index",
    "--no-write-index",
    "--info-schema-dir",
    "--ai-provider",
  ],
  "docs generate": [
    "--output-dir",
    "--compile",
    "--no-compile",
    "--full-refresh",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--write-index",
    "--no-write-index",
    "--info-schema-dir",
    "--sqlparse",
    "--ai-provider",
  ],
  "docs serve": ["--target-path", "--host", "--port", "--no-open", "--ai-provider"],
  freshness: [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--write-index",
    "--no-write-index",
    "--info-schema-dir",
    "--sqlparse",
    "--ai-provider",
  ],
  show: [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--inline",
    "--info",
    "--limit",
    "--output",
    "--adapter",
    "--introspect",
    "--static-analysis",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--defer-state",
    "--defer",
    "--favor-state",
    "--info-schema-dir",
    "--sqlparse",
    "--ai-provider",
  ],
  source: ["--ai-provider"],
  "source freshness": [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--write-index",
    "--no-write-index",
    "--info-schema-dir",
    "--sqlparse",
    "--ai-provider",
  ],
  list: [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--indirect-selection",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--output",
    "--output-keys",
    "--ai-provider",
  ],
  seed: [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--full-refresh",
    "--empty",
    "--show",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--defer-state",
    "--defer",
    "--favor-state",
    "--sqlparse",
    "--ai-provider",
  ],
  snapshot: [
    "--select",
    "--selector",
    "--exclude",
    "--resource-type",
    "--exclude-resource-type",
    "--full-refresh",
    "--state",
    "--state-mode",
    "--manage-state",
    "--no-manage-state",
    "--defer-state",
    "--defer",
    "--favor-state",
    "--sqlparse",
    "--ai-provider",
  ],
  system: [],
  "system install-drivers": [],
  state: [],
  clean: [],
  format: ["--config", "--check", "--layout"],
  lint: ["--config", "--rules", "--exclude-rules", "--fix", "--changed", "--layout", "--jinja-render-mode"],
  lsp: ["--static-analysis"],
  man: ["--schema", "--pre-schema"],
  completions: [],
};

const NO_EFFECT_CLI_OPTIONS = new Set([
  ...DEPRECATED_NO_EFFECT_FLAGS,
  "--show",
  "-r",
  "--record-timing-info",
  "--printer-width",
  "--partial-parse-file-path",
  "--print",
  "--no-print",
  "--clean-project-files-only",
  "--no-clean-project-files-only",
]);

function commandOptionTarget(args: CliArguments): string {
  const command = args.command === "help" ? normalizeHelpCommand(args.positional[0] ?? "help") : normalizeHelpCommand(args.command);
  const subcommand = args.command === "help" ? args.positional[1] : args.positional[0];
  const validSubcommands: Readonly<Record<string, readonly string[]>> = {
    docs: ["generate", "serve"],
    login: ["status"],
    source: ["freshness"],
    state: ["explain"],
    system: ["install-drivers"],
  };
  const subcommands = Object.hasOwn(validSubcommands, command) ? validSubcommands[command] : undefined;
  return subcommand !== undefined && subcommands?.includes(subcommand) ? `${command} ${subcommand}` : command;
}

function canonicalCommandOption(option: string, command: string): string {
  const aliases: Readonly<Record<string, string>> = {
    "-p": "--project-dir",
    "-d": "--debug",
    "-q": "--quiet",
    "-x": "--fail-fast",
    "-o": "--output",
    "-h": "--help",
    "-V": "--version",
    "--format": "--output",
    "--resource-types": "--resource-type",
    "--exclude-resource-types": "--exclude-resource-type",
    "--run-cache-mode": "--state-mode",
    "--generate-info-schema": "--write-index",
    "--no-generate-info-schema": "--no-write-index",
    "--no-debug": "--debug",
    "--no-quiet": "--quiet",
    "--no-use-colors": "--use-colors",
    "--no-use-colors-file": "--use-colors-file",
    "--no-hints-enabled": "--hints-enabled",
    "--no-fail-fast": "--fail-fast",
    "--no-verbose": "--verbose",
    "--no-warn-error": "--warn-error",
    "--no-export-to-otlp": "--export-to-otlp",
    "--no-introspect": "--introspect",
    "--no-defer": "--defer",
    "--no-favor-state": "--favor-state",
    "--no-manage-state": "--manage-state",
    "--no-full-refresh": "--full-refresh",
    "--no-empty": "--empty",
    "--no-store-failures": "--store-failures",
    "--no-cache-selected-only": "--cache-selected-only",
    "--no-populate-cache": "--populate-cache",
    "--no-partial-parse": "--partial-parse",
    "--no-static-parser": "--static-parser",
    "--no-use-fast-test-edges": "--use-fast-test-edges",
  };
  if (option === "-s") return command === "init" ? "--skip-profile-setup" : "--select";
  if (option === "-l") return command === "state" || command === "state explain" ? "--log-file" : "--layout";
  return aliases[option] ?? option;
}

function validateCommandOptions(args: CliArguments, providedOptions: ReadonlySet<string>): void {
  if (args.help || args.version) return;
  const target = commandOptionTarget(args);
  if (!Object.hasOwn(COMMAND_HELP_OPTIONS, target)) return;
  const commandOptions = COMMAND_HELP_OPTIONS[target];
  if (!commandOptions) return;

  const allowed = new Set<string>([...SHARED_HELP_OPTIONS, ...commandOptions]);
  for (const option of providedOptions) {
    if (NO_EFFECT_CLI_OPTIONS.has(option)) continue;
    if (target === "source freshness" && (option === "--output" || option === "-o")) continue;
    const canonical = canonicalCommandOption(option, target);
    if (allowed.has(canonical)) continue;
    throw new DbtError(`Option ${option} is not supported by ${target}`, { code: "CLI_USAGE" });
  }
}

const COMMAND_HELP_USAGE: Readonly<Record<string, string>> = {
  init: "dbt init [<name>] [options]",
  login: "dbt login [status] [options]",
  "login status": "dbt login status",
  state: "dbt state <subcommand> [options]",
  "state explain": "dbt state explain [options]",
  deps: "dbt deps [options]",
  clone: "dbt clone [options]",
  debug: "dbt debug [options]",
  parse: "dbt parse [options]",
  compile: "dbt compile [options]",
  run: "dbt run [options]",
  build: "dbt build [options]",
  check: "dbt check [<name>] [options]",
  test: "dbt test [options]",
  retry: "dbt retry [options]",
  "run-operation": "dbt run-operation <macro> [options]",
  docs: "dbt docs <generate|serve> [options]",
  "docs generate": "dbt docs generate [options]",
  "docs serve": "dbt docs serve [options]",
  freshness: "dbt freshness [options]",
  show: "dbt show [options]",
  "source freshness": "dbt source freshness [options]",
  list: "dbt ls|list [options]",
  seed: "dbt seed [options]",
  snapshot: "dbt snapshot [options]",
  system: "dbt system <subcommand> [options]",
  "system install-drivers": "dbt system install-drivers",
  clean: "dbt clean",
  format: "dbt format [<path> ...] [options]",
  lint: "dbt lint [<path> ...] [options]",
  lsp: "dbt lsp [options]",
  man: "dbt man [options]",
  completions: "dbt completions <shell>",
};

const COMMAND_HELP_DESCRIPTIONS: Readonly<Record<string, string>> = {
  docs: "Generate or serve the project documentation site",
  login: "Sign in to dbt Platform or view authentication status",
  "login status": "Show dbt Platform authentication status",
  source: "Evaluate configured source freshness",
  state: "Explain decisions from the most recent dbt State log",
  system: "Manage supported ADBC warehouse drivers",
  completions: "Generate shell completion scripts",
};

function helpOptionLines(): string[] {
  const options = HELP_TEXT.split("\nOptions:\n")[1] ?? "";
  return options.split("\n").filter((line) => line.trim().length > 0);
}

function optionNamesInHelpLine(line: string): string[] {
  return line.match(/--[a-z0-9][a-z0-9-]*|-[A-Za-z]/g) ?? [];
}

function commandHelpDescription(command: string): string {
  const manual = COMMAND_HELP_DESCRIPTIONS[command];
  if (manual) return manual;
  const commandSection = HELP_TEXT.split("\n\nOptions:\n")[0] ?? "";
  for (const line of commandSection.split("\n")) {
    const trimmed = line.trim();
    const separator = trimmed.search(/\s{2,}/);
    if (separator < 0) continue;
    const label = trimmed.slice(0, separator).trim();
    const aliases = label.split(",").map((value) => value.trim());
    const matches = label === command || label.startsWith(`${command} `) || aliases.includes(command);
    if (!matches) continue;
    return trimmed.slice(separator).trim();
  }
  return `Options for ${command}`;
}

function normalizeHelpCommand(command: string): string {
  if (command === "fmt") return "format";
  if (command === "ls") return "list";
  return command;
}

export function commandHelpText(command: string, positional: readonly string[] = []): string {
  const input =
    command === "help"
      ? [...positional]
      : [command, ...(["docs", "login", "source", "state", "system"].includes(command) && positional[0] ? [positional[0]] : [])];
  if (input.length === 0) return HELP_TEXT;
  if (input.length > 2) throw new DbtError("Command help accepts a command and at most one subcommand", { code: "CLI_USAGE" });

  const root = normalizeHelpCommand(input[0] ?? "");
  const validSubcommands: Readonly<Record<string, readonly string[]>> = {
    docs: ["generate", "serve"],
    login: ["status"],
    source: ["freshness"],
    state: ["explain"],
    system: ["install-drivers"],
  };
  const subcommand = input[1];
  const subcommands = Object.hasOwn(validSubcommands, root) ? validSubcommands[root] : undefined;
  if (subcommand !== undefined && subcommands && !subcommands.includes(subcommand)) {
    throw new DbtError(`Unknown ${root} command ${JSON.stringify(subcommand)}`, { code: "CLI_USAGE" });
  }
  const target = subcommand !== undefined && subcommands?.includes(subcommand) ? `${root} ${subcommand}` : root;
  const optionKeys = Object.hasOwn(COMMAND_HELP_OPTIONS, target) ? COMMAND_HELP_OPTIONS[target] : undefined;
  const usage = Object.hasOwn(COMMAND_HELP_USAGE, target) ? COMMAND_HELP_USAGE[target] : undefined;
  if (!optionKeys || !usage) throw new DbtError(`Unknown command ${JSON.stringify(input.join(" "))}`, { code: "CLI_USAGE" });

  const shared = new Set<string>(SHARED_HELP_OPTIONS);
  const specific = new Set(optionKeys.filter((option) => !shared.has(option)));
  const lines = helpOptionLines();
  const sharedLines = lines.filter((line) => optionNamesInHelpLine(line).some((option) => shared.has(option)));
  const specificLines = lines.filter((line) => optionNamesInHelpLine(line).some((option) => specific.has(option)));
  const description = commandHelpDescription(target);
  const optionSection = [...sharedLines, ...specificLines];
  return [
    `${dbtName}\n\nUsage: ${usage.replace(/^dbt /, dbtName + " ")}\n\n${description}.`,
    ...(optionSection.length === 0 ? [] : ["\nOptions:", ...optionSection]),
    "\nUse `" + dbtName + " --help` to list all commands and shared options.",
  ].join("\n");
}

export const COMPLETION_SHELLS = ["bash", "elvish", "fish", "powershell", "zsh"] as const;

const COMPLETION_COMMANDS = [
  "init",
  "login",
  "state",
  "deps",
  "clone",
  "debug",
  "parse",
  "compile",
  "run",
  "build",
  "check",
  "test",
  "retry",
  "run-operation",
  "docs",
  "freshness",
  "show",
  "source",
  "list",
  "ls",
  "seed",
  "snapshot",
  "system",
  "clean",
  "format",
  "fmt",
  "lint",
  "lsp",
  "man",
  "completions",
  "help",
  "sl",
  "mf",
];
const COMPLETION_SUBCOMMANDS: Record<string, string[]> = {
  login: ["status"],
  state: ["explain"],
  docs: ["generate", "serve"],
  source: ["freshness"],
  system: ["install-drivers"],
  sl: ["query", "list", "validate", "validate-configs", "health-checks", "tutorial"],
  mf: ["query", "list", "validate", "validate-configs", "health-checks", "tutorial"],
};
const COMPLETION_OPTIONS = [
  ...new Set([...VALUE_OPTIONS.keys(), ...[...HELP_TEXT.matchAll(/--[a-z0-9][a-z0-9-]*|-[A-Za-z]/g)].map((match) => match[0]!)]),
].filter((option) => option !== "--schema" && option !== "--pre-schema");
const COMPLETION_VALUE_OPTIONS = new Set(VALUE_OPTIONS.keys());

function shellWords(values: string[], quote: (value: string) => string): string {
  return values.map(quote).join(" ");
}

function bashCompletions(): string {
  const roots = shellWords(COMPLETION_COMMANDS, (value) => value);
  const options = shellWords(COMPLETION_OPTIONS, (value) => value);
  const nested = Object.entries(COMPLETION_SUBCOMMANDS)
    .map(([command, values]) => `${command}) words="${shellWords(values, (value) => value)}" ;;`)
    .join("\n    ");
  return `# dbt shell completions for bash
_dbt_typescript_completions() {
  local current words
  current="\${COMP_WORDS[COMP_CWORD]}"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    words="${roots}"
  elif [[ \${COMP_CWORD} -eq 2 ]]; then
    case "\${COMP_WORDS[1]}" in
    ${nested}
      *) words="${options}" ;;
    esac
  else
    words="${options}"
  fi
  COMPREPLY=( $(compgen -W "$words" -- "$current") )
}
complete -F _dbt_typescript_completions dbt dbt-ts dbt-typescript
`;
}

function zshCompletions(): string {
  const roots = shellWords(COMPLETION_COMMANDS, (value) => `'${value}'`);
  const options = shellWords(COMPLETION_OPTIONS, (value) => `'${value}'`);
  const nested = Object.entries(COMPLETION_SUBCOMMANDS)
    .map(([command, values]) => `${command}) candidates=(${shellWords(values, (value) => `'${value}'`)}) ;;`)
    .join("\n      ");
  return `#compdef dbt dbt-ts dbt-typescript
_dbt_typescript_completions() {
  local -a candidates
  if (( CURRENT == 2 )); then
    candidates=(${roots})
    _describe 'dbt command' candidates
  elif (( CURRENT == 3 )); then
    case $words[2] in
      ${nested}
      *) candidates=(${options}) ;;
    esac
    _describe 'dbt command or option' candidates
  else
    candidates=(${options})
    _describe 'dbt option' candidates
  fi
}
compdef _dbt_typescript_completions dbt dbt-ts dbt-typescript
`;
}

function fishCompletions(): string {
  const programs = ["dbt", "dbt-ts", "dbt-typescript"];
  const lines: string[] = ["# dbt shell completions for fish"];
  for (const program of programs) {
    lines.push(`complete -c ${program} -f -n '__fish_use_subcommand' -a '${COMPLETION_COMMANDS.join(" ")}'`);
    for (const [command, subcommands] of Object.entries(COMPLETION_SUBCOMMANDS)) {
      lines.push(`complete -c ${program} -f -n '__fish_seen_subcommand_from ${command}' -a '${subcommands.join(" ")}'`);
    }
    for (const option of COMPLETION_OPTIONS) {
      if (option.startsWith("--")) {
        const takesValue = COMPLETION_VALUE_OPTIONS.has(option);
        lines.push(`complete -c ${program} -f -l ${option.slice(2)}${takesValue ? " -r" : ""}`);
      } else if (option.startsWith("-") && option.length === 2) {
        const takesValue = COMPLETION_VALUE_OPTIONS.has(option);
        lines.push(`complete -c ${program} -f -s ${option.slice(1)}${takesValue ? " -r" : ""}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

function powershellCompletions(): string {
  const roots = COMPLETION_COMMANDS.map((value) => `'${value}'`).join(", ");
  const options = COMPLETION_OPTIONS.map((value) => `'${value}'`).join(", ");
  const nested = Object.entries(COMPLETION_SUBCOMMANDS)
    .map(([command, values]) => `    '${command}' { $candidates = @(${values.map((value) => `'${value}'`).join(", ")}) }`)
    .join("\n");
  return `# dbt shell completions for PowerShell
Register-ArgumentCompleter -Native -CommandName dbt,dbt-ts,dbt-typescript -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $elements = $commandAst.CommandElements
  $candidates = @(${roots})
  if ($elements.Count -gt 1) {
    $command = $elements[1].Value
    switch ($command) {
${nested}
      default {
        if ($command.StartsWith('-') -or $command -in @(${COMPLETION_COMMANDS.map((value) => `'${value}'`).join(", ")})) {
          $candidates = @(${options})
        }
      }
    }
  }
  $candidates | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`;
}

function elvishCompletions(): string {
  const roots = shellWords(COMPLETION_COMMANDS, (value) => value);
  const options = shellWords(COMPLETION_OPTIONS, (value) => value);
  const nested = Object.entries(COMPLETION_SUBCOMMANDS)
    .filter(([command]) => command !== "state")
    .map(([command, values]) => `    } elif (== $args[1] ${command}) {\n      put ${shellWords(values, (value) => value)}\n`)
    .join("");
  return `# dbt shell completions for Elvish
var dbt-completer = {|@args|
  var n = (count $args)
  if (== $n 2) {
    put ${roots}
  } elif (== $n 3) {
    if (== $args[1] state) {
      put explain
${nested}    } else {
      put ${options}
    }
  } else {
    put ${options}
  }
}
set edit:completion:arg-completer[dbt] = $dbt-completer
set edit:completion:arg-completer[dbt-ts] = $dbt-completer
set edit:completion:arg-completer[dbt-typescript] = $dbt-completer
`;
}

export function generateShellCompletions(shell: string): string | undefined {
  switch (shell) {
    case "bash":
      return bashCompletions();
    case "elvish":
      return elvishCompletions();
    case "fish":
      return fishCompletions();
    case "powershell":
      return powershellCompletions();
    case "zsh":
      return zshCompletions();
    default:
      return undefined;
  }
}
