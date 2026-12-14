import { access, readFile } from "node:fs/promises";
import path from "node:path";
import nunjucks from "nunjucks";
import semver from "semver";
import { parseDocument } from "yaml";
import { DbtError } from "../core/errors.js";
import { installJinjaExtensions } from "../core/jinja-extensions.js";
import { jinjaTojsonFilter } from "../core/jinja-serialization.js";
import { parsePythonLiteral, pythonBooleanValue, pythonNumberValue } from "../core/python-literal.js";
import { installNativeJinjaCaptureFilter, renderNativeJinjaExpression } from "../core/jinja-native.js";
import { isDbtSecretEnvironmentVariable } from "./environment.js";
import { DBT_VERSION } from "../core/version.js";
import { validateSyncConfig } from "../core/schema-refresh-interval.js";
import { emitDbtWarningOnce, validateWarnErrorOptions } from "../core/warnings.js";
import { yamlToJS } from "../core/yaml.js";
import type { DbtProject, DbtProjectConfig, DbtProjectFlagType } from "../core/types.js";

const DEFAULT_PATHS = {
  modelPaths: ["models"],
  seedPaths: ["seeds"],
  testPaths: ["tests"],
  macroPaths: ["macros"],
  analysisPaths: ["analyses"],
  snapshotPaths: ["snapshots"],
  functionPaths: ["functions"],
  checkPaths: ["checks"],
  docsPaths: ["models"],
  osiPaths: ["osi"],
  assetPaths: [],
  skillPaths: ["skills"],
} as const;

export const PROJECT_CONFIG_KEYS = new Set([
  "name",
  "config-version",
  "version",
  "profile",
  "model-paths",
  "seed-paths",
  "data-paths",
  "test-paths",
  "analysis-paths",
  "macro-paths",
  "snapshot-paths",
  "docs-paths",
  "asset-paths",
  "function-paths",
  "osi-paths",
  "check-paths",
  "skill-paths",
  "packages-install-path",
  "clean-targets",
  "log-path",
  "query-comment",
  "require-dbt-version",
  "flags",
  "dbt-cloud",
  "analyses",
  "exposures",
  "adapters",
  "quoting",
  "sync",
  "metrics",
  "models",
  "seeds",
  "semantic-models",
  "saved-queries",
  "skills",
  "snapshots",
  "sources",
  "checks",
  "tests",
  "data_tests",
  "unit_tests",
  "info_schema",
  "vars",
  "on-run-start",
  "on-run-end",
  "dispatch",
  "restrict-access",
  "functions",
  // These project settings are supported by this engine for existing projects.
  "macros",
  "target-path",
]);

const PROJECT_FLAG_TYPES = new Map<string, DbtProjectFlagType>([
  ...[
    "batch_tests",
    "cache_selected_only",
    "debug",
    "print",
    "quiet",
    "fail_fast",
    "hints_enabled",
    "manage_state",
    "partial_parse",
    "populate_cache",
    "send_anonymous_usage_stats",
    "static_parser",
    "use_colors_file",
    "use_colors",
    "use_experimental_parser",
    "version_check",
    "warn_error",
    "write_json",
    "enable_truthy_nulls_equals_macro",
    "validate_macro_args",
    "require_all_warnings_handled_by_warn_error",
    "require_generic_test_arguments_property",
    "require_unique_project_resource_names",
    "require_ref_searches_node_package_before_root",
    "require_valid_schema_from_generate_schema_name",
    "require_sql_header_in_test_configs",
    "require_corrected_analysis_fqns",
    "require_source_and_semantic_model_names_without_spaces",
    "allow_jinja_file_extensions",
    "latest_version_pointer_enabled_by_default",
    "require_resource_names_without_plus_prefix",
    "use_catalogs_v2",
    "use_v2_empty_sql_rewrite",
    "bigquery_noop_alter_relation_comment",
    "use_managed_iceberg",
    "use_materialization_v2",
    "use_replace_on_for_insert_overwrite",
    "use_describe_as_json_for_relation_metadata",
    "redshift_skip_autocommit_transaction_statements",
    "bigquery_use_batch_source_freshness",
    "bigquery_reject_wildcard_metadata_source_freshness",
    "bigquery_use_standard_sql_for_partitions",
    "snowflake_default_transient_dynamic_tables",
  ].map((name) => [name, "boolean"] as const),
  ["ai_provider", "string-list"],
  ["log_format_file", "string"],
  ["log_format", "string"],
  ["log_level_file", "string"],
  ["log_level", "string"],
  ["log_path", "string"],
  ["printer_width", "integer"],
  ["warn_error_options", "mapping"],
  ["indirect_selection", "indirect-selection"],
]);

