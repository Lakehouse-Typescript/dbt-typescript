import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createAdapterForProfile } from "../adapter/registry.js";
import { DbtError } from "../core/errors.js";
import type { DbtAdapter, DbtProfile, QueryResult } from "../core/types.js";
import { loadProfile } from "../config/profile.js";
import { loadProject } from "../config/project.js";
import { ENGINE_VERSION } from "../core/version.js";
import { redactDbtSecretData, redactDbtSecretValues } from "../config/environment.js";
import {
  planSnowflakeQueryPerformanceQuery,
  planSnowflakeWarehouseUsageQuery,
  querySnowflakeQueryPerformance,
  querySnowflakeWarehouseUsage,
} from "./analytics.js";
import type { SnowflakeAnalyticsGrain, SnowflakeQueryPerformanceRequest, SnowflakeWarehouseUsageRequest } from "./analytics.js";

type AnalyticsCommand = "warehouse-usage" | "query-performance";
type AnalyticsOutput = "table" | "json" | "csv";

interface SnowflakeAnalyticsArguments {
  command: AnalyticsCommand;
  startTime?: string;
  endTime?: string;
  warehouse?: string;
  user?: string;
  queryTag?: string;
  grain: SnowflakeAnalyticsGrain;
  limit: number;
  output: AnalyticsOutput;
  csvFile?: string;
  projectDirectory?: string;
  profilesDirectory?: string;
  profileName?: string;
  targetName?: string;
  compile: boolean;
  help: boolean;
  version: boolean;
}

const HELP = `Snowflake Analytics

Usage: dbt-typescript snowflake analytics <command> [options]

Commands:
  warehouse-usage       Summarize warehouse credit usage by period
  query-performance     Summarize query performance by warehouse

Options:
  --start-time <time>   Inclusive ISO date or timezone-qualified timestamp (default: 7 days ago)
  --end-time <time>     Exclusive ISO date or timezone-qualified timestamp (default: now)
  --warehouse <name>    Filter to a warehouse
  --user <name>         Filter query-performance rows to a user
  --query-tag <tag>     Filter query-performance rows to a query tag
  --grain <hour|day>    Report period (default: day)
  --limit <count>       Maximum result rows, from 1 to 10000 (default: 1000)
  --output <format>     table, json, or csv (default: table)
  --csv <filename>      Write CSV output to a file
  --compile             Print the SQL without connecting
  --project-dir <path>  Project directory containing dbt_project.yml
  --profiles-dir <path> Directory containing profiles.yml
  --profile <name>      Profile to load
  --target <name>       Profile target
  --help                Display this help
  --version             Display the package version`;

function parseArguments(argv: string[]): SnowflakeAnalyticsArguments {
  const help = argv.length === 0 || argv[0] === "--help" || argv[0] === "-h";
  const version = argv[0] === "--version" || argv[0] === "-V";
  const command = help || version ? "warehouse-usage" : argv[0];
  if (command !== "warehouse-usage" && command !== "query-performance") {
    throw new DbtError(`Unknown Snowflake analytics command ${JSON.stringify(command)}; use --help to see available commands`, { code: "CLI_USAGE" });
  }
  const output: SnowflakeAnalyticsArguments = {
    command,
    grain: "day",
    limit: 1_000,
    output: "table",
    compile: false,
    help,
    version,
  };
  const valueOptions: Record<string, keyof SnowflakeAnalyticsArguments> = {
    "--start-time": "startTime",
    "--end-time": "endTime",
    "--warehouse": "warehouse",
    "--user": "user",
    "--query-tag": "queryTag",
    "--grain": "grain",
    "--limit": "limit",
    "--output": "output",
    "--project-dir": "projectDirectory",
    "--profiles-dir": "profilesDirectory",
    "--profile": "profileName",
    "--target": "targetName",
  };

  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === "--help" || argument === "-h") {
      output.help = true;
      continue;
    }
    if (argument === "--version" || argument === "-V") {
      output.version = true;
      continue;
    }
    if (argument === "--compile") {
      output.compile = true;
      continue;
    }
    const equals = argument.indexOf("=");
    const option = equals > 0 ? argument.slice(0, equals) : argument;
    const inlineValue = equals > 0 ? argument.slice(equals + 1) : undefined;
    if (option === "--csv") {
      const value = inlineValue ?? argv[++index];
      if (!value || value.startsWith("-")) throw new DbtError("Option --csv requires an output filename", { code: "CLI_USAGE" });
      output.csvFile = value;
      output.output = "csv";
      continue;
    }
    const key = valueOptions[option];
    if (!key) throw new DbtError(`Unknown Snowflake analytics option ${option}`, { code: "CLI_USAGE" });
    const value = inlineValue ?? argv[++index];
    if (!value || value.startsWith("--")) throw new DbtError(`Option ${option} requires a value`, { code: "CLI_USAGE" });
    if (key === "grain") {
      if (value !== "hour" && value !== "day") throw new DbtError("--grain must be hour or day", { code: "CLI_USAGE" });
      output.grain = value;
    } else if (key === "limit") {
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10_000)
        throw new DbtError("--limit must be an integer between 1 and 10000", { code: "CLI_USAGE" });
      output.limit = parsed;
    } else if (key === "output") {
      if (value !== "table" && value !== "json" && value !== "csv") throw new DbtError("--output must be table, json, or csv", { code: "CLI_USAGE" });
      output.output = value;
    } else {
      (output as unknown as Record<string, unknown>)[key] = value;
    }
  }

  if ((output.user !== undefined || output.queryTag !== undefined) && output.command !== "query-performance") {
    throw new DbtError("--user and --query-tag are supported by query-performance", { code: "CLI_USAGE" });
  }
  if (output.csvFile !== undefined && output.output !== "csv") {
    throw new DbtError("--csv cannot be combined with a non-CSV --output format", { code: "CLI_USAGE" });
  }
  if (output.compile && (output.csvFile !== undefined || output.output !== "table")) {
    throw new DbtError("--compile cannot be combined with result output options", { code: "CLI_USAGE" });
  }
  return output;
}

