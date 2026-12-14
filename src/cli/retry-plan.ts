import { readFile } from "node:fs/promises";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { validateWarnErrorOptions } from "../core/warnings.js";
import type { DbtMicrobatchExecution, DbtProject, DbtSampleWindow } from "../core/types.js";
import type { IndirectSelectionMode } from "../graph/dependency-graph.js";
import { buildSampleWindow } from "../project/sample.js";
import type { CliArguments } from "./arguments.js";

export interface RetryPlan {
  command: string;
  selectedIds: string[];
  warnedIds: string[];
  targetName?: string;
  adapterOverride?: string;
  threads?: number;
  stateDirectory?: string;
  deferStateDirectory?: string;
  defer: boolean;
  favorState: boolean;
  fullRefresh: boolean;
  empty: boolean;
  storeFailures: boolean;
  batchTests?: boolean;
  failFast?: boolean;
  staticAnalysis?: NonNullable<CliArguments["staticAnalysis"]>;
  stateMode?: NonNullable<CliArguments["stateMode"]>;
  select?: string;
  exclude?: string;
  limit?: string;
  outputDirectory?: string;
  warnError?: boolean;
  warnErrorOptions?: NonNullable<CliArguments["warnErrorOptions"]>;
  resourceType?: string;
  excludeResourceType?: string;
  indirectSelection?: IndirectSelectionMode;
  macroName?: string;
  macroArgs?: Record<string, unknown>;
  operationSql?: string;
  variables?: Record<string, unknown>;
  eventTimeStart?: string;
  eventTimeEnd?: string;
  sample?: string;
  sampleWindow?: DbtSampleWindow;
  microbatchRetryBatches?: Record<string, DbtMicrobatchExecution[]>;
  functionRetryStatuses?: Record<string, Array<{ definedIn: string; status: "success" | "error" }>>;
}

