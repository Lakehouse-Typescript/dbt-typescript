import { DbtError } from "./errors.js";
import { emitDbtWarningOnce } from "./warnings.js";

export function freshnessPeriodSeconds(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const threshold = value as Record<string, unknown>;
  const count = threshold.count;
  const period = threshold.period;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) return undefined;
  const secondsPerPeriod: Record<string, number> = { minute: 60, hour: 3600, day: 86400 };
  const normalizedPeriod = typeof period === "string" ? period.toLowerCase() : undefined;
  const multiplier = normalizedPeriod && Object.hasOwn(secondsPerPeriod, normalizedPeriod) ? secondsPerPeriod[normalizedPeriod] : undefined;
  return multiplier === undefined ? undefined : count * multiplier;
}

export function warnOnIncompleteModelFreshnessThresholds(options: { resourceName: string; freshness: unknown; filePath: string }): void {
  if (typeof options.freshness !== "object" || options.freshness === null || Array.isArray(options.freshness)) return;
  const freshness = options.freshness as Record<string, unknown>;
  for (const thresholdName of ["warn_after", "error_after"] as const) {
    const value = freshness[thresholdName];
    if (value === undefined || freshnessPeriodSeconds(value) !== undefined) continue;
    const message = `Model ${options.resourceName} freshness.${thresholdName} requires a positive integer count and a period of minute, hour, or day; dbt-typescript freshness will report this configuration as an error.`;
    emitDbtWarningOnce("InvalidFreshnessConfig", message, `[WARNING][InvalidFreshnessConfig]: ${message}`);
  }
}

export function validateFreshnessMeasurementMethod(options: {
  resourceName: string;
  freshness: unknown;
  loadedAtField: unknown;
  loadedAtQuery: unknown;
  materialized?: unknown;
  filePath: string;
}): void {
  const hasLoadedAtField = typeof options.loadedAtField === "string" && options.loadedAtField.trim().length > 0;
  const hasLoadedAtQuery = typeof options.loadedAtQuery === "string" && options.loadedAtQuery.trim().length > 0;
  if (hasLoadedAtField && hasLoadedAtQuery) {
    throw new DbtError(`Freshness for ${options.resourceName} cannot set both loaded_at_field and loaded_at_query`, {
      code: "INVALID_FRESHNESS_CONFIG",
      filePath: options.filePath,
    });
  }

  const freshness = options.freshness;
  if (typeof freshness !== "object" || freshness === null || Array.isArray(freshness)) return;
  const threshold = freshness as Record<string, unknown>;
  if (threshold.warn_after === undefined && threshold.error_after === undefined) return;

  const materialized = typeof options.materialized === "string" ? options.materialized.toLowerCase() : undefined;
  if (materialized === "ephemeral") {
    throw new DbtError(`Freshness is not supported for ephemeral model ${options.resourceName}`, {
      code: "INVALID_FRESHNESS_CONFIG",
      filePath: options.filePath,
    });
  }
  if ((materialized === "view" || materialized === "external") && !hasLoadedAtField && !hasLoadedAtQuery) {
    throw new DbtError(`Freshness for ${options.resourceName} with materialization ${materialized} requires loaded_at_field or loaded_at_query`, {
      code: "INVALID_FRESHNESS_CONFIG",
      filePath: options.filePath,
    });
  }
}
