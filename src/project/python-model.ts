import { DbtError } from "../core/errors.js";

type PythonLiteral = string | number | boolean | null | PythonLiteral[] | { [key: string]: PythonLiteral };

function skipString(source: string, start: number): number {
  const quote = source[start];
  if (quote !== "'" && quote !== '"') return start + 1;
  const triple = source.slice(start, start + 3) === quote.repeat(3);
  const delimiter = triple ? quote.repeat(3) : quote;
  let index = start + delimiter.length;
  while (index < source.length) {
    if (source[index] === "\\") {
      index += 2;
      continue;
    }
    if (source.slice(index, index + delimiter.length) === delimiter) return index + delimiter.length;
    index += 1;
  }
  return source.length;
}

function skipComment(source: string, start: number): number {
  const end = source.indexOf("\n", start);
  return end < 0 ? source.length : end + 1;
}

function stripComments(source: string): string {
  let result = "";
  for (let index = 0; index < source.length; ) {
    const character = source[index];
    if (character === "#") {
      const end = skipComment(source, index);
      if (source[end - 1] === "\n") result += "\n";
      index = end;
    } else if (character === "'" || character === '"') {
      const end = skipString(source, index);
      result += source.slice(index, end);
      index = end;
    } else {
      result += character;
      index += 1;
    }
  }
  return result;
}

function callBodies(source: string, callName: string): string[] {
  const bodies: string[] = [];
  for (let index = 0; index < source.length; ) {
    const character = source[index];
    if (character === "#") {
      index = skipComment(source, index);
      continue;
    }
    if (character === "'" || character === '"') {
      index = skipString(source, index);
      continue;
    }
    const before = source[index - 1] ?? "";
    if (source.startsWith(callName, index) && !/[A-Za-z0-9_]/.test(before)) {
      let open = index + callName.length;
      while (/\s/.test(source[open] ?? "")) open += 1;
      if (source[open] === "(") {
        const stack: string[] = [")"];
        let cursor = open + 1;
        while (cursor < source.length && stack.length > 0) {
          const current = source[cursor];
          if (current === "#") {
            cursor = skipComment(source, cursor);
            continue;
          }
          if (current === "'" || current === '"') {
            cursor = skipString(source, cursor);
            continue;
          }
          if (current === "(") stack.push(")");
          else if (current === "[") stack.push("]");
          else if (current === "{") stack.push("}");
          else if (current === stack.at(-1)) stack.pop();
          cursor += 1;
        }
        if (stack.length !== 0) throw new DbtError(`Unclosed ${callName}() call`, { code: "INVALID_PYTHON_MODEL" });
        bodies.push(source.slice(open + 1, cursor - 1));
        index = cursor;
        continue;
      }
    }
    index += 1;
  }
  return bodies;
}

function splitTopLevel(source: string): string[] {
  const values: string[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let index = 0; index < source.length; ) {
    const character = source[index];
    if (character === "#") {
      index = skipComment(source, index);
      continue;
    }
    if (character === "'" || character === '"') {
      index = skipString(source, index);
      continue;
    }
    if (character === "(") stack.push(")");
    else if (character === "[") stack.push("]");
    else if (character === "{") stack.push("}");
    else if (character === stack.at(-1)) stack.pop();
    else if (character === "," && stack.length === 0) {
      const value = source.slice(start, index).trim();
      if (value) values.push(value);
      start = index + 1;
    }
    index += 1;
  }
  const tail = source.slice(start).trim();
  if (tail) values.push(tail);
  return values;
}

function topLevelSeparator(source: string, separator: string): number {
  const stack: string[] = [];
  for (let index = 0; index < source.length; ) {
    const character = source[index];
    if (character === "#") {
      index = skipComment(source, index);
      continue;
    }
    if (character === "'" || character === '"') {
      index = skipString(source, index);
      continue;
    }
    if (character === "(") stack.push(")");
    else if (character === "[") stack.push("]");
    else if (character === "{") stack.push("}");
    else if (character === stack.at(-1)) stack.pop();
    else if (source.startsWith(separator, index) && stack.length === 0) {
      if (separator !== "=" || (source[index - 1] !== "=" && source[index + 1] !== "=")) return index;
    }
    index += 1;
  }
  return -1;
}

function topLevelEqual(source: string): number {
  return topLevelSeparator(source, "=");
}