const USER_SETTINGS_ONLY_FLAG_TYPES = new Map<string, DbtProjectFlagType>([["introspect", "boolean"]]);

const PROJECT_ONLY_FLAGS = new Set(["use_v2_empty_sql_rewrite"]);
const warnedTargetPathDeprecationProjects = new WeakSet<DbtProject>();
const warnedDataPathDeprecationProjects = new WeakSet<DbtProject>();

export function validateDbtFlags(
  value: unknown,
  configPath: string,
  adapterFlagTypes: Readonly<Record<string, DbtProjectFlagType>> = {},
  deferUnknownProjectFlags = false,
  validation: { sourceName?: string; errorCode?: "INVALID_PROJECT_CONFIG" | "INVALID_USER_SETTINGS" } = {},
): void {
  if (value === undefined) return;
  const sourceName = validation.sourceName ?? "dbt_project.yml";
  const errorCode = validation.errorCode ?? "INVALID_PROJECT_CONFIG";
  const flagsPrefix = sourceName === "dbt_project.yml" ? "flags" : `${sourceName} flags`;
  const flags = objectValue(value, flagsPrefix);
  for (const [name, flagValue] of Object.entries(flags)) {
    if (sourceName === "user_settings.yml" && PROJECT_ONLY_FLAGS.has(name)) {
      throw new DbtError(`flags.${name} must be configured in dbt_project.yml`, { code: errorCode, filePath: configPath });
    }
    const type =
      PROJECT_FLAG_TYPES.get(name) ?? (sourceName === "user_settings.yml" ? USER_SETTINGS_ONLY_FLAG_TYPES.get(name) : undefined) ?? adapterFlagTypes[name];
    if (!type) {
      if (deferUnknownProjectFlags) continue;
      const description = sourceName === "dbt_project.yml" ? "project flag" : "user settings flag";
      throw new DbtError(`Unknown ${description} ${JSON.stringify(name)}`, { code: errorCode, filePath: configPath });
    }
    if (!/^[a-z][a-z0-9_]*$/.test(name) || !["boolean", "string", "string-list", "integer", "mapping", "indirect-selection"].includes(type)) {
      throw new DbtError(`Adapter declared an invalid project flag schema for ${JSON.stringify(name)}`, { code: errorCode, filePath: configPath });
    }
    if (type === "boolean" && typeof flagValue !== "boolean") {
      throw new DbtError(`${flagsPrefix}.${name} must be a boolean`, { code: errorCode, filePath: configPath });
    }
    if (type === "string" && typeof flagValue !== "string") {
      throw new DbtError(`${flagsPrefix}.${name} must be a string`, { code: errorCode, filePath: configPath });
    }
    if (
      type === "string" &&
      (name === "log_format" || name === "log_format_file") &&
      !(name === "log_format" ? ["default", "text", "json", "otel"] : ["default", "text", "json"]).includes(String(flagValue))
    ) {
      throw new DbtError(`${flagsPrefix}.${name} must be ${name === "log_format" ? "default, text, json, or otel" : "default, text, or json"}`, {
        code: errorCode,
        filePath: configPath,
      });
    }
    if (type === "string" && (name === "log_level" || name === "log_level_file") && !["debug", "info", "warn", "error", "none"].includes(String(flagValue))) {
      throw new DbtError(`${flagsPrefix}.${name} must be debug, info, warn, error, or none`, { code: errorCode, filePath: configPath });
    }
    if (
      type === "string-list" &&
      !(name === "ai_provider" && typeof flagValue === "string" && flagValue.trim().length > 0) &&
      (!Array.isArray(flagValue) || flagValue.some((entry) => typeof entry !== "string"))
    ) {
      throw new DbtError(`${flagsPrefix}.${name} must be a list of strings`, { code: errorCode, filePath: configPath });
    }
    if (type === "integer" && (typeof flagValue !== "number" || !Number.isInteger(flagValue))) {
      throw new DbtError(`${flagsPrefix}.${name} must be an integer`, { code: errorCode, filePath: configPath });
    }
    if (type === "mapping") {
      objectValue(flagValue, `${flagsPrefix}.${name}`);
      if (name === "warn_error_options") validateWarnErrorOptions(flagValue, sourceName);
    }
    if (type === "indirect-selection" && !["eager", "cautious", "buildable", "empty"].includes(String(flagValue))) {
      throw new DbtError(`${flagsPrefix}.indirect_selection must be eager, cautious, buildable, or empty`, { code: errorCode, filePath: configPath });
    }
  }
}