function timeRange(args: SnowflakeAnalyticsArguments): { startTime: string; endTime: string } {
  const endTime = args.endTime ?? new Date().toISOString();
  const endEpoch = Date.parse(endTime);
  const startTime = args.startTime ?? new Date((Number.isFinite(endEpoch) ? endEpoch : Date.now()) - 7 * 24 * 60 * 60 * 1000).toISOString();
  return { startTime, endTime };
}

function usageRequest(args: SnowflakeAnalyticsArguments): SnowflakeWarehouseUsageRequest {
  return {
    ...timeRange(args),
    ...(args.warehouse === undefined ? {} : { warehouse: args.warehouse }),
    grain: args.grain,
    limit: args.limit,
  };
}

function performanceRequest(args: SnowflakeAnalyticsArguments): SnowflakeQueryPerformanceRequest {
  return {
    ...timeRange(args),
    ...(args.warehouse === undefined ? {} : { warehouse: args.warehouse }),
    ...(args.user === undefined ? {} : { user: args.user }),
    ...(args.queryTag === undefined ? {} : { queryTag: args.queryTag }),
    grain: args.grain,
    limit: args.limit,
  };
}

function normalizeOutput(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  return value;
}

function rowsForOutput(result: QueryResult): Array<Record<string, unknown>> {
  return result.rows.map((row) => Object.fromEntries(result.columns.map((column, index) => [column, normalizeOutput(row[index])] as const)));
}

function csvValue(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function printResult(result: QueryResult, output: AnalyticsOutput, csvFile?: string): Promise<void> {
  const rows = redactDbtSecretData(rowsForOutput(result)) as Array<Record<string, unknown>>;
  const columns = result.columns.map((column) => redactDbtSecretValues(column));
  const csv = [columns.map(csvValue).join(","), ...rows.map((row) => columns.map((column) => csvValue(row[column])).join(","))].join("\n");
  if (csvFile) {
    await writeFile(path.resolve(csvFile), `${csv}\n`, "utf8");
    console.log(redactDbtSecretValues(`Successfully wrote Snowflake analytics output to ${csvFile}`));
  } else if (output === "json") {
    console.log(JSON.stringify(rows, null, 2));
  } else if (output === "csv") {
    console.log(csv);
  } else if (rows.length === 0) {
    console.log("(no rows)");
  } else {
    console.table(rows);
  }
}

async function analyticsContext(args: SnowflakeAnalyticsArguments): Promise<{ adapter: DbtAdapter; profile: DbtProfile }> {
  const project = await loadProject(args.projectDirectory, { deferTarget: true, deferUnknownProjectFlags: true });
  const profile = await loadProfile(project, {
    ...(args.profilesDirectory === undefined ? {} : { profilesDirectory: args.profilesDirectory }),
    ...(args.profileName === undefined ? {} : { profileName: args.profileName }),
    ...(args.targetName === undefined ? {} : { targetName: args.targetName }),
  });
  if (profile.adapterType !== "snowflake") {
    throw new DbtError(`Snowflake analytics requires a Snowflake profile target (received ${profile.adapterType})`, {
      code: "SNOWFLAKE_ANALYTICS_ADAPTER_REQUIRED",
    });
  }
  const adapter = await createAdapterForProfile(profile, { baseDirectory: project.root });
  if (!adapter) throw new DbtError("No Snowflake adapter is registered for this project", { code: "ADAPTER_NOT_FOUND" });
  return { adapter, profile };
}

export async function runSnowflakeAnalyticsCommand(argv: string[]): Promise<number> {
  const args = parseArguments(argv);
  if (args.version) {
    console.log(`Snowflake Analytics ${ENGINE_VERSION}`);
    return 0;
  }
  if (args.help) {
    console.log(HELP);
    return 0;
  }

  const request = args.command === "warehouse-usage" ? usageRequest(args) : performanceRequest(args);
  const sql =
    args.command === "warehouse-usage"
      ? planSnowflakeWarehouseUsageQuery(request as SnowflakeWarehouseUsageRequest)
      : planSnowflakeQueryPerformanceQuery(request as SnowflakeQueryPerformanceRequest);
  if (args.compile) {
    console.log(redactDbtSecretValues(sql));
    return 0;
  }

  const { adapter, profile } = await analyticsContext(args);
  try {
    await adapter.connect(profile);
    const result =
      args.command === "warehouse-usage"
        ? await querySnowflakeWarehouseUsage(adapter, request as SnowflakeWarehouseUsageRequest)
        : await querySnowflakeQueryPerformance(adapter, request as SnowflakeQueryPerformanceRequest);
    await printResult(result, args.output, args.csvFile);
  } finally {
    await adapter.close();
  }
  return 0;
}
