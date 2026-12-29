import { dbtConsole } from "../core/logging.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DuckDbAdapter } from "../adapter/duckdb/duckdb-adapter.js";
import { DbtError } from "../core/errors.js";
import { writeCliError } from "../core/logging.js";
import { emitDbtWarning } from "../core/warnings.js";
import type { CheckDefinition, DbtNode, DbtProfile, DbtProject } from "../core/types.js";
import { TemplateRenderer } from "../compiler/renderer.js";
import type { DiscoveredProject } from "../project/discover.js";
import { makeRunResultEntry, type RunResultsCollector } from "../project/run-results.js";
import { createCheckInfoSchema } from "../project/info-schema.js";

export interface CheckExecutionSummary {
  passed: number;
  warned: number;
  failed: number;
  skipped: number;
}

function localProfile(project: DbtProject, target?: DbtProfile): DbtProfile {
  const schema = target?.schema ?? "main";
  const adapterType = target?.adapterType ?? "duckdb";
  return {
    profileName: target?.profileName ?? project.config.profile ?? project.config.name,
    targetName: target?.targetName ?? "check",
    adapterType,
    schema,
    ...(target?.database === undefined ? {} : { database: target.database }),
    path: ":memory:",
    threads: 1,
    credentials: {},
    target: { ...(target?.target ?? {}), type: adapterType, path: ":memory:", schema, threads: 1 },
  };
}

function checkNode(check: CheckDefinition, profile: DbtProfile): DbtNode {
  return {
    name: check.name,
    uniqueId: check.uniqueId,
    resourceType: "model",
    packageName: check.packageName,
    path: check.path,
    originalFilePath: check.originalFilePath,
    rootPath: check.rootPath,
    fqn: check.fqn,
    database: profile.database ?? null,
    schema: profile.schema,
    alias: check.name,
    rawCode: check.rawCode,
    config: check.config,
    dependsOn: check.dependsOn,
    refs: [],
    sources: [],
    description: check.description,
    columns: [],
    tags: check.tags,
    checksum: check.checksum,
    language: "sql",
  };
}

function selectionColumns(check: CheckDefinition, resultColumns: string[]): string[] | undefined {
  const raw = check.config.selection_filter_on ?? check.config.selectionFilterOn;
  if (raw === "none") return undefined;
  const implicit = raw === undefined;
  const columns = implicit ? ["unique_id"] : typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  if (columns.length === 0 || columns.some((column) => typeof column !== "string" || !column.trim())) {
    throw new DbtError(`Check ${check.name} config.selection_filter_on must be a column name, a list of column names, or "none"`, {
      code: "INVALID_CHECK_CONFIG",
      filePath: check.originalFilePath,
    });
  }
  const indexes = new Map(resultColumns.map((column, index) => [column.toLowerCase(), index]));
  const missing = columns.filter((column) => !indexes.has(column.toLowerCase()));
  if (implicit && missing.length === 1 && missing[0]?.toLowerCase() === "unique_id") return undefined;
  if (missing.length > 0) {
    throw new DbtError(`Check ${check.name} result is missing selection_filter_on column${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`, {
      code: "CHECK_FILTER_COLUMN_NOT_FOUND",
      filePath: check.originalFilePath,
    });
  }
  return columns;
}

function filteredRows(check: CheckDefinition, columns: string[], rows: unknown[][], selectedResourceIds: ReadonlySet<string>): unknown[][] {
  const filterColumns = selectionColumns(check, columns);
  if (!filterColumns) return rows;
  const indexes = new Map(columns.map((column, index) => [column.toLowerCase(), index]));
  return rows.filter((row) =>
    filterColumns.some((column) => {
      const value = row[indexes.get(column.toLowerCase()) ?? -1];
      return value !== null && value !== undefined && selectedResourceIds.has(String(value));
    }),
  );
}

function rowObject(columns: string[], row: unknown[]): Record<string, unknown> {
  return Object.fromEntries(columns.map((column, index) => [column, row[index] ?? null]));
}

function displayRow(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => (typeof entry === "bigint" ? entry.toString() : entry));
}

