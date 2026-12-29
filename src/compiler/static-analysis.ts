import { dbtConsole } from "../core/logging.js";
import { analyze, foldIdentifier, formatType, resolveDialect, Schema, type Dialect, type SchemaMapping, type Scope, type Type } from "sqllens";
import { DbtError } from "../core/errors.js";
import { emitDbtWarning } from "../core/warnings.js";
import type { ColumnProperty, DbtAdapterColumn, DbtNode, DbtSourceNode, StaticAnalysisMode } from "../core/types.js";
import { rewriteSqlForUdfTypes, udfSignaturesForAdapter } from "./udf-static-analysis.js";

type Resource = DbtNode | DbtSourceNode;

interface RelationRecord {
  node: Resource;
  path: string[];
}

export interface OutputColumn {
  name: string;
  inferredType?: string;
  schemaType?: string;
}

interface AnalysisSqlSegment {
  outputStart: number;
  outputEnd: number;
  sourceStart: number;
  linear: boolean;
}

interface AnalysisSql {
  sql: string;
  mapOffset(offset: number): number;
}

const MODE_RANK: Record<StaticAnalysisMode, number> = { strict: 0, baseline: 1, off: 2 };

function asMode(value: unknown, fallback: StaticAnalysisMode = "baseline"): StaticAnalysisMode {
  if (value === undefined) return fallback;
  if (value === "baseline" || value === "strict" || value === "off") return value;
  throw new DbtError("static_analysis must be baseline, strict, or off", { code: "INVALID_STATIC_ANALYSIS_MODE" });
}

function dialectFor(adapterType: string): Dialect | undefined {
  try {
    // Use PostgreSQL identifier folding and quoting for DataFusion's SQL subset.
    if (adapterType === "datafusion") return resolveDialect("postgres");
    return resolveDialect(adapterType === "starburst" ? "trino" : adapterType === "lakecompute" ? "duckdb" : adapterType);
  } catch {
    return undefined;
  }
}

