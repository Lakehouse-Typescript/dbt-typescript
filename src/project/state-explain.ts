import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DbtError } from "../core/errors.js";

type ExplainStatus = "hit" | "miss" | "skipped" | "unknown";

interface ExplainRecord {
  version: number;
  node_unique_id: string;
  execution_decision_id?: string | null;
  execution_id?: string | null;
  status: ExplainStatus;
  reason: string;
  details: string[];
}

interface ExplainNode {
  node_unique_id: string;
  node_name: string;
  node_info: Record<string, unknown>;
  execution_decision_id?: string | null;
  execution_id?: string | null;
}

interface ExplainRunStart {
  start_timestamp_utc: string;
  run_config: Record<string, unknown>;
}

interface ExplainLog {
  records: ExplainRecord[];
  runStart?: ExplainRunStart;
}

export interface StateExplainOptions {
  projectDirectory: string;
  logPath?: string;
  logFile?: string;
  select?: string;
  exclude?: string;
  verbose?: boolean;
}

function mapping(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nullableStringValue(value: unknown): string | null | undefined {
  if (value === null) return null;
  return stringValue(value);
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function explainError(message: string, filePath?: string, cause?: unknown): DbtError {
  return new DbtError(message, {
    code: "STATE_EXPLAIN_LOG_INVALID",
    ...(filePath === undefined ? {} : { filePath }),
    ...(cause === undefined ? {} : { cause }),
  });
}

function parseJsonLine(line: string, filePath: string, lineNumber: number): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(line);
    const record = mapping(parsed);
    if (!record) throw new Error("record must be a JSON object");
    return record;
  } catch (error) {
    throw explainError(
      `Invalid dbt State explain log record at ${filePath}:${lineNumber}: ${error instanceof Error ? error.message : String(error)}`,
      filePath,
      error,
    );
  }
}

function directExplainRecord(value: Record<string, unknown>, filePath: string, lineNumber: number): ExplainRecord {
  const version = value.version;
  const uniqueId = stringValue(value.node_unique_id);
  const status = value.status;
  const reason = stringValue(value.reason);
  if (version !== 1 || !uniqueId || (status !== "hit" && status !== "miss" && status !== "skipped" && status !== "unknown") || reason === undefined) {
    throw explainError(`Invalid dbt State explain record at ${filePath}:${lineNumber}: expected version 1, node_unique_id, status, and reason`, filePath);
  }
  const details =
    value.details === undefined
      ? []
      : Array.isArray(value.details) && value.details.every((detail) => typeof detail === "string")
        ? (value.details as string[])
        : undefined;
  if (!details) throw explainError(`Invalid dbt State explain record at ${filePath}:${lineNumber}: details must be an array of strings`, filePath);
  const executionDecisionId = nullableStringValue(value.execution_decision_id);
  const executionId = nullableStringValue(value.execution_id);
  return {
    version,
    node_unique_id: uniqueId,
    ...(executionDecisionId === undefined ? {} : { execution_decision_id: executionDecisionId }),
    ...(executionId === undefined ? {} : { execution_id: executionId }),
    status,
    reason,
    details,
  };
}

function nodeDetails(node: ExplainNode): string[] {
  const info = node.node_info;
  const details = [`name: ${node.node_name}`];
  const fqn = stringValue(info.fqn);
  const resourceType = stringValue(info.node_resource_type);
  if (fqn) details.push(`relation: ${fqn}`);
  if (resourceType) details.push(`resource type: ${resourceType}`);
  const isEphemeral = booleanValue(info.is_ephemeral) ?? false;
  const isIncremental = booleanValue(info.is_incremental_or_snapshot) ?? false;
  const isView = booleanValue(info.is_view) ?? false;
  const isTable = booleanValue(info.is_table) ?? true;
  const materialization =
    resourceType === "snapshot"
      ? "snapshot"
      : resourceType === "seed"
        ? "seed"
        : isEphemeral
          ? "ephemeral"
          : isIncremental
            ? "incremental"
            : isView
              ? "view"
              : isTable
                ? "table"
                : "other";
  details.push(`materialization: ${materialization}`);
  details.push(`full refresh: ${booleanValue(info.is_full_refresh) ?? false}`);
  const devClone = mapping(info.dev_clone);
  const cloneSource = stringValue(devClone?.source_table_fqn);
  const cloneTarget = stringValue(devClone?.target_table_fqn);
  if (cloneSource && cloneTarget) details.push(`dev clone: ${cloneSource} -> ${cloneTarget}`);
  const deferrals = mapping(info.deferrals) ?? {};
  for (const source of Object.keys(deferrals).sort()) {
    const target = stringValue(deferrals[source]);
    if (target) details.push(`deferred relation: ${source} -> ${target}`);
  }
  return details;
}

