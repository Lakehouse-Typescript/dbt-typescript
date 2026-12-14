import { parseDocument } from "yaml";
import { DbtError } from "../core/errors.js";
import type { DbtSampleWindow } from "../core/types.js";
import { yamlToJS } from "../core/yaml.js";
import { parseMicrobatchTimestamp } from "./microbatch.js";

function invalidSample(message: string, cause?: unknown): DbtError {
  return new DbtError(message, { code: "INVALID_SAMPLE_CONFIG", ...(cause === undefined ? {} : { cause }) });
}

function subtractPeriod(end: Date, count: number, unit: string): Date {
  const start = new Date(end.getTime());
  if (unit.startsWith("hour")) {
    start.setUTCHours(start.getUTCHours() - count);
    return start;
  }
  if (unit.startsWith("day")) {
    start.setUTCDate(start.getUTCDate() - count);
    return start;
  }

  const day = start.getUTCDate();
  if (unit.startsWith("month")) {
    start.setUTCDate(1);
    start.setUTCMonth(start.getUTCMonth() - count);
  } else {
    start.setUTCDate(1);
    start.setUTCFullYear(start.getUTCFullYear() - count);
  }
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  start.setUTCDate(Math.min(day, lastDay));
  return start;
}

function parseSampleTime(value: unknown, name: "start" | "end"): Date {
  if (!(typeof value === "string" || value instanceof Date)) {
    throw invalidSample(`Sample ${name} must be a date or timestamp`);
  }
  try {
    return parseMicrobatchTimestamp(value, `sample ${name}`);
  } catch (error) {
    throw invalidSample(`Sample ${name} must be a valid UTC date or timestamp`, error);
  }
}

function windowFromDates(start: Date, end: Date): DbtSampleWindow {
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end.getTime() <= start.getTime()) {
    throw invalidSample("Sample end must be after sample start");
  }
  const formatTimestamp = (value: Date): string =>
    value
      .toISOString()
      .replace("T", " ")
      .replace(/\.000Z$/, "+00:00")
      .replace(/Z$/, "+00:00");
  return {
    eventTimeStart: formatTimestamp(start),
    eventTimeEnd: formatTimestamp(end),
  };
}

export function buildSampleWindow(value: string, now = new Date()): DbtSampleWindow {
  const specification = value.trim();
  if (!specification) throw invalidSample("--sample requires a non-empty time window");

  const relative = /^(\d+)\s*(hours?|days?|months?|years?)$/i.exec(specification);
  if (relative) {
    const count = Number(relative[1]);
    const unit = (relative[2] ?? "").toLowerCase();
    if (!Number.isSafeInteger(count) || count <= 0) {
      throw invalidSample("Relative sample windows require a positive whole number of hours, days, months, or years");
    }
    if (!Number.isFinite(now.getTime())) throw invalidSample("Sample reference time must be valid");
    const end = new Date(now.getTime());
    const start = subtractPeriod(end, count, unit);
    return windowFromDates(start, end);
  }

  let parsed: unknown;
  try {
    const document = parseDocument(specification, { uniqueKeys: true, prettyErrors: true });
    if (document.errors.length > 0) throw new Error(document.errors.map((error) => error.message).join("; "));
    parsed = yamlToJS(() => document.toJS(), { code: "INVALID_SAMPLE_CONFIG" });
  } catch (error) {
    if (error instanceof DbtError && error.code === "INVALID_SAMPLE_CONFIG") throw error;
    throw invalidSample("--sample must be a relative time window or a mapping with start and end values", error);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidSample("A fixed sample window must be a mapping with start and end values");
  }
  const mapping = parsed as Record<string, unknown>;
  const unexpected = Object.keys(mapping).filter((key) => key !== "start" && key !== "end");
  if (unexpected.length > 0) throw invalidSample(`A fixed sample window does not support ${JSON.stringify(unexpected[0])}`);
  const start = parseSampleTime(mapping.start, "start");
  const end = parseSampleTime(mapping.end, "end");
  return windowFromDates(start, end);
}
