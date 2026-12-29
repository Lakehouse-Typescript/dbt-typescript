import { dbtConsole } from "./logging.js";
import { parseDocument } from "yaml";
import { DbtError } from "./errors.js";
import { yamlToJS } from "./yaml.js";

export type DbtWarnErrorRule = "all" | "*" | string[];

export interface DbtWarnErrorOptions {
  error?: DbtWarnErrorRule;
  warn?: string[];
  silence?: string[];
}

export interface DbtWarningPolicy {
  warnError: boolean;
  warnErrorOptions?: DbtWarnErrorOptions;
  requireAllWarningsHandledByWarnError?: boolean;
  showAllDeprecations?: boolean;
}

let activePolicy: DbtWarningPolicy | undefined;
let emittedWarningKeys = new Set<string>();
const LEGACY_WARNINGS_BYPASSING_HANDLER = new Set([
  "JinjaLogWarning",
  "LogTestResult",
  "ConstraintNotSupported",
  "ConstraintNotEnforced",
  "PersistDocsMissingColumn",
]);

function warningBypassesHandler(policy: DbtWarningPolicy | undefined, name: string): boolean {
  return policy?.requireAllWarningsHandledByWarnError === false && LEGACY_WARNINGS_BYPASSING_HANDLER.has(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidOptions(source: string, message: string): DbtError {
  return new DbtError(`${source}: ${message}`, {
    code: source === "dbt_project.yml" ? "INVALID_PROJECT_CONFIG" : source === "user_settings.yml" ? "INVALID_USER_SETTINGS" : "CLI_USAGE",
  });
}

function stringList(value: unknown, key: string, source: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
    throw invalidOptions(source, `warn_error_options.${key} must be a list of warning names`);
  }
  return value.map((entry) => (entry as string).trim());
}

export function validateWarnErrorOptions(value: unknown, source: string): DbtWarnErrorOptions {
  if (!isRecord(value)) throw invalidOptions(source, "warn_error_options must be a mapping");
  const allowed = new Set(["error", "warn", "silence"]);
  const unexpected = Object.keys(value).find((key) => !allowed.has(key));
  if (unexpected) throw invalidOptions(source, `warn_error_options has unknown key ${JSON.stringify(unexpected)}`);

  let error: DbtWarnErrorRule | undefined;
  if (value.error !== undefined) {
    if (value.error === "all" || value.error === "*") error = value.error;
    else error = stringList(value.error, "error", source);
  }
  const warn = value.warn === undefined ? undefined : stringList(value.warn, "warn", source);
  const silence = value.silence === undefined ? undefined : stringList(value.silence, "silence", source);
  return {
    ...(error === undefined ? {} : { error }),
    ...(warn === undefined ? {} : { warn }),
    ...(silence === undefined ? {} : { silence }),
  };
}

export function parseWarnErrorOptions(sourceText: string, source: string): DbtWarnErrorOptions {
  const document = parseDocument(sourceText, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw invalidOptions(source, document.errors.map((error) => error.message).join("; "));
  }
  const code = source === "dbt_project.yml" ? "INVALID_PROJECT_CONFIG" : source === "user_settings.yml" ? "INVALID_USER_SETTINGS" : "CLI_USAGE";
  return validateWarnErrorOptions(
    yamlToJS(() => document.toJS(), { code }),
    source,
  );
}

function environmentBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes"].includes(normalized)) return true;
  if (["0", "false", "no"].includes(normalized)) return false;
  throw new DbtError("WARN_ERROR must be true or false", { code: "CLI_USAGE" });
}