function structuredExplainLog(records: Record<string, unknown>[], filePath: string): ExplainLog {
  let runStart: ExplainRunStart | undefined;
  const nodes: ExplainNode[] = [];
  const executionIds = new Map<string, string>();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? {};
    const lineNumber = index + 1;
    if (record.entry_type === "run_start") {
      const startTimestamp = stringValue(record.start_timestamp_utc);
      const runConfig = mapping(record.run_config);
      if (!startTimestamp || !runConfig) throw explainError(`Invalid dbt State explain run start at ${filePath}:${lineNumber}`, filePath);
      runStart = { start_timestamp_utc: startTimestamp, run_config: runConfig };
    } else if (record.entry_type === "node") {
      const uniqueId = stringValue(record.node_unique_id);
      const name = stringValue(record.node_name);
      const info = mapping(record.node_info);
      if (!uniqueId || !name || !info) throw explainError(`Invalid dbt State explain node entry at ${filePath}:${lineNumber}`, filePath);
      const executionDecisionId = nullableStringValue(record.execution_decision_id);
      nodes.push({
        node_unique_id: uniqueId,
        node_name: name,
        node_info: info,
        ...(executionDecisionId === undefined ? {} : { execution_decision_id: executionDecisionId }),
      });
    } else if (record.entry_type === "execution_confirmed") {
      const uniqueId = stringValue(record.node_unique_id);
      const executionId = stringValue(record.execution_id);
      if (!uniqueId || !executionId) throw explainError(`Invalid dbt State execution confirmation at ${filePath}:${lineNumber}`, filePath);
      executionIds.set(uniqueId, executionId);
    } else {
      throw explainError(`Unknown dbt State explain entry type at ${filePath}:${lineNumber}`, filePath);
    }
  }
  if (!runStart) {
    throw explainError("Log file does not contain a run start entry - the file may be empty, corrupt, or in an older format.", filePath);
  }
  const explainRecords = nodes.map((node): ExplainRecord => {
    const executionId = executionIds.get(node.node_unique_id);
    return {
      version: 1,
      node_unique_id: node.node_unique_id,
      ...(node.execution_decision_id === undefined ? {} : { execution_decision_id: node.execution_decision_id }),
      ...(executionId === undefined ? {} : { execution_id: executionId }),
      status: "unknown",
      reason: "dbt State explain details unavailable",
      details: nodeDetails(node),
    };
  });
  return { records: explainRecords, runStart };
}

function parseExplainLog(source: string, filePath: string): ExplainLog {
  const records = source.split(/\r?\n/).flatMap((line, index) => (line.trim() ? [parseJsonLine(line, filePath, index + 1)] : []));
  if (records.length === 0) return { records: [] };
  if (Object.hasOwn(records[0] ?? {}, "entry_type")) return structuredExplainLog(records, filePath);
  return { records: records.map((record, index) => directExplainRecord(record, filePath, index + 1)) };
}

function globExpression(pattern: string): RegExp {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "*") expression += ".*";
    else if (character === "?") expression += ".";
    else if (character === "[") {
      const close = pattern.indexOf("]", index + 1);
      if (close < 0) expression += "\\[";
      else {
        expression += pattern.slice(index, close + 1);
        index = close;
      }
    } else expression += character.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`${expression}$`);
}

function matchesSelector(record: ExplainRecord, input: string, kind: string): boolean {
  const methodSeparator = input.indexOf(":");
  const method = methodSeparator >= 0 ? input.slice(0, methodSeparator) : undefined;
  const selector = methodSeparator >= 0 ? input.slice(methodSeparator + 1) : input;
  if (method !== undefined && method !== "fqn") {
    throw new DbtError(
      `\`dbt-typescript state explain\` does not support ${kind} selector '${input}'. Use plain node names, unique ids, fqn: selectors, or glob patterns.`,
      { code: "CLI_USAGE" },
    );
  }
  const values = [record.node_unique_id, record.node_unique_id.split(".").slice(1).join("."), record.node_unique_id.split(".").at(-1) ?? ""];
  if (!selector.includes("*") && !selector.includes("?") && !selector.includes("[")) return values.includes(selector);
  let pattern: RegExp;
  try {
    pattern = globExpression(selector);
  } catch (error) {
    throw new DbtError(`Invalid ${kind} selector glob '${input}'`, { code: "CLI_USAGE", cause: error });
  }
  return values.some((value) => pattern.test(value));
}

function filterRecords(records: ExplainRecord[], select?: string, exclude?: string): ExplainRecord[] {
  const selectors = select?.trim().split(/\s+/).filter(Boolean) ?? [];
  const exclusions = exclude?.trim().split(/\s+/).filter(Boolean) ?? [];
  const selected = selectors.length === 0 ? records : records.filter((record) => selectors.some((selector) => matchesSelector(record, selector, "select")));
  return exclusions.length === 0 ? selected : selected.filter((record) => !exclusions.some((selector) => matchesSelector(record, selector, "exclude")));
}

