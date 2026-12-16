import { analyze, foldIdentifier, formatType, partSpanOf, type Schema, walk, type Dialect, type Type } from "sqllens";
import type { DbtFunctionMetadata, DbtNode } from "../core/types.js";

export interface StaticUdfArgument {
  name?: string;
  dataType: string;
  optional: boolean;
}

export interface StaticUdfSignature {
  names: string[][];
  arguments: StaticUdfArgument[];
  returns: string;
  aggregate: boolean;
  returnBody?: string;
}

export interface StaticUdfSql {
  sql: string;
  mapOffset(offset: number): number;
}

export interface StaticUdfFailure {
  message: string;
  offset: number;
}

interface Identifier {
  value: string;
  end: number;
}

interface ArgumentRange {
  start: number;
  end: number;
}

function skipLineComment(sql: string, index: number): number {
  while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") index += 1;
  return index;
}

function skipBlockComment(sql: string, index: number): number {
  let depth = 1;
  index += 2;
  while (index < sql.length && depth > 0) {
    if (sql[index] === "/" && sql[index + 1] === "*") {
      depth += 1;
      index += 2;
    } else if (sql[index] === "*" && sql[index + 1] === "/") {
      depth -= 1;
      index += 2;
    } else index += 1;
  }
  return index;
}

function skipQuoted(sql: string, index: number, quote: string): number {
  const closing = quote === "[" ? "]" : quote;
  index += 1;
  while (index < sql.length) {
    if (sql[index] === closing) {
      if (sql[index + 1] === closing) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    if (quote === "'" && sql[index] === "\\" && index + 1 < sql.length) index += 2;
    else index += 1;
  }
  return index;
}

function dollarDelimiterAt(sql: string, index: number): string | undefined {
  if (sql[index] !== "$" || (index > 0 && /[A-Za-z0-9_$]/.test(sql[index - 1] ?? ""))) return undefined;
  return /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(index))?.[0];
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  for (let index = 0; index < sql.length; ) {
    const character = sql[index] ?? "";
    const next = sql[index + 1] ?? "";
    if (character === "-" && next === "-") {
      index = skipLineComment(sql, index);
      continue;
    }
    if (character === "/" && next === "*") {
      index = skipBlockComment(sql, index);
      continue;
    }
    if (character === "'" || character === '"' || character === "`" || character === "[") {
      index = skipQuoted(sql, index, character);
      continue;
    }
    const delimiter = dollarDelimiterAt(sql, index);
    if (delimiter) {
      const closing = sql.indexOf(delimiter, index + delimiter.length);
      index = closing < 0 ? sql.length : closing + delimiter.length;
      continue;
    }
    if (character === ";") {
      statements.push(sql.slice(start, index));
      start = index + 1;
    }
    index += 1;
  }
  statements.push(sql.slice(start));
  return statements;
}

function skipTrivia(sql: string, index: number): number {
  while (index < sql.length) {
    if (/\s/.test(sql[index] ?? "")) {
      index += 1;
      continue;
    }
    if (sql[index] === "-" && sql[index + 1] === "-") {
      index = skipLineComment(sql, index);
      continue;
    }
    if (sql[index] === "/" && sql[index + 1] === "*") {
      index = skipBlockComment(sql, index);
      continue;
    }
    break;
  }
  return index;
}

function readWord(sql: string, index: number): { value: string; end: number } | undefined {
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(index));
  return match?.[0] ? { value: match[0], end: index + match[0].length } : undefined;
}

function readIdentifier(sql: string, index: number): Identifier | undefined {
  const character = sql[index] ?? "";
  if (character === '"' || character === "`" || character === "[") {
    const end = skipQuoted(sql, index, character);
    const close = character === "[" ? "]" : character;
    return {
      value: sql.slice(index + 1, end > index && sql[end - 1] === close ? end - 1 : end).replaceAll(close + close, close),
      end,
    };
  }
  return readWord(sql, index);
}

function readQualifiedName(sql: string, index: number): { parts: string[]; end: number } | undefined {
  const first = readIdentifier(sql, index);
  if (!first) return undefined;
  const parts = [first.value];
  let end = first.end;
  while (true) {
    const dot = skipTrivia(sql, end);
    if (sql[dot] !== ".") break;
    const nextIndex = skipTrivia(sql, dot + 1);
    const next = readIdentifier(sql, nextIndex);
    if (!next) break;
    parts.push(next.value);
    end = next.end;
  }
  return { parts, end };
}

