import { dbtConsole } from "../core/logging.js";
import { dbtName, mfName } from "../cli/command-name.js";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import { createAdapterForProfile } from "../adapter/registry.js";
import { DbtError } from "../core/errors.js";
import { yamlToJS } from "../core/yaml.js";
import type { DbtAdapter, DbtProfile, DbtProject, QueryResult, SemanticModelDefinition } from "../core/types.js";
import { loadProfile } from "../config/profile.js";
import { checkDbtVersionRequirements, loadProject, projectQuotingPolicyForAdapter } from "../config/project.js";
import { loadUserSettingsFlags } from "../config/user-settings.js";
import { ENGINE_VERSION } from "../core/version.js";
import { redactDbtSecretData, redactDbtSecretValues } from "../config/environment.js";
import { discoverProject } from "../project/discover.js";
import type { DiscoveredProject } from "../project/discover.js";
import { findSavedQuery, metricFlowCatalog, planDimensionValuesQuery, planMetricFlowQuery, savedQueryRequest } from "./planner.js";
import type { MetricFlowQueryRequest } from "./planner.js";

interface MetricFlowArguments {
  command: string;
  resource?: string;
  metrics: string[];
  groupBy: string[];
  where: string[];
  orderBy: string[];
  savedQuery?: string;
  dimension?: string;
  metricName?: string;
  search?: string;
  startTime?: string;
  endTime?: string;
  limit?: number;
  output?: "table" | "json" | "csv";
  csvFile?: string;
  projectDirectory?: string;
  profilesDirectory?: string;
  profileName?: string;
  targetName?: string;
  threads?: number;
  variables?: Record<string, unknown>;
  noVersionCheck?: boolean;
  versionCheck?: boolean;
  userSettingsFlags?: Record<string, unknown>;
  compile: boolean;
  showDataflowPlan: boolean;
  showSqlDescriptions: boolean;
  showAllDimensions: boolean;
  showExports: boolean;
  showParameters: boolean;
  decimals?: number;
  help: boolean;
  version: boolean;
}

interface MetricFlowContext {
  project: DbtProject;
  discovered: DiscoveredProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
}

const MF_HELP = `MetricFlow

Usage: ${mfName} <command> [options]
       ${dbtName} mf <command> [options]
       ${dbtName} sl <command> [options]

Commands:
  query                 Query semantic metrics
  list metrics          List metrics in the project
  list dimensions       List dimensions available to metrics
  list entities         List entities available to metrics
  list saved-queries    List saved queries in the project
  list dimension-values List values using --dimension and --metrics
  validate             Validate semantic models, metrics, and saved queries
  validate-configs      Parse semantic models, metrics, and saved queries
  health-checks         Check the configured warehouse connection
  tutorial              Display a short query example

Examples:
  ${mfName} list metrics
  ${mfName} query --metrics revenue --group-by metric_time__month --compile

Query options:
  --metrics <names>       Comma-separated metric names
  --group-by <names>      Comma-separated dimensions, such as metric_time__month
  --saved-query <name>    Use a saved query definition
  --where <expression>    Filter with Dimension(), TimeDimension(), Entity(), or Metric(); repeatable
  --start-time <time>     Inclusive aggregation-time boundary
  --end-time <time>       Inclusive aggregation-time boundary
  --order-by <fields>     Comma-separated fields; prefix a field with - for descending
  --limit <count>         Maximum number of rows
  --csv <filename>         Write comma-separated output to a file
  --output <format>       table, json, or csv
  --compile, --explain    Print the planned SQL without executing it
  --show-dataflow-plan    Print the metric-to-model plan
  --show-sql-descriptions Display metric and dimension descriptions
  --dimension <name>      Dimension to query with list dimension-values
  --search <text>         Filter list metrics by a search term
  --show-all-dimensions   Include every dimension in list metrics output
  --show-exports          Include saved-query exports in list saved-queries
  --show-parameters       Include query parameters in list saved-queries
  --decimals <count>      Round numeric results to this many decimal places

Project options:
  --project-dir <path>    Project directory
  --profiles-dir <path>   Directory containing profiles.yml
  --profile <name>        Profile to load
  --target <name>         Connection target
  --threads <count>       Maximum concurrent warehouse work
  --vars <yaml>           Project variables as a YAML mapping
  --version-check         Check project and package dbt version compatibility
  --no-version-check      Skip project and package dbt version compatibility checks
  -h, --help              Display this help
  -V, --version           Print the MetricFlow version`;