function maskedSqlViews(sql: string): { identifiers: string; structure: string } {
  const identifiers = sql.split("");
  const structure = sql.split("");
  const blank = (view: string[], start: number, end: number): void => {
    for (let index = start; index < end; index += 1) {
      if (view[index] !== "\n" && view[index] !== "\r") view[index] = " ";
    }
  };

  for (let index = 0; index < sql.length; ) {
    const character = sql[index] ?? "";
    const next = sql[index + 1] ?? "";
    if (character === "'" || character === '"' || character === "`") {
      const quote = character;
      const start = index;
      index += 1;
      while (index < sql.length) {
        if (quote === "'" && sql[index] === "\\" && index + 1 < sql.length) {
          index += 2;
          continue;
        }
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      if (quote === "'") blank(identifiers, start, index);
      blank(structure, start, index);
      continue;
    }
    if (character === "[") {
      const start = index;
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "]") {
          if (sql[index + 1] === "]") {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      blank(structure, start, index);
      continue;
    }
    if (character === "-" && next === "-") {
      const start = index;
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") index += 1;
      blank(identifiers, start, index);
      blank(structure, start, index);
      continue;
    }
    if (character === "/" && next === "*") {
      const start = index;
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
      blank(identifiers, start, index);
      blank(structure, start, index);
      continue;
    }
    if (character === "$" && (index === 0 || !/[A-Za-z0-9_$]/.test(sql[index - 1] ?? ""))) {
      const delimiter = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(index))?.[0];
      if (delimiter) {
        const start = index;
        const closing = sql.indexOf(delimiter, index + delimiter.length);
        index = closing < 0 ? sql.length : closing + delimiter.length;
        blank(identifiers, start, index);
        blank(structure, start, index);
        continue;
      }
    }
    index += 1;
  }
  return { identifiers: identifiers.join(""), structure: structure.join("") };
}

function snowflakeModelFunctionAnalysisSql(source: string): AnalysisSql {
  const views = maskedSqlViews(source);
  const identifier = `(?:"(?:""|[^"])*"|[A-Za-z_][A-Za-z0-9_$]*)`;
  const modelFunction = new RegExp(`${identifier}(?:\\s*\\.\\s*${identifier})*\\s*!\\s*${identifier}\\s*\\(`, "gi");
  const rewriteRange = (rangeStart: number, rangeEnd: number): { sql: string; segments: AnalysisSqlSegment[] } => {
    const nestedChunks: string[] = [];
    const nestedSegments: AnalysisSqlSegment[] = [];
    let nestedLength = 0;
    const nestedAppend = (text: string, sourceStart: number, linear: boolean): void => {
      if (text.length === 0) return;
      nestedChunks.push(text);
      nestedSegments.push({ outputStart: nestedLength, outputEnd: nestedLength + text.length, sourceStart, linear });
      nestedLength += text.length;
    };
    const nestedAppendRange = (start: number, end: number): void => nestedAppend(source.slice(start, end), start, true);
    let cursor = rangeStart;
    modelFunction.lastIndex = rangeStart;
    for (let match = modelFunction.exec(views.identifiers); match && match.index < rangeEnd; match = modelFunction.exec(views.identifiers)) {
      const start = match.index;
      const open = start + match[0].length - 1;
      let depth = 0;
      let close = -1;
      for (let index = open; index < rangeEnd; index += 1) {
        if (views.structure[index] === "(") depth += 1;
        else if (views.structure[index] === ")") {
          depth -= 1;
          if (depth === 0) {
            close = index;
            break;
          }
        }
      }
      if (start < cursor || close < 0) continue;

      nestedAppendRange(cursor, start);
      nestedAppend("CAST(ARRAY_CONSTRUCT(", start, false);
      const argumentsResult = rewriteRange(open + 1, close);
      const argumentsOutputStart = nestedLength;
      nestedChunks.push(argumentsResult.sql);
      for (const segment of argumentsResult.segments) {
        nestedSegments.push({ ...segment, outputStart: argumentsOutputStart + segment.outputStart, outputEnd: argumentsOutputStart + segment.outputEnd });
      }
      nestedLength += argumentsResult.sql.length;
      nestedAppend(") AS VARIANT)", close, false);
      cursor = close + 1;
      modelFunction.lastIndex = cursor;
    }
    nestedAppendRange(cursor, rangeEnd);
    return { sql: nestedChunks.join(""), segments: nestedSegments };
  };

  const result = rewriteRange(0, source.length);
  const sql = result.sql;
  const mapOffset = (offset: number): number => {
    const clamped = Math.max(0, Math.min(offset, sql.length));
    if (clamped === sql.length) return source.length;
    const segment = result.segments.find((candidate) => clamped >= candidate.outputStart && clamped < candidate.outputEnd);
    if (segment) return segment.linear ? segment.sourceStart + clamped - segment.outputStart : segment.sourceStart;
    const last = result.segments.at(-1);
    if (!last) return 0;
    return last.linear ? last.sourceStart + (clamped - last.outputStart) : last.sourceStart;
  };
  return { sql, mapOffset };
}

function offsetAtLineColumn(sql: string, line: number, column: number): number {
  let currentLine = 1;
  let start = 0;
  for (let index = 0; index < sql.length && currentLine < line; index += 1) {
    if (sql[index] === "\n") {
      currentLine += 1;
      start = index + 1;
    }
  }
  return Math.min(sql.length, start + column);
}

function lineColumnAtOffset(sql: string, offset: number): { line: number; column: number } {
  let line = 1;
  let start = 0;
  for (let index = 0; index < Math.min(offset, sql.length); index += 1) {
    if (sql[index] === "\n") {
      line += 1;
      start = index + 1;
    }
  }
  return { line, column: Math.max(0, offset - start) };
}

function mappedLocation(location: { line: number; column: number; offset?: number }, analyzed: AnalysisSql, source: string): { line: number; column: number } {
  const analyzedOffset = location.offset ?? offsetAtLineColumn(analyzed.sql, location.line, location.column);
  return lineColumnAtOffset(source, analyzed.mapOffset(analyzedOffset));
}

function uppercaseSnowflakeQuotedIdentifiers(sql: string): string {
  const identifiers = maskedSqlViews(sql).identifiers;
  const output = sql.split("");
  let quoted = false;
  for (let index = 0; index < identifiers.length; index += 1) {
    const character = identifiers[index] ?? "";
    if (!quoted) {
      if (character === '"') quoted = true;
      continue;
    }
    if (character === '"') {
      if (identifiers[index + 1] === '"') index += 1;
      else quoted = false;
      continue;
    }
    const upper = character.toUpperCase();
    if (upper.length === character.length) output[index] = upper;
  }
  return output.join("");
}

function analysisSqlFor(sql: string, dialect: Dialect, snowflakeIgnoreCase = false): AnalysisSql {
  const source = dialect === "snowflake" && snowflakeIgnoreCase ? uppercaseSnowflakeQuotedIdentifiers(sql) : sql;
  return dialect === "snowflake" ? snowflakeModelFunctionAnalysisSql(source) : { sql: source, mapOffset: (offset) => offset };
}

function relationPath(node: Resource, defaultDatabase?: string | null, defaultSchema?: string): string[] {
  const database = node.database ?? defaultDatabase;
  const schema = node.schema || defaultSchema;
  const identifier = node.resourceType === "source" ? node.identifier : node.alias;
  return [database, schema, identifier].filter((part): part is string => typeof part === "string" && part.trim().length > 0);
}

function identifierKey(value: string, dialect: Dialect): string {
  return foldIdentifier(value, dialect);
}

function sameSuffix(left: string[], right: string[], dialect: Dialect): boolean {
  const shorter = left.length <= right.length ? left : right;
  const longer = left.length <= right.length ? right : left;
  return (
    shorter.length > 0 &&
    shorter.every((part, index) => identifierKey(part, dialect) === identifierKey(longer[longer.length - shorter.length + index] ?? "", dialect))
  );
}

function columnMapping(columns: ColumnProperty[], inferred?: Array<{ name: string; dataType: string }>): Record<string, string> {
  const mapped = new Map<string, string>();
  for (const column of columns) mapped.set(column.name, column.dataType ?? "unknown");
  for (const column of inferred ?? []) mapped.set(column.name, column.dataType);
  return Object.fromEntries(mapped);
}

function stringMapping(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0));
}