export function resolveDbtWarningPolicy(
  options: { warnError?: boolean; warnErrorOptions?: DbtWarnErrorOptions; showAllDeprecations?: boolean },
  projectConfig: unknown,
  environment: NodeJS.ProcessEnv = process.env,
  userSettingsFlags: Record<string, unknown> = {},
): DbtWarningPolicy {
  if (isRecord(projectConfig) && projectConfig.flags !== undefined && !isRecord(projectConfig.flags)) {
    throw new DbtError("dbt_project.yml: flags must be a mapping", { code: "INVALID_PROJECT_CONFIG" });
  }
  const projectFlags = isRecord(projectConfig) && isRecord(projectConfig.flags) ? projectConfig.flags : undefined;
  const requireAllWarningsHandledByWarnError = projectFlags?.require_all_warnings_handled_by_warn_error !== false;
  const projectOptions =
    projectFlags?.warn_error_options === undefined ? undefined : validateWarnErrorOptions(projectFlags.warn_error_options, "dbt_project.yml");
  const userOptions =
    userSettingsFlags.warn_error_options === undefined ? undefined : validateWarnErrorOptions(userSettingsFlags.warn_error_options, "user_settings.yml");
  const environmentOptions =
    options.warnErrorOptions !== undefined || environment.DBT_WARN_ERROR_OPTIONS === undefined
      ? undefined
      : parseWarnErrorOptions(environment.DBT_WARN_ERROR_OPTIONS, "DBT_WARN_ERROR_OPTIONS");
  const warnErrorOptions = options.warnErrorOptions ?? environmentOptions ?? projectOptions ?? userOptions;
  const environmentWarnError = environmentBoolean(environment.DBT_ENGINE_WARN_ERROR ?? environment.WARN_ERROR);
  const projectWarnError = typeof projectFlags?.warn_error === "boolean" ? projectFlags.warn_error : undefined;
  const userWarnError = typeof userSettingsFlags.warn_error === "boolean" ? userSettingsFlags.warn_error : undefined;
  const warnError = options.warnError ?? environmentWarnError ?? projectWarnError ?? userWarnError ?? false;
  if (warnError && warnErrorOptions !== undefined) {
    throw new DbtError("--warn-error and --warn-error-options cannot be used together", { code: "CLI_USAGE" });
  }
  return {
    warnError,
    requireAllWarningsHandledByWarnError,
    ...(options.showAllDeprecations === undefined ? {} : { showAllDeprecations: options.showAllDeprecations }),
    ...(warnErrorOptions === undefined ? {} : { warnErrorOptions }),
  };
}

export function setDbtWarningPolicy(policy: DbtWarningPolicy | undefined): DbtWarningPolicy | undefined {
  const previous = activePolicy;
  activePolicy = policy;
  emittedWarningKeys = new Set<string>();
  return previous;
}

export function getDbtWarningPolicy(): DbtWarningPolicy | undefined {
  return activePolicy;
}

export function shouldPromoteDbtWarning(policy: DbtWarningPolicy | undefined, name: string): boolean {
  if (warningBypassesHandler(policy, name)) return false;
  const options = policy?.warnErrorOptions;
  if (!policy || options?.silence?.includes(name)) return false;
  if (options?.warn?.includes(name)) return false;
  return policy.warnError || options?.error === "all" || options?.error === "*" || (Array.isArray(options?.error) && options.error.includes(name));
}

export function emitDbtWarning(name: string, message: string, displayMessage = message): void {
  if (warningBypassesHandler(activePolicy, name)) {
    dbtConsole.warn(displayMessage);
    return;
  }
  const options = activePolicy?.warnErrorOptions;
  if (!activePolicy) {
    dbtConsole.warn(displayMessage);
    return;
  }

  const isListed = (values: readonly string[] | undefined): boolean => values?.includes(name) === true;
  if (isListed(options?.silence)) return;

  if (shouldPromoteDbtWarning(activePolicy, name)) {
    throw new DbtError(`${name}: ${message}`, { code: "DBT_WARNING_AS_ERROR" });
  }
  dbtConsole.warn(displayMessage);
}

export function emitDbtWarningOnce(name: string, message: string, displayMessage = message): void {
  if (!activePolicy) {
    emitDbtWarning(name, message, displayMessage);
    return;
  }
  const isDeprecation = name.endsWith("Deprecation") || name.startsWith("Deprecated") || name === "dbt1700" || name === "ConfigGetFromMeta";
  if (activePolicy.showAllDeprecations && isDeprecation) {
    emitDbtWarning(name, message, displayMessage);
    return;
  }
  const key = `${name}\0${message}`;
  if (emittedWarningKeys.has(key)) return;
  emittedWarningKeys.add(key);
  emitDbtWarning(name, message, displayMessage);
}
