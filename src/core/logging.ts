import { AsyncLocalStorage } from "node:async_hooks";
import { Console } from "node:console";
import { Writable } from "node:stream";
import { runnerOptions, writeOutput } from "./output.js";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { format } from "node:util";
import { dbtMetadataEnvs, redactDbtSecretData, redactDbtSecretValues } from "../config/environment.js";
import {
  beginAnonymousUsageTelemetry,
  configureAnonymousUsageTelemetry,
  finishAnonymousUsageTelemetry,
  recordAnonymousUsageResource,
  type AnonymousUsageResourceResult,
} from "./anonymous-telemetry.js";
import { createInvocationId, createOtlpEndpoint, DbtTelemetrySession, type DbtTelemetrySpanHandle } from "./telemetry.js";

export type DbtLogLevel = "debug" | "info" | "warn" | "error";
export type DbtLogLevelSetting = DbtLogLevel | "none";
export type DbtLogLevelFileSetting = DbtLogLevelSetting | "trace";
export type DbtLogFormat = "default" | "text" | "json" | "otel";
export type DbtLogFormatFile = Exclude<DbtLogFormat, "otel">;

export interface CliLoggingOptions {
  projectRoot: string;
  command?: string;
  targetPath?: string;
  logPath?: string;
  logFormat?: DbtLogFormat;
  logLevel?: DbtLogLevelSetting;
  logFormatFile?: DbtLogFormatFile;
  logLevelFile?: DbtLogLevelFileSetting;
  otelFileName?: string;
  otelParquetFileName?: string;
  exportToOtlp?: boolean;
  sendAnonymousUsageStats?: boolean;
  profilesDirectory?: string;
  projectName?: string;
  debug?: boolean;
  quiet?: boolean;
  useColors?: boolean;
  useColorsFile?: boolean;
  userSettingsFlags?: Record<string, unknown>;
}

interface CliLoggingConfiguration extends CliLoggingOptions {
  invocationId: string;
  invocationStartedAt: Date;
}

const LEVEL_RANK: Record<DbtLogLevelFileSetting, number> = {
  trace: 5,
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  none: 50,
};
const ANSI_COLOR_BY_LEVEL: Partial<Record<DbtLogLevel, string>> = {
  debug: "90",
  warn: "33",
  error: "31",
};

interface LoggingContext {
  configuration: CliLoggingConfiguration | undefined;
  telemetry: DbtTelemetrySession | undefined;
}

const contexts = new AsyncLocalStorage<LoggingContext>();
const standalone: LoggingContext = { configuration: undefined, telemetry: undefined };

function logging(): LoggingContext {
  return contexts.getStore() ?? standalone;
}

export function withCommandLogging<T>(work: () => T): T {
  return contexts.run({ configuration: undefined, telemetry: undefined }, work);
}

function emit(method: "log" | "info" | "debug" | "warn" | "error", args: unknown[]): void {
  const level = method === "log" ? "info" : method;
  if (!logging().configuration) {
    if (!runnerOptions()?.onOutput) {
      console[method](...args);
      return;
    }
    const message = redactDbtSecretValues(format(...args));
    writeOutput(level === "warn" || level === "error" ? "stderr" : "stdout", message + "\n");
    return;
  }
  const message = format(...args);
  writeDbtLog(message, level);
  writeConsoleLog(message, level);
}

export const dbtConsole = {
  log: (...args: unknown[]) => emit("log", args),
  info: (...args: unknown[]) => emit("info", args),
  debug: (...args: unknown[]) => emit("debug", args),
  warn: (...args: unknown[]) => emit("warn", args),
  error: (...args: unknown[]) => emit("error", args),
  table(data: unknown): void {
    if (!runnerOptions()?.onOutput) {
      console.table(data);
      return;
    }
    const stdout = new Writable({
      write(chunk, _encoding, done) {
        writeOutput("stdout", redactDbtSecretValues(String(chunk)));
        done();
      },
    });
    new Console({ stdout }).table(data);
  },
};

function recordValue(record: Record<string, unknown> | undefined, key: string): unknown {
  if (!record) return undefined;
  if (Object.hasOwn(record, key)) return record[key];
  const normalized = key.toLowerCase();
  const actual = Object.keys(record).find((candidate) => candidate.toLowerCase() === normalized);
  return actual === undefined ? undefined : record[actual];
}