function seedCsvRows(source: string, node: DbtNode): { columns: string[]; rows: string[][] } {
  const config = node.config;
  const delimiter = typeof config.delimiter === "string" ? config.delimiter : typeof config.field_delimiter === "string" ? config.field_delimiter : ",";
  const quote = typeof config.quote === "string" ? config.quote : '"';
  const escape = typeof config.escape === "string" ? config.escape : quote;
  if (delimiter.length !== 1 || quote.length !== 1 || escape.length !== 1) {
    throw new DbtError("Seed delimiter, quote, and escape values must each be one character", { code: "INVALID_SEED_CSV", filePath: node.originalFilePath });
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let rowStarted = false;
  const text = source.replace(/^\uFEFF/, "");
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    const next = text[index + 1] ?? "";
    if (quoted) {
      if (character === escape && next === quote) {
        field += quote;
        index += 1;
      } else if (character === quote) {
        if (next === quote && escape === quote) {
          field += quote;
          index += 1;
        } else quoted = false;
      } else field += character;
      continue;
    }
    if (character !== "\n" && character !== "\r") rowStarted = true;
    if (character === quote && field.length === 0) quoted = true;
    else if (character === delimiter) {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      row.push(field);
      field = "";
      if (rowStarted) rows.push(row);
      row = [];
      rowStarted = false;
      if (character === "\r" && next === "\n") index += 1;
    } else field += character;
  }
  if (quoted) throw new DbtError("Seed CSV contains an unclosed quoted field", { code: "INVALID_SEED_CSV", filePath: node.originalFilePath });
  if (rowStarted || field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length === 0) throw new DbtError("Seed CSV must contain a header or data row", { code: "INVALID_SEED_CSV", filePath: node.originalFilePath });

  const hasHeader = config.header !== false;
  const columns = hasHeader ? rows.shift()! : (rows[0] ?? []).map((_value, index) => `column${index + 1}`);
  if (columns.length === 0 || columns.some((column) => column.length === 0)) {
    throw new DbtError("Seed CSV column names must be non-empty", { code: "INVALID_SEED_CSV", filePath: node.originalFilePath });
  }
  if (new Set(columns).size !== columns.length) {
    throw new DbtError("Seed CSV column names must be unique", { code: "INVALID_SEED_CSV", filePath: node.originalFilePath });
  }
  for (const [index, values] of rows.entries()) {
    if (values.length !== columns.length) {
      throw new DbtError(`Seed CSV row ${index + (hasHeader ? 2 : 1)} has ${values.length} fields; expected ${columns.length}`, {
        code: "INVALID_SEED_CSV",
        filePath: node.originalFilePath,
      });
    }
  }
  return { columns, rows };
}