function renderRunConfiguration(runStart: ExplainRunStart): string[] {
  const config = runStart.run_config;
  const lines = [
    "Run configuration:",
    `  - started at: ${runStart.start_timestamp_utc}`,
    `  - profile: ${stringValue(config.profile_name) ?? ""}`,
    `  - target: ${stringValue(config.target_name) ?? ""}`,
    `  - defer to target: ${stringValue(config.defer_to_target) ?? ""}`,
    `  - freshness tolerance: ${typeof config.freshness_tolerance_seconds === "number" ? config.freshness_tolerance_seconds : 0} seconds`,
    `  - tolerate nondeterminism: ${booleanValue(config.tolerate_nondeterminism) ?? false}`,
    `  - clone incremental in dev: ${stringValue(config.clone_incremental_in_dev) ?? ""}`,
    `  - metadata cache TTL: ${typeof config.metadata_cache_ttl_seconds === "number" ? config.metadata_cache_ttl_seconds : 0} seconds`,
  ];
  const organizationId = stringValue(config.org_id);
  if (organizationId) lines.push(`  - organization: ${organizationId}`);
  const viewDdlOverride = stringValue(config.snowflake_get_view_ddl_override);
  if (viewDdlOverride) lines.push(`  - Snowflake get-view-DDL override: ${viewDdlOverride}`);
  const select = stringArray(config.select);
  const exclude = stringArray(config.exclude);
  if (select.length > 0) lines.push(`  - select: ${select.join(" ")}`);
  if (exclude.length > 0) lines.push(`  - exclude: ${exclude.join(" ")}`);
  return lines;
}

function renderRecords(records: ExplainRecord[], options: StateExplainOptions): string {
  if (records.length === 0) {
    return options.select?.trim() ? `No nodes found matching '${options.select.trim()}'` : "No dbt State explain records found.";
  }
  const labels: Record<ExplainStatus, string> = { hit: "HIT", miss: "MISS", skipped: "SKIP", unknown: "UNKNOWN" };
  return records
    .map((record) =>
      [
        `${labels[record.status]} ${record.node_unique_id} - ${record.reason}`,
        ...(options.verbose ? record.details.map((detail) => `  - ${detail}`) : []),
      ].join("\n"),
    )
    .join("\n");
}

function renderLog(log: ExplainLog, options: StateExplainOptions): string {
  const records = filterRecords(log.records, options.select, options.exclude).sort((left, right) => left.node_unique_id.localeCompare(right.node_unique_id));
  const output = renderRecords(records, options);
  return options.verbose && log.runStart ? [...renderRunConfiguration(log.runStart), output].join("\n") : output;
}

function resolveLogDirectory(options: StateExplainOptions): string {
  const override = process.env.RUN_CACHE_LOG_DIR_OVERRIDE?.trim();
  if (override) return path.resolve(override);
  const projectRoot = path.resolve(options.projectDirectory);
  const logRoot = options.logPath ? path.resolve(projectRoot, options.logPath) : path.join(projectRoot, "logs");
  return path.join(logRoot, "run_cache");
}

async function selectedLogFile(options: StateExplainOptions): Promise<string | undefined> {
  const logDirectory = resolveLogDirectory(options);
  if (options.logFile) {
    const directPath = path.isAbsolute(options.logFile) ? options.logFile : path.resolve(options.projectDirectory, options.logFile);
    try {
      await access(directPath);
      return directPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const fallbackPath = path.join(logDirectory, options.logFile);
    try {
      await access(fallbackPath);
      return fallbackPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DbtError(`Log file not found: ${fallbackPath}`, { code: "STATE_EXPLAIN_LOG_NOT_FOUND", filePath: fallbackPath, cause: error });
      }
      throw error;
    }
  }
  let names: string[];
  try {
    names = await readdir(logDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new DbtError(`Could not read dbt State explain log directory: ${error instanceof Error ? error.message : String(error)}`, {
      code: "STATE_EXPLAIN_LOG_READ_FAILED",
      filePath: logDirectory,
      cause: error,
    });
  }
  const prefix = process.env.RUN_CACHE_LOG_PREFIX?.trim() || "responses_";
  const newest = names
    .filter((name) => name.startsWith(prefix) && name.endsWith(".jsonl"))
    .sort()
    .at(-1);
  return newest ? path.join(logDirectory, newest) : undefined;
}

export async function explainDbtState(options: StateExplainOptions): Promise<string> {
  const filePath = await selectedLogFile(options);
  if (!filePath) return "No log files found.";
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    throw new DbtError(`Could not read dbt State explain log: ${error instanceof Error ? error.message : String(error)}`, {
      code: "STATE_EXPLAIN_LOG_READ_FAILED",
      filePath,
      cause: error,
    });
  }
  return renderLog(parseExplainLog(source, filePath), options);
}
