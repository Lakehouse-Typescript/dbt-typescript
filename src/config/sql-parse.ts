import { parseDocument } from "yaml";
import { DbtError } from "../core/errors.js";
import { yamlToJS } from "../core/yaml.js";

export interface SqlParseSettings {
  MAX_GROUPING_DEPTH: number | null;
  MAX_GROUPING_TOKENS: number | null;
}

export const DEFAULT_SQL_PARSE_SETTINGS: SqlParseSettings = {
  MAX_GROUPING_DEPTH: null,
  MAX_GROUPING_TOKENS: null,
};

export function normalizeSqlParseSettings(value: unknown, source = "SQLPARSE"): SqlParseSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`${source} must be a mapping`, { code: "CLI_USAGE" });
  }
  const settings = value as Record<string, unknown>;
  const supportedKeys = ["MAX_GROUPING_DEPTH", "MAX_GROUPING_TOKENS"] as const;
  const unknownKeys = Object.keys(settings).filter((key) => !supportedKeys.includes(key as (typeof supportedKeys)[number]));
  if (unknownKeys.length > 0) {
    throw new DbtError(`${source} contains unsupported key${unknownKeys.length === 1 ? "" : "s"} ${unknownKeys.map((key) => JSON.stringify(key)).join(", ")}`, {
      code: "CLI_USAGE",
    });
  }
  const setting = (key: (typeof supportedKeys)[number]): number | null => {
    const entry = settings[key];
    if (entry === undefined || entry === null) return null;
    if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < 0) {
      throw new DbtError(`${source}.${key} must be a non-negative integer or null`, { code: "CLI_USAGE" });
    }
    return entry;
  };
  return {
    MAX_GROUPING_DEPTH: setting("MAX_GROUPING_DEPTH"),
    MAX_GROUPING_TOKENS: setting("MAX_GROUPING_TOKENS"),
  };
}

export function parseSqlParseSettings(value: string, source: string): SqlParseSettings {
  const document = parseDocument(value, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(`${source} contains invalid YAML: ${document.errors.map((error) => error.message).join("; ")}`, { code: "CLI_USAGE" });
  }
  return normalizeSqlParseSettings(
    yamlToJS(() => document.toJS(), { code: "CLI_USAGE" }),
    source,
  );
}