function inferSeedType(values: string[]): string {
  const nonEmpty = values.filter((value) => value.length > 0);
  if (nonEmpty.length === 0) return "VARCHAR";
  if (nonEmpty.every((value) => /^(true|false)$/i.test(value))) return "BOOLEAN";
  if (nonEmpty.every((value) => /^[-+]?\d+$/.test(value))) return "BIGINT";
  if (nonEmpty.every((value) => /^[-+]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][-+]?\d+)?$/.test(value))) return "DECIMAL(38, 9)";
  if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) return "DATE";
  if (nonEmpty.every((value) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value))) return "TIMESTAMP";
  return "VARCHAR";
}

function inferSeedColumns(node: DbtNode): Array<{ name: string; dataType: string }> {
  const { columns, rows } = seedCsvRows(node.rawCode, node);
  const declared = new Map(node.columns.filter((column) => column.dataType).map((column) => [column.name, column.dataType!]));
  const configuredTypes = stringMapping(node.config.columnTypes ?? node.config.column_types);
  return columns.flatMap((name, index) => {
    if (configuredTypes[name] || declared.get(name)) return [];
    return [{ name, dataType: inferSeedType(rows.map((values) => values[index] ?? "")) }];
  });
}

function insertTable(mapping: SchemaMapping, path: string[], columns: Record<string, string>): void {
  if (path.length === 0 || Object.keys(columns).length === 0) return;
  let cursor = mapping as Record<string, SchemaMapping | string>;
  for (const part of path.slice(0, -1)) {
    const child = cursor[part];
    if (typeof child !== "object" || child === null) cursor[part] = {};
    cursor = cursor[part] as Record<string, SchemaMapping | string>;
  }
  cursor[path[path.length - 1]!] = columns;
}

function schemaOriginForResource(node: Resource): "analysis" | "local" | "remote" {
  if (node.resourceType === "source") return node.config.schemaOrigin ?? "remote";
  if (node.resourceType === "model" && node.config.materialized === "ephemeral") return "analysis";
  return node.config.schemaOrigin ?? "analysis";
}

function adapterColumnMapping(columns: readonly DbtAdapterColumn[] | undefined): Record<string, string> {
  return Object.fromEntries((columns ?? []).map((column) => [column.name, column.type]));
}

function addResourceSchema(
  mapping: SchemaMapping,
  node: Resource,
  defaultDatabase?: string | null,
  defaultSchema?: string,
  remoteColumns?: ReadonlyMap<string, readonly DbtAdapterColumn[]>,
  useRemoteSchema = false,
): void {
  const origin = schemaOriginForResource(node);
  const remote = remoteColumns?.get(node.uniqueId);
  const columns: Record<string, string> = {};
  if (origin === "local") {
    Object.assign(columns, columnMapping(node.columns));
  } else if (node.resourceType === "source") {
    if (remote !== undefined) Object.assign(columns, adapterColumnMapping(remote));
    else if (!useRemoteSchema) Object.assign(columns, columnMapping(node.columns));
  } else {
    const mergeRemote =
      remote !== undefined &&
      (node.resourceType === "snapshot" ||
        (node.resourceType === "model" && (node.config.materialized === "incremental" || node.config.materialized === "distributed_incremental")));
    if (mergeRemote) Object.assign(columns, adapterColumnMapping(remote));
    Object.assign(columns, columnMapping(node.columns, node.inferredColumns));
  }
  if (node.resourceType === "seed") Object.assign(columns, stringMapping(node.config.columnTypes ?? node.config.column_types));
  const relation = relationPath(node, defaultDatabase, defaultSchema);
  insertTable(mapping, relation, columns);
  if (node.resourceType === "model" && node.config.materialized === "ephemeral" && relation.length > 0) {
    insertTable(mapping, [...relation.slice(0, -1), `__dbt__cte__${node.alias}`], columns);
  }
}

