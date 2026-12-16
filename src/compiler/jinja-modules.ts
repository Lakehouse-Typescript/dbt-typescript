type JinjaArguments = { positional: unknown[]; keywords: Record<string, unknown> };

function splitArguments(args: unknown[]): JinjaArguments {
  const last = args.at(-1);
  if (typeof last === "object" && last !== null && !Array.isArray(last) && Object.getPrototypeOf(last) === Object.prototype) {
    return { positional: args.slice(0, -1), keywords: last as Record<string, unknown> };
  }
  return { positional: args, keywords: {} };
}

function argument(args: unknown[], index: number, name: string, fallback?: unknown): unknown {
  const { positional, keywords } = splitArguments(args);
  if (Object.hasOwn(keywords, name)) return keywords[name];
  return index < positional.length ? positional[index] : fallback;
}

function numeric(value: unknown, fallback = 0): number {
  if (value === undefined || value === null) return fallback;
  const converted = Number(value);
  if (!Number.isFinite(converted)) throw new TypeError(`Expected a finite number, received ${String(value)}`);
  return converted;
}

type DateParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; millisecond: number };

function localParts(value: Date): DateParts {
  return {
    year: value.getFullYear(),
    month: value.getMonth() + 1,
    day: value.getDate(),
    hour: value.getHours(),
    minute: value.getMinutes(),
    second: value.getSeconds(),
    millisecond: value.getMilliseconds(),
  };
}

function utcParts(value: Date): DateParts {
  return {
    year: value.getUTCFullYear(),
    month: value.getUTCMonth() + 1,
    day: value.getUTCDate(),
    hour: value.getUTCHours(),
    minute: value.getUTCMinutes(),
    second: value.getUTCSeconds(),
    millisecond: value.getUTCMilliseconds(),
  };
}

function partsInZone(value: Date, timeZone: string): DateParts {
  const parts = new Intl.DateTimeFormat("en-US-u-nu-latn", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(value);
  const field = (name: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === name)?.value ?? 0);
  return {
    year: field("year"),
    month: field("month"),
    day: field("day"),
    hour: field("hour"),
    minute: field("minute"),
    second: field("second"),
    millisecond: value.getUTCMilliseconds(),
  };
}

function dateFromParts(parts: DateParts): Date {
  const value = new Date(0);
  value.setFullYear(parts.year, parts.month - 1, parts.day);
  value.setHours(parts.hour, parts.minute, parts.second, parts.millisecond);
  return value;
}

function utcTimestamp(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, millisecond = 0): number {
  const value = new Date(0);
  value.setUTCFullYear(year, month, day);
  value.setUTCHours(hour, minute, second, millisecond);
  return value.getTime();
}

function validateDateParts(parts: DateParts): void {
  if (
    !Number.isInteger(parts.year) ||
    parts.year < 1 ||
    parts.year > 9999 ||
    !Number.isInteger(parts.month) ||
    !Number.isInteger(parts.day) ||
    !Number.isInteger(parts.hour) ||
    !Number.isInteger(parts.minute) ||
    !Number.isInteger(parts.second) ||
    !Number.isInteger(parts.millisecond)
  ) {
    throw new TypeError("Datetime components must be integers in the supported range");
  }
  const value = new Date(0);
  value.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  value.setUTCHours(parts.hour, parts.minute, parts.second, parts.millisecond);
  if (
    parts.month < 1 ||
    parts.month > 12 ||
    parts.day < 1 ||
    parts.hour < 0 ||
    parts.hour > 23 ||
    parts.minute < 0 ||
    parts.minute > 59 ||
    parts.second < 0 ||
    parts.second > 59 ||
    parts.millisecond < 0 ||
    parts.millisecond > 999 ||
    value.getUTCFullYear() !== parts.year ||
    value.getUTCMonth() + 1 !== parts.month ||
    value.getUTCDate() !== parts.day
  ) {
    throw new TypeError("Datetime components are out of range");
  }
}

function dateFromPartsInZone(parts: DateParts, timeZone: string): Date {
  const wallClock = utcTimestamp(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond);
  let instant = wallClock;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const observed = partsInZone(new Date(instant), timeZone);
    const represented = utcTimestamp(observed.year, observed.month - 1, observed.day, observed.hour, observed.minute, observed.second, observed.millisecond);
    const correction = wallClock - represented;
    instant += correction;
    if (correction === 0) break;
  }
  return new Date(instant);
}

function offsetMinutes(value: Date, timeZone: string): number {
  const parts = partsInZone(value, timeZone);
  return Math.round(
    (utcTimestamp(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond) - value.getTime()) / 60_000,
  );
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

function offsetText(minutes: number, colon: boolean): string {
  const sign = minutes < 0 ? "-" : "+";
  const absolute = Math.abs(minutes);
  return `${sign}${pad(Math.floor(absolute / 60))}${colon ? ":" : ""}${pad(absolute % 60)}`;
}

function parseDateTime(value: string): DbtDateTime {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(value);
  if (!match) throw new TypeError(`Invalid ISO datetime ${JSON.stringify(value)}`);
  const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "0", zone] = match;
  const milliseconds = Number(fraction.padEnd(3, "0").slice(0, 3));
  const parts: DateParts = {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    second: Number(second),
    millisecond: milliseconds,
  };
  validateDateParts(parts);
  if (zone === undefined) return new DbtDateTime(dateFromParts(parts));
  if (zone === "Z")
    return new DbtDateTime(new Date(utcTimestamp(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond)), "UTC", 0);
  const normalized = value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const zoneMatch = /([+-])(\d{2}):?(\d{2})$/.exec(zone);
  if (!zoneMatch) throw new TypeError(`Invalid ISO datetime timezone ${JSON.stringify(zone)}`);
  const offset = (Number(zoneMatch[2]) * 60 + Number(zoneMatch[3])) * (zoneMatch[1] === "-" ? -1 : 1);
  return new DbtDateTime(new Date(normalized), `UTC${offsetText(offset, true)}`, offset);
}