function isLogFormat(value: unknown): value is DbtLogFormat {
  return value === "default" || value === "text" || value === "json" || value === "otel";
}

function isFileLogFormat(value: unknown): value is DbtLogFormatFile {
  return value === "default" || value === "text" || value === "json";
}

function isLogLevel(value: unknown): value is DbtLogLevelSetting {
  return value === "debug" || value === "info" || value === "warn" || value === "error" || value === "none";
}

function isFileLogLevel(value: unknown): value is DbtLogLevelFileSetting {
  return value === "trace" || isLogLevel(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function environmentBoolean(name: string): boolean | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes"].includes(normalized)) return true;
  if (["0", "false", "no"].includes(normalized)) return false;
  return undefined;
}

function useColors(configuration: CliLoggingConfiguration | undefined): boolean {
  return configuration?.useColors ?? environmentBoolean("DBT_ENGINE_USE_COLORS") ?? true;
}

function useColorsFile(configuration: CliLoggingConfiguration | undefined): boolean {
  return configuration?.useColorsFile ?? environmentBoolean("DBT_ENGINE_USE_COLORS_FILE") ?? useColors(configuration);
}

function colorizeLog(message: string, level: DbtLogLevel, enabled: boolean): string {
  const color = enabled ? ANSI_COLOR_BY_LEVEL[level] : undefined;
  return color === undefined ? message : `\u001b[${color}m${message}\u001b[0m`;
}

function consoleLogFormat(configuration: CliLoggingConfiguration | undefined): DbtLogFormat {
  const value = configuration?.logFormat ?? process.env.DBT_ENGINE_LOG_FORMAT?.trim().toLowerCase();
  return isLogFormat(value) ? value : "text";
}

function fileLogFormat(configuration: CliLoggingConfiguration | undefined): DbtLogFormatFile {
  const explicitFileFormat = configuration?.logFormatFile ?? process.env.DBT_ENGINE_LOG_FORMAT_FILE?.trim().toLowerCase();
  if (isFileLogFormat(explicitFileFormat)) return explicitFileFormat;
  const configuredConsoleFormat = consoleLogFormat(configuration);
  return configuredConsoleFormat === "otel" ? "text" : configuredConsoleFormat;
}

function consoleLogLevel(configuration: CliLoggingConfiguration | undefined): DbtLogLevelSetting {
  const value = configuration?.logLevel ?? process.env.DBT_ENGINE_LOG_LEVEL?.trim().toLowerCase();
  if (isLogLevel(value)) return value;
  return configuration?.debug || process.env.DBT_ENGINE_DEBUG?.trim().toLowerCase() === "true" ? "debug" : "info";
}

function fileLogLevel(configuration: CliLoggingConfiguration | undefined): DbtLogLevelFileSetting {
  const value = configuration?.logLevelFile ?? process.env.DBT_ENGINE_LOG_LEVEL_FILE?.trim().toLowerCase();
  if (isFileLogLevel(value)) return value;
  const sharedValue = configuration?.logLevel ?? process.env.DBT_ENGINE_LOG_LEVEL?.trim().toLowerCase();
  return isLogLevel(sharedValue) ? sharedValue : "debug";
}

function timestamp(): string {
  return new Date().toISOString();
}

function structuredRecord(message: string, level: DbtLogLevel, configuration: CliLoggingConfiguration | undefined, name: string): Record<string, unknown> {
  const ts = timestamp();
  const safeMessage = redactDbtSecretValues(message);
  const safeName = redactDbtSecretValues(name);
  return {
    data: { msg: safeMessage },
    info: {
      category: "",
      code: "",
      extra: redactDbtSecretData(dbtMetadataEnvs()),
      invocation_id: configuration?.invocationId ?? "",
      level,
      msg: safeMessage,
      name: safeName,
      pid: process.pid,
      thread: "main",
      ts,
    },
  };
}

function consoleMessage(message: string, level: DbtLogLevel, configuration: CliLoggingConfiguration | undefined, name: string): string {
  const format = consoleLogFormat(configuration);
  if (format === "json") return JSON.stringify(structuredRecord(message, level, configuration, name));
  return colorizeLog(message, level, useColors(configuration));
}

function consoleEnabled(level: DbtLogLevel, configuration: CliLoggingConfiguration | undefined): boolean {
  const threshold = consoleLogLevel(configuration);
  if (threshold === "none") return false;
  if (configuration?.quiet && level !== "error") return false;
  return LEVEL_RANK[level] >= LEVEL_RANK[threshold];
}

export function writeCliOutput(message: string): void {
  writeOutput("stdout", `${redactDbtSecretValues(message)}\n`);
}

export function writeCliError(message: string): void {
  writeOutput("stderr", `${redactDbtSecretValues(message)}\n`);
}

export function writeConsoleLog(message: string, level: DbtLogLevel, name = "Generic"): void {
  const { configuration, telemetry: activeTelemetrySession } = logging();
  const safeMessage = redactDbtSecretValues(message);
  const safeName = redactDbtSecretValues(name);
  const shouldWriteToConsole = consoleEnabled(level, configuration);
  const format = consoleLogFormat(configuration);
  const fileThreshold = fileLogLevel(configuration);
  const shouldExportLog = activeTelemetrySession?.hasLogExport === true && fileThreshold !== "none" && LEVEL_RANK[level] >= LEVEL_RANK[fileThreshold];
  if (activeTelemetrySession && ((shouldWriteToConsole && format === "otel") || shouldExportLog)) {
    activeTelemetrySession.log(safeMessage, level, safeName, {
      console: shouldWriteToConsole && format === "otel",
      export: shouldExportLog,
    });
  }
  if (!shouldWriteToConsole || format === "otel") return;
  const rendered = consoleMessage(safeMessage, level, configuration, safeName);
  writeOutput(level === "warn" || level === "error" ? "stderr" : "stdout", `${rendered}\n`);
}

export function writeDbtLog(message: string, level: DbtLogLevel, projectRoot = logging().configuration?.projectRoot ?? process.cwd(), name = "Generic"): void {
  const configuration = logging().configuration;
  if (LEVEL_RANK[level] < LEVEL_RANK[fileLogLevel(configuration)]) return;
  const safeMessage = redactDbtSecretValues(message);

  const requestedPath = configuration?.logPath?.trim() || process.env.DBT_ENGINE_LOG_PATH?.trim() || "logs";
  const logDirectory = path.isAbsolute(requestedPath) ? requestedPath : path.resolve(projectRoot, requestedPath);
  mkdirSync(logDirectory, { recursive: true });

  const ts = timestamp();
  if (fileLogFormat(configuration) === "json") {
    const record = structuredRecord(safeMessage, level, configuration, name);
    appendFileSync(path.join(logDirectory, "dbt.log"), `${JSON.stringify(record)}\n`, "utf8");
    return;
  }

  const line = `${ts} [${level.toUpperCase()}] ${safeMessage}`;
  appendFileSync(path.join(logDirectory, "dbt.log"), `${colorizeLog(line, level, useColorsFile(configuration))}\n`, "utf8");
}

export function configureCliLogging(
  options: CliLoggingOptions & {
    projectFlags?: Record<string, unknown>;
    userSettingsFlags?: Record<string, unknown>;
    profileConfig?: Record<string, unknown>;
  },
): void {
  const state = logging();
  if (!state.configuration) return;
  const projectFlags = options.projectFlags;
  const userSettingsFlags = options.userSettingsFlags ?? state.configuration.userSettingsFlags;
  const profileConfig = options.profileConfig;
  const profileValue = (key: string): unknown => recordValue(profileConfig, key);
  const projectValue = (key: string): unknown => recordValue(projectFlags, key);
  const userValue = (key: string): unknown => recordValue(userSettingsFlags, key);
  const environmentFormat = process.env.DBT_ENGINE_LOG_FORMAT?.trim().toLowerCase();
  const environmentLevel = process.env.DBT_ENGINE_LOG_LEVEL?.trim().toLowerCase();
  const environmentFormatFile = process.env.DBT_ENGINE_LOG_FORMAT_FILE?.trim().toLowerCase();
  const environmentLevelFile = process.env.DBT_ENGINE_LOG_LEVEL_FILE?.trim().toLowerCase();
  const environmentDebug = process.env.DBT_ENGINE_DEBUG?.trim().toLowerCase();
  const environmentQuiet = process.env.DBT_ENGINE_QUIET?.trim().toLowerCase();
  const environmentUseColors = environmentBoolean("DBT_ENGINE_USE_COLORS");
  const environmentUseColorsFile = environmentBoolean("DBT_ENGINE_USE_COLORS_FILE");
  const projectLogFormat = projectValue("log_format");
  const profileLogFormat = profileValue("log_format");
  const userLogFormat = userValue("log_format");
  const projectLogFormatFile = projectValue("log_format_file");
  const profileLogFormatFile = profileValue("log_format_file");
  const userLogFormatFile = userValue("log_format_file");
  const projectLogLevel = projectValue("log_level");
  const profileLogLevel = profileValue("log_level");
  const userLogLevel = userValue("log_level");
  const projectLogLevelFile = projectValue("log_level_file");
  const profileLogLevelFile = profileValue("log_level_file");
  const userLogLevelFile = userValue("log_level_file");
  const projectDebug = projectValue("debug");
  const profileDebug = profileValue("debug");
  const userDebug = userValue("debug");
  const projectQuiet = projectValue("quiet");
  const profileQuiet = profileValue("quiet");
  const userQuiet = userValue("quiet");
  const projectUseColors = projectValue("use_colors");
  const profileUseColors = profileValue("use_colors");
  const userUseColors = userValue("use_colors");
  const projectUseColorsFile = projectValue("use_colors_file");
  const profileUseColorsFile = profileValue("use_colors_file");
  const userUseColorsFile = userValue("use_colors_file");
  const projectLogPath = projectValue("log_path");
  const profileLogPath = profileValue("log_path");
  const userLogPath = userValue("log_path");
  const logFormat = [options.logFormat, environmentFormat, projectLogFormat, userLogFormat, profileLogFormat].find(isLogFormat);
  const logFormatFile = [options.logFormatFile, environmentFormatFile, projectLogFormatFile, userLogFormatFile, profileLogFormatFile].find(isFileLogFormat);
  const logLevel = [options.logLevel, environmentLevel, projectLogLevel, userLogLevel, profileLogLevel].find(isLogLevel);
  const logLevelFile = [options.logLevelFile, environmentLevelFile, projectLogLevelFile, userLogLevelFile, profileLogLevelFile].find(isFileLogLevel);
  const debug =
    typeof options.debug === "boolean"
      ? options.debug
      : environmentDebug === "true"
        ? true
        : environmentDebug === "false"
          ? false
          : typeof projectDebug === "boolean"
            ? projectDebug
            : typeof userDebug === "boolean"
              ? userDebug
              : typeof profileDebug === "boolean"
                ? profileDebug
                : undefined;
  const quiet =
    typeof options.quiet === "boolean"
      ? options.quiet
      : environmentQuiet === "true"
        ? true
        : environmentQuiet === "false"
          ? false
          : typeof projectQuiet === "boolean"
            ? projectQuiet
            : typeof userQuiet === "boolean"
              ? userQuiet
              : typeof profileQuiet === "boolean"
                ? profileQuiet
                : undefined;
  const configuredUseColors = [options.useColors, environmentUseColors, projectUseColors, userUseColors, profileUseColors].find(isBoolean);
  const configuredUseColorsFile = [options.useColorsFile, environmentUseColorsFile, projectUseColorsFile, userUseColorsFile, profileUseColorsFile].find(
    isBoolean,
  );
  const logPath = options.logPath ?? process.env.DBT_ENGINE_LOG_PATH ?? projectLogPath ?? userLogPath ?? profileLogPath;

  state.configuration = {
    ...state.configuration,
    projectRoot: options.projectRoot,
    ...(typeof logPath === "string" ? { logPath } : {}),
    ...(logFormat === undefined ? {} : { logFormat }),
    ...(logFormatFile === undefined ? {} : { logFormatFile }),
    ...(logLevel === undefined ? {} : { logLevel }),
    ...(logLevelFile === undefined ? {} : { logLevelFile }),
    ...(debug === undefined ? {} : { debug }),
    ...(quiet === undefined ? {} : { quiet }),
    ...(configuredUseColors === undefined ? {} : { useColors: configuredUseColors }),
    ...(configuredUseColorsFile === undefined ? {} : { useColorsFile: configuredUseColorsFile }),
  };
  state.telemetry?.configure({
    projectRoot: options.projectRoot,
    ...(typeof logPath === "string" ? { logPath } : {}),
    ...(typeof options.targetPath === "string" ? { targetPath: options.targetPath } : {}),
    ...(logFormat === undefined ? {} : { logFormat }),
    ...(logLevelFile === undefined ? {} : { logLevelFile }),
  });
  configureAnonymousUsageTelemetry({
    ...(options.projectName === undefined ? {} : { projectName: options.projectName }),
    ...((options.profilesDirectory ?? state.configuration.profilesDirectory) === undefined
      ? {}
      : { profilesDirectory: options.profilesDirectory ?? state.configuration.profilesDirectory }),
    ...((options.sendAnonymousUsageStats ?? state.configuration.sendAnonymousUsageStats) === undefined
      ? {}
      : { sendAnonymousUsageStats: options.sendAnonymousUsageStats ?? state.configuration.sendAnonymousUsageStats }),
    ...(projectFlags === undefined ? {} : { projectFlags }),
    ...(userSettingsFlags === undefined ? {} : { userSettingsFlags }),
    ...(profileConfig === undefined ? {} : { profileConfig }),
  });
}

export function beginCliLogging(configuration: CliLoggingOptions): () => void {
  const previousConfiguration = logging().configuration;
  const previousTelemetrySession = logging().telemetry;
  const invocationId = createInvocationId();
  const invocationStartedAt = new Date();
  logging().configuration = { ...configuration, invocationId, invocationStartedAt };
  const restoreAnonymousUsageTelemetry = beginAnonymousUsageTelemetry({
    invocationId,
    command: configuration.command ?? "dbt",
    projectRoot: configuration.projectRoot,
    invocationStartedAt,
    ...(configuration.profilesDirectory === undefined ? {} : { profilesDirectory: configuration.profilesDirectory }),
    ...(configuration.sendAnonymousUsageStats === undefined ? {} : { sendAnonymousUsageStats: configuration.sendAnonymousUsageStats }),
    ...(configuration.userSettingsFlags === undefined ? {} : { userSettingsFlags: configuration.userSettingsFlags }),
  });
  const otlpEndpoint = configuration.exportToOtlp ? createOtlpEndpoint() : undefined;
  logging().telemetry = new DbtTelemetrySession({
    projectRoot: configuration.projectRoot,
    invocationId,
    command: configuration.command ?? "dbt",
    ...(configuration.logPath ? { logPath: configuration.logPath } : {}),
    ...(configuration.targetPath ? { targetPath: configuration.targetPath } : {}),
    ...(configuration.logFormat ? { logFormat: configuration.logFormat } : {}),
    ...(configuration.logLevelFile ? { logLevelFile: configuration.logLevelFile } : {}),
    ...(configuration.otelFileName ? { otelFileName: configuration.otelFileName } : {}),
    ...(configuration.otelParquetFileName ? { otelParquetFileName: configuration.otelParquetFileName } : {}),
    ...(otlpEndpoint ? { otlpEndpoint } : {}),
  });
  configureCliLogging(configuration);

  return () => {
    logging().configuration = previousConfiguration;
    logging().telemetry = previousTelemetrySession;
    restoreAnonymousUsageTelemetry();
  };
}

export function getCliInvocationId(): string | undefined {
  return logging().configuration?.invocationId;
}

export function getCliInvocationStartedAt(): Date | undefined {
  return logging().configuration?.invocationStartedAt;
}

export async function finishCliTelemetry(exitCode: number): Promise<void> {
  try {
    await finishAnonymousUsageTelemetry(exitCode);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeOutput("stderr", `WARNING Could not send anonymous usage events: ${redactDbtSecretValues(message)}\n`);
  }
  try {
    await logging().telemetry?.finish(exitCode);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeOutput("stderr", `WARNING Could not finish telemetry export: ${redactDbtSecretValues(message)}\n`);
  }
}

export function recordCliAnonymousUsageResource(result: AnonymousUsageResourceResult): void {
  recordAnonymousUsageResource(result);
}

export function startCliTelemetrySpan(
  name: string,
  attributes: Record<string, unknown> = {},
  options: { eventType?: string; parentSpanId?: string; startTime?: Date | string } = {},
): DbtTelemetrySpanHandle | undefined {
  const activeTelemetrySession = logging().telemetry;
  if (!activeTelemetrySession) return undefined;
  return activeTelemetrySession.startSpan(name, attributes, {
    ...options,
    parentSpanId: options.parentSpanId ?? activeTelemetrySession.invocationSpan.spanId,
  });
}

export function endCliTelemetrySpan(
  handle: DbtTelemetrySpanHandle | undefined,
  options: { endTime?: Date | string; attributes?: Record<string, unknown>; outcome?: string } = {},
): void {
  if (handle) logging().telemetry?.endSpan(handle, options);
}
