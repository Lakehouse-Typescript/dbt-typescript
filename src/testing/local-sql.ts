import { DbtError } from "../core/errors.js";

export type LocalSqlDialect = "bigquery" | "snowflake";

function quoteWidth(sql: string, start: number, dialect: LocalSqlDialect): number {
  const quote = sql[start];
  return dialect === "bigquery" && (quote === "'" || quote === '"') && sql.startsWith(quote.repeat(3), start) ? 3 : 1;
}

function quotedEnd(sql: string, start: number, dialect: LocalSqlDialect): number {
  const quote = sql[start];
  const width = quoteWidth(sql, start, dialect);
  let index = start + width;
  while (index < sql.length) {
    const character = sql[index];
    if (character === "\\" && (quote === "`" || (dialect === "bigquery" && (quote === "'" || quote === '"'))) && index + 1 < sql.length) {
      index += 2;
      continue;
    }
    if (width === 3 && quote && sql.startsWith(quote.repeat(3), index)) return index + 3;
    if (character === quote) {
      if (sql[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return sql.length;
}

function commentEnd(sql: string, start: number): number {
  if (sql.startsWith("--", start)) {
    const newline = sql.indexOf("\n", start + 2);
    return newline < 0 ? sql.length : newline;
  }
  if (sql.startsWith("/*", start)) {
    const end = sql.indexOf("*/", start + 2);
    return end < 0 ? sql.length : end + 2;
  }
  return start;
}

function matchingParen(sql: string, open: number, dialect: LocalSqlDialect): number {
  let depth = 0;
  for (let index = open; index < sql.length; index += 1) {
    const character = sql[index];
    if (character === "'" || character === '"' || character === "`") {
      index = quotedEnd(sql, index, dialect) - 1;
      continue;
    }
    const endOfComment = commentEnd(sql, index);
    if (endOfComment !== index) {
      index = endOfComment - 1;
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function splitArguments(body: string, dialect: LocalSqlDialect): string[] {
  if (!body.trim()) return [];
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character === "'" || character === '"' || character === "`") {
      index = quotedEnd(body, index, dialect) - 1;
      continue;
    }
    const endOfComment = commentEnd(body, index);
    if (endOfComment !== index) {
      index = endOfComment - 1;
      continue;
    }
    if (character === "(") parenDepth += 1;
    else if (character === ")") parenDepth -= 1;
    else if (character === "[") bracketDepth += 1;
    else if (character === "]") bracketDepth -= 1;
    else if (character === "{") braceDepth += 1;
    else if (character === "}") braceDepth -= 1;
    else if (character === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      parts.push(body.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(body.slice(start).trim());
  return parts;
}

function quotedIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function bigQueryIdentifier(raw: string): string {
  const identifier = raw.replaceAll("\\`", "`").replaceAll("``", "`");
  return identifier.split(".").map(quotedIdentifier).join(".");
}

function bigQueryString(raw: string, decodeEscapes: boolean): string {
  let decoded = "";
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index] ?? "";
    if (!decodeEscapes || character !== "\\" || index + 1 >= raw.length) {
      decoded += character;
      continue;
    }
    const escape = raw[++index] ?? "";
    const simpleEscapes: Record<string, string> = {
      "0": "\0",
      a: "\x07",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\x0b",
      "\\": "\\",
      "'": "'",
      '"': '"',
      "?": "?",
    };
    if (simpleEscapes[escape] !== undefined) {
      decoded += simpleEscapes[escape];
      continue;
    }
    const digits = escape === "x" ? 2 : escape === "u" ? 4 : escape === "U" ? 8 : 0;
    if (digits > 0) {
      const code = raw.slice(index + 1, index + 1 + digits);
      if (new RegExp(`^[0-9a-fA-F]{${digits}}$`).test(code)) {
        decoded += String.fromCodePoint(Number.parseInt(code, 16));
        index += digits;
        continue;
      }
    }
    decoded += `\\${escape}`;
  }
  return `'${decoded.replaceAll("'", "''")}'`;
}

function datePart(argument: string | undefined): string | undefined {
  if (argument === undefined) return undefined;
  const normalized = argument
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .toLowerCase();
  const aliases: Record<string, string> = {
    yy: "year",
    yyyy: "year",
    year: "year",
    qq: "quarter",
    q: "quarter",
    quarter: "quarter",
    mm: "month",
    m: "month",
    month: "month",
    wk: "week",
    ww: "week",
    week: "week",
    dd: "day",
    d: "day",
    day: "day",
    hh: "hour",
    hour: "hour",
    mi: "minute",
    n: "minute",
    minute: "minute",
    ss: "second",
    s: "second",
    second: "second",
    ms: "millisecond",
    millisecond: "millisecond",
    us: "microsecond",
    microsecond: "microsecond",
  };
  return aliases[normalized];
}

function intervalExpression(argument: string | undefined): { amount: string; unit: string } | undefined {
  const match = argument?.trim().match(/^INTERVAL\s+([\s\S]+?)\s+(YEAR|QUARTER|MONTH|WEEK|DAY|HOUR|MINUTE|SECOND|MILLISECOND|MICROSECOND|NANOSECOND)\s*$/i);
  return match ? { amount: match[1]!.trim(), unit: match[2]!.toLowerCase() } : undefined;
}

function translatedCall(name: string, args: string[], dialect: LocalSqlDialect): string | undefined {
  const lowerName = name.toLowerCase();
  if (lowerName === "safe_cast" && dialect === "bigquery" && args.length === 1) return `TRY_CAST(${args[0]})`;
  if (lowerName === "safe_divide" && dialect === "bigquery" && args.length === 2) {
    return `((${args[0]}) / NULLIF((${args[1]}), 0))`;
  }
  if (lowerName === "iff" && dialect === "snowflake" && args.length === 3) {
    return `(CASE WHEN ${args[0]} THEN ${args[1]} ELSE ${args[2]} END)`;
  }
  if (lowerName === "nvl" && dialect === "snowflake" && args.length === 2) return `COALESCE(${args.join(", ")})`;
  if (lowerName === "zeroifnull" && dialect === "snowflake" && args.length === 1) return `COALESCE(${args[0]}, 0)`;

  if ((lowerName === "dateadd" || lowerName === "timestampadd") && dialect === "snowflake" && args.length === 3) {
    const unit = datePart(args[0]);
    if (!unit) return undefined;
    return `date_add(${args[2]}, INTERVAL (${args[1]}) ${unit.toUpperCase()})`;
  }
  if (
    ["date_add", "datetime_add", "timestamp_add", "date_sub", "datetime_sub", "timestamp_sub"].includes(lowerName) &&
    dialect === "bigquery" &&
    args.length === 2
  ) {
    const interval = intervalExpression(args[1]);
    if (!interval) return undefined;
    const subtract = lowerName.endsWith("_sub");
    const amount = subtract ? `-(${interval.amount})` : interval.amount;
    const result = `date_add(${args[0]}, INTERVAL (${amount}) ${interval.unit.toUpperCase()})`;
    return lowerName.startsWith("date_") ? `CAST(${result} AS DATE)` : result;
  }
  if (lowerName === "datediff" && dialect === "snowflake" && args.length === 3) {
    const unit = datePart(args[0]);
    if (!unit) return undefined;
    return `date_diff('${unit}', ${args[1]}, ${args[2]})`;
  }
  if ((lowerName === "date_diff" || lowerName === "datetime_diff" || lowerName === "timestamp_diff") && dialect === "bigquery" && args.length === 3) {
    const unit = datePart(args[2]);
    if (!unit) return undefined;
    return `date_diff('${unit}', ${args[1]}, ${args[0]})`;
  }
  if (["date_trunc", "datetime_trunc", "timestamp_trunc"].includes(lowerName) && args.length === 2) {
    const unit = datePart(dialect === "bigquery" ? args[1] : args[0]);
    if (!unit) return undefined;
    const value = dialect === "bigquery" ? args[0] : args[1];
    return `date_trunc('${unit}', ${value})`;
  }
  if (["format_date", "format_datetime", "format_timestamp"].includes(lowerName) && dialect === "bigquery" && args.length === 2) {
    return `strftime(${args[1]}, ${args[0]})`;
  }
  if (lowerName === "to_date" && dialect === "snowflake" && args.length === 1) return `CAST(${args[0]} AS DATE)`;
  if (lowerName === "to_timestamp" && dialect === "snowflake" && args.length === 1) return `CAST(${args[0]} AS TIMESTAMP)`;
  if (lowerName === "to_varchar" && dialect === "snowflake" && args.length === 1) return `CAST(${args[0]} AS VARCHAR)`;
  if (lowerName === "array_construct" && dialect === "snowflake") return `list_value(${args.join(", ")})`;
  if (lowerName === "array_size" && dialect === "snowflake" && args.length === 1) return `array_length(${args[0]})`;
  return undefined;
}

function translateFragment(sql: string, dialect: LocalSqlDialect): string {
  let output = "";
  let index = 0;
  while (index < sql.length) {
    const character = sql[index] ?? "";
    if (character === "'" || character === '"') {
      const end = quotedEnd(sql, index, dialect);
      const width = quoteWidth(sql, index, dialect);
      const body = sql.slice(index + width, Math.max(index + width, end - width));
      output += dialect === "bigquery" && (character === '"' || width === 3) ? bigQueryString(body, character === '"' || width === 3) : sql.slice(index, end);
      index = end;
      continue;
    }
    if (character === "`") {
      const end = quotedEnd(sql, index, dialect);
      const quoted = sql.slice(index + 1, Math.max(index + 1, end - 1));
      output += dialect === "bigquery" ? bigQueryIdentifier(quoted) : sql.slice(index, end);
      index = end;
      continue;
    }
    const endOfComment = commentEnd(sql, index);
    if (endOfComment !== index) {
      output += sql.slice(index, endOfComment);
      index = endOfComment;
      continue;
    }
    if (/[A-Za-z_]/.test(character)) {
      let wordEnd = index + 1;
      while (wordEnd < sql.length && /[A-Za-z0-9_$]/.test(sql[wordEnd] ?? "")) wordEnd += 1;
      const name = sql.slice(index, wordEnd);
      if (dialect === "bigquery" && name.toLowerCase() === "r" && (sql[wordEnd] === "'" || sql[wordEnd] === '"')) {
        const quoteIndex = wordEnd;
        const end = quotedEnd(sql, quoteIndex, dialect);
        const width = quoteWidth(sql, quoteIndex, dialect);
        const body = sql.slice(quoteIndex + width, Math.max(quoteIndex + width, end - width));
        output += bigQueryString(body, false);
        index = end;
        continue;
      }
      let open = wordEnd;
      while (/\s/.test(sql[open] ?? "")) open += 1;
      if (sql[open] === "(") {
        const close = matchingParen(sql, open, dialect);
        if (close >= 0) {
          const args = splitArguments(sql.slice(open + 1, close), dialect).map((argument) => translateFragment(argument, dialect));
          output += translatedCall(name, args, dialect) ?? `${name}${sql.slice(wordEnd, open)}(${args.join(", ")})`;
          index = close + 1;
          continue;
        }
      }
      output += name;
      index = wordEnd;
      continue;
    }
    output += character;
    index += 1;
  }
  return output;
}

export function translateLocalSqlToDuckDb(sql: string, dialect: LocalSqlDialect): string {
  try {
    return translateFragment(sql, dialect);
  } catch (error) {
    if (error instanceof DbtError) throw error;
    throw new DbtError(`Could not translate ${dialect} SQL for local unit test execution`, {
      code: "LOCAL_SQL_TRANSLATION_FAILED",
      cause: error,
    });
  }
}