export function schemaMappingForResources(options: {
  nodes: DbtNode[];
  sources: DbtSourceNode[];
  defaultDatabase?: string | null;
  defaultSchema?: string;
  inferSeeds?: boolean;
  remoteColumns?: ReadonlyMap<string, readonly DbtAdapterColumn[]>;
}): SchemaMapping {
  const mapping: SchemaMapping = {};
  for (const source of options.sources) addResourceSchema(mapping, source, options.defaultDatabase, options.defaultSchema, options.remoteColumns);
  for (const node of options.nodes) {
    if (node.resourceType === "seed" && options.inferSeeds && !node.inferredColumns) node.inferredColumns = inferSeedColumns(node);
    addResourceSchema(mapping, node, options.defaultDatabase, options.defaultSchema, options.remoteColumns);
  }
  return mapping;
}

function columnTypeFromSchema(schema: Schema, table: string[], column: string, dialect: Dialect): string | undefined {
  const columns = schema.columnsFor(table, dialect);
  const match = columns?.find((candidate) => identifierKey(candidate.name, dialect) === identifierKey(column, dialect));
  return match?.type && match.type.toLowerCase() !== "unknown" ? match.type : undefined;
}

function expressionType(type: Type): string | undefined {
  const formatted = formatType(type);
  return formatted.toLowerCase() === "unknown" ? undefined : formatted;
}

function outputColumns(
  declaredColumns: ColumnProperty[],
  result: ReturnType<typeof analyze>,
  schema: Schema,
  dialect: Dialect,
  lineageResult: ReturnType<typeof analyze> = result,
): { columns: OutputColumn[]; failures: string[] } {
  const scope = result.scopes.root;
  const names = result.qualification.columnsOf(scope);
  if (names === "unknown") return { columns: [], failures: ["output columns could not be resolved"] };
  const seen = new Set<string>();
  const failures: string[] = [];
  const bodyScope = scope.body.kind === "setop" && scope.branches ? scope.branches.left : scope;
  const projections = bodyScope.body.kind === "select" ? bodyScope.body.projections : [];
  const hasStar = projections.some((projection) => projection.isStar);
  const declared = new Map(declaredColumns.map((column) => [identifierKey(column.name, dialect), column.dataType]));
  const lineage = lineageResult.lineage.all;
  const columns = names.map((name, index): OutputColumn => {
    const foldedName = identifierKey(name, dialect);
    if (seen.has(foldedName)) failures.push(`output column ${JSON.stringify(name)} is duplicated`);
    seen.add(foldedName);

    const positionalProjection = !hasStar && projections.length === names.length ? projections[index] : undefined;
    const namedProjection = projections.filter((projection) => {
      if (projection.isStar) return false;
      if (projection.name !== undefined) return identifierKey(projection.name, dialect) === foldedName;
      return projection.expr.kind === "column" && identifierKey(projection.expr.parts.at(-1) ?? "", dialect) === foldedName;
    });
    const projection = positionalProjection ?? (namedProjection.length === 1 ? namedProjection[0] : undefined);
    const projectedType = projection ? expressionType(result.types.typeOf(projection.expr, bodyScope)) : undefined;
    const lineageEntry = lineage.find((entry) => identifierKey(entry.output, dialect) === foldedName);
    const originType = lineageEntry?.origins
      .map((origin) => columnTypeFromSchema(schema, origin.table, origin.column, dialect))
      .find((type): type is string => type !== undefined);
    const inferredType = projectedType ?? originType;
    const schemaType = inferredType ?? declared.get(foldedName) ?? undefined;
    if (!schemaType) failures.push(`output column ${JSON.stringify(name)} has no statically known data type`);
    return {
      name,
      ...(inferredType ? { inferredType } : {}),
      ...(schemaType ? { schemaType } : {}),
    };
  });
  return { columns, failures };
}