function stringValue(value: unknown, fallback: string, key: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length === 0) throw new DbtError(`Expected ${key} to be a non-empty string`, { code: "INVALID_PROJECT_CONFIG" });
  return value;
}

function stringList(value: unknown, fallback: readonly string[], key: string): string[] {
  if (value === undefined) return [...fallback];
  if (typeof value === "string") return [value];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    throw new DbtError(`Expected ${key} to be a string or a list of strings`, { code: "INVALID_PROJECT_CONFIG" });
  }
  return value;
}

function objectValue(value: unknown, key: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`Expected ${key} to be a mapping`, { code: "INVALID_PROJECT_CONFIG" });
  }
  return value as Record<string, unknown>;
}

function projectQuotingBoolean(value: unknown, key: string, configPath: string): boolean | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() === "true";
  throw new DbtError(`${key} must be a boolean, a boolean string, or null`, { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDefinitions(value: Record<string, unknown>): boolean {
  return Object.keys(value).length > 0;
}

function packageVariables(values: Record<string, unknown>, packageName: string): Record<string, unknown> {
  const scoped = values[packageName];
  return isMapping(scoped) ? scoped : {};
}

function contextArgument(args: unknown[], index: number, key: string): { found: boolean; value: unknown } {
  const keywordArguments = args.at(-1);
  if (typeof keywordArguments === "object" && keywordArguments !== null && !Array.isArray(keywordArguments) && Object.hasOwn(keywordArguments, key)) {
    return { found: true, value: (keywordArguments as Record<string, unknown>)[key] };
  }
  return index < args.length ? { found: true, value: args[index] } : { found: false, value: undefined };
}

function projectTemplateEnvironment(
  filePath: string,
  projectName: string,
  fileVariables: Record<string, unknown>,
  cliVariables: Record<string, unknown>,
  target?: Record<string, unknown>,
  deferTarget = false,
  usedEnvVars?: string[],
): nunjucks.Environment {
  const environment = new nunjucks.Environment(null, { autoescape: false, throwOnUndefined: false, noCache: true });
  installJinjaExtensions(environment);
  installNativeJinjaCaptureFilter(environment);
  const missingVariable = (name: string): DbtError =>
    new DbtError(`Required var ${JSON.stringify(name)} was not provided`, { code: "VAR_NOT_FOUND", filePath });
  const booleanValue = (value: unknown): boolean => {
    const converted = pythonBooleanValue(value);
    if (converted !== undefined) return converted;
    throw new DbtError(`Cannot convert ${JSON.stringify(value)} to a boolean`, { code: "INVALID_PROJECT_CONFIG", filePath });
  };
  environment.addFilter("as_bool", booleanValue);
  environment.addFilter("as_number", (value: unknown) => {
    const converted = pythonNumberValue(value);
    if (converted === undefined) throw new DbtError(`Cannot convert ${JSON.stringify(value)} to a number`, { code: "INVALID_PROJECT_CONFIG", filePath });
    return converted;
  });
  environment.addFilter("as_native", (value: unknown) => {
    if (typeof value !== "string") return value;
    const parsed = parsePythonLiteral(value);
    return parsed.parsed ? parsed.value : value;
  });
  environment.addFilter("tojson", (value: unknown, ...arguments_: unknown[]) =>
    jinjaTojsonFilter(value, arguments_, { code: "INVALID_PROJECT_CONFIG", filePath }),
  );
  environment.addGlobal("env_var", (...args: unknown[]) => {
    const name = args[0];
    const fallback = contextArgument(args, 1, "default");
    if (typeof name !== "string") throw new DbtError("env_var() in dbt_project.yml requires a string name", { code: "INVALID_ENV_VAR", filePath });
    if (isDbtSecretEnvironmentVariable(name)) {
      throw new DbtError("Secret environment variables are only available in profiles.yml and package configuration", {
        code: "SECRET_ENV_VAR_NOT_ALLOWED",
        filePath,
      });
    }
    if (usedEnvVars && !usedEnvVars.includes(name)) usedEnvVars.push(name);
    const value = process.env[name];
    if (value !== undefined) return value;
    if (fallback.found && fallback.value !== undefined) return fallback.value;
    throw new DbtError(`Environment variable ${JSON.stringify(name)} was not set`, { code: "MISSING_ENV_VAR", filePath });
  });
  const varFunction = (...args: unknown[]): unknown => {
    const name = args[0];
    const fallback = contextArgument(args, 1, "default");
    if (typeof name !== "string") throw new DbtError("var() in dbt_project.yml requires a string name", { code: "INVALID_VAR", filePath });
    if (Object.hasOwn(cliVariables, name)) return cliVariables[name];
    const scoped = packageVariables(fileVariables, projectName);
    if (Object.hasOwn(scoped, name)) return scoped[name];
    if (Object.hasOwn(fileVariables, name)) return fileVariables[name];
    if (fallback.found) return fallback.value;
    throw missingVariable(name);
  };
  Object.assign(varFunction, {
    has_var: (...args: unknown[]): boolean => {
      const name = args[0];
      if (typeof name !== "string") throw new DbtError("var.has_var() in dbt_project.yml requires a string name", { code: "INVALID_VAR", filePath });
      const scoped = packageVariables(fileVariables, projectName);
      return Object.hasOwn(cliVariables, name) || Object.hasOwn(scoped, name) || Object.hasOwn(fileVariables, name);
    },
  });
  environment.addGlobal("var", varFunction);
  if (target) {
    environment.addGlobal("target", target);
  } else if (deferTarget) {
    environment.addGlobal(
      "target",
      new Proxy(
        {},
        {
          get: (_value, property) => (typeof property === "symbol" ? undefined : `__DBT_TARGET_${String(property)}__`),
        },
      ),
    );
  } else {
    environment.addGlobal(
      "target",
      new Proxy(
        {},
        {
          get: (_value, property) => {
            if (property === "toJSON")
              return () => {
                throw new DbtError("The target Jinja context requires a selected profile target", { code: "TARGET_CONTEXT_NOT_AVAILABLE", filePath });
              };
            throw new DbtError("The target Jinja context requires a selected profile target", { code: "TARGET_CONTEXT_NOT_AVAILABLE", filePath });
          },
        },
      ),
    );
  }
  environment.addGlobal("dbt_version", DBT_VERSION);
  return environment;
}

function renderProjectValue(value: unknown, environment: nunjucks.Environment, filePath: string): unknown {
  if (typeof value === "string" && (value.includes("{{") || value.includes("{%") || value.includes("{#"))) {
    const expression = value.match(/^\s*\{\{\s*([\s\S]*?)\s*\}\}\s*$/);
    try {
      if (expression?.[1] !== undefined) {
        return renderNativeJinjaExpression(environment, expression[1], {});
      }
      return environment.renderString(value, {});
    } catch (error) {
      if (error instanceof DbtError) throw error;
      throw new DbtError(`Could not render dbt_project.yml: ${error instanceof Error ? error.message : String(error)}`, {
        code: "INVALID_PROJECT_CONFIG",
        filePath,
        cause: error,
      });
    }
  }
  if (Array.isArray(value)) return value.map((entry) => renderProjectValue(entry, environment, filePath));
  if (!isMapping(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, renderProjectValue(entry, environment, filePath)]));
}

function renderProjectConfig(value: unknown, environment: nunjucks.Environment, filePath: string, pathParts: string[] = []): unknown {
  if (pathParts.length === 1 && pathParts[0] === "vars") return value;
  if (pathParts.length === 1 && !["models", "seeds", "snapshots"].includes(pathParts[0] ?? "")) return value;
  if (Array.isArray(value)) return value.map((entry) => renderProjectConfig(entry, environment, filePath, pathParts));
  if (!isMapping(value)) return renderProjectValue(value, environment, filePath);
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, renderProjectConfig(entry, environment, filePath, [...pathParts, key])]));
}