function splitNames(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseMapping(value: string, option: string): Record<string, unknown> {
  const document = parseDocument(value, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0)
    throw new DbtError(`Invalid YAML passed to ${option}: ${document.errors.map((error) => error.message).join("; ")}`, { code: "CLI_USAGE" });
  const parsed = yamlToJS(() => document.toJS(), { code: "CLI_USAGE" });
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new DbtError(`${option} must be a YAML mapping`, { code: "CLI_USAGE" });
  return parsed as Record<string, unknown>;
}

function parseArguments(argv: string[]): MetricFlowArguments {
  const leadingHelp = argv[0] === "--help" || argv[0] === "-h";
  const leadingVersion = argv[0] === "--version" || argv[0] === "-V";
  const command = leadingHelp || leadingVersion ? "help" : (argv[0] ?? "help");
  const resource = command === "list" ? (argv[1] === "--help" || argv[1] === "-h" ? "metrics" : (argv[1] ?? "metrics")) : undefined;
  const optionStart = command === "list" ? (argv[1] === "--help" || argv[1] === "-h" ? 1 : 2) : 1;
  const output: MetricFlowArguments = {
    command,
    ...(resource === undefined ? {} : { resource }),
    metrics: [],
    groupBy: [],
    where: [],
    orderBy: [],
    compile: false,
    showDataflowPlan: false,
    showSqlDescriptions: false,
    showAllDimensions: false,
    showExports: false,
    showParameters: false,
    help: false,
    version: leadingVersion,
  };
  if (leadingHelp || argv[1] === "--help" || (argv[1] === "-h" && command === "list")) output.help = true;
  const aliases = new Map<string, keyof MetricFlowArguments>([
    ["--project-dir", "projectDirectory"],
    ["-p", "projectDirectory"],
    ["--profiles-dir", "profilesDirectory"],
    ["--profile", "profileName"],
    ["--target", "targetName"],
    ["--threads", "threads"],
    ["--saved-query", "savedQuery"],
    ["--dimension", "dimension"],
    ["--search", "search"],
    ["--start-time", "startTime"],
    ["--end-time", "endTime"],
    ["--limit", "limit"],
    ["--output", "output"],
    ["--decimals", "decimals"],
  ]);

  for (let index = optionStart; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === "--version-check") {
      output.versionCheck = true;
      output.noVersionCheck = false;
      continue;
    }
    if (argument === "--no-version-check") {
      output.versionCheck = false;
      output.noVersionCheck = true;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      output.help = true;
      continue;
    }
    if (argument === "--compile" || argument === "--explain") {
      output.compile = true;
      continue;
    }
    if (argument === "--show-dataflow-plan") {
      output.showDataflowPlan = true;
      continue;
    }
    if (argument === "--show-sql-descriptions") {
      output.showSqlDescriptions = true;
      continue;
    }
    if (argument === "--show-all-dimensions") {
      output.showAllDimensions = true;
      continue;
    }
    if (argument === "--show-exports") {
      output.showExports = true;
      continue;
    }
    if (argument === "--show-parameters") {
      output.showParameters = true;
      continue;
    }

    const csvEquals = argument.startsWith("--csv=") ? argument.slice("--csv=".length) : undefined;
    if (argument === "--csv" || csvEquals !== undefined) {
      const fileName = csvEquals ?? argv[++index];
      if (!fileName || fileName.startsWith("-")) throw new DbtError("Option --csv requires an output filename", { code: "CLI_USAGE" });
      output.csvFile = fileName;
      output.output = "csv";
      continue;
    }

    const equals = argument.indexOf("=");
    const option = equals > 0 ? argument.slice(0, equals) : argument;
    const inlineValue = equals > 0 ? argument.slice(equals + 1) : undefined;
    if (option === "--metrics" || option === "--group-by" || option === "--order-by") {
      const value = inlineValue ?? argv[++index];
      if (!value || value.startsWith("-")) throw new DbtError(`Option ${option} requires a value`, { code: "CLI_USAGE" });
      const names = splitNames(value);
      if (option === "--metrics") output.metrics.push(...names);
      else if (option === "--group-by") output.groupBy.push(...names);
      else output.orderBy.push(...names);
      continue;
    }
    if (option === "--where") {
      const value = inlineValue ?? argv[++index];
      if (!value || value.startsWith("--")) throw new DbtError("Option --where requires a value", { code: "CLI_USAGE" });
      output.where.push(value);
      continue;
    }
    if (argument !== undefined && !argument.startsWith("-")) {
      if (command === "list" && resource === "metrics" && output.metricName === undefined) {
        output.metricName = argument;
        continue;
      }
      throw new DbtError(`Unexpected MetricFlow argument ${JSON.stringify(argument)}`, { code: "CLI_USAGE" });
    }
    if (option === "--vars") {
      const value = inlineValue ?? argv[++index];
      if (!value || value.startsWith("--")) throw new DbtError("Option --vars requires a value", { code: "CLI_USAGE" });
      output.variables = parseMapping(value, "--vars");
      continue;
    }
    const key = aliases.get(option);
    if (!key) throw new DbtError(`Unknown MetricFlow option ${option}`, { code: "CLI_USAGE" });
    const value = inlineValue ?? argv[++index];
    if (!value || value.startsWith("-")) throw new DbtError(`Option ${option} requires a value`, { code: "CLI_USAGE" });
    if (key === "threads") {
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw new DbtError("--threads must be a non-negative integer", { code: "CLI_USAGE" });
      output.threads = parsed;
    } else if (key === "limit" || key === "decimals") {
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || (key === "decimals" && parsed > 15))
        throw new DbtError(`--${key} must be a non-negative integer${key === "decimals" ? " no greater than 15" : ""}`, { code: "CLI_USAGE" });
      output[key] = parsed;
    } else if (key === "output") {
      if (value !== "table" && value !== "json" && value !== "csv") throw new DbtError("--output must be table, json, or csv", { code: "CLI_USAGE" });
      output.output = value;
    } else {
      (output as unknown as Record<string, unknown>)[key] = value;
    }
  }

  const validCommands = new Set(["help", "query", "list", "validate", "validate-configs", "health-checks", "tutorial"]);
  if (!validCommands.has(command)) throw new DbtError(`Unknown MetricFlow command ${JSON.stringify(command)}`, { code: "CLI_USAGE" });
  if (command === "list" && !["metrics", "dimensions", "entities", "saved-queries", "dimension-values"].includes(resource ?? "")) {
    throw new DbtError(`Unknown MetricFlow list resource ${JSON.stringify(resource)}`, { code: "CLI_USAGE" });
  }
  if (output.help || output.version) return output;
  const isQuery = command === "query";
  const isDimensionValues = command === "list" && resource === "dimension-values";
  const isMetricList = command === "list" && resource === "metrics";
  const isList = command === "list";
  if (output.metrics.length > 0 && !isQuery && !isList) throw new DbtError("--metrics is supported by query and list commands", { code: "CLI_USAGE" });
  if (isQuery && output.metrics.length === 0 && output.savedQuery === undefined)
    throw new DbtError("query requires --metrics or --saved-query", { code: "CLI_USAGE" });
  if (isDimensionValues && output.metrics.length === 0) throw new DbtError("list dimension-values requires --metrics", { code: "CLI_USAGE" });
  if (isDimensionValues && output.dimension === undefined) throw new DbtError("list dimension-values requires --dimension", { code: "CLI_USAGE" });
  if (output.savedQuery !== undefined && !isQuery) throw new DbtError("--saved-query is supported by query", { code: "CLI_USAGE" });
  if ((output.groupBy.length > 0 || output.orderBy.length > 0 || output.limit !== undefined || output.decimals !== undefined) && !isQuery) {
    throw new DbtError("--group-by, --order-by, --limit, and --decimals are supported by query", { code: "CLI_USAGE" });
  }
  if (output.where.length > 0 && !isQuery && !isDimensionValues)
    throw new DbtError("--where is supported by query and list dimension-values", { code: "CLI_USAGE" });
  if ((output.startTime !== undefined || output.endTime !== undefined) && !isQuery && !isDimensionValues) {
    throw new DbtError("--start-time and --end-time are supported by query and list dimension-values", { code: "CLI_USAGE" });
  }
  if (output.dimension !== undefined && !isDimensionValues) throw new DbtError("--dimension is supported by list dimension-values", { code: "CLI_USAGE" });
  if ((output.search !== undefined || output.showAllDimensions) && !isMetricList) {
    throw new DbtError("--search and --show-all-dimensions are supported by list metrics", { code: "CLI_USAGE" });
  }
  if ((output.showExports || output.showParameters) && !(isList && resource === "saved-queries")) {
    throw new DbtError("--show-exports and --show-parameters are supported by list saved-queries", { code: "CLI_USAGE" });
  }
  if ((output.showDataflowPlan && !isQuery) || (output.showSqlDescriptions && !isQuery)) {
    throw new DbtError("--show-dataflow-plan and --show-sql-descriptions are supported by query", { code: "CLI_USAGE" });
  }
  if (output.compile && !isQuery && !isDimensionValues) {
    throw new DbtError("--compile and --explain are supported by query and list dimension-values", { code: "CLI_USAGE" });
  }
  if ((output.csvFile !== undefined || output.output !== undefined) && !isQuery && !isDimensionValues) {
    throw new DbtError("CSV and output-format options are supported by query and list dimension-values", { code: "CLI_USAGE" });
  }
  if (output.csvFile !== undefined && output.output !== "csv")
    throw new DbtError("--csv cannot be combined with a non-CSV --output format", { code: "CLI_USAGE" });
  if ((output.compile || output.showDataflowPlan || output.showSqlDescriptions) && (output.csvFile !== undefined || output.output !== undefined)) {
    throw new DbtError("SQL display options cannot be combined with result output options", { code: "CLI_USAGE" });
  }
  return output;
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

