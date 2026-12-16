import { DbtError } from "../core/errors.js";
import type { DbtProject } from "../core/types.js";

const DEFAULT_API_URL = "api.state.dbt.com:443";
const DEFAULT_OAUTH_TOKEN_URL = "https://auth.state.dbt.com/token";
const DEFAULT_OAUTH_AUTH_URL = "https://auth.state.dbt.com";
const DEFAULT_OAUTH_CLIENT_ID = "2fd87cd5-69a6-4c5f-9097-747a58f0edf6";

export interface StateServiceConfig {
  address: string;
  secure: boolean;
  timeoutMs: number;
  clientId: string;
  tokenUrl: string;
  authUrl: string;
  deferTo: string;
  compareUnrenderedCode: boolean;
  cloneTimeTravelLimitSeconds?: number;
  orgId?: string;
  platformAccountId?: string;
  platformProjectId?: string;
  platformAccountHost?: string;
  clientSecret?: string;
  stateHome?: string;
}

function mapping(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function setting(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function booleanSetting(name: string, value: string): boolean {
  switch (value.trim().toLowerCase()) {
    case "1":
    case "true":
    case "t":
    case "yes":
    case "y":
    case "on":
      return true;
    case "0":
    case "false":
    case "f":
    case "no":
    case "n":
    case "off":
      return false;
    default:
      throw new DbtError(`Invalid value for ${name}: ${JSON.stringify(value)}. Expected a boolean.`, { code: "INVALID_STATE_CONFIG" });
  }
}

function secondsSetting(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > Math.floor(Number.MAX_SAFE_INTEGER / 1000)) {
    throw new DbtError(`Invalid value for ${name}: ${JSON.stringify(value)}. Expected a positive number of seconds.`, { code: "INVALID_STATE_CONFIG" });
  }
  return seconds * 1000;
}

function durationSecondsSetting(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  const suffixes: Array<[string, number]> = [
    ["seconds", 1],
    ["second", 1],
    ["secs", 1],
    ["sec", 1],
    ["s", 1],
    ["minutes", 60],
    ["minute", 60],
    ["mins", 60],
    ["min", 60],
    ["m", 60],
    ["hours", 3600],
    ["hour", 3600],
    ["hrs", 3600],
    ["hr", 3600],
    ["h", 3600],
    ["days", 86400],
    ["day", 86400],
    ["d", 86400],
  ];
  suffixes.sort((left, right) => right[0].length - left[0].length);
  const suffix = suffixes.find(([unit]) => normalized.endsWith(unit));
  const number = suffix ? normalized.slice(0, -suffix[0].length).trim() : normalized;
  if (!/^[+-]?\d+$/.test(number)) {
    throw new DbtError(`Invalid value for ${name}: ${JSON.stringify(value)}. Expected an integer duration.`, { code: "INVALID_STATE_CONFIG" });
  }
  const seconds = Number(number) * (suffix?.[1] ?? 1);
  if (!Number.isSafeInteger(seconds)) {
    throw new DbtError(`Invalid value for ${name}: ${JSON.stringify(value)}. Expected a safe integer duration.`, { code: "INVALID_STATE_CONFIG" });
  }
  return seconds;
}

function targetAddress(value: string, secure: boolean): string {
  const normalized = value.trim();
  try {
    const parsed = new URL(normalized.includes("://") ? normalized : `${secure ? "https" : "http"}://${normalized}`);
    return `${parsed.hostname}:${parsed.port || (secure ? "443" : "80")}`;
  } catch (error) {
    throw new DbtError(`Invalid RUN_CACHE_API_URL: ${JSON.stringify(value)}`, { code: "INVALID_STATE_CONFIG", cause: error });
  }
}

export function resolveStateServiceConfig(options: {
  project: DbtProject;
  manageStateEnabled: boolean;
  environment?: NodeJS.ProcessEnv;
}): StateServiceConfig | undefined {
  const environment = options.environment ?? process.env;
  if (!options.manageStateEnabled) return undefined;
  const runCacheEnabled = setting(environment.RUN_CACHE_ENABLED);
  if (runCacheEnabled !== undefined && !booleanSetting("RUN_CACHE_ENABLED", runCacheEnabled)) return undefined;
  const compareUnrenderedCodeSetting = setting(environment.RUN_CACHE_COMPARE_UNRENDERED_CODE);
  const cloneTimeTravelLimitSeconds = durationSecondsSetting("RUN_CACHE_CLONE_TIME_TRAVEL_LIMIT", setting(environment.RUN_CACHE_CLONE_TIME_TRAVEL_LIMIT));

  const cloud = mapping(options.project.config.raw["dbt-cloud"]);
  const apiUrl = setting(environment.RUN_CACHE_API_URL) ?? DEFAULT_API_URL;
  const explicitSecure = setting(environment.RUN_CACHE_API_SECURE);
  const secure =
    explicitSecure === undefined
      ? apiUrl.toLowerCase().startsWith("https://") || apiUrl.toLowerCase().endsWith(":443")
      : booleanSetting("RUN_CACHE_API_SECURE", explicitSecure);
  const timeoutMs = secondsSetting("RUN_CACHE_API_CLIENT_TIMEOUT", setting(environment.RUN_CACHE_API_CLIENT_TIMEOUT), 30);
  const clientId = setting(environment.DBT_ENGINE_STATE_OAUTH_CLIENT_ID, environment.RUN_CACHE_OAUTH_CLIENT_ID) ?? DEFAULT_OAUTH_CLIENT_ID;
  const clientSecret = setting(environment.DBT_ENV_SECRET_STATE_OAUTH_CLIENT_SECRET, environment.RUN_CACHE_OAUTH_CLIENT_SECRET);
  const orgId = setting(environment.RUN_CACHE_ORG_ID, cloud?.["state-org-id"]);
  const platformAccountId = setting(environment.DBT_CLOUD_ACCOUNT_ID, cloud?.["account-id"]);
  const platformProjectId = setting(environment.DBT_CLOUD_PROJECT_ID, cloud?.["project-id"]);
  const platformAccountHost = setting(environment.DBT_CLOUD_ACCOUNT_HOST, cloud?.["account-host"]);
  const stateHome = setting(environment.DBT_ENGINE_STATE_HOME);

  return {
    address: targetAddress(apiUrl, secure),
    secure,
    timeoutMs,
    clientId,
    tokenUrl: setting(environment.RUN_CACHE_TOKEN_URL) ?? DEFAULT_OAUTH_TOKEN_URL,
    authUrl: setting(environment.RUN_CACHE_AUTH_URL) ?? DEFAULT_OAUTH_AUTH_URL,
    deferTo: setting(environment.RUN_CACHE_DEFER_TO) ?? "prod",
    compareUnrenderedCode:
      compareUnrenderedCodeSetting === undefined ? false : booleanSetting("RUN_CACHE_COMPARE_UNRENDERED_CODE", compareUnrenderedCodeSetting),
    ...(cloneTimeTravelLimitSeconds === undefined ? {} : { cloneTimeTravelLimitSeconds }),
    ...(orgId ? { orgId } : {}),
    ...(platformAccountId ? { platformAccountId } : {}),
    ...(platformProjectId ? { platformProjectId } : {}),
    ...(platformAccountHost ? { platformAccountHost } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(stateHome ? { stateHome } : {}),
  };
}