async function readProjectVariables(projectRoot: string): Promise<Record<string, unknown>> {
  const filePath = path.join(projectRoot, "vars.yml");
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PROJECT_YAML", filePath });
  }
  const raw = yamlToJS(() => document.toJS(), { code: "INVALID_PROJECT_YAML", filePath });
  if (raw === null || raw === undefined) return {};
  const values = objectValue(raw, "vars.yml");
  return objectValue(values.vars, "vars.yml vars");
}

function dispatchConfigs(value: unknown, configPath: string): Array<{ macroNamespace: string; searchOrder: string[] }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new DbtError("dispatch must be a list", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  return value.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new DbtError("dispatch[" + index + "] must be a mapping", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
    }
    const config = entry as Record<string, unknown>;
    const macroNamespace = config.macro_namespace;
    if (typeof macroNamespace !== "string" || macroNamespace.trim().length === 0) {
      throw new DbtError("dispatch[" + index + "].macro_namespace must be a non-empty string", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
    }
    const searchOrder = config.search_order;
    if (!Array.isArray(searchOrder) || searchOrder.length === 0 || searchOrder.some((name) => typeof name !== "string" || name.trim().length === 0)) {
      throw new DbtError("dispatch[" + index + "].search_order must be a non-empty list of package names", {
        code: "INVALID_PROJECT_CONFIG",
        filePath: configPath,
      });
    }
    return { macroNamespace: macroNamespace.trim(), searchOrder: searchOrder.map((name) => (name as string).trim()) };
  });
}

