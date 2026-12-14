import { DbtError } from "./errors.js";

export interface DbtSyncConfig {
  schema_refresh_interval?: string;
}

const MAX_SCHEMA_REFRESH_INTERVAL_MS = 365 * 24 * 60 * 60 * 1000;
const DURATION_UNITS: Array<{ names: string[]; milliseconds: number }> = [
  { names: ["weeks", "week", "w"], milliseconds: 7 * 24 * 60 * 60 * 1000 },
  { names: ["days", "day", "d"], milliseconds: 24 * 60 * 60 * 1000 },
  { names: ["hours", "hour", "hrs", "hr", "h"], milliseconds: 60 * 60 * 1000 },
  { names: ["minutes", "minute", "mins", "min", "m"], milliseconds: 60 * 1000 },
  { names: ["seconds", "second", "secs", "sec", "s"], milliseconds: 1000 },
  { names: ["milliseconds", "millisecond", "msecs", "msec", "ms"], milliseconds: 1 },
  { names: ["microseconds", "microsecond", "usecs", "usec", "us", "µs"], milliseconds: 0.001 },
  { names: ["nanoseconds", "nanosecond", "nsecs", "nsec", "ns"], milliseconds: 0.000001 },
].sort((left, right) => Math.max(...right.names.map((name) => name.length)) - Math.max(...left.names.map((name) => name.length)));

export function parseSchemaRefreshInterval(value: unknown, context = "sync.schema_refresh_interval"): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DbtError(`${context} must be a duration such as 30m, 2h, 1d, or never`, { code: "INVALID_SCHEMA_REFRESH_INTERVAL" });
  }
  const input = value.trim();
  if (input.toLowerCase() === "never") return undefined;

  let remaining = input;
  let milliseconds = 0;
  let parsed = false;
  while (remaining.length > 0) {
    remaining = remaining.replace(/^[\s,]+/, "");
    if (remaining.length === 0) break;
    const quantity = /^(\d+(?:\.\d+)?)/.exec(remaining);
    if (!quantity) throw new DbtError(`${context} must be a duration such as 30m, 2h, 1d, or never`, { code: "INVALID_SCHEMA_REFRESH_INTERVAL" });
    const amount = Number(quantity[1]);
    remaining = remaining.slice(quantity[0].length).trimStart();
    const unit = DURATION_UNITS.find((candidate) => candidate.names.some((name) => remaining.toLowerCase().startsWith(name)));
    if (!unit) throw new DbtError(`${context} must use a supported duration unit`, { code: "INVALID_SCHEMA_REFRESH_INTERVAL" });
    const unitName = unit.names.find((name) => remaining.toLowerCase().startsWith(name))!;
    milliseconds += amount * unit.milliseconds;
    remaining = remaining.slice(unitName.length);
    parsed = true;
    if (remaining.length > 0 && !/^[\s,]*\d/.test(remaining)) {
      throw new DbtError(`${context} must be a duration such as 30m, 2h, 1d, or never`, { code: "INVALID_SCHEMA_REFRESH_INTERVAL" });
    }
  }
  if (!parsed || milliseconds > MAX_SCHEMA_REFRESH_INTERVAL_MS) {
    const reason = parsed ? "must not exceed 1 year" : "must be a duration such as 30m, 2h, 1d, or never";
    throw new DbtError(`${context} ${reason}`, { code: "INVALID_SCHEMA_REFRESH_INTERVAL" });
  }
  return milliseconds;
}

export function validateSyncConfig(value: unknown, context = "sync"): DbtSyncConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`${context} must be a mapping`, { code: "INVALID_SCHEMA_REFRESH_INTERVAL" });
  }
  const config = value as Record<string, unknown>;
  const unexpectedKey = Object.keys(config).find((key) => key !== "schema_refresh_interval");
  if (unexpectedKey !== undefined) {
    throw new DbtError(`${context} does not support ${JSON.stringify(unexpectedKey)}`, { code: "INVALID_SCHEMA_REFRESH_INTERVAL" });
  }
  if (config.schema_refresh_interval !== undefined && config.schema_refresh_interval !== null && typeof config.schema_refresh_interval !== "string") {
    throw new DbtError(`${context}.schema_refresh_interval must be a string`, { code: "INVALID_SCHEMA_REFRESH_INTERVAL" });
  }
  parseSchemaRefreshInterval(config.schema_refresh_interval, `${context}.schema_refresh_interval`);
  return typeof config.schema_refresh_interval === "string" ? { schema_refresh_interval: config.schema_refresh_interval } : {};
}
