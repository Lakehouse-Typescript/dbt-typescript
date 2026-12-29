import { writeOutput } from "./output.js";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDuckDbInstance } from "../adapter/duckdb/duckdb-runtime.js";
import { ENGINE_VERSION } from "./version.js";
import { redactDbtSecretData, redactDbtSecretValues } from "../config/environment.js";

export type TelemetryRecordType = "SpanStart" | "SpanEnd" | "LogRecord";

export interface DbtTelemetryRecord {
  record_type: TelemetryRecordType;
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  span_name?: string;
  start_time_unix_nano?: string;
  end_time_unix_nano?: string;
  time_unix_nano?: string;
  severity_text?: string;
  event_type?: string;
  attributes: Record<string, unknown>;
}

export interface DbtTelemetrySpanHandle {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  attributes: Record<string, unknown>;
  eventType?: string;
}

export interface DbtTelemetrySessionOptions {
  projectRoot: string;
  invocationId: string;
  command: string;
  logPath?: string;
  targetPath?: string;
  logFormat?: string;
  logLevelFile?: string;
  otelFileName?: string;
  otelParquetFileName?: string;
  otlpEndpoint?: string;
}

export interface DbtTelemetryLogOptions {
  console: boolean;
  export: boolean;
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: "SPAN_KIND_INTERNAL";
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Array<{ key: string; value: Record<string, unknown> }>;
  status: { code: "STATUS_CODE_OK" | "STATUS_CODE_ERROR" };
}

interface OtlpLogRecord {
  timeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: Record<string, unknown>;
  traceId: string;
  spanId: string;
  eventName?: string;
  attributes: Array<{ key: string; value: Record<string, unknown> }>;
}

function traceIdFor(invocationId: string): string {
  const hexadecimal = invocationId.replaceAll(/[^0-9a-f]/gi, "").toLowerCase();
  if (hexadecimal.length === 32 && /[1-9a-f]/.test(hexadecimal)) return hexadecimal;
  return createHash("sha256").update(invocationId).digest("hex").slice(0, 32);
}

function spanId(): string {
  return randomBytes(8).toString("hex");
}

function unixNano(value: Date | string | undefined): string {
  const milliseconds = value instanceof Date ? value.getTime() : value === undefined ? Date.now() : Date.parse(value);
  return (BigInt(milliseconds) * 1_000_000n).toString();
}

function relativeOutputPath(projectRoot: string, root: string, name: string): string {
  return path.isAbsolute(name) ? name : path.resolve(projectRoot, root, name);
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function otlpValue(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return { stringValue: "" };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(otlpValue) } };
  if (typeof value === "object") {
    return {
      kvlistValue: {
        values: Object.entries(value as Record<string, unknown>).map(([key, nested]) => ({ key, value: otlpValue(nested) })),
      },
    };
  }
  return { stringValue: String(value) };
}

function otlpAttributes(attributes: Record<string, unknown>): Array<{ key: string; value: Record<string, unknown> }> {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: otlpValue(value) }));
}

function severityNumber(level: string): number {
  switch (level.toLowerCase()) {
    case "trace":
    case "debug":
      return 5;
    case "warn":
    case "warning":
      return 13;
    case "error":
      return 17;
    default:
      return 9;
  }
}

function signalEndpoint(baseEndpoint: string, signal: "traces" | "logs"): string {
  const signalEndpointOverride = process.env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`]?.trim();
  if (signalEndpointOverride) return new URL(signalEndpointOverride).toString();
  const url = new URL(baseEndpoint);
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  if (/\/v1\/(traces|logs)$/.test(normalizedPath)) {
    url.pathname = normalizedPath.replace(/\/v1\/(traces|logs)$/, `/v1/${signal}`);
  } else {
    url.pathname = `${normalizedPath}/v1/${signal}`;
  }
  return url.toString();
}

function otlpHeaders(signal: "traces" | "logs"): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const rawHeaders of [process.env.OTEL_EXPORTER_OTLP_HEADERS, process.env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_HEADERS`]]) {
    for (const part of rawHeaders?.split(",") ?? []) {
      const separator = part.indexOf("=");
      if (separator <= 0) continue;
      headers[part.slice(0, separator).trim()] = decodeURIComponent(part.slice(separator + 1).trim());
    }
  }
  return headers;
}