async function writeCompiledCheck(project: DbtProject, check: CheckDefinition, sql: string): Promise<void> {
  const outputPath = path.resolve(project.root, project.config.targetPath, "compiled", check.packageName, "checks", check.path.replace(/\.sql$/i, ".sql"));
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${sql.trim()}\n`, "utf8");
}

function selectedChecks(
  checks: CheckDefinition[],
  disabledChecks: CheckDefinition[],
  names: string[],
): { enabled: CheckDefinition[]; disabled: CheckDefinition[] } {
  if (names.length === 0) return { enabled: checks, disabled: [] };
  const byName = new Map<string, CheckDefinition[]>();
  for (const check of [...checks, ...disabledChecks]) {
    for (const name of [check.name, check.uniqueId, `${check.packageName}.${check.fqn.slice(1).join(".")}`]) {
      const entries = byName.get(name) ?? [];
      entries.push(check);
      byName.set(name, entries);
    }
  }
  const selected = new Map<string, CheckDefinition>();
  const skipped = new Map<string, CheckDefinition>();
  for (const name of names) {
    const matches = byName.get(name);
    if (!matches) throw new DbtError(`Check ${JSON.stringify(name)} was not found`, { code: "CHECK_NOT_FOUND" });
    for (const check of matches) (check.enabled ? selected : skipped).set(check.uniqueId, check);
  }
  return { enabled: [...selected.values()], disabled: [...skipped.values()] };
}

export async function executeProjectChecks(options: {
  project: DbtProject;
  discovered: DiscoveredProject;
  selectedResourceIds: ReadonlySet<string>;
  variables?: Record<string, unknown>;
  target?: DbtProfile;
  checkNames?: string[];
  limit?: string;
  runResults?: RunResultsCollector;
  runtimeFlags?: Readonly<Record<string, unknown>>;
}): Promise<CheckExecutionSummary> {
  const selected = selectedChecks(options.discovered.checks, options.discovered.disabledChecks, options.checkNames ?? []);
  const checks = selected.enabled;
  const summary: CheckExecutionSummary = { passed: 0, warned: 0, failed: 0, skipped: selected.disabled.length };
  for (const check of selected.disabled) {
    dbtConsole.log(`SKIP ${check.name} (disabled)`);
    options.runResults?.add(
      makeRunResultEntry({ status: "skipped", uniqueId: check.uniqueId, startedAt: new Date(), completedAt: new Date(), message: "Check is disabled" }),
    );
  }
  if (checks.length === 0) return summary;

  const limitValue = options.limit;
  const limit = limitValue === undefined ? 10 : /^-?\d+$/.test(limitValue) ? Number(limitValue) : Number.NaN;
  if (!Number.isSafeInteger(limit) || limit < -1) {
    throw new DbtError("--limit must be a non-negative integer or -1", { code: "CLI_USAGE" });
  }
  const profile = localProfile(options.project, options.target);
  const adapter = new DuckDbAdapter();
  await adapter.connect(profile, options.discovered.catalogs);
  try {
    const infoSchemaTables = await createCheckInfoSchema(adapter, options.discovered, options.target?.adapterType);
    for (const check of checks) {
      const startedAt = new Date();
      let compiledCode: string | undefined;
      try {
        const node = checkNode(check, profile);
        const renderer = new TemplateRenderer({
          discovered: options.discovered,
          profile,
          adapter,
          infoSchemaTables,
          ...(options.runtimeFlags ? { runtimeFlags: options.runtimeFlags } : {}),
          ...(options.variables ? { variables: options.variables } : {}),
          execute: false,
          which: "check",
        });
        compiledCode = renderer.render(node, check.rawCode).sql.trim();
        if (!compiledCode) throw new DbtError(`Check ${check.name} compiled to an empty query`, { code: "EMPTY_CHECK", filePath: check.originalFilePath });
        await writeCompiledCheck(options.project, check, compiledCode);
        const result = await adapter.execute(compiledCode, { fetch: true });
        const rows = filteredRows(check, result.columns, result.rows, options.selectedResourceIds);
        const visibleRows = limit === -1 ? rows : rows.slice(0, limit);
        const severity = check.config.severity === "warn" ? "warn" : "error";
        const status = rows.length === 0 ? "pass" : severity === "warn" ? "warn" : "fail";
        if (status === "pass") {
          summary.passed += 1;
          dbtConsole.log(`PASS ${check.name}`);
        } else if (status === "warn") {
          emitDbtWarning("LogCheckResult", `${check.name} (${rows.length} result rows)`, `WARN ${check.name} (${rows.length} result rows)`);
          summary.warned += 1;
        } else {
          summary.failed += 1;
          dbtConsole.error(`FAIL ${check.name} (${rows.length} result rows)`);
        }
        for (const row of visibleRows) dbtConsole.log(displayRow(rowObject(result.columns, row)));
        if (visibleRows.length < rows.length)
          dbtConsole.log(`Showing ${visibleRows.length} of ${rows.length} result rows; rerun with --limit -1 to show all rows`);
        options.runResults?.add(
          makeRunResultEntry({
            status,
            uniqueId: check.uniqueId,
            startedAt,
            completedAt: new Date(),
            compiledCode,
            failures: rows.length,
            adapterResponse: { rows_returned: rows.length, rows_displayed: visibleRows.length },
            message: rows.length === 0 ? null : `${rows.length} result rows`,
          }),
        );
      } catch (error) {
        summary.failed += 1;
        const message = error instanceof Error ? error.message : String(error);
        writeCliError(`ERROR ${check.name}: ${message}`);
        options.runResults?.add(
          makeRunResultEntry({
            status: "error",
            uniqueId: check.uniqueId,
            startedAt,
            completedAt: new Date(),
            ...(compiledCode === undefined ? {} : { compiledCode }),
            failures: null,
            message,
          }),
        );
      }
    }
  } finally {
    await adapter.close();
  }
  return summary;
}