async function contextFor(args: MetricFlowArguments, needsAdapter: boolean): Promise<MetricFlowContext> {
  const projectOptions = args.variables ? { variables: args.variables } : {};
  const preliminaryProject = await loadProject(args.projectDirectory, {
    ...projectOptions,
    deferTarget: true,
    deferUnknownProjectFlags: true,
  });
  let profile: DbtProfile | undefined;
  try {
    profile = await loadProfile(preliminaryProject, {
      ...(args.profilesDirectory ? { profilesDirectory: args.profilesDirectory } : {}),
      ...(args.profileName ? { profileName: args.profileName } : {}),
      ...(args.targetName ? { targetName: args.targetName } : {}),
      ...(args.threads === undefined ? {} : { threads: args.threads }),
      ...(args.variables ? { variables: args.variables } : {}),
    });
  } catch (error) {
    const noProfile = error instanceof DbtError && (error.code === "PROFILES_NOT_FOUND" || error.code === "PROFILE_NOT_FOUND");
    if (needsAdapter || !noProfile) throw error;
  }
  if (needsAdapter && !profile) throw new DbtError("This MetricFlow command requires a profiles.yml connection target", { code: "PROFILES_NOT_FOUND" });
  const configuredAdapter = profile ? await createAdapterForProfile(profile, { baseDirectory: preliminaryProject.root }) : undefined;
  const project = profile
    ? await loadProject(args.projectDirectory, {
        ...projectOptions,
        target: targetContext(profile),
        ...(configuredAdapter?.projectFlagTypes ? { projectFlagTypes: configuredAdapter.projectFlagTypes } : {}),
      })
    : await loadProject(args.projectDirectory, { ...projectOptions, deferTarget: true });
  configuredAdapter?.setProjectQuotingPolicy?.(
    projectQuotingPolicyForAdapter(project.config, configuredAdapter.type, profile?.defaultAdapterType ?? profile?.adapterType ?? configuredAdapter.type),
  );
  const discovered = await discoverProject(project, {
    ...(profile ? { schema: profile.schema, database: profile.database, targetName: profile.targetName, target: targetContext(profile) } : {}),
    ...(configuredAdapter?.projectFlagTypes ? { projectFlagTypes: configuredAdapter.projectFlagTypes } : {}),
    ...(args.variables ? { variables: args.variables } : {}),
  });
  checkDbtVersionRequirements(discovered.resourceProjects, {
    ...(args.noVersionCheck === undefined ? {} : { noVersionCheck: args.noVersionCheck }),
    ...(args.versionCheck === undefined ? {} : { versionCheck: args.versionCheck }),
    ...(args.userSettingsFlags === undefined ? {} : { userSettingsFlags: args.userSettingsFlags }),
  });
  const adapter = needsAdapter ? configuredAdapter : undefined;
  if (needsAdapter && !adapter)
    throw new DbtError(`No adapter is registered for ${profile?.adapterType ?? "the selected target"}`, { code: "ADAPTER_NOT_FOUND" });
  return { project, discovered, ...(profile ? { profile } : {}), ...(adapter ? { adapter } : {}) };
}