class PermanentOtlpError extends Error {}

function retryDelayMilliseconds(retryAfter: string | null, attempt: number): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(0, Math.min(3000, seconds * 1000));
    const retryAt = Date.parse(retryAfter);
    if (Number.isFinite(retryAt)) return Math.max(0, Math.min(3000, retryAt - Date.now()));
  }
  return 200 * 2 ** attempt;
}

export class DbtTelemetrySession {
  readonly traceId: string;
  readonly invocationSpan: DbtTelemetrySpanHandle;

  private options: DbtTelemetrySessionOptions;
  private readonly records: DbtTelemetryRecord[] = [];
  private readonly spans = new Map<string, DbtTelemetrySpanHandle>();
  private telemetryFilePath: string | undefined;
  private readonly otlpLogs: OtlpLogRecord[] = [];
  private readonly otlpSpans: OtlpSpan[] = [];
  private exportQueue: Promise<void> = Promise.resolve();
  private exportTimer: NodeJS.Timeout | undefined;
  private exportError: string | undefined;

  constructor(options: DbtTelemetrySessionOptions) {
    this.options = { ...options };
    this.traceId = traceIdFor(options.invocationId);
    this.telemetryFilePath = options.otelFileName ? relativeOutputPath(options.projectRoot, options.logPath || "logs", options.otelFileName) : undefined;
    if (this.telemetryFilePath) {
      mkdirSync(path.dirname(this.telemetryFilePath), { recursive: true });
      writeFileSync(this.telemetryFilePath, "", "utf8");
    }
    this.invocationSpan = this.startSpan(options.command || "dbt", {
      command: options.command || "dbt",
      invocation_id: options.invocationId,
    });
  }

  get hasLogExport(): boolean {
    return Boolean(this.telemetryFilePath || this.options.otlpEndpoint);
  }

  configure(options: Partial<DbtTelemetrySessionOptions>): void {
    const nextOptions = { ...this.options, ...options };
    const nextFilePath = nextOptions.otelFileName
      ? relativeOutputPath(nextOptions.projectRoot, nextOptions.logPath || "logs", nextOptions.otelFileName)
      : undefined;
    if (this.telemetryFilePath && nextFilePath && this.telemetryFilePath !== nextFilePath) {
      mkdirSync(path.dirname(nextFilePath), { recursive: true });
      renameSync(this.telemetryFilePath, nextFilePath);
      this.telemetryFilePath = nextFilePath;
    }
    this.options = nextOptions;
  }

