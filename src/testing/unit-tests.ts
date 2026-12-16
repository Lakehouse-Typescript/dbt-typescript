import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { SchemaMapping } from "sqllens";
import { DuckDbAdapter } from "../adapter/duckdb/duckdb-adapter.js";
import { DbtError } from "../core/errors.js";
import { emitDbtWarning } from "../core/warnings.js";
import type {
  DbtAdapter,
  DbtNode,
  DbtProfile,
  DbtSourceNode,
  StaticAnalysisMode,
  UnitTestDefinition,
  UnitTestFixture,
  UnitTestFixtureFormat,
} from "../core/types.js";
import type { DiscoveredProject } from "../project/discover.js";
import { projectQuotingPolicyForAdapter } from "../config/project.js";
import { selectRefCandidates } from "../project/ref-resolution.js";
import { TemplateRenderer } from "../compiler/renderer.js";
import { analyzeStaticQuery, schemaMappingForResources } from "../compiler/static-analysis.js";
import { translateLocalSqlToDuckDb, type LocalSqlDialect } from "./local-sql.js";

interface UnitTestOptions {
  unitTest: UnitTestDefinition;
  discovered: DiscoveredProject;
  project: DiscoveredProject["project"];
  profile: DbtProfile;
  adapter: DbtAdapter;
  executionAdapter?: DbtAdapter;
  localSqlDialect?: LocalSqlDialect;
  adapters?: ReadonlyMap<string, DbtAdapter>;
  variables?: Record<string, unknown>;
  staticAnalysis?: StaticAnalysisMode;
  threadId?: string;
  storeFailures?: boolean;
  invocationId?: string;
  invocationStartedAt?: Date;
}

function unitTestSnowflakeIgnoreCase(options: UnitTestOptions): boolean {
  const defaultAdapterType = options.profile.defaultAdapterType ?? options.profile.adapterType;
  return projectQuotingPolicyForAdapter(options.project.config, options.adapter.type, defaultAdapterType).snowflake_ignore_case === true;
}

function sqlForExecution(sql: string, options: UnitTestOptions): string {
  return options.localSqlDialect ? translateLocalSqlToDuckDb(sql, options.localSqlDialect) : sql;
}

function unitTestHeaderNode(unitTest: UnitTestDefinition, modelNode: DbtNode, sqlHeader: string): DbtNode {
  return {
    ...modelNode,
    name: unitTest.name,
    uniqueId: unitTest.uniqueId,
    resourceType: "test",
    packageName: unitTest.packageName,
    path: unitTest.path,
    originalFilePath: unitTest.originalFilePath,
    rootPath: unitTest.rootPath,
    fqn: unitTest.fqn,
    alias: unitTest.name,
    rawCode: sqlHeader,
    config: unitTest.config,
    unrenderedConfig: unitTest.config,
    dependsOn: [],
    refs: [],
    sources: [],
    description: unitTest.description,
    tags: unitTest.tags,
  };
}

export interface UnitTestTiming {
  compileStartedAt: Date;
  compileCompletedAt: Date;
  executeStartedAt: Date;
  completedAt: Date;
}

interface FixtureData {
  format: UnitTestFixtureFormat;
  content: unknown;
}

interface ParsedCsv {
  columns: string[];
  rows: Record<string, unknown>[];
}

function mapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new DbtError(`Unit test fixture contains non-finite number ${String(value)}`, { code: "INVALID_UNIT_TEST_FIXTURE" });
    return String(value);
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return `TIMESTAMP '${value.toISOString().replaceAll("'", "''")}'`;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return `'${text.replaceAll("'", "''")}'`;
}

function csvValue(value: string): unknown {
  const normalized = value.trim();
  if (normalized === "") return null;
  if (/^(true|false)$/i.test(normalized)) return normalized.toLowerCase() === "true";
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)) {
    const number = Number(normalized);
    if (Number.isFinite(number)) return number;
  }
  return value;
}

function parseCsv(source: string, filePath: string): ParsedCsv {
  const text = source.replace(/^\uFEFF/, "");
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') quoted = false;
      else field += character;
      continue;
    }
    if (character === '"' && field.length === 0) quoted = true;
    else if (character === ",") {
      record.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      record.push(field);
      field = "";
      if (record.some((cell) => cell.length > 0)) records.push(record);
      record = [];
    } else field += character;
  }
  if (quoted) throw new DbtError(`CSV fixture ${filePath} has an unclosed quoted field`, { code: "INVALID_UNIT_TEST_FIXTURE", filePath });
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  const header = records.shift();
  if (!header || header.length === 0 || header.some((name) => name.length === 0)) {
    throw new DbtError(`CSV fixture ${filePath} requires a header row`, { code: "INVALID_UNIT_TEST_FIXTURE", filePath });
  }
  return {
    columns: header,
    rows: records.map((values) => Object.fromEntries(header.map((name, index) => [name, csvValue(values[index] ?? "")]))),
  };
}