function valueForOutput(value: unknown, decimals?: number): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number" && decimals !== undefined && Number.isFinite(value)) return Number(value.toFixed(decimals));
  return value;
}

function resultRows(result: QueryResult, decimals?: number): Array<Record<string, unknown>> {
  return result.rows.map((row) => Object.fromEntries(result.columns.map((column, index) => [column, valueForOutput(row[index], decimals)])));
}

function csvValue(value: unknown): string {
  const content = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(content) ? `"${content.replaceAll('"', '""')}"` : content;
}

async function printResult(result: QueryResult, output: MetricFlowArguments["output"], decimals?: number, csvFile?: string): Promise<void> {
  const rows = redactDbtSecretData(resultRows(result, decimals)) as Array<Record<string, unknown>>;
  const columns = result.columns.map((column) => redactDbtSecretValues(column));
  if (csvFile) {
    const csv = [columns.map(csvValue).join(","), ...rows.map((row) => columns.map((column) => csvValue(row[column])).join(","))].join("\n");
    await writeFile(path.resolve(csvFile), `${csv}\n`, "utf8");
    dbtConsole.log(redactDbtSecretValues(`Successfully wrote query output to ${csvFile}`));
    return;
  }
  if (output === "json") {
    dbtConsole.log(JSON.stringify(rows, null, 2));
  } else if (output === "csv") {
    dbtConsole.log(columns.map(csvValue).join(","));
    for (const row of rows) dbtConsole.log(columns.map((column) => csvValue(row[column])).join(","));
  } else if (rows.length === 0) {
    dbtConsole.log("(no rows)");
  } else {
    dbtConsole.table(rows);
  }
}