function parseDateTimeWithFormat(value: string, format: string): DbtDateTime {
  const patterns: Record<string, string> = {
    Y: "\\d{4}",
    y: "\\d{2}",
    m: "\\d{1,2}",
    d: "\\d{1,2}",
    H: "\\d{1,2}",
    I: "\\d{1,2}",
    M: "\\d{1,2}",
    S: "\\d{1,2}",
    f: "\\d{1,6}",
    j: "\\d{1,3}",
    p: "(?:AM|PM|am|pm)",
    "%": "%",
  };
  const fields: string[] = [];
  let pattern = "^";
  for (let index = 0; index < format.length; index += 1) {
    const character = format[index] ?? "";
    if (character === "%") {
      index += 1;
      const token = format[index] ?? "";
      const tokenPattern = patterns[token];
      if (!tokenPattern) throw new TypeError(`Unsupported datetime format token %${token}`);
      if (token !== "%") fields.push(token);
      pattern += token === "%" ? "%" : `(${tokenPattern})`;
    } else {
      pattern += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  const match = new RegExp(`${pattern}$`, "i").exec(value);
  if (!match) throw new TypeError(`Datetime ${JSON.stringify(value)} does not match ${JSON.stringify(format)}`);
  const parsed = new Map(fields.map((field, index) => [field, match[index + 1] ?? ""]));
  let year = Number(parsed.get("Y") ?? 1900);
  if (parsed.has("y")) {
    const twoDigit = Number(parsed.get("y"));
    year = twoDigit <= 68 ? 2000 + twoDigit : 1900 + twoDigit;
  }
  let month = Number(parsed.get("m") ?? 1);
  let day = Number(parsed.get("d") ?? 1);
  if (parsed.has("j")) {
    const ordinal = Number(parsed.get("j"));
    const ordinalParts = ordinalDate(year, ordinal);
    year = ordinalParts.year;
    month = ordinalParts.month;
    day = ordinalParts.day;
  }
  let hour = Number(parsed.get("H") ?? parsed.get("I") ?? 0);
  if (parsed.has("I")) hour %= 12;
  if (parsed.get("p")?.toLowerCase() === "pm") hour += 12;
  const minute = Number(parsed.get("M") ?? 0);
  const second = Number(parsed.get("S") ?? 0);
  const fraction = parsed.get("f") ?? "";
  const millisecond = Number(fraction.padEnd(3, "0").slice(0, 3));
  const parts: DateParts = { year, month, day, hour, minute, second, millisecond };
  validateDateParts(parts);
  return new DbtDateTime(dateFromParts(parts));
}

export class DbtTimeDelta {
  readonly milliseconds: number;

  constructor(...args: unknown[]) {
    const { positional, keywords } = splitArguments(args);
    const weeks = numeric(keywords.weeks ?? positional[6]);
    const days = numeric(keywords.days ?? positional[0]) + weeks * 7;
    const seconds = numeric(keywords.seconds ?? positional[1]);
    const milliseconds = numeric(keywords.milliseconds ?? positional[2]);
    const microseconds = numeric(keywords.microseconds ?? positional[3]);
    const minutes = numeric(keywords.minutes ?? positional[4]);
    const hours = numeric(keywords.hours ?? positional[5]);
    this.milliseconds = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000 + milliseconds + microseconds / 1000;
  }

  get days(): number {
    return Math.floor(this.milliseconds / 86_400_000);
  }

  get seconds(): number {
    return Math.floor((this.milliseconds - this.days * 86_400_000) / 1000);
  }

  get microseconds(): number {
    return Math.round((this.milliseconds - this.days * 86_400_000 - this.seconds * 1000) * 1000);
  }

  total_seconds(): number {
    return this.milliseconds / 1000;
  }

  valueOf(): number {
    return this.milliseconds;
  }

  toString(): string {
    const seconds = this.milliseconds / 1000;
    return `${seconds} seconds`;
  }
}

export class DbtDate {
  constructor(
    readonly year: number,
    readonly month: number,
    readonly day: number,
  ) {}

  isoformat(): string {
    return `${pad(this.year, 4)}-${pad(this.month)}-${pad(this.day)}`;
  }

  strftime(format: string): string {
    return formatDateParts(
      format,
      { year: this.year, month: this.month, day: this.day, hour: 0, minute: 0, second: 0, millisecond: 0 },
      dateFromParts({ year: this.year, month: this.month, day: this.day, hour: 0, minute: 0, second: 0, millisecond: 0 }),
    );
  }

  toString(): string {
    return this.isoformat();
  }

  valueOf(): number {
    return utcTimestamp(this.year, this.month - 1, this.day);
  }
}

export class DbtTime {
  constructor(
    readonly hour: number,
    readonly minute: number,
    readonly second = 0,
    readonly microsecond = 0,
  ) {}

  isoformat(): string {
    const base = `${pad(this.hour)}:${pad(this.minute)}:${pad(this.second)}`;
    return this.microsecond ? `${base}.${pad(this.microsecond, 6)}` : base;
  }

  toString(): string {
    return this.isoformat();
  }

  valueOf(): number {
    return ((this.hour * 60 + this.minute) * 60 + this.second) * 1000 + this.microsecond / 1000;
  }
}

export class DbtDateTime {
  constructor(
    readonly value: Date,
    readonly timeZone?: string,
    readonly fixedOffsetMinutes?: number,
  ) {}

  parts(): DateParts {
    if (this.fixedOffsetMinutes !== undefined) return utcParts(new Date(this.value.getTime() + this.fixedOffsetMinutes * 60_000));
    return this.timeZone ? partsInZone(this.value, this.timeZone) : localParts(this.value);
  }

  get tzinfo(): DbtTimeZone | null {
    if (this.fixedOffsetMinutes !== undefined) {
      const name = this.timeZone ?? (this.fixedOffsetMinutes === 0 ? "UTC" : `UTC${offsetText(this.fixedOffsetMinutes, true)}`);
      return new DbtTimeZone(name, this.fixedOffsetMinutes);
    }
    return this.timeZone === undefined ? null : new DbtTimeZone(this.timeZone);
  }

  private offset(): number | undefined {
    return this.fixedOffsetMinutes ?? (this.timeZone ? offsetMinutes(this.value, this.timeZone) : undefined);
  }

  isoformat(sep = "T", timespec = "auto"): string {
    const parts = this.parts();
    const base = `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}${sep}${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
    const fraction = parts.millisecond ? `.${pad(parts.millisecond, 3)}` : "";
    const offset = this.offset() === undefined ? "" : offsetText(this.offset()!, true);
    return `${base}${timespec === "seconds" ? "" : fraction}${offset}`;
  }

  strftime(format: string): string {
    const parts = this.parts();
    const formattingValue =
      this.fixedOffsetMinutes === undefined
        ? this.value
        : new Date(utcTimestamp(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond));
    return formatDateParts(format, parts, formattingValue, this.fixedOffsetMinutes === undefined ? this.timeZone : undefined, this.fixedOffsetMinutes);
  }

  date(): DbtDate {
    const parts = this.parts();
    return new DbtDate(parts.year, parts.month, parts.day);
  }

  time(): DbtTime {
    const parts = this.parts();
    return new DbtTime(parts.hour, parts.minute, parts.second, parts.millisecond * 1000);
  }

  timestamp(): number {
    return this.value.getTime() / 1000;
  }

  weekday(): number {
    const parts = this.parts();
    return (new Date(utcTimestamp(parts.year, parts.month - 1, parts.day)).getUTCDay() + 6) % 7;
  }

  isoweekday(): number {
    return this.weekday() + 1;
  }

  replace(...args: unknown[]): DbtDateTime {
    const { positional, keywords } = splitArguments(args);
    const parts = { ...this.parts() };
    for (const [index, key] of ["year", "month", "day", "hour", "minute", "second"].entries()) {
      const value = Object.hasOwn(keywords, key) ? keywords[key] : positional[index];
      if (value !== undefined) parts[key as keyof DateParts] = numeric(value);
    }
    const microsecond = Object.hasOwn(keywords, "microsecond") ? keywords.microsecond : positional[6];
    if (microsecond !== undefined) parts.millisecond = Math.floor(numeric(microsecond) / 1000);
    const hasTimeZone = Object.hasOwn(keywords, "tzinfo") || positional.length > 7;
    const timeZoneValue = Object.hasOwn(keywords, "tzinfo") ? keywords.tzinfo : positional[7];
    let timeZone = this.timeZone;
    let fixedOffsetMinutes = this.fixedOffsetMinutes;
    if (hasTimeZone) {
      if (timeZoneValue === undefined || timeZoneValue === null) {
        timeZone = undefined;
        fixedOffsetMinutes = undefined;
      } else if (timeZoneValue instanceof DbtTimeZone) {
        timeZone = timeZoneValue.name;
        fixedOffsetMinutes = timeZoneValue.fixedOffsetMinutes;
      } else {
        throw new TypeError("datetime.replace() tzinfo must be a timezone or None");
      }
    }
    validateDateParts(parts);
    const date =
      fixedOffsetMinutes !== undefined
        ? new Date(
            utcTimestamp(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond) - fixedOffsetMinutes * 60_000,
          )
        : timeZone
          ? dateFromPartsInZone(parts, timeZone)
          : dateFromParts(parts);
    return new DbtDateTime(date, timeZone, fixedOffsetMinutes);
  }

  astimezone(zone?: DbtTimeZone): DbtDateTime {
    return new DbtDateTime(this.value, zone?.name ?? Intl.DateTimeFormat().resolvedOptions().timeZone, zone?.fixedOffsetMinutes);
  }

  utcoffset(): DbtTimeDelta {
    return new DbtTimeDelta({ minutes: this.offset() ?? -this.value.getTimezoneOffset() });
  }

  tzname(): string {
    return this.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  valueOf(): number {
    return this.value.getTime();
  }

  toJSON(): string {
    return this.value.toISOString();
  }

  toString(): string {
    const parts = this.parts();
    const fraction = parts.millisecond ? `.${pad(parts.millisecond, 3)}` : "";
    const offset = this.offset() === undefined ? "" : offsetText(this.offset()!, true);
    return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}${fraction}${offset}`;
  }
}

export class DbtTimeZone {
  constructor(
    readonly name: string,
    readonly fixedOffsetMinutes?: number,
  ) {
    if (fixedOffsetMinutes === undefined) new Intl.DateTimeFormat("en-US", { timeZone: name });
  }

  localize(value: unknown): DbtDateTime {
    if (!(value instanceof DbtDateTime)) throw new TypeError("timezone.localize() requires a datetime value");
    const parts = value.parts();
    const date =
      this.fixedOffsetMinutes !== undefined
        ? new Date(
            utcTimestamp(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond) - this.fixedOffsetMinutes * 60_000,
          )
        : dateFromPartsInZone(parts, this.name);
    return new DbtDateTime(date, this.name, this.fixedOffsetMinutes);
  }

  normalize(value: unknown): DbtDateTime {
    if (!(value instanceof DbtDateTime)) throw new TypeError("timezone.normalize() requires a datetime value");
    return new DbtDateTime(value.value, this.name, this.fixedOffsetMinutes);
  }

  utcoffset(value: unknown): DbtTimeDelta {
    if (!(value instanceof DbtDateTime)) return new DbtTimeDelta();
    return new DbtTimeDelta({ minutes: this.fixedOffsetMinutes ?? offsetMinutes(value.value, this.name) });
  }

  toString(): string {
    return this.name;
  }
}

function formatDateParts(format: string, parts: DateParts, value: Date, timeZone?: string, fixedOffsetMinutes?: number): string {
  const weekday = new Date(utcTimestamp(parts.year, parts.month - 1, parts.day)).getUTCDay();
  const dayOfYear = Math.floor((utcTimestamp(parts.year, parts.month - 1, parts.day) - utcTimestamp(parts.year, 0, 1)) / 86_400_000) + 1;
  const formatter = (options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat("en-US", { ...options, ...(timeZone ? { timeZone } : {}) }).format(value);
  const replacements: Record<string, string> = {
    "%Y": pad(parts.year, 4),
    "%y": pad(parts.year % 100),
    "%m": pad(parts.month),
    "%d": pad(parts.day),
    "%H": pad(parts.hour),
    "%I": pad(((parts.hour + 11) % 12) + 1),
    "%M": pad(parts.minute),
    "%S": pad(parts.second),
    "%f": `${pad(parts.millisecond, 3)}000`,
    "%j": pad(dayOfYear, 3),
    "%w": String(weekday),
    "%u": String(weekday === 0 ? 7 : weekday),
    "%a": formatter({ weekday: "short" }),
    "%A": formatter({ weekday: "long" }),
    "%b": formatter({ month: "short" }),
    "%B": formatter({ month: "long" }),
    "%p": parts.hour < 12 ? "AM" : "PM",
    "%z": fixedOffsetMinutes !== undefined ? offsetText(fixedOffsetMinutes, false) : timeZone ? offsetText(offsetMinutes(value, timeZone), false) : "",
    "%Z": timeZone ?? (fixedOffsetMinutes === undefined ? "" : offsetText(fixedOffsetMinutes, false)),
    "%%": "%",
  };
  return format.replace(/%[YymdHIMSfjwuabBp zZ%]/g, (token) => replacements[token] ?? token);
}

export type DbtDateFormatKind = "datetimeformat" | "timeformat" | "dateformat";

function ordinalDate(year: number, ordinal: number): DateParts {
  if (!Number.isInteger(year) || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > 366) {
    throw new TypeError("Date sequence must contain a valid year and ordinal day");
  }
  const value = new Date(0);
  value.setUTCFullYear(year, 0, ordinal);
  value.setUTCHours(0, 0, 0, 0);
  const parts = utcParts(value);
  validateDateParts(parts);
  return parts;
}

function assumeDateTimeZone(datetime: DbtDateTime, timeZone: string): DbtDateTime {
  const parts = datetime.parts();
  const wallClock = new Date(0);
  wallClock.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  wallClock.setUTCHours(parts.hour, parts.minute, parts.second, parts.millisecond);
  const utcDateTime = new DbtDateTime(wallClock, "UTC");
  return timeZone === "original" ? utcDateTime : new DbtTimeZone(timeZone).localize(utcDateTime);
}

function dateFilterInput(value: unknown, timeZone: string): { datetime: DbtDateTime; hasTime: boolean; timeZoneHandled: boolean } {
  if (value instanceof DbtDateTime) {
    const naive = value.timeZone === undefined && value.fixedOffsetMinutes === undefined;
    return { datetime: naive ? assumeDateTimeZone(value, timeZone) : value, hasTime: true, timeZoneHandled: naive };
  }
  if (value instanceof DbtDate) {
    const date = new Date(0);
    date.setUTCFullYear(value.year, value.month - 1, value.day);
    date.setUTCHours(0, 0, 0, 0);
    return { datetime: new DbtDateTime(date, "UTC"), hasTime: false, timeZoneHandled: true };
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new TypeError("not a valid date or timestamp");
    return { datetime: new DbtDateTime(value, "UTC"), hasTime: true, timeZoneHandled: false };
  }
  if (typeof value === "number" || typeof value === "bigint") {
    const timestamp = Number(value);
    const date = new Date(timestamp * 1000);
    if (!Number.isFinite(timestamp) || !Number.isFinite(date.getTime())) throw new TypeError("date out of range");
    return { datetime: new DbtDateTime(date, "UTC"), hasTime: true, timeZoneHandled: false };
  }
  if (typeof value === "string") {
    const normalized = value.endsWith("z") ? `${value.slice(0, -1)}Z` : value;
    const parsed = parseDateTime(normalized);
    const hasTime = /^\d{4}-\d{2}-\d{2}[T ]/.test(normalized);
    if (!hasTime) {
      const parts = parsed.parts();
      const date = new Date(0);
      date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
      date.setUTCHours(0, 0, 0, 0);
      return { datetime: new DbtDateTime(date, "UTC"), hasTime: false, timeZoneHandled: true };
    }
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized);
    if (hasZone) return { datetime: parsed, hasTime: true, timeZoneHandled: false };
    return { datetime: assumeDateTimeZone(parsed, timeZone), hasTime: true, timeZoneHandled: true };
  }
  if (Array.isArray(value)) {
    const values = value.map((item) => {
      const number = Number(item);
      if (!Number.isInteger(number)) throw new TypeError("date sequence components must be integers");
      return number;
    });
    if (values.length === 2) {
      const [year, ordinal] = values;
      const parts = ordinalDate(year!, ordinal!);
      const date = new Date(0);
      date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
      date.setUTCHours(0, 0, 0, 0);
      return { datetime: new DbtDateTime(date, "UTC"), hasTime: false, timeZoneHandled: true };
    }
    if (values.length === 6) {
      const [year, ordinal, hour, minute, second, nanosecond] = values;
      const parts = ordinalDate(year!, ordinal!);
      if (hour! < 0 || hour! > 23 || minute! < 0 || minute! > 59 || second! < 0 || second! > 59 || nanosecond! < 0 || nanosecond! >= 1_000_000_000) {
        throw new TypeError("Datetime sequence components are out of range");
      }
      const date = new Date(0);
      date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
      date.setUTCHours(hour!, minute!, second!, Math.floor(nanosecond! / 1_000_000));
      const datetimeParts = utcParts(date);
      validateDateParts(datetimeParts);
      return { datetime: assumeDateTimeZone(new DbtDateTime(date, "UTC"), timeZone), hasTime: true, timeZoneHandled: true };
    }
  }
  throw new TypeError("value is not a datetime");
}

function isoWeekNumber(parts: DateParts): number {
  const date = new Date(utcTimestamp(parts.year, parts.month - 1, parts.day));
  const weekday = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - weekday + 3);
  const firstThursday = new Date(utcTimestamp(date.getUTCFullYear(), 0, 4));
  const firstWeekday = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstWeekday + 3);
  return 1 + Math.round((date.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
}

function formatTimeDescription(format: string, datetime: DbtDateTime): string {
  const parts = datetime.parts();
  const date = new Date(utcTimestamp(parts.year, parts.month - 1, parts.day));
  const dayOfYear = Math.floor((date.getTime() - utcTimestamp(parts.year, 0, 1)) / 86_400_000) + 1;
  const offsetMinutes = Math.round(datetime.utcoffset().total_seconds() / 60);
  const attributeMap = (source: string): Record<string, string> =>
    Object.fromEntries(
      source
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((entry) => {
          const separator = entry.indexOf(":");
          return separator < 0 ? [entry, ""] : [entry.slice(0, separator), entry.slice(separator + 1)];
        }),
    );
  const monthName = (style: "short" | "long"): string => new Intl.DateTimeFormat("en-US", { month: style, timeZone: "UTC" }).format(date);
  const weekdayName = (style: "short" | "long"): string => new Intl.DateTimeFormat("en-US", { weekday: style, timeZone: "UTC" }).format(date);
  const number = (value: number, width: number, attributes: Record<string, string>): string => {
    const rendered = String(value);
    if (attributes.padding === "none") return rendered;
    return rendered.padStart(width, attributes.padding === "space" ? " " : "0");
  };
  const component = (name: string, attributes: Record<string, string>): string => {
    switch (name) {
      case "year":
        return number(attributes.repr === "last_two" ? parts.year % 100 : parts.year, attributes.repr === "last_two" ? 2 : 4, attributes);
      case "month":
        if (attributes.repr === "short") return monthName("short");
        if (attributes.repr === "long") return monthName("long");
        return number(parts.month, 2, attributes);
      case "day":
        return number(parts.day, 2, attributes);
      case "ordinal":
        return number(dayOfYear, 3, attributes);
      case "weekday": {
        if (attributes.repr === "short") return weekdayName("short");
        if (attributes.repr === "long" || attributes.repr === undefined) return weekdayName("long");
        const mondayIndex = (date.getUTCDay() + 6) % 7;
        return String(mondayIndex + (attributes.one_indexed === "false" ? 0 : 1));
      }
      case "week_number":
        return number(isoWeekNumber(parts), 2, attributes);
      case "hour": {
        const hour = attributes.repr === "12" ? ((parts.hour + 11) % 12) + 1 : parts.hour;
        return number(hour, 2, attributes);
      }
      case "minute":
        return number(parts.minute, 2, attributes);
      case "second":
        return number(parts.second, 2, attributes);
      case "subsecond": {
        const fraction = `${pad(parts.millisecond, 3)}000000`;
        const digits = attributes.digits;
        if (digits === undefined) return fraction.replace(/0+$/, "") || "0";
        if (digits.endsWith("+")) return fraction.slice(0, Number(digits.slice(0, -1))).replace(/0+$/, "") || "0";
        return fraction.slice(0, Number(digits));
      }
      case "period":
        return attributes.case === "lower" ? (parts.hour < 12 ? "am" : "pm") : parts.hour < 12 ? "AM" : "PM";
      case "offset_hour": {
        const hours = Math.trunc(Math.abs(offsetMinutes) / 60);
        const sign = offsetMinutes < 0 ? "-" : attributes.sign === "mandatory" ? "+" : "";
        return `${sign}${number(hours, 2, attributes)}`;
      }
      case "offset_minute":
        return number(Math.abs(offsetMinutes) % 60, 2, attributes);
      case "offset_second":
        return "00";
      case "unix_timestamp":
        return String(Math.floor(datetime.timestamp()));
      default:
        throw new TypeError(`Unsupported datetime format component ${JSON.stringify(name)}`);
    }
  };
  let result = "";
  for (let index = 0; index < format.length; ) {
    if (format.startsWith("[[", index)) {
      result += "[";
      index += 2;
      continue;
    }
    if (format.startsWith("]]", index)) {
      result += "]";
      index += 2;
      continue;
    }
    if (format[index] !== "[") {
      result += format[index] ?? "";
      index += 1;
      continue;
    }
    const end = format.indexOf("]", index + 1);
    if (end < 0) throw new TypeError("Invalid datetime format description");
    const [name, ...modifiers] = format
      .slice(index + 1, end)
      .trim()
      .split(/\s+/);
    if (!name) throw new TypeError("Invalid datetime format component");
    result += component(name, attributeMap(modifiers.join(" ")));
    index = end + 1;
  }
  return result;
}

export function dbtFormatDateFilter(value: unknown, kind: DbtDateFormatKind, format: string, timeZone: string): string {
  let { datetime, hasTime, timeZoneHandled } = dateFilterInput(value, timeZone);
  if (!hasTime && kind !== "dateformat") throw new TypeError("filter requires time, but only received a date");
  if (hasTime && !timeZoneHandled && timeZone !== "original") datetime = datetime.astimezone(new DbtTimeZone(timeZone));
  const presets: Record<DbtDateFormatKind, Record<string, string>> = {
    datetimeformat: {
      short: "[year]-[month]-[day] [hour]:[minute]",
      medium: "[month repr:short] [day padding:none] [year] [hour]:[minute]",
      long: "[month repr:long] [day padding:none] [year] [hour]:[minute]:[second]",
      full: "[weekday], [month repr:long] [day padding:none] [year] [hour]:[minute]:[second].[subsecond]",
      iso: "[year]-[month]-[day]T[hour]:[minute]:[second][offset_hour sign:mandatory]:[offset_minute]",
      unix: "[unix_timestamp]",
    },
    timeformat: {
      short: "[hour]:[minute]",
      medium: "[hour]:[minute]",
      long: "[hour]:[minute]:[second]",
      full: "[hour]:[minute]:[second].[subsecond]",
      iso: "[year]-[month]-[day]T[hour]:[minute]:[second][offset_hour sign:mandatory]:[offset_minute]",
      unix: "[unix_timestamp]",
    },
    dateformat: {
      short: "[year]-[month]-[day]",
      medium: "[month repr:short] [day padding:none] [year]",
      long: "[month repr:long] [day padding:none] [year]",
      full: "[weekday], [month repr:long] [day padding:none] [year]",
    },
  };
  const description = presets[kind][format] ?? format;
  return formatTimeDescription(description, datetime);
}

function constructDateTime(...args: unknown[]): DbtDateTime {
  const year = numeric(argument(args, 0, "year"));
  const month = numeric(argument(args, 1, "month"));
  const day = numeric(argument(args, 2, "day"));
  const hour = numeric(argument(args, 3, "hour"));
  const minute = numeric(argument(args, 4, "minute"));
  const second = numeric(argument(args, 5, "second"));
  const millisecond = Math.floor(numeric(argument(args, 6, "microsecond")) / 1000);
  const zone = argument(args, 7, "tzinfo");
  const parts: DateParts = { year, month, day, hour, minute, second, millisecond };
  validateDateParts(parts);
  const timeZone = zone instanceof DbtTimeZone ? zone.name : undefined;
  const fixedOffsetMinutes = zone instanceof DbtTimeZone ? zone.fixedOffsetMinutes : undefined;
  const date =
    fixedOffsetMinutes !== undefined
      ? new Date(utcTimestamp(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond) - fixedOffsetMinutes * 60_000)
      : timeZone
        ? dateFromPartsInZone(parts, timeZone)
        : dateFromParts(parts);
  return new DbtDateTime(date, timeZone, fixedOffsetMinutes);
}

function constructDate(...args: unknown[]): DbtDate {
  const parts: DateParts = {
    year: numeric(argument(args, 0, "year")),
    month: numeric(argument(args, 1, "month")),
    day: numeric(argument(args, 2, "day")),
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
  };
  validateDateParts(parts);
  return new DbtDate(parts.year, parts.month, parts.day);
}

function constructTime(...args: unknown[]): DbtTime {
  return new DbtTime(
    numeric(argument(args, 0, "hour")),
    numeric(argument(args, 1, "minute")),
    numeric(argument(args, 2, "second")),
    numeric(argument(args, 3, "microsecond")),
  );
}

function dateTimeArithmetic(value: unknown, operator: unknown, delta: unknown): DbtDateTime | DbtDate {
  if (!(value instanceof DbtDateTime || value instanceof DbtDate) || !(delta instanceof DbtTimeDelta) || (operator !== "+" && operator !== "-")) {
    throw new TypeError("Date arithmetic requires a date or datetime and timedelta");
  }
  const amount = operator === "+" ? delta.milliseconds : -delta.milliseconds;
  if (value instanceof DbtDate) {
    const offsetDays = operator === "+" ? delta.days : -delta.days;
    const date = new Date(utcTimestamp(value.year, value.month - 1, value.day + offsetDays));
    return new DbtDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
  }
  return new DbtDateTime(new Date(value.value.getTime() + amount), value.timeZone, value.fixedOffsetMinutes);
}

type ReFlags = { ignoreCase?: boolean; multiline?: boolean; dotAll?: boolean; global?: boolean; verbose?: boolean };

function regexFlags(flags: unknown): ReFlags {
  if (typeof flags === "string")
    return {
      ignoreCase: flags.includes("i"),
      multiline: flags.includes("m"),
      dotAll: flags.includes("s"),
      global: flags.includes("g"),
      verbose: flags.includes("x"),
    };
  const value = numeric(flags);
  return { ignoreCase: (value & 2) !== 0, multiline: (value & 8) !== 0, dotAll: (value & 16) !== 0, verbose: (value & 64) !== 0 };
}

function normalizePythonRegex(pattern: string, verbose: boolean): string {
  let output = "";
  let characterClass = false;
  let escaped = false;
  let comment = false;
  for (const character of pattern) {
    if (comment) {
      if (character === "\n") {
        comment = false;
      }
      continue;
    }
    if (escaped) {
      output += character;
      escaped = false;
      continue;
    }
    if (character === "\\") {
      output += character;
      escaped = true;
      continue;
    }
    if (verbose && !characterClass && character === "#") {
      comment = true;
      continue;
    }
    if (character === "[") characterClass = true;
    else if (character === "]") characterClass = false;
    if (verbose && !characterClass && /\s/.test(character)) continue;
    output += character;
  }
  return output
    .replaceAll("(?P<", "(?<")
    .replace(/\(\?P=([A-Za-z_][A-Za-z0-9_]*)\)/g, "\\k<$1>")
    .replaceAll("\\A", "^")
    .replaceAll("\\Z", "$");
}

function makeRegex(pattern: string, flags: unknown, global = false): RegExp {
  const normalized = regexFlags(flags);
  const source = normalizePythonRegex(pattern, normalized.verbose === true);
  return new RegExp(
    source,
    `d${normalized.ignoreCase ? "i" : ""}${normalized.multiline ? "m" : ""}${normalized.dotAll ? "s" : ""}${global || normalized.global ? "g" : ""}`,
  );
}

class DbtRegexMatch {
  constructor(readonly match: RegExpExecArray) {}

  private range(group: unknown): [number, number] {
    type MatchIndices = Array<[number, number] | undefined> & { groups?: Record<string, [number, number] | undefined> };
    const indices = (this.match as RegExpExecArray & { indices?: MatchIndices }).indices;
    const position = typeof group === "string" ? indices?.groups?.[group] : indices?.[Number(group)];
    if (position) return position;
    const text = typeof group === "string" ? this.match.groups?.[group] : this.match[Number(group)];
    const start = this.match.index ?? 0;
    return [start, start + String(text ?? "").length];
  }

  group(...groups: unknown[]): unknown {
    const requested = groups.length === 0 ? [0] : groups;
    const values = requested.map((group) => (typeof group === "string" ? (this.match.groups?.[group] ?? null) : (this.match[Number(group)] ?? null)));
    return values.length === 1 ? values[0] : values;
  }

  groups(defaultValue: unknown = null): unknown[] {
    return this.match.slice(1).map((value) => value ?? defaultValue);
  }

  groupdict(): Record<string, string | undefined> {
    return this.match.groups ?? {};
  }

  start(group = 0): number {
    return this.range(group)[0];
  }

  end(group = 0): number {
    return this.range(group)[1];
  }

  span(group = 0): [number, number] {
    return [this.start(group), this.end(group)];
  }

  toString(): string {
    return String(this.match[0] ?? "");
  }
}

class DbtRegex {
  constructor(
    readonly pattern: string,
    readonly flags: unknown = 0,
  ) {}

  private find(value: unknown, anchored: boolean, full = false): DbtRegexMatch | null {
    const expression = makeRegex(this.pattern, this.flags);
    const input = String(value);
    const match = expression.exec(input);
    if (!match || (anchored && match.index !== 0) || (full && (match.index !== 0 || match[0]?.length !== input.length))) return null;
    return new DbtRegexMatch(match);
  }

  match(value: unknown): DbtRegexMatch | null {
    return this.find(value, true);
  }
  search(value: unknown): DbtRegexMatch | null {
    return this.find(value, false);
  }
  fullmatch(value: unknown): DbtRegexMatch | null {
    return this.find(value, true, true);
  }

  findall(value: unknown): unknown[] {
    const expression = makeRegex(this.pattern, this.flags, true);
    const results: unknown[] = [];
    for (const match of String(value).matchAll(expression)) {
      if (match.length === 1) results.push(match[0]);
      else if (match.length === 2) results.push(match[1] ?? "");
      else results.push(new DbtTuple(match.slice(1)));
    }
    return results;
  }

  *finditer(value: unknown): IterableIterator<DbtRegexMatch> {
    const expression = makeRegex(this.pattern, this.flags, true);
    for (const match of String(value).matchAll(expression)) yield new DbtRegexMatch(match as RegExpExecArray);
  }

  sub(replacement: unknown, value: unknown, count = 0): string {
    const expression = makeRegex(this.pattern, this.flags, true);
    const normalizedReplacement = String(replacement)
      .replace(/\\g<([^>]+)>/g, (_match, group: string) => `$${group}`)
      .replace(/\\(\d+)/g, (_match, group: string) => `$${group}`);
    if (count <= 0) return String(value).replace(expression, normalizedReplacement);
    let remaining = count;
    return String(value).replace(expression, (...args: unknown[]) => {
      if (remaining <= 0) return String(args[0] ?? "");
      remaining -= 1;
      return normalizedReplacement.replace(/\$(\d+)/g, (_match, index: string) => String(args[Number(index)] ?? ""));
    });
  }

  split(value: unknown, maxsplit = 0): string[] {
    const expression = makeRegex(this.pattern, this.flags, true);
    const values = String(value).split(expression);
    return maxsplit > 0 ? values.slice(0, maxsplit + 1) : values;
  }

  toString(): string {
    return `re.compile(${JSON.stringify(this.pattern)})`;
  }
}

export class DbtTuple extends Array<unknown> {
  constructor(values: readonly unknown[] = []) {
    super();
    this.push(...values);
  }

  override toString(): string {
    const values = Array.from(this, (value) =>
      typeof value === "string"
        ? `'${value.replaceAll("'", "\\'")}'`
        : value === null
          ? "None"
          : value === true
            ? "True"
            : value === false
              ? "False"
              : String(value),
    );
    return `(${values.join(", ")}${values.length === 1 ? "," : ""})`;
  }
}

function sequence(value: unknown): unknown[] {
  if (Array.isArray(value)) return [...value];
  if (typeof value === "string") return [...value];
  if (value !== null && typeof value === "object" && Symbol.iterator in value) return [...(value as Iterable<unknown>)];
  if (typeof value === "object" && value !== null) return Object.keys(value);
  throw new TypeError("Expected an iterable value");
}

function* iterate(value: unknown): IterableIterator<unknown> {
  if (Array.isArray(value)) {
    yield* value;
    return;
  }
  if (typeof value === "string") {
    yield* value;
    return;
  }
  if (typeof value === "object" && value !== null) {
    const iterator = (value as { [Symbol.iterator]?: unknown })[Symbol.iterator];
    if (typeof iterator === "function") {
      yield* value as Iterable<unknown>;
      return;
    }
    yield* Object.keys(value);
    return;
  }
  throw new TypeError("Expected an iterable value");
}

function* count(start = 0, step = 1): IterableIterator<number> {
  for (let value = start; ; value += step) yield value;
}

function* cycle(value: unknown): IterableIterator<unknown> {
  const values: unknown[] = [];
  for (const item of iterate(value)) {
    yield item;
    values.push(item);
  }
  while (values.length > 0) yield* values;
}

function* repeat(value: unknown, times?: number): IterableIterator<unknown> {
  if (times === undefined) for (;;) yield value;
  else for (let index = 0; index < Math.max(0, times); index += 1) yield value;
}

function* chain(...values: unknown[]): IterableIterator<unknown> {
  for (const value of values) yield* iterate(value);
}

function* chainFromIterable(values: unknown): IterableIterator<unknown> {
  for (const value of iterate(values)) yield* iterate(value);
}

function productTuples(values: unknown[][], repeatCount: number): IterableIterator<DbtTuple> {
  const factors = Array.from({ length: Math.max(0, repeatCount) }, () => values).flat();
  function* walk(depth: number, tuple: unknown[]): IterableIterator<DbtTuple> {
    if (depth === factors.length) {
      yield new DbtTuple(tuple);
      return;
    }
    for (const value of factors[depth] ?? []) yield* walk(depth + 1, [...tuple, value]);
  }
  return walk(0, []);
}

function* combinations(value: unknown, count: number, replacement: boolean): IterableIterator<DbtTuple> {
  const values = sequence(value);
  const chosen: unknown[] = [];
  function* walk(start: number): IterableIterator<DbtTuple> {
    if (chosen.length === count) {
      yield new DbtTuple(chosen);
      return;
    }
    for (let index = start; index < values.length; index += 1) {
      chosen.push(values[index]);
      yield* walk(replacement ? index : index + 1);
      chosen.pop();
    }
  }
  if (count >= 0 && (replacement || count <= values.length)) yield* walk(0);
}

function* permutations(value: unknown, length?: number): IterableIterator<DbtTuple> {
  const values = sequence(value);
  const chosen: unknown[] = [];
  const used = new Set<number>();
  const target = length ?? values.length;
  function* walk(): IterableIterator<DbtTuple> {
    if (chosen.length === target) {
      yield new DbtTuple(chosen);
      return;
    }
    for (let index = 0; index < values.length; index += 1) {
      if (used.has(index)) continue;
      used.add(index);
      chosen.push(values[index]);
      yield* walk();
      chosen.pop();
      used.delete(index);
    }
  }
  if (target >= 0 && target <= values.length) yield* walk();
}

function* zipLongest(...args: unknown[]): IterableIterator<DbtTuple> {
  const { positional, keywords } = splitArguments(args);
  const fill = keywords.fillvalue === undefined ? null : keywords.fillvalue;
  const iterators = positional.map((value) => iterate(value)[Symbol.iterator]());
  const exhausted = iterators.map(() => false);
  while (iterators.length > 0) {
    let hasValue = false;
    const row = iterators.map((iterator, index) => {
      if (exhausted[index]) return fill;
      const next = iterator.next();
      if (next.done) {
        exhausted[index] = true;
        return fill;
      }
      hasValue = true;
      return next.value;
    });
    if (!hasValue) return;
    yield new DbtTuple(row);
  }
}

function* islice(value: unknown, ...args: unknown[]): IterableIterator<unknown> {
  if (args.length < 1 || args.length > 3) throw new TypeError(`islice expected 1 to 3 arguments, received ${args.length}`);
  const indexValue = (input: unknown, fallback: number, name: string): number => {
    if (input === undefined || input === null) return fallback;
    const integer = typeof input === "boolean" ? Number(input) : input;
    if (typeof integer === "bigint") {
      if (integer < 0n) throw new RangeError("islice indices must be non-negative");
      if (integer > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("islice index exceeds the supported integer range");
      return Number(integer);
    }
    if (typeof integer !== "number" || !Number.isSafeInteger(integer)) {
      throw new TypeError(`${name} must be an integer or None`);
    }
    if (integer < 0) throw new RangeError("islice indices must be non-negative");
    return integer;
  };
  const start = indexValue(args.length === 1 ? 0 : args[0], 0, "start");
  const stopValue = args.length === 1 ? args[0] : args[1];
  const stop = stopValue === undefined || stopValue === null ? undefined : indexValue(stopValue, 0, "stop");
  const step = indexValue(args.length > 2 ? args[2] : 1, 1, "step");
  if (step === 0) throw new RangeError("step must be a positive integer");

  let index = 0;
  for (const item of iterate(value)) {
    if (stop !== undefined && index >= stop) break;
    if (index >= start && (index - start) % step === 0) yield item;
    index += 1;
  }
}

function* accumulate(value: unknown, func?: unknown, initial?: unknown): IterableIterator<unknown> {
  if (func !== undefined && func !== null && typeof func !== "function") throw new TypeError("accumulate() function must be callable");
  const iterator = iterate(value)[Symbol.iterator]();
  let total = initial;
  if (total === undefined || total === null) {
    const first = iterator.next();
    if (first.done) return;
    total = first.value;
    yield total;
  } else {
    yield total;
  }
  for (const item of iterator) {
    if (typeof func === "function") total = (func as (left: unknown, right: unknown) => unknown)(total, item);
    else if (typeof total === "string" && typeof item === "string") total += item;
    else if (Array.isArray(total) && Array.isArray(item)) total = [...total, ...item];
    else if (typeof total === "bigint" && typeof item === "bigint") total += item;
    else if (["number", "bigint", "boolean"].includes(typeof total) && ["number", "bigint", "boolean"].includes(typeof item))
      total = Number(total) + Number(item);
    else if ((total instanceof DbtDateTime || total instanceof DbtDate) && item instanceof DbtTimeDelta) total = dateTimeArithmetic(total, "+", item);
    else if (total instanceof DbtTimeDelta && (item instanceof DbtDateTime || item instanceof DbtDate)) total = dateTimeArithmetic(item, "+", total);
    else if (total instanceof DbtTimeDelta && item instanceof DbtTimeDelta) total = new DbtTimeDelta({ milliseconds: total.milliseconds + item.milliseconds });
    else throw new TypeError("unsupported operand types for accumulate() addition");
    yield total;
  }
}

function* compress(data: unknown, selectors: unknown): IterableIterator<unknown> {
  const values = iterate(data)[Symbol.iterator]();
  const flags = iterate(selectors)[Symbol.iterator]();
  while (true) {
    const value = values.next();
    const selected = flags.next();
    if (value.done || selected.done) return;
    if (selected.value) yield value.value;
  }
}

function* starmap(func: unknown, value: unknown): IterableIterator<unknown> {
  if (typeof func !== "function") throw new TypeError("starmap() requires a callable function");
  for (const args of iterate(value)) yield (func as (...values: unknown[]) => unknown)(...sequence(args));
}

function tee(value: unknown, count: number): DbtTuple {
  if (!Number.isSafeInteger(count)) throw new TypeError("tee() count must be an integer");
  if (count < 0) throw new RangeError("tee() count must be non-negative");
  const source = iterate(value)[Symbol.iterator]();
  const buffered: unknown[] = [];
  let sourceDone = false;
  const copies = Array.from({ length: count }, (): IterableIterator<unknown> => {
    let position = 0;
    return {
      next(): IteratorResult<unknown> {
        if (position >= buffered.length && !sourceDone) {
          const next = source.next();
          if (next.done) sourceDone = true;
          else buffered.push(next.value);
        }
        if (position >= buffered.length) return { value: undefined, done: true };
        const result = { value: buffered[position]!, done: false };
        position += 1;
        return result;
      },
      [Symbol.iterator](): IterableIterator<unknown> {
        return this;
      },
    };
  });
  return new DbtTuple(copies);
}

const datetimeConstructor = Object.assign((...args: unknown[]) => constructDateTime(...args), {
  now: (...args: unknown[]) => {
    const zone = argument(args, 0, "tz");
    return new DbtDateTime(new Date(), zone instanceof DbtTimeZone ? zone.name : undefined, zone instanceof DbtTimeZone ? zone.fixedOffsetMinutes : undefined);
  },
  today: () => new DbtDateTime(new Date()),
  utcnow: () => new DbtDateTime(new Date(), "UTC"),
  fromisoformat: (value: unknown) => parseDateTime(String(value)),
  fromtimestamp: (...args: unknown[]) => {
    const zone = argument(args, 1, "tz");
    return new DbtDateTime(
      new Date(numeric(argument(args, 0, "timestamp")) * 1000),
      zone instanceof DbtTimeZone ? zone.name : undefined,
      zone instanceof DbtTimeZone ? zone.fixedOffsetMinutes : undefined,
    );
  },
  strptime: (...args: unknown[]) => parseDateTimeWithFormat(String(argument(args, 0, "date_string")), String(argument(args, 1, "format"))),
});

const dateConstructor = Object.assign((...args: unknown[]) => constructDate(...args), {
  today: () => {
    const parts = localParts(new Date());
    return new DbtDate(parts.year, parts.month, parts.day);
  },
  fromisoformat: (value: unknown) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
    if (!match) throw new TypeError("Invalid ISO date");
    return constructDate(Number(match[1]), Number(match[2]), Number(match[3]));
  },
  fromtimestamp: (value: unknown) => {
    const parts = localParts(new Date(numeric(value) * 1000));
    return new DbtDate(parts.year, parts.month, parts.day);
  },
});

const regexModule = {
  IGNORECASE: 2,
  I: 2,
  MULTILINE: 8,
  M: 8,
  DOTALL: 16,
  S: 16,
  VERBOSE: 64,
  X: 64,
  ASCII: 256,
  A: 256,
  UNICODE: 32,
  U: 32,
  compile: (...args: unknown[]) => new DbtRegex(String(argument(args, 0, "pattern")), argument(args, 1, "flags")),
  match: (...args: unknown[]) => new DbtRegex(String(argument(args, 0, "pattern")), argument(args, 2, "flags")).match(argument(args, 1, "string")),
  search: (...args: unknown[]) => new DbtRegex(String(argument(args, 0, "pattern")), argument(args, 2, "flags")).search(argument(args, 1, "string")),
  fullmatch: (...args: unknown[]) => new DbtRegex(String(argument(args, 0, "pattern")), argument(args, 2, "flags")).fullmatch(argument(args, 1, "string")),
  findall: (...args: unknown[]) => new DbtRegex(String(argument(args, 0, "pattern")), argument(args, 2, "flags")).findall(argument(args, 1, "string")),
  finditer: (...args: unknown[]) => new DbtRegex(String(argument(args, 0, "pattern")), argument(args, 2, "flags")).finditer(argument(args, 1, "string")),
  sub: (...args: unknown[]) =>
    new DbtRegex(String(argument(args, 0, "pattern")), argument(args, 4, "flags")).sub(
      argument(args, 1, "repl"),
      argument(args, 2, "string"),
      numeric(argument(args, 3, "count")),
    ),
  split: (...args: unknown[]) =>
    new DbtRegex(String(argument(args, 0, "pattern")), argument(args, 3, "flags")).split(argument(args, 1, "string"), numeric(argument(args, 2, "maxsplit"))),
  escape: (value: unknown) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
};

const timezoneUtc = new DbtTimeZone("UTC", 0);
const timezoneConstructor = Object.assign(
  (...args: unknown[]) => {
    const offset = argument(args, 0, "offset");
    const name = argument(args, 1, "name");
    if (!(offset instanceof DbtTimeDelta)) throw new TypeError("datetime.timezone() requires a timedelta offset");
    const minutes = offset.milliseconds / 60_000;
    if (!Number.isInteger(minutes) || Math.abs(minutes) >= 24 * 60) throw new TypeError("Timezone offsets must be whole minutes within one day");
    return new DbtTimeZone(typeof name === "string" ? name : minutes === 0 ? "UTC" : `UTC${offsetText(minutes, true)}`, minutes);
  },
  { utc: timezoneUtc },
);

const itertoolsModule = {
  count: (...args: unknown[]) => count(numeric(argument(args, 0, "start")), numeric(argument(args, 1, "step"), 1)),
  cycle,
  repeat: (...args: unknown[]) => {
    const times = argument(args, 1, "times");
    return repeat(argument(args, 0, "object"), times === undefined ? undefined : numeric(times));
  },
  accumulate: (...args: unknown[]) => accumulate(argument(args, 0, "iterable"), argument(args, 1, "func"), argument(args, 2, "initial")),
  chain: Object.assign((...args: unknown[]) => chain(...args), { from_iterable: (value: unknown) => chainFromIterable(value) }),
  compress,
  islice,
  starmap,
  tee: (...args: unknown[]) => {
    const value = argument(args, 0, "iterable");
    const countValue = argument(args, 1, "n");
    return tee(value, countValue === undefined ? 2 : numeric(countValue));
  },
  zip_longest: (...args: unknown[]) => zipLongest(...args),
  product: (...args: unknown[]) => {
    const { positional, keywords } = splitArguments(args);
    return productTuples(positional.map(sequence), numeric(keywords.repeat, 1));
  },
  permutations: (...args: unknown[]) => {
    const length = argument(args, 1, "r");
    return permutations(argument(args, 0, "iterable"), length === undefined ? undefined : numeric(length));
  },
  combinations: (...args: unknown[]) => combinations(argument(args, 0, "iterable"), numeric(argument(args, 1, "r")), false),
  combinations_with_replacement: (...args: unknown[]) => combinations(argument(args, 0, "iterable"), numeric(argument(args, 1, "r")), true),
};

export const dbtJinjaModules = {
  datetime: {
    date: dateConstructor,
    datetime: datetimeConstructor,
    time: (...args: unknown[]) => constructTime(...args),
    timedelta: (...args: unknown[]) => new DbtTimeDelta(...args),
    tzinfo: DbtTimeZone,
    timezone: timezoneConstructor,
    UTC: timezoneUtc,
  },
  pytz: {
    utc: new DbtTimeZone("UTC"),
    UTC: new DbtTimeZone("UTC"),
    timezone: (name: unknown) => new DbtTimeZone(String(name)),
  },
  re: regexModule,
  itertools: itertoolsModule,
};

export function dbtDateTimeArithmetic(value: unknown, operator: unknown, delta: unknown): DbtDateTime | DbtDate {
  return dateTimeArithmetic(value, operator, delta);
}