  startSpan(
    name: string,
    attributes: Record<string, unknown> = {},
    options: { eventType?: string; parentSpanId?: string; startTime?: Date | string } = {},
  ): DbtTelemetrySpanHandle {
    const safeName = redactDbtSecretValues(name);
    const handle: DbtTelemetrySpanHandle = {
      traceId: this.traceId,
      spanId: spanId(),
      ...(options.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
      name: safeName,
      startTimeUnixNano: unixNano(options.startTime),
      attributes: redactDbtSecretData(attributes) as Record<string, unknown>,
      ...(options.eventType ? { eventType: options.eventType } : {}),
    };
    this.spans.set(handle.spanId, handle);
    this.writeRecord(
      {
        record_type: "SpanStart",
        trace_id: handle.traceId,
        span_id: handle.spanId,
        ...(handle.parentSpanId ? { parent_span_id: handle.parentSpanId } : {}),
        span_name: handle.name,
        start_time_unix_nano: handle.startTimeUnixNano,
        ...(handle.eventType ? { event_type: handle.eventType } : {}),
        attributes: handle.attributes,
      },
      this.options.logFormat?.toLowerCase() === "otel",
    );
    return handle;
  }

  endSpan(handle: DbtTelemetrySpanHandle, options: { endTime?: Date | string; attributes?: Record<string, unknown>; outcome?: string } = {}): void {
    if (!this.spans.has(handle.spanId)) return;
    const attributes = redactDbtSecretData({ ...handle.attributes, ...(options.attributes ?? {}) }) as Record<string, unknown>;
    const endTimeUnixNano = unixNano(options.endTime);
    this.writeRecord(
      {
        record_type: "SpanEnd",
        trace_id: handle.traceId,
        span_id: handle.spanId,
        ...(handle.parentSpanId ? { parent_span_id: handle.parentSpanId } : {}),
        span_name: handle.name,
        start_time_unix_nano: handle.startTimeUnixNano,
        end_time_unix_nano: endTimeUnixNano,
        ...(handle.eventType ? { event_type: handle.eventType } : {}),
        attributes,
      },
      this.options.logFormat?.toLowerCase() === "otel",
    );
    this.spans.delete(handle.spanId);

    if (this.options.otlpEndpoint) {
      this.otlpSpans.push({
        traceId: handle.traceId,
        spanId: handle.spanId,
        ...(handle.parentSpanId ? { parentSpanId: handle.parentSpanId } : {}),
        name: handle.name,
        kind: "SPAN_KIND_INTERNAL",
        startTimeUnixNano: handle.startTimeUnixNano,
        endTimeUnixNano,
        attributes: otlpAttributes({ ...(handle.eventType ? { event_type: handle.eventType } : {}), ...attributes }),
        status: options.outcome === "error" ? { code: "STATUS_CODE_ERROR" } : { code: "STATUS_CODE_OK" },
      });
      this.scheduleOtlpFlush();
    }
  }

  log(message: string, level: string, name: string, options: DbtTelemetryLogOptions): void {
    const timeUnixNano = unixNano(undefined);
    const safeMessage = redactDbtSecretValues(message);
    const safeName = redactDbtSecretValues(name);
    const record: DbtTelemetryRecord = {
      record_type: "LogRecord",
      trace_id: this.traceId,
      span_id: this.invocationSpan.spanId,
      time_unix_nano: timeUnixNano,
      severity_text: level.toUpperCase(),
      attributes: { name: safeName, message: safeMessage },
    };
    this.writeRecord(record, options.console);

    if (options.export && this.options.otlpEndpoint) {
      this.otlpLogs.push({
        timeUnixNano,
        severityNumber: severityNumber(level),
        severityText: level.toUpperCase(),
        body: { stringValue: safeMessage },
        traceId: this.traceId,
        spanId: this.invocationSpan.spanId,
        attributes: otlpAttributes({ name: safeName, message: safeMessage }),
      });
      this.scheduleOtlpFlush();
    }
  }

  async finish(exitCode: number): Promise<void> {
    this.endSpan(this.invocationSpan, {
      attributes: { exit_code: exitCode },
      outcome: exitCode === 0 ? "success" : "error",
    });
    if (this.options.otelParquetFileName) {
      try {
        await this.writeParquet();
      } catch (error) {
        this.writeWarning(`Could not write telemetry Parquet file: ${errorText(error)}`);
      }
    }
    this.flushOtlp();
    await this.exportQueue;
    if (this.exportError) this.writeWarning(`Could not export telemetry to OTLP: ${this.exportError}`);
  }

  private writeRecord(record: DbtTelemetryRecord, consoleOutput: boolean): void {
    const safeRecord = redactDbtSecretData(record) as DbtTelemetryRecord;
    if (this.options.otelParquetFileName) this.records.push(safeRecord);
    const serialized = `${JSON.stringify(safeRecord)}\n`;
    if (this.telemetryFilePath) appendFileSync(this.telemetryFilePath, serialized, "utf8");
    if (consoleOutput) writeOutput("stdout", serialized);
  }

  private scheduleOtlpFlush(): void {
    if (this.otlpLogs.length + this.otlpSpans.length >= 64) {
      this.flushOtlp();
      return;
    }
    if (this.exportTimer) return;
    this.exportTimer = setTimeout(() => this.flushOtlp(), 1000);
    this.exportTimer.unref();
  }

  private flushOtlp(): void {
    if (this.exportTimer) {
      clearTimeout(this.exportTimer);
      this.exportTimer = undefined;
    }
    if (!this.options.otlpEndpoint || (this.otlpLogs.length === 0 && this.otlpSpans.length === 0)) return;
    const logs = this.otlpLogs.splice(0);
    const spans = this.otlpSpans.splice(0);
    this.exportQueue = this.exportQueue.then(async () => {
      try {
        if (logs.length > 0) await this.postOtlp("logs", this.logsPayload(logs));
        if (spans.length > 0) await this.postOtlp("traces", this.tracesPayload(spans));
      } catch (error) {
        this.exportError ??= errorText(error);
      }
    });
  }

  private async postOtlp(signal: "traces" | "logs", body: Record<string, unknown>): Promise<void> {
    const endpoint = this.options.otlpEndpoint;
    if (!endpoint) return;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let retryDelay = retryDelayMilliseconds(null, attempt);
      try {
        const response = await fetch(signalEndpoint(endpoint, signal), {
          method: "POST",
          headers: { "content-type": "application/json", ...otlpHeaders(signal) },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });
        if (response.ok) return;
        const message = `OTLP ${signal} endpoint returned HTTP ${response.status}`;
        const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        if (!retryable) throw new PermanentOtlpError(message);
        if (attempt === 2) throw new Error(message);
        retryDelay = retryDelayMilliseconds(response.headers.get("retry-after"), attempt);
      } catch (error) {
        if (error instanceof PermanentOtlpError || attempt === 2) throw error;
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
    }
    throw lastError instanceof Error ? lastError : new Error(`OTLP ${signal} export failed`);
  }

  private resource(): Record<string, unknown> {
    return {
      attributes: otlpAttributes({
        "service.name": "dbt-typescript",
        "service.version": ENGINE_VERSION,
        "dbt.invocation_id": this.options.invocationId,
      }),
    };
  }

  private logsPayload(records: OtlpLogRecord[]): Record<string, unknown> {
    return {
      resourceLogs: [
        {
          resource: this.resource(),
          scopeLogs: [
            {
              scope: { name: "dbt-typescript", version: ENGINE_VERSION },
              logRecords: records,
            },
          ],
        },
      ],
    };
  }

  private tracesPayload(spans: OtlpSpan[]): Record<string, unknown> {
    return {
      resourceSpans: [
        {
          resource: this.resource(),
          scopeSpans: [
            {
              scope: { name: "dbt-typescript", version: ENGINE_VERSION },
              spans,
            },
          ],
        },
      ],
    };
  }

  private async writeParquet(): Promise<void> {
    const filename = this.options.otelParquetFileName;
    if (!filename) return;
    const targetRoot = this.options.targetPath || "target";
    const outputPath = relativeOutputPath(this.options.projectRoot, path.join(targetRoot, "metadata"), filename);
    mkdirSync(path.dirname(outputPath), { recursive: true });

    let temporaryDirectory: string | undefined;
    let inputPath = this.telemetryFilePath;
    if (!inputPath) {
      temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "dbt-telemetry-"));
      inputPath = path.join(temporaryDirectory, "telemetry.jsonl");
      writeFileSync(inputPath, this.records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
    }

    const instance = await createDuckDbInstance(":memory:");
    const connection = await instance.connect();
    try {
      await unlink(outputPath).catch(() => undefined);
      await connection.run(`COPY (SELECT * FROM read_json_auto(${sqlLiteral(inputPath)})) TO ${sqlLiteral(outputPath)} (FORMAT PARQUET)`);
    } finally {
      connection.disconnectSync();
      instance.closeSync();
      if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }

  private writeWarning(message: string): void {
    writeOutput("stderr", `WARNING ${redactDbtSecretValues(message)}\n`);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createOtlpEndpoint(): string | undefined {
  return process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || undefined;
}

export function createInvocationId(): string {
  return process.env.DBT_INVOCATION_ID?.trim() || randomUUID();
}