function metricDescriptionRows(discovered: DiscoveredProject, metricNames: string[], groupBy: string[]): Array<{ field: string; description: string }> {
  const catalog = metricFlowCatalog(discovered, metricNames);
  const metrics = catalog.metrics.flatMap((metric) =>
    metricNames.length === 0 || metricNames.some((name) => name.endsWith(`.${metric.name}`) || name === metric.name)
      ? [{ field: metric.name, description: metric.description }]
      : [],
  );
  const dimensions = catalog.semanticModels.flatMap((model) =>
    model.dimensions.flatMap((dimension) => {
      const name = typeof dimension.name === "string" ? dimension.name : "";
      if (!name || (groupBy.length > 0 && !groupBy.some((group) => group.endsWith(name)))) return [];
      return [{ field: name, description: typeof dimension.description === "string" ? dimension.description : "" }];
    }),
  );
  return [...metrics, ...dimensions].filter((entry) => entry.description.length > 0);
}

function semanticModelsForMetric(metric: DiscoveredProject["metrics"][number], discovered: DiscoveredProject): SemanticModelDefinition[] {
  return metricFlowCatalog(discovered, [`${metric.packageName}.${metric.name}`]).semanticModels;
}

function dimensionsForModels(models: SemanticModelDefinition[]): Array<{ name: string; type: string; description: string }> {
  const dimensions = new Map<string, { name: string; type: string; description: string }>();
  for (const model of models) {
    for (const dimension of model.dimensions) {
      const dimensionName = typeof dimension.name === "string" ? dimension.name : "";
      if (!dimensionName) continue;
      const entityMapping =
        typeof dimension.entity === "object" && dimension.entity !== null && !Array.isArray(dimension.entity)
          ? (dimension.entity as Record<string, unknown>)
          : {};
      const primaryEntity = model.primaryEntity ?? model.entities.find((entity) => entity.type === "primary")?.name;
      const entityName =
        typeof dimension.entity === "string"
          ? dimension.entity
          : typeof entityMapping.name === "string"
            ? entityMapping.name
            : typeof primaryEntity === "string"
              ? primaryEntity
              : undefined;
      const name =
        dimensionName === "metric_time" || dimensionName === model.aggTimeDimension
          ? "metric_time"
          : entityName
            ? `${entityName}__${dimensionName}`
            : dimensionName;
      dimensions.set(name, {
        name,
        type: typeof dimension.type === "string" ? dimension.type : "categorical",
        description: typeof dimension.description === "string" ? dimension.description : "",
      });
    }
  }
  return [...dimensions.values()];
}