export async function readRetryPlan(project: DbtProject): Promise<RetryPlan> {
  const artifactPath = path.resolve(project.root, project.config.targetPath, "run_results.json");
  let source: string;
  try {
    source = await readFile(artifactPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DbtError(`No previous run results were found at ${path.relative(project.root, artifactPath)}`, {
        code: "RETRY_RESULTS_NOT_FOUND",
        filePath: artifactPath,
      });
    }
    throw new DbtError(`Could not read previous run results: ${error instanceof Error ? error.message : String(error)}`, {
      code: "RETRY_RESULTS_INVALID",
      filePath: artifactPath,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    throw new DbtError(`Could not read previous run results: ${error instanceof Error ? error.message : String(error)}`, {
      code: "RETRY_RESULTS_INVALID",
      filePath: artifactPath,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DbtError("Previous run results must contain a JSON object", { code: "RETRY_RESULTS_INVALID", filePath: artifactPath });
  }
  const artifact = parsed as { args?: unknown; results?: unknown };
  if (!Array.isArray(artifact.results)) {
    throw new DbtError("Previous run results do not include a results array", { code: "RETRY_RESULTS_INVALID", filePath: artifactPath });
  }

  const invocationArgs =
    typeof artifact.args === "object" && artifact.args !== null && !Array.isArray(artifact.args) ? (artifact.args as Record<string, unknown>) : {};
  const recordedCommand =
    typeof invocationArgs.retry_command === "string" ? invocationArgs.retry_command : typeof invocationArgs.which === "string" ? invocationArgs.which : "";
  const retryableStatuses = new Set(["error", "partial success", "partial_success", "fail", "skipped"]);
  const microbatchRetryBatches: Record<string, DbtMicrobatchExecution[]> = {};
  const functionRetryStatuses: RetryPlan["functionRetryStatuses"] = {};
  for (const entry of artifact.results) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const result = entry as Record<string, unknown>;
    const response =
      typeof result.adapter_response === "object" && result.adapter_response !== null && !Array.isArray(result.adapter_response)
        ? (result.adapter_response as Record<string, unknown>)
        : {};
    const functionStatuses = response.function_overload_statuses;
    if (typeof result.unique_id === "string" && Array.isArray(functionStatuses)) {
      const statuses = functionStatuses.flatMap((value) => {
        if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
        const status = value as Record<string, unknown>;
        if (typeof status.defined_in !== "string" || (status.status !== "success" && status.status !== "error")) return [];
        return [{ definedIn: status.defined_in, status: status.status as "success" | "error" }];
      });
      if (statuses.length > 0) functionRetryStatuses[result.unique_id] = statuses;
    }
    if (typeof result.unique_id !== "string" || !Array.isArray(response.microbatch_failed_batches)) continue;
    const batches = response.microbatch_failed_batches.flatMap((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
      const batch = value as Record<string, unknown>;
      if (
        typeof batch.id !== "string" ||
        typeof batch.eventTime !== "string" ||
        typeof batch.eventTimeStart !== "string" ||
        typeof batch.eventTimeEnd !== "string" ||
        !Number.isSafeInteger(batch.index) ||
        !Number.isSafeInteger(batch.total)
      )
        return [];
      return [
        {
          id: batch.id,
          index: batch.index as number,
          total: batch.total as number,
          eventTime: batch.eventTime,
          eventTimeStart: batch.eventTimeStart,
          eventTimeEnd: batch.eventTimeEnd,
        },
      ];
    });
    if (batches.length > 0) microbatchRetryBatches[result.unique_id] = batches;
  }
  const selectedIds = [
    ...new Set(
      artifact.results.flatMap((entry) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
        const result = entry as Record<string, unknown>;
        if (typeof result.unique_id !== "string" || result.unique_id.startsWith("operation.")) return [];
        if (result.status === "skipped" && result.message === "Check is disabled") return [];
        return retryableStatuses.has(String(result.status)) ? [result.unique_id] : [];
      }),
    ),
  ];
  const warnedIds = [
    ...new Set(
      artifact.results.flatMap((entry) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
        const result = entry as Record<string, unknown>;
        return result.status === "warn" && typeof result.unique_id === "string" && !result.unique_id.startsWith("operation.") ? [result.unique_id] : [];
      }),
    ),
  ];
  const resourceType = Array.isArray(invocationArgs.resource_type)
    ? invocationArgs.resource_type.filter((value): value is string => typeof value === "string").join(" ")
    : typeof invocationArgs.resource_type === "string"
      ? invocationArgs.resource_type
      : undefined;
  const excludeResourceType = Array.isArray(invocationArgs.exclude_resource_types)
    ? invocationArgs.exclude_resource_types.filter((value): value is string => typeof value === "string").join(" ")
    : typeof invocationArgs.exclude_resource_types === "string"
      ? invocationArgs.exclude_resource_types
      : undefined;
  const macroArgs =
    typeof invocationArgs.macro_args === "object" && invocationArgs.macro_args !== null && !Array.isArray(invocationArgs.macro_args)
      ? (invocationArgs.macro_args as Record<string, unknown>)
      : undefined;
  const variables =
    typeof invocationArgs.vars === "object" && invocationArgs.vars !== null && !Array.isArray(invocationArgs.vars)
      ? (invocationArgs.vars as Record<string, unknown>)
      : undefined;
  const indirectSelection =
    invocationArgs.indirect_selection === "eager" ||
    invocationArgs.indirect_selection === "cautious" ||
    invocationArgs.indirect_selection === "buildable" ||
    invocationArgs.indirect_selection === "empty"
      ? invocationArgs.indirect_selection
      : undefined;
  const batchTests = typeof invocationArgs.batch_tests === "boolean" ? invocationArgs.batch_tests : undefined;
  const failFast = typeof invocationArgs.fail_fast === "boolean" ? invocationArgs.fail_fast : undefined;
  const threads =
    typeof invocationArgs.threads === "number" && Number.isSafeInteger(invocationArgs.threads) && invocationArgs.threads >= 0
      ? invocationArgs.threads
      : undefined;
  const staticAnalysis =
    invocationArgs.static_analysis === "baseline" || invocationArgs.static_analysis === "strict" || invocationArgs.static_analysis === "off"
      ? invocationArgs.static_analysis
      : undefined;
  const runCacheMode =
    invocationArgs.run_cache_mode === "noop" || invocationArgs.run_cache_mode === "read-write" || invocationArgs.run_cache_mode === "write-only"
      ? invocationArgs.run_cache_mode
      : invocationArgs.state_mode === "noop" || invocationArgs.state_mode === "read-write" || invocationArgs.state_mode === "write-only"
        ? invocationArgs.state_mode
        : undefined;
  const warnError = typeof invocationArgs.warn_error === "boolean" ? invocationArgs.warn_error : undefined;
  const warnErrorOptions =
    invocationArgs.warn_error_options === undefined ? undefined : validateWarnErrorOptions(invocationArgs.warn_error_options, "run_results.json");
  const select = typeof invocationArgs.select === "string" ? invocationArgs.select : undefined;
  const exclude = typeof invocationArgs.exclude === "string" ? invocationArgs.exclude : undefined;
  const sample = typeof invocationArgs.sample === "string" ? invocationArgs.sample : undefined;
  let sampleWindow: DbtSampleWindow | undefined;
  if (invocationArgs.sample_window !== undefined) {
    const configuredWindow = invocationArgs.sample_window;
    if (
      typeof configuredWindow !== "object" ||
      configuredWindow === null ||
      Array.isArray(configuredWindow) ||
      typeof (configuredWindow as Record<string, unknown>).start !== "string" ||
      typeof (configuredWindow as Record<string, unknown>).end !== "string"
    ) {
      throw new DbtError("Previous run results contain an invalid sample window", { code: "RETRY_RESULTS_INVALID", filePath: artifactPath });
    }
    try {
      sampleWindow = buildSampleWindow(
        JSON.stringify({
          start: (configuredWindow as Record<string, string>).start,
          end: (configuredWindow as Record<string, string>).end,
        }),
      );
    } catch (error) {
      throw new DbtError("Previous run results contain an invalid sample window", { code: "RETRY_RESULTS_INVALID", filePath: artifactPath, cause: error });
    }
  }
  const limit = typeof invocationArgs.limit === "string" ? invocationArgs.limit : undefined;
  const outputDirectory = typeof invocationArgs.output_dir === "string" ? invocationArgs.output_dir : undefined;

  return {
    command: recordedCommand,
    selectedIds,
    warnedIds,
    ...(typeof invocationArgs.target === "string" ? { targetName: invocationArgs.target } : {}),
    ...(typeof invocationArgs.adapter_override === "string" ? { adapterOverride: invocationArgs.adapter_override } : {}),
    ...(threads === undefined ? {} : { threads }),
    ...(typeof invocationArgs.state === "string" ? { stateDirectory: invocationArgs.state } : {}),
    ...(typeof invocationArgs.defer_state === "string" ? { deferStateDirectory: invocationArgs.defer_state } : {}),
    defer: invocationArgs.defer === true,
    favorState: invocationArgs.favor_state === true,
    fullRefresh: invocationArgs.full_refresh === true,
    empty: invocationArgs.empty === true,
    storeFailures: invocationArgs.store_failures === true,
    ...(batchTests === undefined ? {} : { batchTests }),
    ...(failFast === undefined ? {} : { failFast }),
    ...(staticAnalysis === undefined ? {} : { staticAnalysis }),
    ...(runCacheMode === undefined ? {} : { stateMode: runCacheMode }),
    ...(select === undefined ? {} : { select }),
    ...(exclude === undefined ? {} : { exclude }),
    ...(limit === undefined ? {} : { limit }),
    ...(outputDirectory === undefined ? {} : { outputDirectory }),
    ...(warnError === undefined ? {} : { warnError }),
    ...(warnErrorOptions === undefined ? {} : { warnErrorOptions }),
    ...(resourceType ? { resourceType } : {}),
    ...(excludeResourceType ? { excludeResourceType } : {}),
    ...(indirectSelection ? { indirectSelection } : {}),
    ...(typeof invocationArgs.macro === "string" ? { macroName: invocationArgs.macro } : {}),
    ...(macroArgs ? { macroArgs } : {}),
    ...(typeof invocationArgs.sql === "string" ? { operationSql: invocationArgs.sql } : {}),
    ...(variables ? { variables } : {}),
    ...(typeof invocationArgs.event_time_start === "string" ? { eventTimeStart: invocationArgs.event_time_start } : {}),
    ...(typeof invocationArgs.event_time_end === "string" ? { eventTimeEnd: invocationArgs.event_time_end } : {}),
    ...(sample === undefined ? {} : { sample }),
    ...(sampleWindow === undefined ? {} : { sampleWindow }),
    ...(Object.keys(microbatchRetryBatches).length > 0 ? { microbatchRetryBatches } : {}),
    ...(Object.keys(functionRetryStatuses).length > 0 ? { functionRetryStatuses } : {}),
  };
}