export function analyzeStaticQuery(options: {
  sql: string;
  mode: StaticAnalysisMode;
  adapterType: string;
  schemaMapping: SchemaMapping;
  resourceId: string;
  declaredColumns?: ColumnProperty[];
  snowflakeIgnoreCase?: boolean;
}): { columns: OutputColumn[]; failures: string[] } {
  const dialect = dialectFor(options.adapterType);
  if (!dialect) {
    const message = `SQL dialect ${JSON.stringify(options.adapterType)} is not supported by static analysis`;
    if (options.mode === "strict") return { columns: [], failures: [message] };
    emitDbtWarning(
      "StaticAnalysis",
      `${message}; baseline analysis is skipped for this adapter`,
      `WARN ${message}; baseline analysis is skipped for this adapter`,
    );
    return { columns: [], failures: [] };
  }
  const schema = new Schema(options.schemaMapping);
  const analysisSql = analysisSqlFor(options.sql, dialect, options.snowflakeIgnoreCase);
  const result = analyze(analysisSql.sql, dialect, options.mode === "strict" ? { schema } : undefined);
  const syntaxMessages = result.syntaxDiagnostics.map((diagnostic) => {
    const location = mappedLocation(diagnostic, analysisSql, options.sql);
    return lineAndColumn(diagnostic.message, location.line, location.column);
  });
  if (result.errors > 0 && syntaxMessages.length === 0) syntaxMessages.push("SQL could not be parsed");
  if (options.mode === "baseline") {
    return { columns: [], failures: syntaxMessages };
  }
  const failures = [...syntaxMessages];
  for (const diagnostic of result.diagnostics) {
    const location = mappedLocation(diagnostic, analysisSql, options.sql);
    failures.push(lineAndColumn(diagnostic.message, location.line, location.column));
  }
  for (const flag of unsupportedFlags(result.scopes.root)) failures.push(`SQL construct ${JSON.stringify(flag)} is not supported by strict analysis`);
  if (failures.length > 0) return { columns: [], failures };
  const inferred = outputColumns(options.declaredColumns ?? [], result, schema, dialect);
  return { columns: inferred.columns, failures: inferred.failures };
}

function lineAndColumn(message: string, line?: number, column?: number): string {
  return line === undefined ? message : `${message} (${line}:${(column ?? 0) + 1})`;
}

function unsupportedFlags(root: Scope): string[] {
  const flags = new Set<string>();
  const visit = (scope: Scope): void => {
    const unsupported = (scope.body as { unsupported?: string[] }).unsupported ?? [];
    for (const flag of unsupported) flags.add(flag);
    for (const child of scope.children) visit(child);
  };
  visit(root);
  return [...flags];
}

function resourceForOrigin(originTable: string[], resources: RelationRecord[], dialect: Dialect): Resource | undefined {
  const matches = resources.filter((resource) => sameSuffix(originTable, resource.path, dialect));
  return matches.length === 1 ? matches[0]?.node : undefined;
}

