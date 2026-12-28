import { DbtError } from "../core/errors.js";

export type MicrobatchSize = "hour" | "day" | "month" | "year";

export interface MicrobatchWindow {
  id: string;
  index: number;
  total: number;
  eventTimeStart: string;
  eventTimeEnd: string;
}

export interface MicrobatchPlanOptions {
  batchSize: unknown;
  begin: unknown;
  lookback?: unknown;
  checkpoint?: unknown;
  eventTimeStart?: string;
  eventTimeEnd?: string;
  now?: Date;
}

export function parseMicrobatchTimestamp(value: unknown, name: string): Date {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new DbtError(`Microbatch ${name} must be a valid UTC timestamp`, { code: "INVALID_MICROBATCH_CONFIG" });
    return new Date(value.getTime());
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DbtError(`Microbatch ${name} must be a date or timestamp`, { code: "INVALID_MICROBATCH_CONFIG" });
  }
  const input = value.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(input);
  const hasTimeZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(input);
  const normalized = dateOnly ? `${input}T00:00:00Z` : `${input.replace(" ", "T")}${hasTimeZone ? "" : "Z"}`;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(normalized)) {
    throw new DbtError(`Microbatch ${name} must be an ISO date or timestamp`, { code: "INVALID_MICROBATCH_CONFIG" });
  }
  const dateParts = /^(\d{4})-(\d{2})-(\d{2})/.exec(normalized);
  if (dateParts) {
    const calendarDate = new Date(0);
    calendarDate.setUTCFullYear(Number(dateParts[1]), Number(dateParts[2]) - 1, Number(dateParts[3]));
    if (
      calendarDate.getUTCFullYear() !== Number(dateParts[1]) ||
      calendarDate.getUTCMonth() + 1 !== Number(dateParts[2]) ||
      calendarDate.getUTCDate() !== Number(dateParts[3])
    ) {
      throw new DbtError(`Microbatch ${name} must be a valid UTC date`, { code: "INVALID_MICROBATCH_CONFIG" });
    }
  }
  const parsed = new Date(normalized);
  if (!Number.isFinite(parsed.getTime())) throw new DbtError(`Microbatch ${name} must be a valid UTC timestamp`, { code: "INVALID_MICROBATCH_CONFIG" });
  return parsed;
}

export function parseMicrobatchBounds(startValue: string, endValue: string, code: "CLI_USAGE" | "INVALID_MICROBATCH_CONFIG" = "INVALID_MICROBATCH_CONFIG") {
  // Date handles UTC offsets but truncates fractional seconds after the first three digits.
  function instant(value: string, name: string) {
    const date = parseMicrobatchTimestamp(value, name);
    const remainder = /\.\d{3}(\d+)/.exec(value)?.[1]?.replace(/0+$/, "") ?? "";
    return { date, remainder };
  }
  const start = instant(startValue, "event-time-start");
  const end = instant(endValue, "event-time-end");
  if (end.date < start.date || (end.date.getTime() === start.date.getTime() && end.remainder <= start.remainder)) {
    throw new DbtError("--event-time-end must be after --event-time-start", { code });
  }
  return { start, end };
}

function truncate(value: Date, size: MicrobatchSize): Date {
  const result = new Date(value.getTime());
  result.setUTCMilliseconds(0);
  if (size === "hour") {
    result.setUTCMinutes(0, 0, 0);
  } else if (size === "day") {
    result.setUTCHours(0, 0, 0, 0);
  } else if (size === "month") {
    result.setUTCDate(1);
    result.setUTCHours(0, 0, 0, 0);
  } else {
    result.setUTCMonth(0, 1);
    result.setUTCHours(0, 0, 0, 0);
  }
  return result;
}

function offset(value: Date, size: MicrobatchSize, amount: number): Date {
  const result = new Date(value.getTime());
  if (size === "hour") result.setUTCHours(result.getUTCHours() + amount);
  else if (size === "day") result.setUTCDate(result.getUTCDate() + amount);
  else if (size === "month") result.setUTCMonth(result.getUTCMonth() + amount);
  else result.setUTCFullYear(result.getUTCFullYear() + amount);
  return result;
}

function ceiling(value: Date, size: MicrobatchSize): Date {
  const floor = truncate(value, size);
  return floor.getTime() === value.getTime() ? floor : offset(floor, size, 1);
}

function formatTimestamp(value: Date): string {
  return value
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, "");
}

function batchId(value: Date, size: MicrobatchSize): string {
  const iso = value.toISOString();
  if (size === "hour") return iso.slice(0, 13).replace(/[-T]/g, "");
  if (size === "day") return iso.slice(0, 10).replaceAll("-", "");
  if (size === "month") return iso.slice(0, 7).replaceAll("-", "");
  return iso.slice(0, 4);
}

export function buildMicrobatchWindows(options: MicrobatchPlanOptions): MicrobatchWindow[] {
  const size = options.batchSize;
  if (size !== "hour" && size !== "day" && size !== "month" && size !== "year") {
    throw new DbtError("Microbatch models require batch_size to be hour, day, month, or year", { code: "INVALID_MICROBATCH_CONFIG" });
  }
  const begin = parseMicrobatchTimestamp(options.begin, "begin");
  const lookback = options.lookback === undefined ? 1 : Number(options.lookback);
  if (!Number.isSafeInteger(lookback) || lookback < 0)
    throw new DbtError("Microbatch lookback must be a non-negative integer", { code: "INVALID_MICROBATCH_CONFIG" });
  if ((options.eventTimeStart === undefined) !== (options.eventTimeEnd === undefined)) {
    throw new DbtError("--event-time-start and --event-time-end must be supplied together", { code: "CLI_USAGE" });
  }

  let start: Date;
  let end = options.now ?? new Date();
  if (options.eventTimeStart !== undefined && options.eventTimeEnd !== undefined) {
    const bounds = parseMicrobatchBounds(options.eventTimeStart, options.eventTimeEnd, "CLI_USAGE");
    start = truncate(bounds.start.date, size);
    // Even a fraction of a millisecond beyond a boundary includes the next batch.
    end = bounds.end.remainder ? new Date(bounds.end.date.getTime() + 1) : bounds.end.date;
  } else if (options.checkpoint !== undefined && options.checkpoint !== null) {
    const checkpoint = parseMicrobatchTimestamp(options.checkpoint, "checkpoint");
    const boundary = truncate(checkpoint, size);
    const offsetCount = boundary.getTime() === checkpoint.getTime() ? lookback + 1 : lookback;
    const lookbackStart = offset(boundary, size, -offsetCount);
    start = truncate(lookbackStart.getTime() < begin.getTime() ? begin : lookbackStart, size);
  } else {
    start = truncate(begin, size);
  }

  end = ceiling(end, size);
  const windows: MicrobatchWindow[] = [];
  let current = start;
  while (current.getTime() < end.getTime()) {
    const next = offset(current, size, 1);
    windows.push({
      id: batchId(current, size),
      index: windows.length,
      total: 0,
      eventTimeStart: formatTimestamp(current),
      eventTimeEnd: formatTimestamp(next),
    });
    current = next;
  }
  return windows.map((window, index) => ({ ...window, index, total: windows.length }));
}