function rowsQuery(rowsValue: unknown, adapter: DbtAdapter, fallbackColumns: string[], fallbackTypes: Record<string, string> = {}): string {
  const normalizedRows = rowsValue === undefined || rowsValue === null ? [] : rowsValue;
  if (!Array.isArray(normalizedRows) || normalizedRows.some((entry) => typeof entry !== "object" || entry === null || Array.isArray(entry))) {
    throw new DbtError("Dict unit test fixtures require rows to be a list of mappings", { code: "INVALID_UNIT_TEST_FIXTURE" });
  }
  const rows = normalizedRows as Record<string, unknown>[];
  const columns = [...new Set(rows.length > 0 ? rows.flatMap((row) => Object.keys(row)) : fallbackColumns)];
  if (columns.length === 0) return 'SELECT CAST(NULL AS VARCHAR) AS "__dbt_unit_test_empty" WHERE FALSE';
  if (rows.length === 0) {
    return `SELECT ${columns.map((column) => `CAST(NULL AS ${fallbackTypes[column] || "VARCHAR"}) AS ${adapter.quote(column)}`).join(", ")} WHERE FALSE`;
  }
  const values = rows.map((row) => `(${columns.map((column) => sqlLiteral(Object.hasOwn(row, column) ? row[column] : undefined)).join(", ")})`).join(",\n");
  return `SELECT * FROM (VALUES ${values}) AS __dbt_unit_test_rows (${columns.map(adapter.quote.bind(adapter)).join(", ")})`;
}

function fixtureColumnType(type: string | undefined, dialect?: LocalSqlDialect): string {
  const value = type?.trim();
  if (!value || /^(?:unknown|null)$/i.test(value)) return "VARCHAR";
  if (!dialect) return value;

  const normalized = value.toUpperCase();
  const aliases: Record<string, string> = {
    FLOAT64: "DOUBLE",
    BYTES: "BLOB",
    BIGNUMERIC: "DECIMAL(38, 9)",
    TIMESTAMP_NTZ: "TIMESTAMP",
    TIMESTAMP_TZ: "TIMESTAMPTZ",
    TIMESTAMP_LTZ: "TIMESTAMPTZ",
    VARIANT: "JSON",
  };
  if (Object.hasOwn(aliases, normalized)) return aliases[normalized]!;
  const number = /^NUMBER(?:\s*\(\s*(\d+)(?:\s*,\s*(\d+))?\s*\))?$/.exec(normalized);
  if (number) return `DECIMAL(${number[1] ?? "38"}, ${number[2] ?? "0"})`;
  const supported =
    /^(?:BOOL|BOOLEAN|TINYINT|SMALLINT|INTEGER|INT|INT64|BIGINT|HUGEINT|FLOAT|REAL|DOUBLE|DECIMAL|NUMERIC|STRING|VARCHAR|CHAR|TEXT|BINARY|BLOB|DATE|DATETIME|TIME|TIMESTAMP|TIMESTAMPTZ|JSON|UUID)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\[\])*$/;
  return supported.test(normalized) ? value : "VARCHAR";
}

function csvQuery(csv: ParsedCsv, adapter: DbtAdapter, fallbackColumns: string[], fallbackTypes?: Record<string, string>): string {
  return rowsQuery(csv.rows, adapter, csv.rows.length > 0 ? [] : [...csv.columns, ...fallbackColumns], fallbackTypes);
}