function entitiesForModels(models: SemanticModelDefinition[]): Array<{ name: string; type: string; description: string }> {
  const entities = new Map<string, { name: string; type: string; description: string }>();
  for (const model of models) {
    for (const entity of model.entities) {
      const name = typeof entity.name === "string" ? entity.name : "";
      if (!name) continue;
      entities.set(name, {
        name,
        type: typeof entity.type === "string" ? entity.type : "foreign",
        description: typeof entity.description === "string" ? entity.description : "",
      });
    }
  }
  return [...entities.values()];
}

function commonResources<T extends { name: string }>(groups: T[][]): T[] {
  if (groups.length === 0) return [];
  const followingNames = groups.slice(1).map((group) => new Set(group.map((entry) => entry.name)));
  return groups[0]!.filter((entry) => followingNames.every((names) => names.has(entry.name)));
}

function listCatalog(args: MetricFlowArguments, discovered: DiscoveredProject): number {
  const metricNames = [...args.metrics, ...(args.metricName ? [args.metricName] : [])];
  if (args.resource === "saved-queries") {
    const nameCounts = new Map<string, number>();
    for (const query of discovered.savedQueries) nameCounts.set(query.name, (nameCounts.get(query.name) ?? 0) + 1);
    dbtConsole.table(
      redactDbtSecretData(
        discovered.savedQueries.map((query) => ({
          name: nameCounts.get(query.name) === 1 ? query.name : `${query.packageName}.${query.name}`,
          metrics: query.metricNames.join(", "),
          description: query.description,
          ...(args.showExports ? { exports: query.exports.map((entry) => entry.name).join(", ") } : {}),
          ...(args.showParameters ? { parameters: JSON.stringify(query.queryParams) } : {}),
        })),
      ),
    );
    return 0;
  }
  const selected = metricFlowCatalog(discovered, metricNames);
  if (args.resource === "metrics") {
    const search = args.search?.toLocaleLowerCase();
    const metrics = selected.metrics.filter((metric) => !search || `${metric.name} ${metric.description}`.toLocaleLowerCase().includes(search));
    dbtConsole.table(
      redactDbtSecretData(
        metrics.map((metric) => {
          const dimensions = dimensionsForModels(semanticModelsForMetric(metric, discovered)).map((dimension) => dimension.name);
          return {
            name: metric.name,
            type: metric.type,
            dimensions: args.showAllDimensions ? dimensions.join(", ") : dimensions.slice(0, 5).join(", "),
            description: metric.description,
          };
        }),
      ),
    );
    return 0;
  }
  if (args.resource === "dimensions") {
    const groups =
      metricNames.length > 0
        ? selected.metrics.map((metric) => dimensionsForModels(semanticModelsForMetric(metric, discovered)))
        : [dimensionsForModels(selected.semanticModels)];
    dbtConsole.table(redactDbtSecretData(commonResources(groups)));
    return 0;
  }
  if (args.resource === "entities") {
    const groups =
      metricNames.length > 0
        ? selected.metrics.map((metric) => entitiesForModels(semanticModelsForMetric(metric, discovered)))
        : [entitiesForModels(selected.semanticModels)];
    dbtConsole.table(redactDbtSecretData(commonResources(groups)));
    return 0;
  }
  return 0;
}

function queryRequest(args: MetricFlowArguments, discovered: DiscoveredProject): MetricFlowQueryRequest {
  const overrides: MetricFlowQueryRequest = {
    metrics: args.metrics,
    groupBy: args.groupBy,
    where: args.where,
    orderBy: args.orderBy,
    ...(args.startTime === undefined ? {} : { startTime: args.startTime }),
    ...(args.endTime === undefined ? {} : { endTime: args.endTime }),
    ...(args.limit === undefined ? {} : { limit: args.limit }),
  };
  return args.savedQuery ? savedQueryRequest(findSavedQuery(args.savedQuery, discovered), overrides) : overrides;
}

