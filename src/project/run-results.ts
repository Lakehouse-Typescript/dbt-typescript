import { mkdir, writeFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DbtProject } from "../core/types.js";
import { DBT_VERSION } from "../core/version.js";
import { dbtMetadataEnvs, redactDbtSecretValues } from "../config/environment.js";
import { getDbtWarningPolicy } from "../core/warnings.js";
import { endCliTelemetrySpan, getCliInvocationId, getCliInvocationStartedAt, recordCliAnonymousUsageResource, startCliTelemetrySpan } from "../core/logging.js";
import type { CatalogArtifact } from "./catalog.js";

export type RunResultStatus = "success" | "error" | "partial success" | "skipped" | "no-op" | "pass" | "fail" | "warn";

export interface RunResultTiming {
  name: string;
  started_at: string | null;
  completed_at: string | null;
}

export function makeRunResultTiming(name: string, startedAt: Date, completedAt: Date): RunResultTiming {
  return {
    name,
    started_at: startedAt.toISOString(),
    completed_at: completedAt.toISOString(),
  };
}

export interface RunResultEntry {
  status: RunResultStatus;
  timing: RunResultTiming[];
  thread_id: string;
  execution_time: number;
  adapter_response: Record<string, unknown>;
  message: string | null;
  failures: number | null;
  unique_id: string;
  compiled: boolean | null;
  compiled_code: string | null;
  relation_name: string | null;
}

interface RunResultCapture {
  results?: RunResultEntry[];
  catalog?: CatalogArtifact;
}

const runResultCapture = new AsyncLocalStorage<RunResultCapture>();

export type CapturedRunResults<T> =
  | { success: true; value: T; results?: RunResultEntry[]; catalog?: CatalogArtifact }
  | { success: false; error: unknown; results?: RunResultEntry[]; catalog?: CatalogArtifact };

export function captureRunCatalog(catalog: CatalogArtifact): void {
  const capture = runResultCapture.getStore();
  if (capture) capture.catalog = catalog;
}

export async function captureRunResults<T>(operation: () => Promise<T>): Promise<CapturedRunResults<T>> {
  const capture: RunResultCapture = {};
  try {
    const value = await runResultCapture.run(capture, operation);
    return {
      success: true,
      value,
      ...(capture.results === undefined ? {} : { results: capture.results }),
      ...(capture.catalog === undefined ? {} : { catalog: capture.catalog }),
    };
  } catch (error) {
    return {
      success: false,
      error,
      ...(capture.results === undefined ? {} : { results: capture.results }),
      ...(capture.catalog === undefined ? {} : { catalog: capture.catalog }),
    };
  }
}

export function makeRunResultEntry(options: {
  status: RunResultStatus;
  uniqueId: string;
  startedAt: Date;
  completedAt: Date;
  threadId?: string;
  compiledCode?: string | null;
  relationName?: string | null;
  message?: string | null;
  failures?: number | null;
  adapterResponse?: Record<string, unknown>;
  timingName?: string;
  timings?: RunResultTiming[];
}): RunResultEntry {
  return {
    status: options.status,
    timing: options.timings ?? [
      { name: options.timingName ?? "execute", started_at: options.startedAt.toISOString(), completed_at: options.completedAt.toISOString() },
    ],
    thread_id: options.threadId ?? "Thread-1",
    execution_time: Math.max(0, (options.completedAt.getTime() - options.startedAt.getTime()) / 1000),
    adapter_response: options.adapterResponse ?? {},
    message: options.message ?? null,
    failures: options.failures ?? null,
    unique_id: options.uniqueId,
    compiled: options.compiledCode === undefined ? null : options.compiledCode !== null,
    compiled_code: options.compiledCode ?? null,
    relation_name: options.relationName ?? null,
  };
}

function telemetryPhaseForCommand(command: string): string {
  if (command === "parse") return "parse";
  if (["compile", "show", "docs generate", "list", "ls"].includes(command)) return "compile";
  if (["run", "build", "retry", "test", "seed", "snapshot", "run-operation", "freshness", "source"].includes(command)) return "run";
  return command.replaceAll(" ", "_") || "command";
}

function telemetryNodeOutcome(status: RunResultStatus): "success" | "error" | "skipped" {
  if (status === "error" || status === "fail") return "error";
  if (status === "skipped" || status === "no-op") return "skipped";
  return "success";
}

function telemetryTestOutcome(status: RunResultStatus): "passed" | "warned" | "failed" | undefined {
  if (status === "pass") return "passed";
  if (status === "warn") return "warned";
  if (status === "fail") return "failed";
  return undefined;
}

function telemetrySkipReason(result: RunResultEntry): string | undefined {
  if (result.status === "no-op") return "noop";
  if (result.status !== "skipped") return undefined;
  const message = result.message?.toLowerCase() ?? "";
  if (message.includes("cache")) return "cached";
  if (message.includes("phase") || message.includes("disabled")) return "phase_disabled";
  if (message.includes("upstream")) return "upstream";
  return undefined;
}