function validateQueryComment(value: unknown, configPath: string): void {
  if (value === undefined || value === null || typeof value === "string") return;
  if (!isMapping(value)) {
    throw new DbtError("query-comment must be a string, null, or a mapping", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }
  for (const key of Object.keys(value)) {
    if (key !== "comment" && key !== "append" && key !== "job-label") {
      throw new DbtError(`Unexpected query-comment option ${JSON.stringify(key)}`, { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
    }
  }
  if (value.comment !== undefined && typeof value.comment !== "string") {
    throw new DbtError("query-comment.comment must be a string", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }
  if (value.append !== undefined && typeof value.append !== "boolean") {
    throw new DbtError("query-comment.append must be a boolean", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }
  if (value["job-label"] !== undefined && typeof value["job-label"] !== "boolean") {
    throw new DbtError("query-comment.job-label must be a boolean", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }
}

function validateProject(
  raw: unknown,
  configPath: string,
  options: { projectFlagTypes?: Readonly<Record<string, DbtProjectFlagType>>; deferUnknownProjectFlags?: boolean } = {},
): DbtProjectConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DbtError("dbt_project.yml must contain a YAML mapping", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }

  const values = raw as Record<string, unknown>;
  const unexpectedKey = Object.keys(values).find((key) => !PROJECT_CONFIG_KEYS.has(key));
  if (unexpectedKey !== undefined) {
    throw new DbtError(`Unexpected key ${JSON.stringify(unexpectedKey)} in dbt_project.yml`, { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }
  validateDbtFlags(values.flags, configPath, options.projectFlagTypes, options.deferUnknownProjectFlags);
  validateQueryComment(values["query-comment"], configPath);
  const sync = values.sync === undefined || values.sync === null ? undefined : validateSyncConfig(values.sync, "sync");

  if (values["log-path"] !== undefined && values["log-path"] !== null && values["log-path"] !== "logs") {
    throw new DbtError("log-path must be logs", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }

  if (values.tests !== undefined && values.tests !== null && values.data_tests !== undefined && values.data_tests !== null) {
    throw new DbtError("Use either tests or data_tests in dbt_project.yml", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }
  if (values["seed-paths"] !== undefined && values["data-paths"] !== undefined) {
    throw new DbtError("Use either seed-paths or data-paths in dbt_project.yml", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }

  const requireDbtVersionValue = values["require-dbt-version"];
  let requireDbtVersion: string[] | undefined;
  if (requireDbtVersionValue !== undefined) {
    const requirements =
      typeof requireDbtVersionValue === "string" ? [requireDbtVersionValue] : Array.isArray(requireDbtVersionValue) ? requireDbtVersionValue : undefined;
    if (!requirements || requirements.length === 0 || requirements.some((requirement) => typeof requirement !== "string" || requirement.trim().length === 0)) {
      throw new DbtError("require-dbt-version must be a version range or a non-empty list of version ranges", {
        code: "INVALID_PROJECT_CONFIG",
        filePath: configPath,
      });
    }
    requireDbtVersion = requirements.map((requirement) => (requirement as string).trim());
    if (semver.validRange(requireDbtVersion.join(" ")) === null) {
      throw new DbtError(`require-dbt-version contains an invalid semantic version range: ${JSON.stringify(requireDbtVersion)}`, {
        code: "INVALID_PROJECT_CONFIG",
        filePath: configPath,
      });
    }
  }

  const name = stringValue(values.name, "", "name");
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new DbtError(`Project name ${JSON.stringify(name)} must contain only lowercase letters, digits, and underscores`, {
      code: "INVALID_PROJECT_NAME",
      filePath: configPath,
    });
  }

  const configVersion = values["config-version"] ?? 2;
  if (typeof configVersion !== "number" || !Number.isInteger(configVersion) || configVersion < 2 || configVersion > 3) {
    throw new DbtError("config-version must be 2 or 3", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }

  const quotingValue = objectValue(values.quoting, "quoting");
  const quoting: Record<string, boolean | null> = {};
  for (const key of ["database", "schema", "identifier", "column", "snowflake_ignore_case"]) {
    const entry = projectQuotingBoolean(quotingValue[key], `quoting.${key}`, configPath);
    if (entry !== undefined) quoting[key] = entry;
  }

  const adapterQuoting: Record<string, Record<string, boolean | null>> = {};
  const adaptersValue = objectValue(values.adapters, "adapters");
  for (const [adapterType, rawAdapterConfig] of Object.entries(adaptersValue)) {
    if (!/^[a-z][a-z0-9_]*$/.test(adapterType)) {
      throw new DbtError(`adapters key ${JSON.stringify(adapterType)} must be a lowercase adapter type`, {
        code: "INVALID_PROJECT_CONFIG",
        filePath: configPath,
      });
    }
    const adapterConfig = objectValue(rawAdapterConfig, `adapters.${adapterType}`);
    const adapterQuotingValue = objectValue(adapterConfig.quoting, `adapters.${adapterType}.quoting`);
    const adapterPolicy: Record<string, boolean | null> = {};
    for (const key of ["database", "schema", "identifier", "snowflake_ignore_case"]) {
      const entry = projectQuotingBoolean(adapterQuotingValue[key], `adapters.${adapterType}.quoting.${key}`, configPath);
      if (entry !== undefined) adapterPolicy[key] = entry;
    }
    adapterQuoting[adapterType] = adapterPolicy;
  }

  const profile = values.profile;
  if (profile !== undefined && typeof profile !== "string")
    throw new DbtError("profile must be a string", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });

  const vars = objectValue(values.vars, "vars");
  return {
    name,
    version: stringValue(values.version, "1.0.0", "version"),
    configVersion,
    ...(profile === undefined ? {} : { profile }),
    modelPaths: stringList(values["model-paths"], DEFAULT_PATHS.modelPaths, "model-paths"),
    seedPaths: stringList(values["seed-paths"] === undefined ? values["data-paths"] : values["seed-paths"], DEFAULT_PATHS.seedPaths, "seed-paths"),
    testPaths: stringList(values["test-paths"], DEFAULT_PATHS.testPaths, "test-paths"),
    macroPaths: stringList(values["macro-paths"], DEFAULT_PATHS.macroPaths, "macro-paths"),
    analysisPaths: stringList(values["analysis-paths"], DEFAULT_PATHS.analysisPaths, "analysis-paths"),
    snapshotPaths: stringList(values["snapshot-paths"], DEFAULT_PATHS.snapshotPaths, "snapshot-paths"),
    functionPaths: stringList(values["function-paths"], DEFAULT_PATHS.functionPaths, "function-paths"),
    checkPaths: stringList(values["check-paths"], DEFAULT_PATHS.checkPaths, "check-paths"),
    docsPaths: stringList(values["docs-paths"], DEFAULT_PATHS.docsPaths, "docs-paths"),
    osiPaths: stringList(values["osi-paths"], DEFAULT_PATHS.osiPaths, "osi-paths"),
    assetPaths: stringList(values["asset-paths"], DEFAULT_PATHS.assetPaths, "asset-paths"),
    skillPaths: stringList(values["skill-paths"], DEFAULT_PATHS.skillPaths, "skill-paths"),
    targetPath: stringValue(values["target-path"], "target", "target-path"),
    ...(sync === undefined ? {} : { sync }),
    packagesInstallPath: stringValue(values["packages-install-path"], "dbt_packages", "packages-install-path"),
    cleanTargets: stringList(values["clean-targets"], ["target", "dbt_packages"], "clean-targets"),
    ...(requireDbtVersion === undefined ? {} : { requireDbtVersion }),
    vars,
    modelConfig: objectValue(values.models, "models"),
    macroConfig: objectValue(values.macros, "macros"),
    analysisConfig: objectValue(values.analyses, "analyses"),
    seedConfig: objectValue(values.seeds, "seeds"),
    snapshotConfig: objectValue(values.snapshots, "snapshots"),
    functionConfig: objectValue(values.functions, "functions"),
    checkConfig: objectValue(values.checks, "checks"),
    savedQueryConfig: objectValue(values["saved-queries"], "saved-queries"),
    quoting,
    adapterQuoting,
    dispatch: dispatchConfigs(values.dispatch, configPath),
    usedEnvVars: [],
    raw: values,
  };
}

export function projectQuotingPolicyForAdapter(
  config: Pick<DbtProjectConfig, "quoting" | "adapterQuoting">,
  adapterType: string,
  defaultAdapterType: string,
): Record<string, boolean | null> {
  const adapterPolicy = config.adapterQuoting[adapterType] ?? {};
  const defaultAdapter = adapterType === defaultAdapterType;
  const policy: Record<string, boolean | null> = {};
  for (const part of ["database", "schema", "identifier", "snowflake_ignore_case"]) {
    const adapterValue = adapterPolicy[part];
    const projectValue = config.quoting[part];
    policy[part] =
      adapterValue !== undefined && adapterValue !== null
        ? adapterValue
        : defaultAdapter && projectValue !== undefined && projectValue !== null
          ? projectValue
          : null;
  }
  return policy;
}

export function configuredProjectDirectory(projectDirectory?: string): string | undefined {
  if (projectDirectory !== undefined) return projectDirectory;
  const environmentDirectory = process.env.DBT_ENGINE_PROJECT_DIR;
  return environmentDirectory === undefined || environmentDirectory.length === 0 ? undefined : environmentDirectory;
}

export async function findProjectFile(startDirectory?: string): Promise<string> {
  const environmentDirectory = startDirectory === undefined ? configuredProjectDirectory() : undefined;
  if (environmentDirectory !== undefined) {
    const candidate = path.resolve(environmentDirectory, "dbt_project.yml");
    try {
      await access(candidate);
      return candidate;
    } catch {
      throw new DbtError(`No dbt_project.yml found in ${environmentDirectory}`, { code: "PROJECT_NOT_FOUND" });
    }
  }
  const configuredStartDirectory = configuredProjectDirectory(startDirectory) ?? process.cwd();
  let current = path.resolve(configuredStartDirectory);
  while (true) {
    const candidate = path.join(current, "dbt_project.yml");
    try {
      await access(candidate);
      return candidate;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) throw new DbtError(`No dbt_project.yml found from ${configuredStartDirectory}`, { code: "PROJECT_NOT_FOUND" });
      current = parent;
    }
  }
}

export async function loadProject(
  projectDirectory?: string,
  options: {
    variables?: Record<string, unknown>;
    target?: Record<string, unknown>;
    targetPath?: string;
    deferTarget?: boolean;
    projectFlagTypes?: Readonly<Record<string, DbtProjectFlagType>>;
    deferUnknownProjectFlags?: boolean;
  } = {},
): Promise<DbtProject> {
  const configuredDirectory = configuredProjectDirectory(projectDirectory);
  const configPath = configuredDirectory !== undefined ? path.resolve(configuredDirectory, "dbt_project.yml") : await findProjectFile();
  let source: string;
  try {
    source = await readFile(configPath, "utf8");
  } catch (error) {
    throw new DbtError(`Cannot read project file: ${configPath}`, { code: "PROJECT_NOT_FOUND", filePath: configPath, cause: error });
  }
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PROJECT_YAML", filePath: configPath });
  }
  const projectRoot = path.dirname(configPath);
  const raw = yamlToJS(() => document.toJS(), { code: "INVALID_PROJECT_YAML", filePath: configPath });
  if (!isMapping(raw)) throw new DbtError("dbt_project.yml must contain a YAML mapping", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  const projectValues = raw;
  const projectVariables = objectValue(projectValues.vars, "vars");
  const fileVariables = await readProjectVariables(projectRoot);
  if (hasDefinitions(fileVariables) && hasDefinitions(projectVariables)) {
    throw new DbtError("Define project variables in vars.yml or dbt_project.yml, not both", { code: "INVALID_PROJECT_CONFIG", filePath: configPath });
  }
  const projectName = typeof projectValues.name === "string" ? projectValues.name : "";
  const usedEnvVars: string[] = [];
  const environment = projectTemplateEnvironment(
    configPath,
    projectName,
    fileVariables,
    options.variables ?? {},
    options.target,
    options.deferTarget,
    usedEnvVars,
  );
  const renderedValues = renderProjectConfig(projectValues, environment, configPath) as Record<string, unknown>;
  renderedValues.vars = hasDefinitions(fileVariables) ? fileVariables : projectVariables;
  const configuredTargetPath =
    Object.hasOwn(projectValues, "target-path") && typeof renderedValues["target-path"] === "string" ? (renderedValues["target-path"] as string) : undefined;
  const environmentTargetPath = process.env.DBT_ENGINE_TARGET_PATH?.trim();
  const targetPathOverride = options.targetPath ?? (environmentTargetPath || undefined);
  if (targetPathOverride !== undefined) renderedValues["target-path"] = targetPathOverride;
  const config = validateProject(renderedValues, configPath, options);
  config.usedEnvVars = usedEnvVars;
  config.unrendered = projectValues;
  return {
    root: path.dirname(configPath),
    configPath,
    config,
    ...(configuredTargetPath === undefined ? {} : { configuredTargetPath }),
  };
}

export function warnDeprecatedProjectConfig(project: DbtProject): void {
  const configuredTargetPath = project.configuredTargetPath;
  if (configuredTargetPath !== undefined && configuredTargetPath !== "target" && !warnedTargetPathDeprecationProjects.has(project)) {
    warnedTargetPathDeprecationProjects.add(project);
    const message =
      "The `target-path` config in dbt_project.yml has been deprecated and will no longer be supported in a future version of dbt-core. If you wish to write dbt artifacts to a custom directory, please use the --target-path CLI flag or DBT_ENGINE_TARGET_PATH env var instead.";
    emitDbtWarningOnce("ConfigTargetPathDeprecation", message, `[WARNING][ConfigTargetPathDeprecation]: Deprecated functionality\n${message}`);
  }
  const unrendered = project.config.unrendered ?? project.config.raw;
  if (Object.hasOwn(unrendered, "data-paths") && !warnedDataPathDeprecationProjects.has(project)) {
    warnedDataPathDeprecationProjects.add(project);
    const message = "The `data-paths` config has been renamed to `seed-paths`. Please update your `dbt_project.yml` configuration to reflect this change.";
    emitDbtWarningOnce("ConfigDataPathDeprecation", message, `[WARNING][ConfigDataPathDeprecation]: Deprecated functionality\n${message}`);
  }
}

function environmentVersionCheck(): boolean | undefined {
  const value = process.env.DBT_ENGINE_VERSION_CHECK;
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on", "t", "y"].includes(normalized)) return true;
  if (["0", "false", "no", "off", "f", "n"].includes(normalized)) return false;
  throw new DbtError("DBT_ENGINE_VERSION_CHECK must be a boolean", { code: "CLI_USAGE" });
}

function shouldCheckDbtVersion(
  projects: readonly DbtProject[],
  options: {
    noVersionCheck?: boolean;
    versionCheck?: boolean;
    userSettingsFlags?: Readonly<Record<string, unknown>>;
  },
): boolean {
  if (options.versionCheck !== undefined) return options.versionCheck;
  if (options.noVersionCheck) return false;
  const environmentValue = environmentVersionCheck();
  if (environmentValue !== undefined) return environmentValue;
  const rootFlags = projects[0]?.config.raw.flags;
  const projectValue =
    typeof rootFlags === "object" && rootFlags !== null && !Array.isArray(rootFlags) ? (rootFlags as Record<string, unknown>).version_check : undefined;
  if (typeof projectValue === "boolean") return projectValue;
  const userValue = options.userSettingsFlags?.version_check;
  if (typeof userValue === "boolean") return userValue;
  return true;
}

export function checkDbtVersionRequirements(
  projects: readonly DbtProject[],
  options: {
    noVersionCheck?: boolean;
    versionCheck?: boolean;
    userSettingsFlags?: Readonly<Record<string, unknown>>;
  } = {},
): void {
  if (!shouldCheckDbtVersion(projects, options)) return;
  const rootDirectory = projects[0]?.root;
  for (const project of projects) {
    const requirements = project.config.requireDbtVersion;
    if (!requirements || semver.satisfies(DBT_VERSION, requirements.join(" "))) continue;
    const range = requirements.map((requirement) => JSON.stringify(requirement)).join(", ");
    if (project.root !== rootDirectory) {
      throw new DbtError(
        `Installed package ${JSON.stringify(project.config.name)} requires dbt version ${range}, which excludes v${DBT_VERSION}. Update the package or run again with --no-version-check.`,
        {
          code: "DBT_VERSION_INCOMPATIBLE",
          filePath: project.configPath,
        },
      );
    }
    const message = `Project ${JSON.stringify(project.config.name)} declares require-dbt-version ${range}, which excludes dbt v${DBT_VERSION}.`;
    emitDbtWarningOnce("DbtVersionCompatibility", message, `[WARNING][DbtVersionCompatibility]: ${message}`);
  }
}

export function resolveProjectPath(project: DbtProject, projectPath: string): string {
  return path.resolve(project.root, projectPath);
}