async function runQuery(args: MetricFlowArguments, context: MetricFlowContext): Promise<number> {
  const adapter = context.adapter;
  const profile = context.profile;
  if (!adapter || !profile) throw new DbtError("MetricFlow query requires a configured adapter", { code: "PROFILE_NOT_FOUND" });
  const request = queryRequest(args, context.discovered);
  const plan = planMetricFlowQuery(request, context.discovered, adapter);
  if (args.showDataflowPlan)
    dbtConsole.log(
      JSON.stringify(
        redactDbtSecretData({ metrics: plan.metrics, group_by: plan.groupBy, source_relation: plan.sourceRelation, dataflow: plan.dataflow }),
        null,
        2,
      ),
    );
  if (args.compile || args.showDataflowPlan || args.showSqlDescriptions) {
    const descriptions = args.showSqlDescriptions ? metricDescriptionRows(context.discovered, request.metrics, request.groupBy) : [];
    const descriptionComments = descriptions.map((entry) => `-- ${entry.field}: ${entry.description.replace(/[\r\n]+/g, " ")}`);
    dbtConsole.log(redactDbtSecretValues([...descriptionComments, plan.sql].join("\n")));
    return 0;
  }
  try {
    await adapter.connect(profile, context.discovered.catalogs);
    const result = await adapter.execute(plan.sql, { fetch: true });
    await printResult(result, args.output, args.decimals, args.csvFile);
  } finally {
    await adapter.close();
  }
  return 0;
}

async function runDimensionValues(args: MetricFlowArguments, context: MetricFlowContext): Promise<number> {
  const adapter = context.adapter;
  const profile = context.profile;
  if (!adapter || !profile) throw new DbtError("Listing dimension values requires a configured adapter", { code: "PROFILE_NOT_FOUND" });
  const dimension = args.dimension;
  if (!dimension) throw new DbtError(`${mfName} list dimension-values requires --dimension`, { code: "CLI_USAGE" });
  const sql = planDimensionValuesQuery(dimension, args.metrics, args.where, context.discovered, adapter, {
    ...(args.startTime === undefined ? {} : { startTime: args.startTime }),
    ...(args.endTime === undefined ? {} : { endTime: args.endTime }),
  });
  if (args.compile) {
    dbtConsole.log(redactDbtSecretValues(sql));
    return 0;
  }
  try {
    await adapter.connect(profile, context.discovered.catalogs);
    await printResult(await adapter.execute(sql, { fetch: true }), args.output, undefined, args.csvFile);
  } finally {
    await adapter.close();
  }
  return 0;
}

async function runHealthChecks(adapter: DbtAdapter, profile: DbtProfile): Promise<number> {
  try {
    await adapter.connect(profile);
    const result = await adapter.execute("SELECT 1 AS metricflow_health_check", { fetch: true });
    if (result.rows.length !== 1 || result.rows[0]?.[0] !== 1)
      throw new DbtError("Warehouse health check returned an unexpected result", { code: "METRICFLOW_HEALTH_CHECK_FAILED" });
    dbtConsole.log(`Connected to ${profile.adapterType}; warehouse query succeeded.`);
  } finally {
    await adapter.close();
  }
  return 0;
}

function savedQueryCount(discovered: DiscoveredProject): number {
  return discovered.savedQueries.length;
}

export async function runMetricFlowCommand(argv: string[]): Promise<number> {
  const args = parseArguments(argv);
  if (args.version) {
    dbtConsole.log(`MetricFlow ${ENGINE_VERSION}`);
    return 0;
  }
  if (args.help || args.command === "help") {
    dbtConsole.log(MF_HELP);
    return 0;
  }
  if (args.command === "tutorial") {
    dbtConsole.log("Query a semantic metric with: dbt sl query --metrics revenue --group-by metric_time__month");
    dbtConsole.log("Add --where \"{{ Dimension('country') }} = 'DE'\" to filter results.");
    return 0;
  }
  args.userSettingsFlags = await loadUserSettingsFlags();
  const needsAdapter = args.command === "query" || args.command === "health-checks" || (args.command === "list" && args.resource === "dimension-values");
  const context = await contextFor(args, needsAdapter);
  if (args.command === "validate" || args.command === "validate-configs") {
    dbtConsole.log(
      `Validated ${context.discovered.semanticModels.length} semantic models, ${context.discovered.metrics.length} metrics, and ${savedQueryCount(context.discovered)} saved queries.`,
    );
    return 0;
  }
  if (args.command === "health-checks") {
    if (!context.adapter || !context.profile) throw new DbtError("health-checks requires a configured adapter", { code: "PROFILE_NOT_FOUND" });
    return runHealthChecks(context.adapter, context.profile);
  }
  if (args.command === "list") {
    if (args.resource === "dimension-values") return runDimensionValues(args, context);
    return listCatalog(args, context.discovered);
  }
  if (args.command === "query") return runQuery(args, context);
  throw new DbtError(`MetricFlow command ${args.command} is not available`, { code: "CLI_USAGE" });
}