function readClosingParen(sql: string, open: number, limit = sql.length): number {
  let depth = 0;
  for (let index = open; index < limit; ) {
    const character = sql[index] ?? "";
    const next = sql[index + 1] ?? "";
    if (character === "-" && next === "-") {
      index = skipLineComment(sql, index);
      continue;
    }
    if (character === "/" && next === "*") {
      index = skipBlockComment(sql, index);
      continue;
    }
    if (character === "'" || character === '"' || character === "`" || character === "[") {
      index = skipQuoted(sql, index, character);
      continue;
    }
    const delimiter = dollarDelimiterAt(sql, index);
    if (delimiter) {
      const closing = sql.indexOf(delimiter, index + delimiter.length);
      index = closing < 0 ? limit : closing + delimiter.length;
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

function splitArguments(sql: string, open: number, close: number): ArgumentRange[] {
  if (close <= open + 1) return [];
  const ranges: ArgumentRange[] = [];
  let start = open + 1;
  let parenDepth = 0;
  let angleDepth = 0;
  let bracketDepth = 0;
  for (let index = start; index < close; ) {
    const character = sql[index] ?? "";
    const next = sql[index + 1] ?? "";
    if (character === "-" && next === "-") {
      index = skipLineComment(sql, index);
      continue;
    }
    if (character === "/" && next === "*") {
      index = skipBlockComment(sql, index);
      continue;
    }
    if (character === "'" || character === '"' || character === "`" || character === "[") {
      if (character === "[") bracketDepth += 1;
      index = skipQuoted(sql, index, character);
      if (character === "[") bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    const delimiter = dollarDelimiterAt(sql, index);
    if (delimiter) {
      const closing = sql.indexOf(delimiter, index + delimiter.length);
      index = closing < 0 ? close : closing + delimiter.length;
      continue;
    }
    if (character === "(") parenDepth += 1;
    else if (character === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (character === "<" && isGenericTypeOpen(sql, index)) angleDepth += 1;
    else if (character === ">") angleDepth = Math.max(0, angleDepth - 1);
    else if (character === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (character === "," && parenDepth === 0 && angleDepth === 0 && bracketDepth === 0) {
      ranges.push({ start, end: index });
      start = index + 1;
    }
    index += 1;
  }
  ranges.push({ start, end: close });
  return ranges;
}

function isGenericTypeOpen(sql: string, index: number): boolean {
  const preceding = sql
    .slice(Math.max(0, index - 32), index)
    .match(/([A-Za-z_][A-Za-z0-9_$]*)\s*$/)?.[1]
    ?.toUpperCase();
  return preceding !== undefined && ["ARRAY", "MAP", "ROW", "STRUCT"].includes(preceding);
}

function typeStartWord(word: string): boolean {
  return new Set([
    "ANY",
    "ARRAY",
    "BIGINT",
    "BINARY",
    "BIT",
    "BOOL",
    "BOOLEAN",
    "BYTEA",
    "CHAR",
    "CHARACTER",
    "DATE",
    "DATETIME",
    "DEC",
    "DECIMAL",
    "DOUBLE",
    "FLOAT",
    "GEOGRAPHY",
    "GEOMETRY",
    "INT",
    "INTEGER",
    "INTERVAL",
    "JSON",
    "JSONB",
    "MAP",
    "MONEY",
    "NCHAR",
    "NUMBER",
    "NUMERIC",
    "NVARCHAR",
    "REAL",
    "RECORD",
    "ROW",
    "SMALLINT",
    "STRING",
    "STRUCT",
    "TEXT",
    "TIME",
    "TIMESTAMP",
    "TINYINT",
    "UUID",
    "VARBINARY",
    "VARCHAR",
    "VARIANT",
  ]).has(word.toUpperCase());
}

function argumentType(sql: string, range: ArgumentRange): StaticUdfArgument | undefined {
  let text = sql.slice(range.start, range.end).trim();
  text = text.slice(skipTrivia(text, 0));
  if (!text) return undefined;
  const mode = readWord(text, 0);
  if (mode && ["IN", "INOUT", "OUT", "VARIADIC"].includes(mode.value.toUpperCase())) {
    const next = skipTrivia(text, mode.end);
    if (next > mode.end) text = text.slice(next);
  }
  let optional = false;
  const defaultIndex = findTopLevelDefault(text);
  if (defaultIndex >= 0) {
    text = text.slice(0, defaultIndex).trim();
    optional = true;
  }
  const first = readIdentifier(text, 0);
  if (!first) return undefined;
  const typeStart = skipTrivia(text, first.end);
  const second = typeStart > first.end ? readIdentifier(text, typeStart) : undefined;
  const quotedName = ['"', "`", "["].includes(text[0] ?? "");
  const name = second && (quotedName || !typeStartWord(first.value)) ? first.value : undefined;
  if (name) text = text.slice(typeStart).trim();
  return text ? { ...(name ? { name } : {}), dataType: text, optional } : undefined;
}

function findTopLevelDefault(value: string): number {
  let parenDepth = 0;
  let angleDepth = 0;
  for (let index = 0; index < value.length; ) {
    const character = value[index] ?? "";
    const next = value[index + 1];
    if (character === "-" && next === "-") {
      index = skipLineComment(value, index);
      continue;
    }
    if (character === "/" && next === "*") {
      index = skipBlockComment(value, index);
      continue;
    }
    if (character === "'" || character === '"' || character === "`" || character === "[") {
      index = skipQuoted(value, index, character);
      continue;
    }
    const delimiter = dollarDelimiterAt(value, index);
    if (delimiter) {
      const closing = value.indexOf(delimiter, index + delimiter.length);
      index = closing < 0 ? value.length : closing + delimiter.length;
      continue;
    }
    if (character === "(") parenDepth += 1;
    else if (character === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (character === "<") angleDepth += 1;
    else if (character === ">") angleDepth = Math.max(0, angleDepth - 1);
    if (parenDepth === 0 && angleDepth === 0 && character === "=") return index;
    const word = readWord(value, index);
    if (word) {
      if (parenDepth === 0 && angleDepth === 0 && word.value.toUpperCase() === "DEFAULT") return index;
      index = word.end;
      continue;
    }
    index += 1;
  }
  return -1;
}

function returnTypeAfter(sql: string, index: number): string | undefined {
  let start = skipTrivia(sql, index);
  const firstWord = readWord(sql, start);
  if (!firstWord || ["TABLE", "SETOF", "TRIGGER"].includes(firstWord.value.toUpperCase())) return undefined;
  let parenDepth = 0;
  let angleDepth = 0;
  let bracketDepth = 0;
  let cursor = start;
  const stops = new Set([
    "AS",
    "CALLED",
    "COMMENT",
    "EXTERNAL",
    "HANDLER",
    "IMMUTABLE",
    "IMPORTS",
    "LANGUAGE",
    "NOT",
    "OPTIONS",
    "PACKAGES",
    "RETURN",
    "RUNTIME_VERSION",
    "SECURE",
    "STABLE",
    "VOLATILE",
  ]);
  while (cursor < sql.length) {
    const character = sql[cursor] ?? "";
    const next = sql[cursor + 1] ?? "";
    if (character === "-" && next === "-") {
      cursor = skipLineComment(sql, cursor);
      continue;
    }
    if (character === "/" && next === "*") {
      cursor = skipBlockComment(sql, cursor);
      continue;
    }
    if (character === "'" || character === '"' || character === "`" || character === "[") {
      if (character === "[") bracketDepth += 1;
      cursor = skipQuoted(sql, cursor, character);
      if (character === "[") bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (character === "(") parenDepth += 1;
    else if (character === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (character === "<") angleDepth += 1;
    else if (character === ">") angleDepth = Math.max(0, angleDepth - 1);
    else if (character === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    if (parenDepth === 0 && angleDepth === 0 && bracketDepth === 0) {
      if (character === ";") break;
      if (/\s/.test(character)) {
        const wordStart = skipTrivia(sql, cursor);
        const word = readWord(sql, wordStart);
        if (word && stops.has(word.value.toUpperCase())) break;
      }
    }
    cursor += 1;
  }
  start = skipTrivia(sql, start);
  const result = sql
    .slice(start, cursor)
    .trim()
    .replace(/[,;]+\s*$/, "");
  return result || undefined;
}

function findTopLevelWord(sql: string, start: number, expected: string): number | undefined {
  let parenDepth = 0;
  let angleDepth = 0;
  let bracketDepth = 0;
  for (let index = start; index < sql.length; ) {
    const character = sql[index] ?? "";
    const next = sql[index + 1] ?? "";
    if (character === "-" && next === "-") {
      index = skipLineComment(sql, index);
      continue;
    }
    if (character === "/" && next === "*") {
      index = skipBlockComment(sql, index);
      continue;
    }
    if (character === "'" || character === '"' || character === "`" || character === "[") {
      if (character === "[") bracketDepth += 1;
      index = skipQuoted(sql, index, character);
      if (character === "[") bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    const delimiter = dollarDelimiterAt(sql, index);
    if (delimiter) {
      const closing = sql.indexOf(delimiter, index + delimiter.length);
      index = closing < 0 ? sql.length : closing + delimiter.length;
      continue;
    }
    if (character === "(") parenDepth += 1;
    else if (character === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (character === "<") angleDepth += 1;
    else if (character === ">") angleDepth = Math.max(0, angleDepth - 1);
    else if (character === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    if (parenDepth === 0 && angleDepth === 0 && bracketDepth === 0) {
      const word = readWord(sql, index);
      if (word?.value.toUpperCase() === expected) return index;
      if (word) {
        index = word.end;
        continue;
      }
    }
    index += 1;
  }
  return undefined;
}

function bigQuerySqlFunctionBody(sql: string, start: number): string | undefined {
  const asIndex = findTopLevelWord(sql, start, "AS");
  if (asIndex === undefined) return undefined;
  const open = skipTrivia(sql, readWord(sql, asIndex)?.end ?? asIndex);
  if (sql[open] !== "(") return undefined;
  const close = readClosingParen(sql, open);
  return close < 0 ? undefined : sql.slice(open + 1, close).trim();
}

function bigQueryTypeSql(type: Type): string | undefined {
  if (type.kind === "array") {
    const element = bigQueryTypeSql(type.element);
    return element ? `ARRAY<${element}>` : undefined;
  }
  if (type.kind === "struct") {
    if (type.fields.length === 0) return undefined;
    const fields = type.fields.map((field) => {
      const fieldType = bigQueryTypeSql(field.type);
      if (!fieldType) return undefined;
      const name = field.name.replaceAll("`", "\\`");
      return `\`${name}\` ${fieldType}`;
    });
    return fields.every((field): field is string => field !== undefined) ? `STRUCT<${fields.join(", ")}>` : undefined;
  }
  if (type.kind !== "scalar") return undefined;
  const canonical = type.name.toLowerCase();
  const aliases: Record<string, string> = {
    bigint: "INT64",
    binary: "BYTES",
    bool: "BOOL",
    boolean: "BOOL",
    byte: "BYTES",
    bytes: "BYTES",
    decimal: "NUMERIC",
    double: "FLOAT64",
    float: "FLOAT64",
    float64: "FLOAT64",
    int: "INT64",
    int64: "INT64",
    integer: "INT64",
    numeric: "NUMERIC",
    real: "FLOAT64",
    smallint: "INT64",
    string: "STRING",
    timestamp: "TIMESTAMP",
    tinyint: "INT64",
    varbinary: "BYTES",
  };
  const direct = new Set(["bignumeric", "date", "datetime", "geography", "interval", "json", "numeric", "time", "timestamp"]);
  return aliases[canonical] ?? (direct.has(canonical) ? canonical.toUpperCase() : undefined);
}

function inferBigQuerySqlFunctionReturn(body: string, args: readonly StaticUdfArgument[], schema?: Schema): string | undefined {
  if (args.some((argument) => !argument.name || /\bANY\s+TYPE\b/i.test(argument.dataType))) return undefined;
  const parameters = args.map((argument) => {
    const name = argument.name!.replaceAll("`", "\\`");
    return `CAST(NULL AS ${argument.dataType}) AS \`${name}\``;
  });
  const from = parameters.length > 0 ? ` FROM (SELECT ${parameters.join(", ")}) AS __dbt_udf_args` : "";
  const sql = `SELECT (${body}) AS __dbt_udf_return${from}`;
  try {
    const result = analyze(sql, "bigquery", schema ? { schema } : undefined);
    if (result.errors > 0 || result.syntaxDiagnostics.length > 0) return undefined;
    const root = result.scopes.root;
    if (root.body.kind !== "select" || root.body.projections.length !== 1) return undefined;
    const inferred = result.types.typeOf(root.body.projections[0]!.expr, root);
    return bigQueryTypeSql(inferred);
  } catch {
    return undefined;
  }
}

function parseCreateFunction(statement: string, inferBigQueryReturn: boolean): StaticUdfSignature | undefined {
  let index = skipTrivia(statement, 0);
  const consume = (expected: string): boolean => {
    index = skipTrivia(statement, index);
    const word = readWord(statement, index);
    if (word?.value.toUpperCase() !== expected) return false;
    index = word.end;
    return true;
  };
  if (!consume("CREATE")) return undefined;
  const afterCreate = index;
  if (consume("OR")) {
    if (!consume("REPLACE")) return undefined;
  } else index = afterCreate;
  while (true) {
    const optionStart = index;
    const option = readWord(statement, skipTrivia(statement, index))?.value.toUpperCase();
    if (option && ["AGGREGATE", "EXTERNAL", "SECURE", "TEMP", "TEMPORARY"].includes(option)) {
      consume(option);
      continue;
    }
    index = optionStart;
    break;
  }
  if (!consume("FUNCTION")) return undefined;
  const afterFunction = index;
  if (consume("IF")) {
    if (!consume("NOT") || !consume("EXISTS")) return undefined;
  } else index = afterFunction;
  index = skipTrivia(statement, index);
  const name = readQualifiedName(statement, index);
  if (!name) return undefined;
  index = skipTrivia(statement, name.end);
  if (statement[index] !== "(") return undefined;
  const close = readClosingParen(statement, index);
  if (close < 0) return undefined;
  const args = splitArguments(statement, index, close).flatMap((range) => {
    const parsed = argumentType(statement, range);
    return parsed ? [parsed] : [];
  });
  const restOffset = close + 1;
  const returnsIndex = findTopLevelWord(statement, restOffset, "RETURNS") ?? findTopLevelWord(statement, restOffset, "RETURN");
  let returns =
    returnsIndex === undefined ? undefined : returnTypeAfter(statement, returnsIndex + (statement.slice(returnsIndex).match(/^RETURNS?/i)?.[0].length ?? 0));
  let returnBody: string | undefined;
  if (!returns && inferBigQueryReturn) {
    const body = bigQuerySqlFunctionBody(statement, restOffset);
    if (body) {
      returns = inferBigQuerySqlFunctionReturn(body, args);
      if (!returns && args.every((argument) => argument.name)) returnBody = body;
    }
  }
  if (!returns && !returnBody) return undefined;
  const beforeReturns = statement.slice(0, returnsIndex ?? restOffset);
  return {
    names: [name.parts],
    arguments: args,
    returns: returns ?? "",
    ...(returnBody ? { returnBody } : {}),
    aggregate: /\bAGGREGATE\b/i.test(beforeReturns) || /^\s*AGGREGATE\b/i.test(statement.slice(0, name.end)),
  };
}

export function sqlUdfSignatures(sql: string, adapterType?: string): StaticUdfSignature[] {
  return splitSqlStatements(sql).flatMap((statement) => {
    const signature = parseCreateFunction(statement, adapterType === "bigquery");
    return signature ? [signature] : [];
  });
}

function metadataSignature(node: DbtNode, metadata: DbtFunctionMetadata): StaticUdfSignature {
  const names = [[node.alias], [node.schema, node.alias]];
  if (node.database) names.push([node.database, node.schema, node.alias]);
  if (node.name !== node.alias) names.push([node.name], [node.schema, node.name]);
  return {
    names,
    arguments: metadata.arguments.map((argument) => ({ name: argument.name, dataType: argument.dataType, optional: argument.defaultValue !== undefined })),
    returns: metadata.returns.dataType,
    aggregate: metadata.type === "aggregate",
  };
}

export function udfSignaturesForAdapter(options: { adapterType: string; nodes: readonly DbtNode[]; sqlSources?: readonly string[] }): StaticUdfSignature[] {
  const signatures: StaticUdfSignature[] = [];
  for (const node of options.nodes) {
    if (node.resourceType !== "function" || !node.functionMetadata) continue;
    const nodeAdapter = node.adapter ?? (typeof node.config.adapter === "string" ? node.config.adapter : undefined);
    if (nodeAdapter && nodeAdapter !== options.adapterType) continue;
    signatures.push(metadataSignature(node, node.functionMetadata));
    for (const overload of node.functionOverloads ?? []) signatures.push(metadataSignature(node, overload.metadata));
  }
  for (const source of options.sqlSources ?? []) signatures.push(...sqlUdfSignatures(source, options.adapterType));
  return signatures;
}

function unquoteIdentifier(value: string): string {
  const first = value[0] ?? "";
  if (first === '"' || first === "`" || first === "[") {
    const close = first === "[" ? "]" : first;
    const body = value.slice(1, value.endsWith(close) ? -1 : undefined);
    return body.replaceAll(close + close, close);
  }
  return value;
}

function identifierKey(parts: readonly string[], dialect: Dialect): string {
  return parts.map((part) => foldIdentifier(unquoteIdentifier(part), dialect)).join(".");
}

function registeredFunctions(signatures: readonly StaticUdfSignature[], dialect: Dialect): Map<string, StaticUdfSignature[]> {
  const result = new Map<string, StaticUdfSignature[]>();
  for (const signature of signatures) {
    for (const name of signature.names) {
      for (let start = 0; start < name.length; start += 1) {
        const key = identifierKey(name.slice(start), dialect);
        const values = result.get(key) ?? [];
        if (!values.some((value) => value === signature)) values.push(signature);
        result.set(key, values);
      }
    }
  }
  return result;
}

function readCallName(sql: string, start: number): { parts: string[]; end: number } | undefined {
  const first = readIdentifier(sql, start);
  if (!first) return undefined;
  const parts = [first.value];
  let end = first.end;
  while (true) {
    const dot = skipTrivia(sql, end);
    if (sql[dot] !== ".") break;
    const partStart = skipTrivia(sql, dot + 1);
    const part = readIdentifier(sql, partStart);
    if (!part) break;
    parts.push(part.value);
    end = part.end;
  }
  return { parts, end };
}

function argumentCountMatches(signature: StaticUdfSignature, count: number): boolean {
  const required = signature.arguments.filter((argument) => !argument.optional).length;
  return count >= required && count <= signature.arguments.length;
}

function withoutSqlComments(sql: string): string {
  let result = "";
  for (let index = 0; index < sql.length; ) {
    const character = sql[index];
    if (character === "-" && sql[index + 1] === "-") {
      index = skipLineComment(sql, index);
      result += " ";
    } else if (character === "/" && sql[index + 1] === "*") {
      index = skipBlockComment(sql, index);
      result += " ";
    } else if (character === "'" || character === '"' || character === "`" || character === "[") {
      const end = skipQuoted(sql, index, character);
      result += sql.slice(index, end);
      index = end;
    } else {
      result += character;
      index += 1;
    }
  }
  return result;
}

function udfScalarTypeKey(value: string, adapterType: string): string | undefined {
  const base = withoutSqlComments(value)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\s*\([^)]*\)\s*$/, "");
  if (!base || /[<>:,]/.test(base)) return undefined;
  const common: Record<string, string> = {
    "character varying": "string",
    bool: "boolean",
    boolean: "boolean",
    bytea: "binary",
    bytes: "binary",
    char: "string",
    character: "string",
    decimal: "decimal",
    double: "double",
    "double precision": "double",
    float8: "double",
    int4: "int",
    integer: "int",
    numeric: "decimal",
    real: "real",
    serial: "int",
    text: "string",
    varchar: "string",
  };
  const dialectAliases: Record<string, Record<string, string>> = {
    bigquery: {
      bigint: "int",
      biginteger: "int",
      float: "double",
      float64: "double",
      int64: "int",
      smallint: "int",
      tinyint: "int",
      uint64: "int",
    },
    postgres: { int2: "smallint", int8: "bigint", float4: "real", float8: "double" },
    snowflake: { float: "double", number: "decimal", real: "double" },
  };
  return dialectAliases[adapterType]?.[base] ?? common[base] ?? base;
}

type UdfTypeFamily = "numeric" | "string" | "boolean" | "temporal" | "binary" | "other";

function udfTypeFamily(type: string): UdfTypeFamily {
  if (["tinyint", "smallint", "int", "bigint", "float", "double", "decimal"].includes(type)) return "numeric";
  if (type === "string") return "string";
  if (type === "boolean") return "boolean";
  if (["date", "timestamp", "time", "interval"].includes(type)) return "temporal";
  if (type === "binary") return "binary";
  return "other";
}

function coercionDialect(adapterType: string): string {
  if (adapterType === "lakecompute") return "duckdb";
  if (adapterType === "starburst" || adapterType === "athena") return "trino";
  if (adapterType === "spark") return "databricks";
  return adapterType;
}

function acceptsUdfArgumentType(actual: Type, parameterType: string, adapterType: string): boolean | undefined {
  if (isAnyType(parameterType)) return true;
  const expected = udfScalarTypeKey(parameterType, adapterType);
  if (!expected) return undefined;
  if (actual.kind !== "scalar") return true;
  const actualKey = udfScalarTypeKey(actual.name, adapterType);
  if (!actualKey) return undefined;
  const actualFamily = udfTypeFamily(actualKey);
  const expectedFamily = udfTypeFamily(expected);
  if (actualFamily === expectedFamily) return true;
  const dialect = coercionDialect(adapterType);
  if (actualFamily === "string" && expectedFamily === "numeric") {
    return ["databricks", "tsql", "snowflake", "redshift", "postgres", "duckdb", "sqlite", "mysql"].includes(dialect);
  }
  if ((actualFamily === "boolean" && expectedFamily === "numeric") || (actualFamily === "numeric" && expectedFamily === "boolean")) {
    return ["tsql", "mysql"].includes(dialect);
  }
  return true;
}

function isAnyType(dataType: string): boolean {
  return /\bANY\s+TYPE\b/i.test(dataType);
}

function parameterIndices(
  signature: StaticUdfSignature,
  count: number,
  argumentNames: readonly (string | undefined)[] | undefined,
  dialect: Dialect,
): number[] | undefined {
  const used = new Set<number>();
  let nextPositional = 0;
  const result: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const suppliedName = argumentNames?.[index];
    let parameterIndex: number;
    if (suppliedName) {
      const key = foldIdentifier(suppliedName, dialect);
      parameterIndex = signature.arguments.findIndex((argument) => argument.name && foldIdentifier(argument.name, dialect) === key);
      if (parameterIndex < 0) return undefined;
    } else {
      while (used.has(nextPositional)) nextPositional += 1;
      parameterIndex = nextPositional;
      nextPositional += 1;
    }
    if (parameterIndex >= signature.arguments.length || used.has(parameterIndex)) return undefined;
    used.add(parameterIndex);
    result.push(parameterIndex);
  }
  if (signature.arguments.some((argument, index) => !argument.optional && !used.has(index))) return undefined;
  return result;
}

function matchesSignatureTypes(signature: StaticUdfSignature, callTypes: FunctionCallTypes, dialect: Dialect, adapterType: string): number | null | undefined {
  const indices = parameterIndices(signature, callTypes.arguments.length, callTypes.names, dialect);
  if (!indices) return undefined;
  let specificity = 0;
  let unknown = false;
  for (let index = 0; index < indices.length; index += 1) {
    const argument = signature.arguments[indices[index]!]!;
    if (isAnyType(argument.dataType)) continue;
    const actual = callTypes.arguments[index];
    if (!actual || actual.kind === "unknown") {
      unknown = true;
      continue;
    }
    const compatible = acceptsUdfArgumentType(actual, argument.dataType, adapterType);
    if (compatible === false) return undefined;
    if (compatible === undefined) {
      unknown = true;
      continue;
    }
    const expected = udfScalarTypeKey(argument.dataType, adapterType);
    if (!expected || actual.kind !== "scalar") continue;
    const actualKey = udfScalarTypeKey(actual.name, adapterType);
    if (!actualKey) {
      unknown = true;
      continue;
    }
    specificity += expected === actualKey ? 2 : 1;
  }
  return unknown ? null : specificity;
}

function callArgumentsWithTypes(signature: StaticUdfSignature, callTypes: FunctionCallTypes, dialect: Dialect): StaticUdfArgument[] | undefined {
  const indices = parameterIndices(signature, callTypes.arguments.length, callTypes.names, dialect);
  if (!indices) return undefined;
  const result: StaticUdfArgument[] = [];
  for (let parameterIndex = 0; parameterIndex < signature.arguments.length; parameterIndex += 1) {
    const argument = signature.arguments[parameterIndex]!;
    if (!isAnyType(argument.dataType)) {
      result.push({ ...argument });
      continue;
    }
    const argumentIndex = indices.indexOf(parameterIndex);
    if (argumentIndex < 0) return undefined;
    const dataType = bigQueryTypeSql(callTypes.arguments[argumentIndex]!);
    if (!dataType) return undefined;
    result.push({ ...argument, dataType });
  }
  return result;
}

function signatureOutputAtCall(
  signature: StaticUdfSignature,
  callTypes: FunctionCallTypes | undefined,
  dialect: Dialect,
  schema: Schema,
): { type: string; aggregate: boolean } | undefined {
  let type = signature.returns;
  if (signature.returnBody) {
    if (!callTypes) return undefined;
    const argumentsWithTypes = callArgumentsWithTypes(signature, callTypes, dialect);
    if (!argumentsWithTypes) return undefined;
    const reference = signature.returnBody.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(reference) && !/^(?:true|false|null)$/i.test(reference)) {
      const argument = argumentsWithTypes.find((item) => item.name && foldIdentifier(item.name, dialect) === foldIdentifier(reference, dialect));
      if (argument) return { type: argument.dataType, aggregate: signature.aggregate };
    }
    const inferred = inferBigQuerySqlFunctionReturn(signature.returnBody, argumentsWithTypes, schema);
    if (!inferred) return undefined;
    type = inferred;
  }
  return type ? { type, aggregate: signature.aggregate } : undefined;
}

interface FunctionCallTypes {
  arguments: Type[];
  names?: (string | undefined)[];
  aggregate: boolean;
  distinct: boolean;
  window: boolean;
}

function functionCallTypes(analysis: ReturnType<typeof analyze>): Map<number, FunctionCallTypes> {
  const result = new Map<number, FunctionCallTypes>();
  for (const { node, scope } of walk(analysis.scopes)) {
    if (node.kind !== "function") continue;
    const span = partSpanOf(node.cst);
    if (!span) continue;
    result.set(span.start, {
      arguments: node.args.map((argument) => analysis.types.typeOf(argument, scope)),
      ...(node.argNames ? { names: node.argNames } : {}),
      aggregate: node.aggregate,
      distinct: node.distinct,
      window: node.window !== undefined,
    });
  }
  return result;
}

function hasKnownArgumentTypeMismatch(
  signatures: readonly StaticUdfSignature[],
  callTypes: FunctionCallTypes | undefined,
  argumentCount: number,
  dialect: Dialect,
  adapterType: string,
): boolean {
  if (
    !callTypes ||
    callTypes.arguments.length !== argumentCount ||
    callTypes.names !== undefined ||
    callTypes.aggregate ||
    callTypes.distinct ||
    callTypes.window ||
    callTypes.arguments.some((argument) => argument.kind === "unknown") ||
    signatures.some((signature) => signature.aggregate)
  )
    return false;

  const outcomes = signatures.map((signature) => matchesSignatureTypes(signature, callTypes, dialect, adapterType));
  return outcomes.length > 0 && outcomes.every((outcome) => outcome === undefined);
}

function returnTypeOfCall(
  signatures: readonly StaticUdfSignature[],
  count: number,
  callTypes: FunctionCallTypes | undefined,
  dialect: Dialect,
  adapterType: string,
  schema: Schema,
): { type: string; aggregate: boolean } | undefined {
  const arityMatches = signatures.filter(
    (signature) => argumentCountMatches(signature, count) && (!callTypes?.names || !!parameterIndices(signature, count, callTypes.names, dialect)),
  );
  if (arityMatches.length === 0) return undefined;
  const outputs = arityMatches.map((signature) => signatureOutputAtCall(signature, callTypes, dialect, schema));
  const outputKey = (output: { type: string; aggregate: boolean }): string => `${output.type.trim().toLowerCase()}\u0000${output.aggregate}`;
  const outputKeys = new Set(outputs.flatMap((output) => (output ? [outputKey(output)] : [])));
  if (outputs.every((output) => output !== undefined) && outputKeys.size === 1) return outputs[0];
  if (arityMatches.length === 1) return outputs[0];
  if (!callTypes || callTypes.arguments.length !== count) return undefined;
  const typedMatches = arityMatches.flatMap((signature, index) => {
    const specificity = matchesSignatureTypes(signature, callTypes, dialect, adapterType);
    return typeof specificity === "number" ? [{ signature, output: outputs[index], specificity }] : [];
  });
  const hasUnknownTypeMatch = arityMatches.some((signature) => matchesSignatureTypes(signature, callTypes, dialect, adapterType) === null);
  if (hasUnknownTypeMatch) return undefined;
  if (typedMatches.length === 0) return undefined;
  const maxSpecificity = Math.max(...typedMatches.map((match) => match.specificity));
  const bestMatches = typedMatches.filter((match) => match.specificity === maxSpecificity);
  if (bestMatches.some((match) => !match.output)) return undefined;
  const typedOutputKeys = new Set(bestMatches.map((match) => outputKey(match.output!)));
  if (typedOutputKeys.size !== 1) return undefined;
  return bestMatches[0]!.output;
}

function argumentValue(sql: string, range: ArgumentRange): ArgumentRange {
  let depth = 0;
  for (let index = range.start; index < range.end - 1; ) {
    const character = sql[index] ?? "";
    if (character === "'" || character === '"' || character === "`" || character === "[") {
      index = skipQuoted(sql, index, character);
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && sql[index] === "=" && sql[index + 1] === ">") return { start: index + 2, end: range.end };
    index += 1;
  }
  return range;
}

export function rewriteSqlForUdfTypes(options: {
  analyzed: StaticUdfSql;
  signatures: readonly StaticUdfSignature[];
  dialect: Dialect;
  adapterType: string;
  analysis: ReturnType<typeof analyze>;
  schema: Schema;
}): { analyzed: StaticUdfSql; failures: StaticUdfFailure[]; changed: boolean } {
  const registry = registeredFunctions(options.signatures, options.dialect);
  if (registry.size === 0) return { analyzed: options.analyzed, failures: [], changed: false };
  const source = options.analyzed.sql;
  const failures: StaticUdfFailure[] = [];
  const failuresSeen = new Set<string>();
  const callTypes = functionCallTypes(options.analysis);
  const segments: Array<{ outputStart: number; outputEnd: number; sourceStart: number; linear: boolean }> = [];
  const chunks: string[] = [];
  let outputLength = 0;
  const append = (text: string, sourceStart: number, linear: boolean): void => {
    if (!text) return;
    chunks.push(text);
    segments.push({ outputStart: outputLength, outputEnd: outputLength + text.length, sourceStart, linear });
    outputLength += text.length;
  };
  const appendRange = (start: number, end: number): void => append(source.slice(start, end), start, true);
  const findCallClose = (open: number): number => readClosingParen(source, open);

  const rewriteRange = (rangeStart: number, rangeEnd: number): void => {
    let cursor = rangeStart;
    for (let index = rangeStart; index < rangeEnd; ) {
      const character = source[index] ?? "";
      const next = source[index + 1] ?? "";
      if (character === "-" && next === "-") {
        index = skipLineComment(source, index);
        continue;
      }
      if (character === "/" && next === "*") {
        index = skipBlockComment(source, index);
        continue;
      }
      if (character === "'") {
        index = skipQuoted(source, index, character);
        continue;
      }
      const delimiter = dollarDelimiterAt(source, index);
      if (delimiter) {
        const closing = source.indexOf(delimiter, index + delimiter.length);
        index = closing < 0 ? rangeEnd : closing + delimiter.length;
        continue;
      }
      const name = readCallName(source, index);
      if (!name) {
        index += 1;
        continue;
      }
      const open = skipTrivia(source, name.end);
      if (source[open] !== "(") {
        index = name.end;
        continue;
      }
      const close = findCallClose(open);
      if (close < 0 || close >= rangeEnd) {
        index = open + 1;
        continue;
      }
      const key = identifierKey(name.parts, options.dialect);
      const candidates = registry.get(key);
      if (!candidates) {
        index = open + 1;
        continue;
      }
      const ranges = splitArguments(source, open, close);
      const parsedCallTypes = callTypes.get(index);
      const argumentNames = ranges.map((range) => {
        const start = skipTrivia(source, range.start);
        const identifier = readIdentifier(source, start);
        if (!identifier) return undefined;
        const arrow = skipTrivia(source, identifier.end);
        return source.slice(arrow, arrow + 2) === "=>" ? identifier.value : undefined;
      });
      const hasNamedArguments = argumentNames.some((name) => name !== undefined);
      const callTypeInfo = parsedCallTypes && hasNamedArguments ? { ...parsedCallTypes, names: argumentNames } : parsedCallTypes;
      const arityMatches = candidates.filter((signature) => argumentCountMatches(signature, ranges.length));
      const invalidArgumentNames =
        hasNamedArguments && !arityMatches.some((signature) => parameterIndices(signature, ranges.length, argumentNames, options.dialect));
      const invalidArgumentTypes = hasKnownArgumentTypeMismatch(arityMatches, callTypeInfo, ranges.length, options.dialect, options.adapterType);
      const selected =
        invalidArgumentNames || invalidArgumentTypes
          ? undefined
          : returnTypeOfCall(candidates, ranges.length, callTypeInfo, options.dialect, options.adapterType, options.schema);
      appendRange(cursor, index);
      if (!selected) {
        const reason = invalidArgumentNames
          ? "does not accept the supplied named arguments"
          : invalidArgumentTypes
            ? `does not accept argument types (${callTypeInfo!.arguments.map(formatType).join(", ")})`
            : candidates.some((signature) => argumentCountMatches(signature, ranges.length))
              ? "matches overloads with different return types"
              : `has no overload accepting ${ranges.length} argument${ranges.length === 1 ? "" : "s"}`;
        const message = `User-defined function ${name.parts.join(".")} ${reason}`;
        const keyForFailure = `${index}:${message}`;
        if (!failuresSeen.has(keyForFailure)) {
          failuresSeen.add(keyForFailure);
          failures.push({ message, offset: index });
        }
        appendRange(index, close + 1);
        cursor = close + 1;
        index = cursor;
        continue;
      }
      append("CAST(", index, false);
      if (selected.aggregate) append("MAX(", index, false);
      if (ranges.length > 0) {
        const firstArgument = argumentValue(source, ranges[0]!);
        rewriteRange(firstArgument.start, firstArgument.end);
      } else if (selected.aggregate) append("1", index, false);
      else append("NULL", index, false);
      if (selected.aggregate) append(")", close, false);
      append(` AS ${selected.type})`, close, false);
      cursor = close + 1;
      index = cursor;
    }
    appendRange(cursor, rangeEnd);
  };

  rewriteRange(0, source.length);
  if (segments.length === 0) return { analyzed: options.analyzed, failures, changed: false };
  const rewritten = chunks.join("");
  const mapOffset = (offset: number): number => {
    const clamped = Math.max(0, Math.min(offset, rewritten.length));
    if (clamped === rewritten.length) return options.analyzed.mapOffset(source.length);
    const segment = segments.find((candidate) => clamped >= candidate.outputStart && clamped < candidate.outputEnd);
    if (!segment) return options.analyzed.mapOffset(0);
    const inputOffset = segment.linear ? segment.sourceStart + clamped - segment.outputStart : segment.sourceStart;
    return options.analyzed.mapOffset(inputOffset);
  };
  return { analyzed: { sql: rewritten, mapOffset }, failures, changed: rewritten !== source };
}
