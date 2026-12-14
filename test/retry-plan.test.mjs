import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { readRetryPlan } from "../dist/cli/retry-plan.js";

async function createRetryProject() {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-retry-plan-"));
  const targetDirectory = path.join(root, "target");
  await mkdir(targetDirectory, { recursive: true });
  return { root, targetDirectory, project: { root, config: { targetPath: "target" } } };
}

test("restores retry selections, invocation options, microbatches, and function statuses", async () => {
  const temporary = await createRetryProject();
  try {
    await writeFile(
      path.join(temporary.targetDirectory, "run_results.json"),
      JSON.stringify({
        args: {
          retry_command: "build",
          target: "prod",
          adapter_override: "bigquery",
          threads: 0,
          state: "state",
          defer_state: "defer-state",
          defer: true,
          favor_state: true,
          full_refresh: true,
          empty: true,
          store_failures: true,
          batch_tests: true,
          fail_fast: true,
          static_analysis: "strict",
          run_cache_mode: "write-only",
          select: "tag:critical",
          exclude: "tag:skip",
          limit: "25",
          output_dir: "artifacts",
          warn_error: true,
          warn_error_options: { error: ["TestFailure"], warn: ["Deprecation"], silence: ["LegacyOption"] },
          resource_type: ["model", "test"],
          exclude_resource_types: ["seed"],
          indirect_selection: "cautious",
          macro: "refresh_metrics",
          macro_args: { force: true },
          sql: "select 1",
          vars: { run_id: 7 },
          event_time_start: "2025-01-01T00:00:00Z",
          event_time_end: "2025-01-02T00:00:00Z",
          sample_window: { start: "2025-01-01T00:00:00Z", end: "2025-01-02T00:00:00Z" },
        },
        results: [
          { unique_id: "model.demo.failed", status: "error" },
          { unique_id: "test.demo.partial", status: "partial success" },
          { unique_id: "model.demo.skipped", status: "skipped" },
          { unique_id: "model.demo.warned", status: "warn" },
          { unique_id: "operation.demo.refresh", status: "error" },
          { unique_id: "check.demo.disabled", status: "skipped", message: "Check is disabled" },
          {
            unique_id: "model.demo.incremental",
            status: "success",
            adapter_response: {
              microbatch_failed_batches: [
                {
                  id: "2025-01-01",
                  index: 0,
                  total: 2,
                  eventTime: "event_time",
                  eventTimeStart: "2025-01-01T00:00:00Z",
                  eventTimeEnd: "2025-01-02T00:00:00Z",
                },
                { id: "bad", index: "1", total: 2 },
              ],
              function_overload_statuses: [
                { defined_in: "analytics.refresh", status: "error" },
                { defined_in: "analytics.report", status: "success" },
                { defined_in: "analytics.invalid", status: "pending" },
              ],
            },
          },
        ],
      }),
    );

    const plan = await readRetryPlan(temporary.project);
    assert.deepEqual(plan, {
      command: "build",
      selectedIds: ["model.demo.failed", "test.demo.partial", "model.demo.skipped"],
      warnedIds: ["model.demo.warned"],
      targetName: "prod",
      adapterOverride: "bigquery",
      threads: 0,
      stateDirectory: "state",
      deferStateDirectory: "defer-state",
      defer: true,
      favorState: true,
      fullRefresh: true,
      empty: true,
      storeFailures: true,
      batchTests: true,
      failFast: true,
      staticAnalysis: "strict",
      stateMode: "write-only",
      select: "tag:critical",
      exclude: "tag:skip",
      limit: "25",
      outputDirectory: "artifacts",
      warnError: true,
      warnErrorOptions: { error: ["TestFailure"], warn: ["Deprecation"], silence: ["LegacyOption"] },
      resourceType: "model test",
      excludeResourceType: "seed",
      indirectSelection: "cautious",
      macroName: "refresh_metrics",
      macroArgs: { force: true },
      operationSql: "select 1",
      variables: { run_id: 7 },
      eventTimeStart: "2025-01-01T00:00:00Z",
      eventTimeEnd: "2025-01-02T00:00:00Z",
      sampleWindow: { eventTimeStart: "2025-01-01 00:00:00+00:00", eventTimeEnd: "2025-01-02 00:00:00+00:00" },
      microbatchRetryBatches: {
        "model.demo.incremental": [
          {
            id: "2025-01-01",
            index: 0,
            total: 2,
            eventTime: "event_time",
            eventTimeStart: "2025-01-01T00:00:00Z",
            eventTimeEnd: "2025-01-02T00:00:00Z",
          },
        ],
      },
      functionRetryStatuses: {
        "model.demo.incremental": [
          { definedIn: "analytics.refresh", status: "error" },
          { definedIn: "analytics.report", status: "success" },
        ],
      },
    });
  } finally {
    await rm(temporary.root, { recursive: true, force: true });
  }
});

test("reports missing and malformed run result artifacts", async () => {
  const temporary = await createRetryProject();
  try {
    await assert.rejects(readRetryPlan(temporary.project), { code: "RETRY_RESULTS_NOT_FOUND" });

    const artifactPath = path.join(temporary.targetDirectory, "run_results.json");
    for (const [contents, code] of [
      ["not json", "RETRY_RESULTS_INVALID"],
      ["[]", "RETRY_RESULTS_INVALID"],
      [JSON.stringify({ results: {} }), "RETRY_RESULTS_INVALID"],
    ]) {
      await writeFile(artifactPath, contents);
      await assert.rejects(readRetryPlan(temporary.project), { code });
    }
  } finally {
    await rm(temporary.root, { recursive: true, force: true });
  }
});

test("rejects an invalid sample window in saved run arguments", async () => {
  const temporary = await createRetryProject();
  try {
    await writeFile(
      path.join(temporary.targetDirectory, "run_results.json"),
      JSON.stringify({ args: { sample_window: { start: "2025-01-02", end: "2025-01-01" } }, results: [] }),
    );
    await assert.rejects(readRetryPlan(temporary.project), { code: "RETRY_RESULTS_INVALID" });
  } finally {
    await rm(temporary.root, { recursive: true, force: true });
  }
});