async function readFixtureFile(
  fixtureName: string,
  format: UnitTestFixtureFormat | undefined,
  options: UnitTestOptions,
): Promise<{ source: string; filePath: string; format: UnitTestFixtureFormat }> {
  if (fixtureName === "." || fixtureName === ".." || fixtureName.includes("/") || fixtureName.includes("\\")) {
    throw new DbtError(`Unit test fixture ${JSON.stringify(fixtureName)} must be a file name`, {
      code: "INVALID_UNIT_TEST_FIXTURE",
      filePath: options.unitTest.originalFilePath,
    });
  }
  const extension = path.extname(fixtureName).toLowerCase();
  const possibleFormats: UnitTestFixtureFormat[] = extension === ".sql" ? ["sql"] : extension === ".csv" ? ["csv"] : format ? [format] : ["csv", "sql"];
  const extensions = extension ? [""] : possibleFormats.map((candidate) => (candidate === "sql" ? ".sql" : ".csv"));
  const candidates = options.project.config.testPaths.flatMap((testPath) =>
    extensions.flatMap((suffix) => [
      path.resolve(options.unitTest.rootPath, testPath, "fixtures", `${fixtureName}${suffix}`),
      path.resolve(options.unitTest.rootPath, testPath, `${fixtureName}${suffix}`),
    ]),
  );
  for (const candidate of candidates) {
    try {
      const source = await readFile(candidate, "utf8");
      const detected = path.extname(candidate).toLowerCase() === ".sql" ? "sql" : "csv";
      if (format && format !== "dict" && format !== detected) {
        throw new DbtError(`Unit test fixture ${fixtureName} is ${detected}, but format is ${format}`, {
          code: "INVALID_UNIT_TEST_FIXTURE",
          filePath: candidate,
        });
      }
      return { source, filePath: candidate, format: detected };
    } catch (error) {
      if (error instanceof DbtError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw new DbtError(`Fixture ${JSON.stringify(fixtureName)} was not found under the configured test paths`, {
    code: "UNIT_TEST_FIXTURE_NOT_FOUND",
    filePath: options.unitTest.originalFilePath,
  });
}

async function fixtureData(fixture: UnitTestFixture, options: UnitTestOptions): Promise<FixtureData> {
  if (fixture.fixture !== undefined) {
    const file = await readFixtureFile(fixture.fixture, fixture.format, options);
    if (fixture.format === "dict")
      throw new DbtError("File fixtures require format csv or sql", { code: "INVALID_UNIT_TEST_FIXTURE", filePath: file.filePath });
    return { format: file.format, content: file.source };
  }
  const format = fixture.format ?? "dict";
  if (format === "sql" && typeof fixture.rows !== "string")
    throw new DbtError("SQL unit test fixtures require rows to contain a query", {
      code: "INVALID_UNIT_TEST_FIXTURE",
      filePath: options.unitTest.originalFilePath,
    });
  if (format === "csv" && typeof fixture.rows !== "string")
    throw new DbtError("CSV unit test fixtures require rows to contain CSV text", {
      code: "INVALID_UNIT_TEST_FIXTURE",
      filePath: options.unitTest.originalFilePath,
    });
  return { format, content: fixture.rows };
}

function callArguments(source: string): string[] {
  const values: string[] = [];
  let quote = "";
  let escaped = false;
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === ",") {
      values.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  values.push(source.slice(start).trim());
  return values.filter(Boolean);
}

function quotedArguments(source: string): string[] {
  return callArguments(source).flatMap((argument) => {
    const named = /^(?:v|version)\s*=\s*(['"])(.*?)\1$/.exec(argument);
    if (named) return [];
    const value = /^(['"])(.*?)\1$/.exec(argument);
    return value ? [value[2] ?? ""] : [];
  });
}

function parseInput(input: string): { kind: "this" } | { kind: "ref"; packageName?: string; name: string } | { kind: "source"; name: string; table: string } {
  if (input.trim() === "this") return { kind: "this" };
  const ref = /^ref\(([\s\S]*)\)$/.exec(input.trim());
  if (ref) {
    const values = quotedArguments(ref[1] ?? "");
    if (values.length === 1) return { kind: "ref", name: values[0] ?? "" };
    if (values.length >= 2) return { kind: "ref", packageName: values[0] ?? "", name: values[1] ?? "" };
  }
  const source = /^source\(([\s\S]*)\)$/.exec(input.trim());
  if (source) {
    const values = quotedArguments(source[1] ?? "");
    if (values.length === 2) return { kind: "source", name: values[0] ?? "", table: values[1] ?? "" };
  }
  throw new DbtError(`Unit test input ${JSON.stringify(input)} must be this, ref(...), or source(...)`, { code: "INVALID_UNIT_TEST_INPUT" });
}

function inputResource(input: string, options: UnitTestOptions): { id: string; columns: string[]; resource: DbtNode | DbtSourceNode } {
  const parsed = parseInput(input);
  if (parsed.kind === "this") {
    const model = options.discovered.nodes.find((node) => node.uniqueId === options.unitTest.modelUniqueId);
    if (!model) throw new DbtError(`Unit test target model ${options.unitTest.modelName} was not found`, { code: "UNIT_TEST_MODEL_NOT_FOUND" });
    return { id: model.uniqueId, columns: model.columns.map((column) => column.name), resource: model };
  }
  if (parsed.kind === "ref") {
    const candidates = options.discovered.nodes.filter((node) => ["model", "seed", "snapshot"].includes(node.resourceType) && node.name === parsed.name);
    const model = selectRefCandidates(candidates, options.project, options.unitTest.packageName, parsed.packageName)[0];
    if (!model)
      throw new DbtError(`Unit test input references unknown model ${parsed.packageName ? `${parsed.packageName}.` : ""}${parsed.name}`, {
        code: "REF_NOT_FOUND",
        filePath: options.unitTest.originalFilePath,
      });
    return { id: model.uniqueId, columns: model.columns.map((column) => column.name), resource: model };
  }
  const source = options.discovered.sources.find(
    (candidate) => candidate.packageName === options.unitTest.packageName && candidate.sourceName === parsed.name && candidate.name === parsed.table,
  );
  if (!source)
    throw new DbtError(`Unit test input references unknown source ${parsed.name}.${parsed.table}`, {
      code: "SOURCE_NOT_FOUND",
      filePath: options.unitTest.originalFilePath,
    });
  return { id: source.uniqueId, columns: source.columns.map((column) => column.name), resource: source };
}

const STATIC_MODE_RANK: Record<StaticAnalysisMode, number> = { strict: 0, baseline: 1, off: 2 };

function effectiveModelMode(node: DbtNode, nodes: DbtNode[], cache = new Map<string, StaticAnalysisMode>()): StaticAnalysisMode {
  const cached = cache.get(node.uniqueId);
  if (cached) return cached;
  const byId = new Map(nodes.map((candidate) => [candidate.uniqueId, candidate]));
  const parentModes = node.dependsOn
    .map((dependency) => byId.get(dependency))
    .filter((parent): parent is DbtNode => parent?.resourceType === "model" || parent?.resourceType === "snapshot")
    .map((parent) => effectiveModelMode(parent, nodes, cache));
  const parentLimit =
    parentModes.length === 0
      ? "strict"
      : parentModes.reduce<StaticAnalysisMode>(
          (leastStrict, parentMode) => (STATIC_MODE_RANK[parentMode] > STATIC_MODE_RANK[leastStrict] ? parentMode : leastStrict),
          "strict",
        );
  const configured = node.config.staticAnalysis ?? "baseline";
  const mode = STATIC_MODE_RANK[configured] > STATIC_MODE_RANK[parentLimit] ? configured : parentLimit;
  cache.set(node.uniqueId, mode);
  return mode;
}

function unitTestMode(unitTest: UnitTestDefinition, target: DbtNode, options: UnitTestOptions): StaticAnalysisMode {
  if (unitTest.config.compute === "local") {
    if (unitTest.config.staticAnalysis === "off") {
      throw new DbtError("Unit test compute: local requires static_analysis to be enabled", {
        code: "LOCAL_UNIT_TEST_STATIC_ANALYSIS_OFF",
        filePath: unitTest.originalFilePath,
      });
    }
    return "strict";
  }
  if (options.staticAnalysis) return options.staticAnalysis;
  const modelMode = effectiveModelMode(target, options.discovered.nodes);
  const configured = unitTest.config.staticAnalysis ?? modelMode;
  return STATIC_MODE_RANK[configured] > STATIC_MODE_RANK[modelMode] ? configured : modelMode;
}

function resourceColumnTypes(resource: DbtNode | DbtSourceNode): Record<string, string> {
  const types = Object.fromEntries(resource.columns.flatMap((column) => (column.dataType ? [[column.name, column.dataType]] : [])));
  for (const column of resource.inferredColumns ?? []) types[column.name] = column.dataType;
  if (resource.resourceType === "seed") {
    const configured = mapping(resource.config.columnTypes ?? resource.config.column_types);
    for (const [name, type] of Object.entries(configured)) if (typeof type === "string") types[name] = type;
  }
  return types;
}

function literalType(values: unknown[], fallback?: string): string {
  const present = values.filter((value) => value !== null && value !== undefined);
  if (present.length === 0) return fallback ?? "VARCHAR";
  if (present.every((value) => typeof value === "boolean")) return "BOOLEAN";
  if (present.every((value) => typeof value === "bigint" || typeof value === "number")) {
    return present.every((value) => typeof value === "bigint" || Number.isInteger(value)) ? "BIGINT" : "DECIMAL(38, 9)";
  }
  if (present.every((value) => value instanceof Date)) return "TIMESTAMP";
  return "VARCHAR";
}

function fixtureSchema(
  data: FixtureData,
  fallback: DbtNode | DbtSourceNode,
  filePath: string,
): { columns: string[]; types: Record<string, string> } | undefined {
  if (data.format === "sql") return undefined;
  const fallbackTypes = resourceColumnTypes(fallback);
  let columns: string[];
  let rows: Record<string, unknown>[];
  if (data.format === "csv") {
    const parsed = parseCsv(String(data.content ?? ""), filePath);
    columns = parsed.rows.length > 0 ? parsed.columns : [...new Set([...parsed.columns, ...fallback.columns.map((column) => column.name)])];
    rows = parsed.rows;
  } else {
    const value = data.content === undefined || data.content === null ? [] : data.content;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "object" || entry === null || Array.isArray(entry))) {
      columns = fallback.columns.map((column) => column.name);
      rows = [];
    } else {
      rows = value as Record<string, unknown>[];
      columns = [...new Set(rows.length > 0 ? rows.flatMap((row) => Object.keys(row)) : fallback.columns.map((column) => column.name))];
    }
  }
  return {
    columns,
    types: Object.fromEntries(
      columns.map((column) => [
        column,
        literalType(
          rows.map((row) => (Object.hasOwn(row, column) ? row[column] : undefined)),
          Object.hasOwn(fallbackTypes, column) ? fallbackTypes[column] : undefined,
        ),
      ]),
    ),
  };
}

function insertFixtureSchema(schema: SchemaMapping, table: string, columns: Record<string, string>): void {
  if (Object.keys(columns).length === 0) return;
  (schema as Record<string, unknown>)[table] = columns;
}

function analyzeUnitTestSql(options: {
  sql: string;
  mode: StaticAnalysisMode;
  schema: SchemaMapping;
  adapterType: string;
  resourceId: string;
  filePath: string;
  declaredColumns?: DbtNode["columns"];
  snowflakeIgnoreCase?: boolean;
}): ReturnType<typeof analyzeStaticQuery> {
  if (options.mode === "off") return { columns: [], failures: [] };
  const result = analyzeStaticQuery({
    sql: options.sql,
    mode: options.mode,
    adapterType: options.adapterType,
    schemaMapping: options.schema,
    resourceId: options.resourceId,
    ...(options.snowflakeIgnoreCase === undefined ? {} : { snowflakeIgnoreCase: options.snowflakeIgnoreCase }),
    ...(options.declaredColumns ? { declaredColumns: options.declaredColumns } : {}),
  });
  if (options.mode === "baseline") {
    for (const message of result.failures) {
      emitDbtWarning(
        "StaticAnalysis",
        `${options.resourceId}: ${message} [${options.filePath}]`,
        `WARN ${options.resourceId}: ${message} [${options.filePath}]`,
      );
    }
  } else if (result.failures.length > 0) {
    throw new DbtError(`Static analysis failed for ${options.resourceId}: ${result.failures.join("; ")}`, {
      code: "STATIC_ANALYSIS_FAILED",
      filePath: options.filePath,
    });
  }
  return result;
}

function canonicalValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalValue(entry)]),
    );
  return value;
}

function canonicalRows(columns: string[], rows: unknown[][]): string[] {
  return rows
    .map((row) => {
      const values = Object.fromEntries(columns.map((column, index) => [column.toLowerCase(), canonicalValue(row[index])]));
      return JSON.stringify(Object.fromEntries(Object.entries(values).sort(([left], [right]) => left.localeCompare(right))));
    })
    .sort();
}

async function expectedResult(
  fixture: UnitTestFixture,
  options: UnitTestOptions,
  preparedData?: FixtureData,
): Promise<{ columns: string[]; rows: unknown[][] }> {
  const executionAdapter = options.executionAdapter ?? options.adapter;
  const data = preparedData ?? (await fixtureData(fixture, options));
  if (data.format === "sql") {
    const query = String(data.content ?? "")
      .trim()
      .replace(/;+\s*$/, "");
    if (!query) throw new DbtError("Expected SQL fixture is empty", { code: "INVALID_UNIT_TEST_FIXTURE", filePath: options.unitTest.originalFilePath });
    const result = await executionAdapter.execute(sqlForExecution(query, options), { fetch: true });
    return { columns: result.columns, rows: result.rows };
  }
  const rows = data.format === "csv" ? parseCsv(String(data.content ?? ""), options.unitTest.originalFilePath) : data.content;
  if (data.format === "dict" && (!Array.isArray(rows) || rows.length === 0)) return { columns: [], rows: [] };
  const query = data.format === "csv" ? csvQuery(rows as ParsedCsv, executionAdapter, []) : rowsQuery(rows, executionAdapter, []);
  const result = await executionAdapter.execute(query, { fetch: true });
  return { columns: result.columns, rows: result.rows };
}

async function createInputTable(
  fixture: UnitTestFixture,
  data: FixtureData,
  tableName: string,
  columns: string[],
  types: Record<string, string>,
  options: UnitTestOptions,
): Promise<void> {
  const executionAdapter = options.executionAdapter ?? options.adapter;
  const columnTypes = Object.fromEntries(columns.map((column) => [column, fixtureColumnType(types[column], options.localSqlDialect)]));
  let query: string;
  if (data.format === "sql") {
    query = String(data.content ?? "")
      .trim()
      .replace(/;+\s*$/, "");
    if (!query)
      throw new DbtError(`SQL fixture for ${fixture.input} is empty`, { code: "INVALID_UNIT_TEST_FIXTURE", filePath: options.unitTest.originalFilePath });
  } else if (data.format === "csv") {
    const csv = parseCsv(String(data.content ?? ""), options.unitTest.originalFilePath);
    query = csvQuery(csv, executionAdapter, columns, columnTypes);
  } else query = rowsQuery(data.content, executionAdapter, columns, columnTypes);
  const fixtureSql = data.format === "sql" ? sqlForExecution(query, options) : query;
  await executionAdapter.execute(`CREATE TEMP TABLE ${executionAdapter.quote(tableName)} AS\n${fixtureSql}`);
}

function variableOverrides(unitTest: UnitTestDefinition): Record<string, unknown> {
  return mapping(unitTest.overrides?.vars);
}

function envOverrides(unitTest: UnitTestDefinition): Record<string, string> {
  return Object.fromEntries(Object.entries(mapping(unitTest.overrides?.env_vars)).map(([key, value]) => [key, String(value)]));
}

async function executeUnitTestInSession(
  options: UnitTestOptions,
  cleanupTables: boolean,
): Promise<{ passed: boolean; detail?: string; timing?: UnitTestTiming }> {
  const executionAdapter = options.executionAdapter ?? options.adapter;
  const compileStartedAt = new Date();
  const target = options.discovered.nodes.find((node) => node.uniqueId === options.unitTest.modelUniqueId && node.resourceType === "model");
  if (!target)
    throw new DbtError(`Unit test target model ${options.unitTest.modelName} was not found`, {
      code: "UNIT_TEST_MODEL_NOT_FOUND",
      filePath: options.unitTest.originalFilePath,
    });
  if (target.config.materialized === "metric_view")
    throw new DbtError("Metric view definitions are YAML and cannot be executed as unit-test model queries", {
      code: "UNSUPPORTED_UNIT_TEST_MODEL",
      filePath: options.unitTest.originalFilePath,
    });
  if (target.config.materialized === "materialized_view")
    throw new DbtError("DuckDB unit tests do not support materialized view models", {
      code: "UNSUPPORTED_UNIT_TEST_MODEL",
      filePath: options.unitTest.originalFilePath,
    });
  const mode = unitTestMode(options.unitTest, target, options);
  const relationOverrides = new Map<string, string>();
  const tableNames: string[] = [];
  const modelNode: DbtNode = { ...target, config: { ...(target.unrenderedConfig ?? target.config) }, dependsOn: [], refs: [], sources: [] };
  const overrides = mapping(options.unitTest.overrides);
  const preparedInputs: Array<{
    fixture: UnitTestFixture;
    data: FixtureData;
    columns: string[];
    types: Record<string, string>;
    tableName: string;
  }> = [];
  const schema: SchemaMapping =
    mode === "off"
      ? {}
      : schemaMappingForResources({
          nodes: options.discovered.nodes,
          sources: options.discovered.sources,
          ...(options.profile.database === undefined ? {} : { defaultDatabase: options.profile.database }),
          ...(options.profile.schema === undefined ? {} : { defaultSchema: options.profile.schema }),
        });
  let expectedData: FixtureData;
  try {
    for (const fixture of options.unitTest.given) {
      const input = fixture.input;
      if (!input)
        throw new DbtError(`Unit test ${options.unitTest.name} has a fixture without an input`, {
          code: "INVALID_UNIT_TEST_FIXTURE",
          filePath: options.unitTest.originalFilePath,
        });
      const resource = inputResource(input, options);
      if (relationOverrides.has(resource.id))
        throw new DbtError(`Unit test ${options.unitTest.name} defines input ${input} more than once`, {
          code: "DUPLICATE_UNIT_TEST_INPUT",
          filePath: options.unitTest.originalFilePath,
        });
      const data = await fixtureData(fixture, options);
      const tableName = `__dbt_unit_test_${randomUUID().replaceAll("-", "")}`;
      const parsedSchema = fixtureSchema(data, resource.resource, options.unitTest.originalFilePath);
      let fixtureColumns = parsedSchema?.columns ?? resource.columns;
      let fixtureTypes = parsedSchema?.types ?? resourceColumnTypes(resource.resource);
      if (data.format === "sql") {
        const query = String(data.content ?? "")
          .trim()
          .replace(/;+\s*$/, "");
        if (!query) throw new DbtError(`SQL fixture for ${input} is empty`, { code: "INVALID_UNIT_TEST_FIXTURE", filePath: options.unitTest.originalFilePath });
        const analyzed = analyzeUnitTestSql({
          sql: query,
          mode,
          schema,
          adapterType: options.adapter.type,
          resourceId: `${options.unitTest.uniqueId} fixture ${input}`,
          filePath: options.unitTest.originalFilePath,
          snowflakeIgnoreCase: unitTestSnowflakeIgnoreCase(options),
          declaredColumns: resource.resource.columns,
        });
        if (analyzed.columns.length > 0) {
          fixtureColumns = analyzed.columns.map((column) => column.name);
          fixtureTypes = Object.fromEntries(analyzed.columns.map((column) => [column.name, column.inferredType ?? column.schemaType ?? "unknown"]));
        }
      }
      insertFixtureSchema(schema, tableName, Object.fromEntries(fixtureColumns.map((column) => [column, fixtureTypes[column] ?? "unknown"])));
      const relationAdapter = options.localSqlDialect ? options.adapter : executionAdapter;
      relationOverrides.set(resource.id, relationAdapter.renderRelation({ identifier: tableName }));
      preparedInputs.push({ fixture, data, columns: fixtureColumns, types: fixtureTypes, tableName });
    }
    expectedData = await fixtureData(options.unitTest.expect, options);
    if (expectedData.format === "sql") {
      const query = String(expectedData.content ?? "")
        .trim()
        .replace(/;+\s*$/, "");
      if (!query) throw new DbtError("Expected SQL fixture is empty", { code: "INVALID_UNIT_TEST_FIXTURE", filePath: options.unitTest.originalFilePath });
      analyzeUnitTestSql({
        sql: query,
        mode,
        schema,
        adapterType: options.adapter.type,
        resourceId: `${options.unitTest.uniqueId} expected fixture`,
        filePath: options.unitTest.originalFilePath,
        snowflakeIgnoreCase: unitTestSnowflakeIgnoreCase(options),
      });
    }

    const renderer = new TemplateRenderer({
      discovered: options.discovered,
      profile: options.profile,
      adapter: options.adapter,
      ...(options.adapters ? { adapters: options.adapters } : {}),
      variables: { ...(options.variables ?? {}), ...variableOverrides(options.unitTest) },
      ...(options.invocationId ? { invocationId: options.invocationId } : {}),
      ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
      ...(options.threadId ? { threadId: options.threadId } : {}),
      ...(options.storeFailures === undefined ? {} : { storeFailures: options.storeFailures }),
      environmentVariables: envOverrides(options.unitTest),
      macroOverrides: mapping(overrides.macros),
      relationOverrides,
      ...(relationOverrides.has(target.uniqueId) ? { thisOverride: relationOverrides.get(target.uniqueId)! } : {}),
      execute: false,
    });
    const rendered = renderer.render(modelNode, target.rawCode);
    const missingInputs = modelNode.dependsOn.filter((dependency) => !relationOverrides.has(dependency));
    if (missingInputs.length > 0)
      throw new DbtError(`Unit test ${options.unitTest.name} does not provide fixtures for: ${missingInputs.join(", ")}`, {
        code: "UNIT_TEST_INPUT_MISSING",
        filePath: options.unitTest.originalFilePath,
      });
    analyzeUnitTestSql({
      sql: rendered.sql,
      mode,
      schema,
      adapterType: options.adapter.type,
      resourceId: options.unitTest.uniqueId,
      filePath: options.unitTest.originalFilePath,
      snowflakeIgnoreCase: unitTestSnowflakeIgnoreCase(options),
      declaredColumns: target.columns,
    });
    const compileCompletedAt = new Date();
    const executeStartedAt = new Date();
    for (const prepared of preparedInputs) {
      tableNames.push(prepared.tableName);
      await createInputTable(prepared.fixture, prepared.data, prepared.tableName, prepared.columns, prepared.types, options);
    }
    const configuredSqlHeader = options.unitTest.config.sql_header ?? options.unitTest.config.sqlHeader;
    let renderedSqlHeader: string | undefined;
    if (configuredSqlHeader !== undefined && configuredSqlHeader !== null) {
      if (typeof configuredSqlHeader !== "string") {
        throw new DbtError(`Unit test ${options.unitTest.name} sql_header must be a SQL string`, {
          code: "INVALID_DATA_TEST_CONFIG",
          filePath: options.unitTest.originalFilePath,
        });
      }
      const headerRenderer = new TemplateRenderer({
        discovered: options.discovered,
        profile: options.profile,
        adapter: options.adapter,
        ...(options.adapters ? { adapters: options.adapters } : {}),
        variables: { ...(options.variables ?? {}), ...variableOverrides(options.unitTest) },
        ...(options.invocationId ? { invocationId: options.invocationId } : {}),
        ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
        ...(options.threadId ? { threadId: options.threadId } : {}),
        ...(options.storeFailures === undefined ? {} : { storeFailures: options.storeFailures }),
        environmentVariables: envOverrides(options.unitTest),
        macroOverrides: mapping(overrides.macros),
        relationOverrides,
        ...(relationOverrides.has(target.uniqueId) ? { thisOverride: relationOverrides.get(target.uniqueId)! } : {}),
        execute: options.localSqlDialect === undefined,
        which: "test",
      });
      const headerNode = unitTestHeaderNode(options.unitTest, modelNode, configuredSqlHeader);
      const renderedHeader =
        options.localSqlDialect === undefined
          ? await headerRenderer.renderExecuting(headerNode, configuredSqlHeader)
          : headerRenderer.render(headerNode, configuredSqlHeader);
      const headerSql = renderedHeader.sql.trim();
      if (headerSql) renderedSqlHeader = headerSql;
    }
    const modelSql = renderedSqlHeader ? `${renderedSqlHeader}\n${rendered.sql}` : rendered.sql;
    const actualResult = await executionAdapter.execute(sqlForExecution(modelSql, options), { fetch: true });
    const expected = await expectedResult(options.unitTest.expect, options, expectedData);
    const actualRows = canonicalRows(actualResult.columns, actualResult.rows);
    const expectedRows = canonicalRows(expected.columns, expected.rows);
    const actualColumns = actualResult.columns.map((column) => column.toLowerCase()).sort();
    const expectedColumns = expected.columns.map((column) => column.toLowerCase()).sort();
    const expectedColumnMatch =
      (expected.rows.length === 0 && expected.columns.length === 0) || JSON.stringify(actualColumns) === JSON.stringify(expectedColumns);
    const passed = expectedColumnMatch && JSON.stringify(actualRows) === JSON.stringify(expectedRows);
    const timing = { compileStartedAt, compileCompletedAt, executeStartedAt, completedAt: new Date() };
    if (passed) return { passed: true, timing };
    return {
      passed: false,
      detail: `expected ${expected.rows.length} rows and received ${actualResult.rows.length}; columns ${JSON.stringify(expected.columns)} vs ${JSON.stringify(actualResult.columns)}`,
      timing,
    };
  } finally {
    if (cleanupTables) {
      for (const tableName of tableNames.reverse()) await executionAdapter.execute(`DROP TABLE IF EXISTS ${executionAdapter.quote(tableName)}`);
    }
  }
}

export async function executeUnitTest(options: UnitTestOptions): Promise<{ passed: boolean; detail?: string; timing?: UnitTestTiming }> {
  let localAdapter: DuckDbAdapter | undefined;
  try {
    let adapter = options.adapter;
    let executionOptions = options;
    if (options.unitTest.config.compute === "local") {
      if (process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS?.trim().toLowerCase() !== "true") {
        throw new DbtError("Unit test compute: local requires DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS=true", {
          code: "LOCAL_UNIT_TESTS_EXPERIMENTAL",
          filePath: options.unitTest.originalFilePath,
        });
      }
      if (options.unitTest.config.staticAnalysis === "off") {
        throw new DbtError("Unit test compute: local requires static_analysis to be enabled", {
          code: "LOCAL_UNIT_TEST_STATIC_ANALYSIS_OFF",
          filePath: options.unitTest.originalFilePath,
        });
      }
      if (options.adapter.type !== "snowflake" && options.adapter.type !== "bigquery") {
        throw new DbtError(`Unit test compute: local is available for Snowflake and BigQuery, not ${options.adapter.type}`, {
          code: "LOCAL_UNIT_TEST_ADAPTER_UNSUPPORTED",
          filePath: options.unitTest.originalFilePath,
        });
      }
      localAdapter = new DuckDbAdapter();
      const { adapters: _adapters, ...baseProfile } = options.profile;
      await localAdapter.connect({
        ...baseProfile,
        adapterType: "duckdb",
        defaultAdapterType: "duckdb",
        database: "memory",
        schema: "main",
        path: ":memory:",
        threads: 1,
        credentials: {},
        target: { type: "duckdb", path: ":memory:", schema: "main" },
      });
      adapter = localAdapter;
      executionOptions = {
        ...options,
        executionAdapter: localAdapter,
        localSqlDialect: options.adapter.type,
      };
    }

    if (!adapter.withExecutionContext || !adapter.beginTransaction || !adapter.rollbackTransaction) {
      return await executeUnitTestInSession(executionOptions, true);
    }

    return await adapter.withExecutionContext(async () => {
      await adapter.beginTransaction!();
      try {
        return await executeUnitTestInSession(executionOptions, false);
      } finally {
        await adapter.rollbackTransaction!();
      }
    });
  } finally {
    await localAdapter?.close();
  }
}