export class RunResultsCollector {
  readonly startedAt = getCliInvocationStartedAt() ?? new Date();
  readonly invocationId = getCliInvocationId() ?? process.env.DBT_INVOCATION_ID ?? randomUUID();
  readonly results: RunResultEntry[] = [];

  private readonly args: Record<string, unknown>;
  private readonly phase: string;
  private readonly telemetryPhaseSpan: ReturnType<typeof startCliTelemetrySpan>;
  private telemetryPhaseEnded = false;

  constructor(
    private readonly project: DbtProject,
    private readonly command: string,
    args: Record<string, unknown> = {},
    private readonly writeJson = true,
    private readonly adapterType?: string,
  ) {
    const capture = runResultCapture.getStore();
    if (capture) capture.results ??= [];
    this.phase = telemetryPhaseForCommand(command);
    this.telemetryPhaseSpan = startCliTelemetrySpan(
      this.phase,
      {
        command,
        phase: this.phase,
        invocation_id: this.invocationId,
      },
      { startTime: this.startedAt },
    );
    const warningPolicy = getDbtWarningPolicy();
    this.args = {
      ...(warningPolicy?.warnError ? { warn_error: true } : {}),
      ...(warningPolicy?.warnErrorOptions ? { warn_error_options: warningPolicy.warnErrorOptions } : {}),
      ...args,
    };
  }

  add(result: RunResultEntry): void {
    this.results.push(result);
    runResultCapture.getStore()?.results?.push(result);
    const startedAt = result.timing[0]?.started_at ?? this.startedAt.toISOString();
    const completedAt = result.timing[result.timing.length - 1]?.completed_at ?? new Date().toISOString();
    const nodeOutcome = telemetryNodeOutcome(result.status);
    const testOutcome = telemetryTestOutcome(result.status);
    const skipReason = telemetrySkipReason(result);
    if (this.phase === "run") {
      recordCliAnonymousUsageResource({
        uniqueId: result.unique_id,
        status: result.status,
        executionTime: result.execution_time,
        compiledCode: result.compiled_code,
        skipped: nodeOutcome === "skipped",
        ...(skipReason === undefined ? {} : { skipReason }),
      });
    }
    const attributes: Record<string, unknown> = {
      phase: this.phase,
      unique_id: result.unique_id,
      node_outcome: nodeOutcome,
      result_status: result.status,
      ...(testOutcome ? { test_outcome: testOutcome } : {}),
      ...(skipReason ? { skip_reason: skipReason } : {}),
    };
    const nodeSpan = startCliTelemetrySpan(result.unique_id, attributes, {
      eventType: "v1.public.events.fusion.node.NodeEvaluated",
      ...(this.telemetryPhaseSpan ? { parentSpanId: this.telemetryPhaseSpan.spanId } : {}),
      startTime: startedAt,
    });
    endCliTelemetrySpan(nodeSpan, {
      endTime: completedAt,
      attributes: {
        execution_time: result.execution_time,
        ...(result.failures === null ? {} : { failures: result.failures }),
        ...(result.relation_name === null ? {} : { relation_name: result.relation_name }),
      },
      outcome: nodeOutcome,
    });
  }

  async write(): Promise<string> {
    const generatedAt = new Date();
    const targetDirectory = path.resolve(this.project.root, this.project.config.targetPath);
    const outputPath = path.join(targetDirectory, "run_results.json");
    const artifact = {
      metadata: {
        dbt_schema_version: "https://schemas.getdbt.com/dbt/run-results/v6.json",
        dbt_version: DBT_VERSION,
        generated_at: generatedAt.toISOString(),
        invocation_id: this.invocationId,
        invocation_started_at: this.startedAt.toISOString(),
        env: dbtMetadataEnvs(),
        ...(this.adapterType === undefined ? {} : { adapter_type: this.adapterType }),
      },
      results: this.results.map((result) => ({
        ...result,
        message: result.message === null ? null : redactDbtSecretValues(result.message),
      })),
      elapsed_time: Math.max(0, (generatedAt.getTime() - this.startedAt.getTime()) / 1000),
      args: { which: this.command, ...this.args },
    };
    let writeFailed = true;
    try {
      if (this.writeJson) {
        await mkdir(targetDirectory, { recursive: true });
        await writeFile(outputPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
      }
      writeFailed = false;
      return outputPath;
    } finally {
      if (!this.telemetryPhaseEnded) {
        this.telemetryPhaseEnded = true;
        const nodeFailed = this.results.some((result) => telemetryNodeOutcome(result.status) === "error");
        endCliTelemetrySpan(this.telemetryPhaseSpan, {
          endTime: generatedAt,
          attributes: { result_count: this.results.length },
          outcome: writeFailed || nodeFailed ? "error" : "success",
        });
      }
    }
  }
}