export function analyzeRenderedModels(options: {
  nodes: Array<DbtNode | DbtSourceNode>;
  allNodes: DbtNode[];
  sources: DbtSourceNode[];
  adapterType: string;
  defaultDatabase?: string | null;
  defaultSchema?: string;
  modeOverride?: StaticAnalysisMode;
  snowflakeIgnoreCase?: boolean;
  remoteColumns?: ReadonlyMap<string, readonly DbtAdapterColumn[]>;
  udfSqlSources?: readonly string[];
}): void {
  const dialect = dialectFor(options.adapterType);
  const udfSignatures = dialect
    ? udfSignaturesForAdapter({
        adapterType: options.adapterType,
        nodes: options.allNodes,
        ...(options.udfSqlSources ? { sqlSources: options.udfSqlSources } : {}),
      })
    : [];
  const relationRecords = [...options.allNodes, ...options.sources].map((node) => ({
    node,
    path: relationPath(node, options.defaultDatabase, options.defaultSchema),
  }));
  const modes = new Map<string, StaticAnalysisMode>();
  const resourceById = new Map(options.nodes.map((node) => [node.uniqueId, node]));
  const failures: string[] = [];
  const warnedUnsupported = new Set<string>();
  for (const resource of options.nodes) {
    if (resource.resourceType === "source") continue;
    const configuredMode = asMode(options.modeOverride ?? resource.config.staticAnalysis);
    const parentModes = resource.dependsOn
      .filter((dependency) => {
        const parent = resourceById.get(dependency);
        return parent?.resourceType === "model" || parent?.resourceType === "snapshot";
      })
      .map((dependency) => modes.get(dependency))
      .filter((mode): mode is StaticAnalysisMode => mode !== undefined);
    const parentLimit =
      parentModes.length === 0
        ? "strict"
        : parentModes.reduce<StaticAnalysisMode>(
            (leastStrict, parentMode) => (MODE_RANK[parentMode] > MODE_RANK[leastStrict] ? parentMode : leastStrict),
            "strict",
          );
    const mode = MODE_RANK[configuredMode] < MODE_RANK[parentLimit] ? parentLimit : configuredMode;
    modes.set(resource.uniqueId, mode);
    if (configuredMode !== mode) {
      dbtConsole.info(`INFO ${resource.uniqueId}: static_analysis uses ${mode} because an upstream model uses a less strict mode`);
    }
  }

  const strictAncestors = new Set<string>();
  const markAncestors = (uniqueId: string): void => {
    if (strictAncestors.has(uniqueId)) return;
    strictAncestors.add(uniqueId);
    for (const dependency of resourceById.get(uniqueId)?.dependsOn ?? []) markAncestors(dependency);
  };
  for (const resource of options.nodes) {
    if (modes.get(resource.uniqueId) === "strict" && ["model", "snapshot", "test"].includes(resource.resourceType)) markAncestors(resource.uniqueId);
  }
  for (const resource of options.nodes) {
    delete resource.inferredColumns;
    delete resource.columnLineage;
    if (resource.resourceType !== "seed" || !strictAncestors.has(resource.uniqueId)) continue;
    try {
      resource.inferredColumns = inferSeedColumns(resource);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${resource.uniqueId}: ${detail}`);
    }
  }

  const schemaMapping: SchemaMapping = {};
  for (const source of options.sources) addResourceSchema(schemaMapping, source, options.defaultDatabase, options.defaultSchema, options.remoteColumns, true);
  for (const node of options.nodes) {
    if (node.resourceType !== "model" && node.resourceType !== "source") {
      addResourceSchema(schemaMapping, node, options.defaultDatabase, options.defaultSchema, options.remoteColumns, true);
    }
  }

  for (const resource of options.nodes) {
    if (resource.resourceType === "source") continue;
    const mode = modes.get(resource.uniqueId) ?? "baseline";
    if (mode === "off") continue;

    if (resource.resourceType === "model" && resource.config.materialized === "metric_view") continue;

    if (resource.resourceType === "seed" || resource.resourceType === "function" || resource.resourceType === "analysis") {
      continue;
    }
    if (resource.resourceType !== "model" && resource.resourceType !== "snapshot" && resource.resourceType !== "test") continue;

    if (!dialect) {
      const message = `SQL dialect ${JSON.stringify(options.adapterType)} is not supported by static analysis`;
      if (mode === "strict") failures.push(`${resource.uniqueId}: ${message}`);
      else if (!warnedUnsupported.has(options.adapterType)) {
        warnedUnsupported.add(options.adapterType);
        emitDbtWarning(
          "StaticAnalysis",
          `${message}; baseline analysis is skipped for this adapter`,
          `WARN ${message}; baseline analysis is skipped for this adapter`,
        );
      }
      continue;
    }

    const sql = resource.compiledCode;
    if (!sql) continue;
    if (
      mode === "strict" &&
      (resource.resourceType === "snapshot" ||
        (resource.resourceType === "model" && (resource.config.materialized === "incremental" || resource.config.materialized === "distributed_incremental")))
    ) {
      addResourceSchema(schemaMapping, resource, options.defaultDatabase, options.defaultSchema, options.remoteColumns, true);
    }
    const schema = new Schema(schemaMapping);
    const analysisSql = analysisSqlFor(sql, dialect, options.snowflakeIgnoreCase);
    const result = analyze(analysisSql.sql, dialect, mode === "strict" ? { schema } : undefined);
    let typeResult = result;
    const udfFailures: string[] = [];
    if (mode === "strict" && udfSignatures.length > 0) {
      const rewritten = rewriteSqlForUdfTypes({
        analyzed: analysisSql,
        signatures: udfSignatures,
        dialect,
        adapterType: options.adapterType,
        analysis: result,
        schema,
      });
      for (const failure of rewritten.failures) {
        const location = lineColumnAtOffset(sql, analysisSql.mapOffset(failure.offset));
        udfFailures.push(lineAndColumn(failure.message, location.line, location.column));
      }
      if (rewritten.changed) {
        const typed = analyze(rewritten.analyzed.sql, dialect, { schema });
        if (typed.errors === 0) typeResult = typed;
      }
    }
    const nodeFailures: string[] = [];
    const syntaxMessages = result.syntaxDiagnostics.map((diagnostic) => {
      const location = mappedLocation(diagnostic, analysisSql, sql);
      return lineAndColumn(diagnostic.message, location.line, location.column);
    });
    if (result.errors > 0 && syntaxMessages.length === 0) syntaxMessages.push("SQL could not be parsed");
    if (mode === "baseline") {
      for (const message of syntaxMessages) {
        emitDbtWarning(
          "StaticAnalysis",
          `${resource.uniqueId}: ${message} [${resource.originalFilePath}]`,
          `WARN ${resource.uniqueId}: ${message} [${resource.originalFilePath}]`,
        );
      }
      continue;
    }
    nodeFailures.push(...syntaxMessages);
    nodeFailures.push(...udfFailures);
    for (const diagnostic of result.diagnostics) {
      const location = mappedLocation(diagnostic, analysisSql, sql);
      nodeFailures.push(lineAndColumn(diagnostic.message, location.line, location.column));
    }
    for (const flag of unsupportedFlags(result.scopes.root)) nodeFailures.push(`SQL construct ${JSON.stringify(flag)} is not supported by strict analysis`);
    if (nodeFailures.length > 0) {
      failures.push(`${resource.uniqueId}: ${nodeFailures.join("; ")}`);
      continue;
    }

    if (resource.resourceType === "test") continue;
    const inferred = outputColumns(resource.columns, typeResult, schema, dialect, result);
    if (inferred.failures.length > 0) {
      failures.push(`${resource.uniqueId}: ${inferred.failures.join("; ")}`);
      continue;
    }
    resource.inferredColumns = inferred.columns.flatMap((column) => (column.inferredType ? [{ name: column.name, dataType: column.inferredType }] : []));
    resource.columnLineage = result.lineage.all.flatMap((entry) => {
      const childColumnName = entry.output;
      return entry.origins.flatMap((origin) => {
        const parent = resourceForOrigin(origin.table, relationRecords, dialect);
        return parent
          ? [
              {
                parentNodeUniqueId: parent.uniqueId,
                parentColumnName: origin.column,
                childNodeUniqueId: resource.uniqueId,
                childColumnName,
              },
            ]
          : [];
      });
    });
    addResourceSchema(schemaMapping, resource, options.defaultDatabase, options.defaultSchema, options.remoteColumns, true);
  }

  if (failures.length > 0) {
    const firstModel = options.nodes.find((node) => node.resourceType === "model");
    throw new DbtError(`Static analysis failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}`, {
      code: "STATIC_ANALYSIS_FAILED",
      ...(firstModel ? { filePath: firstModel.originalFilePath } : {}),
    });
  }
}