function stringLiteral(source: string): string | undefined {
  const value = source.trim();
  const match = /^([rRuUbB]*)("""|'''|"|')([\s\S]*)$/.exec(value);
  if (!match) return undefined;
  const prefixes = match[1] ?? "";
  const delimiter = match[2] ?? "";
  if (/[fFbB]/.test(prefixes) || delimiter.length === 0 || !value.endsWith(delimiter)) return undefined;
  const raw = /[rR]/.test(prefixes);
  const body = value.slice(prefixes.length + delimiter.length, -delimiter.length);
  if (raw) return body;
  let result = "";
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index] ?? "";
    if (character !== "\\") {
      result += character;
      continue;
    }
    const escaped = body[++index] ?? "";
    const simple: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\x0b", "\\": "\\", "'": "'", '"': '"' };
    if (Object.hasOwn(simple, escaped)) result += simple[escaped];
    else if (escaped === "\n") continue;
    else if (escaped === "x" || escaped === "u" || escaped === "U") {
      const digits = escaped === "x" ? 2 : escaped === "u" ? 4 : 8;
      const hex = body.slice(index + 1, index + 1 + digits);
      if (hex.length !== digits || !/^[\da-f]+$/i.test(hex)) return undefined;
      const codePoint = Number.parseInt(hex, 16);
      if (escaped === "U" && codePoint > 0x10ffff) return undefined;
      result += String.fromCodePoint(codePoint);
      index += digits;
    } else if (/[0-7]/.test(escaped)) {
      let octal = escaped;
      while (octal.length < 3 && /[0-7]/.test(body[index + 1] ?? "")) octal += body[++index];
      result += String.fromCodePoint(Number.parseInt(octal, 8));
    } else result += escaped;
  }
  return result;
}

function pythonLiteral(source: string): PythonLiteral | undefined {
  const value = source.trim();
  const stringValue = stringLiteral(value);
  if (stringValue !== undefined) return stringValue;
  if (value === "True") return true;
  if (value === "False") return false;
  if (value === "None") return null;
  if (
    /^[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?$/.test(value) ||
    /^[+-]?0[xX][\da-fA-F_]+$/.test(value) ||
    /^[+-]?0[oO][0-7_]+$/.test(value) ||
    /^[+-]?0[bB][01_]+$/.test(value)
  ) {
    const normalized = value.replaceAll("_", "");
    const baseMatch = /^([+-]?)(0[xX][\da-fA-F]+|0[oO][0-7]+|0[bB][01]+)$/.exec(normalized);
    const number = baseMatch
      ? Number.parseInt(baseMatch[2]!.slice(2), baseMatch[2]![1]?.toLowerCase() === "x" ? 16 : baseMatch[2]![1]?.toLowerCase() === "o" ? 8 : 2) *
        (baseMatch[1] === "-" ? -1 : 1)
      : Number(normalized);
    return Number.isFinite(number) ? number : undefined;
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    const parts = splitTopLevel(value.slice(1, -1));
    const items = parts.map(pythonLiteral);
    return items.every((item) => item !== undefined) ? (items as PythonLiteral[]) : undefined;
  }
  if (value.startsWith("(") && value.endsWith(")")) {
    const parts = splitTopLevel(value.slice(1, -1));
    if (parts.length === 1) return pythonLiteral(parts[0]!);
    const items = parts.map(pythonLiteral);
    return items.every((item) => item !== undefined) ? (items as PythonLiteral[]) : undefined;
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const result: Record<string, PythonLiteral> = {};
    for (const part of splitTopLevel(value.slice(1, -1))) {
      const separator = topLevelSeparator(part, ":");
      if (separator < 0) return undefined;
      const key = pythonLiteral(part.slice(0, separator));
      const item = pythonLiteral(part.slice(separator + 1));
      if (typeof key !== "string" || item === undefined) return undefined;
      result[key] = item;
    }
    return result;
  }
  return undefined;
}

export function parsePythonModelConfig(source: string): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const body of callBodies(source, "dbt.config")) {
    for (const argument of splitTopLevel(stripComments(body))) {
      const separator = topLevelEqual(argument);
      const key = separator < 0 ? "" : argument.slice(0, separator).trim();
      const value = separator < 0 ? undefined : pythonLiteral(argument.slice(separator + 1));
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value === undefined) {
        throw new DbtError("dbt.config() in Python models accepts keyword arguments with literal values", { code: "INVALID_PYTHON_CONFIG" });
      }
      config[key] = value;
    }
  }
  return config;
}

function literalReferenceArgument(source: string): string | number {
  const value = pythonLiteral(source);
  if (typeof value !== "string" && typeof value !== "number") {
    throw new DbtError("dbt.ref() and dbt.source() in Python models require literal string arguments", { code: "INVALID_PYTHON_REFERENCE" });
  }
  return value;
}

function jinjaArgument(value: string | number): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

export function pythonModelReferenceTemplate(source: string): string {
  const expressions: string[] = [];
  for (const body of callBodies(source, "dbt.ref")) {
    const positional: Array<string | number> = [];
    const keywords: Array<[string, string | number]> = [];
    for (const argument of splitTopLevel(stripComments(body))) {
      const separator = topLevelEqual(argument);
      if (separator < 0) positional.push(literalReferenceArgument(argument));
      else {
        const key = argument.slice(0, separator).trim();
        if (key !== "version" && key !== "v")
          throw new DbtError(`dbt.ref() does not accept ${JSON.stringify(key)} in Python models`, { code: "INVALID_PYTHON_REFERENCE" });
        keywords.push([key, literalReferenceArgument(argument.slice(separator + 1))]);
      }
    }
    if (positional.length < 1 || positional.length > 2)
      throw new DbtError("dbt.ref() in Python models requires a model name and optional package name", { code: "INVALID_PYTHON_REFERENCE" });
    expressions.push(`{{ ref(${[...positional.map(jinjaArgument), ...keywords.map(([key, value]) => `${key}=${jinjaArgument(value)}`)].join(", ")}) }}`);
  }
  for (const body of callBodies(source, "dbt.source")) {
    const args = splitTopLevel(stripComments(body)).map(literalReferenceArgument);
    if (args.length !== 2 || args.some((value) => typeof value !== "string")) {
      throw new DbtError("dbt.source() in Python models requires literal source and table names", { code: "INVALID_PYTHON_REFERENCE" });
    }
    expressions.push(`{{ source(${args.map(jinjaArgument).join(", ")}) }}`);
  }
  return expressions.join("\n");
}
