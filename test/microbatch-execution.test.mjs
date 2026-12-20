import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { parseArguments } from "../dist/cli/arguments.js";
import { executeSelectedModels } from "../dist/cli/model-execution.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { RunResultsCollector } from "../dist/project/run-results.js";

test("requires a selected microbatch model when event-time bounds are provided", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-microbatch-selection-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "ordinary.sql"), "select 1 as id");
    await writeFile(
      path.join(root, "models", "daily.sql"),
      "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-01') }} select 1 as id, date '2025-01-01' as occurred_at",
    );
    const project = await loadProject(root);
    const profile = { profileName: "example", targetName: "dev", adapterType: "duckdb", schema: "main", threads: 1, target: { type: "duckdb" } };
    const adapter = new DuckDbAdapter();
    adapter.connect = adapter.close = async () => {};
    const args = parseArguments(["run", "--select", "ordinary", "--event-time-start", "2025-01-01", "--event-time-end", "2025-01-03"]);
    await assert.rejects(executeSelectedModels({ args, project, profile, adapter, discovered: await discoverProject(project, { partialParse: false }) }), {
      code: "CLI_USAGE",
      message: /require a selected microbatch incremental model/,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runs microbatches and records failures in window order", async (t) => {
  const warnings = [];
  for (const method of ["log", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(console, "warn", (message) => warnings.push(message));
  t.mock.method(process.stderr, "write", () => true);
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-microbatch-execution-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(
      path.join(root, "models/daily.sql"),
      "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-01', concurrent_batches=true) }}\nselect 1 as id, date '2025-01-01' as occurred_at",
    );
    const project = await loadProject(root);
    const database = path.join(root, "warehouse.duckdb");
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "duckdb",
      database: "warehouse",
      path: database,
      schema: "main",
      threads: 2,
      target: { type: "duckdb", path: database },
      credentials: {},
    };
    for (const [concurrency, fullRefresh, failures, renderFailure] of [
      [2, true, []],
      [2, true, [0]],
      [2, true, [1, 2]],
      [2, true, [4]],
      [1, true, [1]],
      [1, false, [0, 2]],
      [null, false, []],
      [2, true, [2], true],
      [1, true, [2], true],
    ]) {
      if (renderFailure) {
        await writeFile(
          path.join(root, "models/daily.sql"),
          "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-01', concurrent_batches=true) }}\n" +
            "{% if model.batch and model.batch.id == '20250103' %}{{ var('missing_batch_variable') }}{% endif %} select 1 as id, date '2025-01-01' as occurred_at",
        );
      }
      const discovered = await discoverProject(project, { partialParse: false });
      const adapter = new DuckDbAdapter();
      if (concurrency !== null) {
        Object.defineProperties(adapter, {
          supportsMicrobatchConcurrency: { value: true },
          maxConcurrentMicrobatches: { value: concurrency },
          withMicrobatchExecutionContext: { value: (action) => action() },
        });
      }
      const started = [];
      let active = 0;
      let peak = 0;
      adapter.createModel = async ({ microbatch }) => {
        started.push(microbatch.index);
        active++;
        peak = Math.max(peak, active);
        try {
          await new Promise((resolve) => setTimeout(resolve, microbatch.index === 1 ? 15 : 1));
          if (failures.includes(microbatch.index)) throw new Error("batch failed");
        } finally {
          active--;
        }
      };
      const args = parseArguments(["run", ...(fullRefresh ? ["--full-refresh"] : []), "--event-time-start", "2025-01-01", "--event-time-end", "2025-01-06"]);
      const runResults = new RunResultsCollector(project, "run", {}, false, "duckdb");
      const execution = executeSelectedModels({ args, project, profile, adapter, discovered, runResults });
      if (failures.length) await assert.rejects(execution, { code: "MICROBATCH_FAILED" });
      else await execution;
      const stopped = fullRefresh && failures.length && (concurrency === 1 || failures[0] === 0) ? failures[0] : undefined;
      const expectedStarted = stopped === undefined ? [0, 1, 2, 3, 4] : Array.from({ length: stopped + 1 }, (_, index) => index);
      assert.deepEqual(started, renderFailure ? expectedStarted.filter((index) => index !== 2) : expectedStarted);
      assert.equal(peak, stopped === 0 || concurrency === 1 || concurrency === null || renderFailure ? 1 : 2);
      const result = runResults.results[0];
      assert.equal(result.status, failures.length ? "error" : "success");
      if (failures.length) {
        const expected = fullRefresh && (stopped === 0 || concurrency === 1) ? Array.from({ length: 5 - stopped }, (_, index) => index + stopped) : failures;
        assert.deepEqual(
          result.adapter_response.microbatch_failed_batches.map((batch) => batch.index),
          expected,
        );
      }
    }
    assert.ok(warnings.some((message) => /cannot run microbatches concurrently/.test(message)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resumes microbatches from the target checkpoint and validates its event-time column", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stderr, "write", () => true);
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-microbatch-checkpoint-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    const day = (offset) => new Date(Date.UTC(2025, 0, 10 + offset)).toISOString().slice(0, 10);
    await writeFile(
      path.join(root, "models/daily.sql"),
      "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-07', lookback=1) }}\nselect 1 as id, date '2025-01-10' as occurred_at",
    );
    const project = await loadProject(root);
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "duckdb",
      database: "warehouse",
      path: path.join(root, "warehouse.duckdb"),
      schema: "main",
      threads: 1,
      target: { type: "duckdb" },
      credentials: {},
    };
    t.mock.timers.enable({ apis: ["Date"], now: new Date(day(0) + "T12:00:00Z") });
    for (const [checkpoint, columns, expected] of [
      [day(-1), [{ name: "OCCURRED_AT" }], ["20250107", "20250108", "20250109", "20250110"]],
      [day(-1) + "T12:00:00Z", [{ name: "occurred_at" }], ["20250108", "20250109", "20250110"]],
      [null, [{ name: "occurred_at" }], ["20250107", "20250108", "20250109", "20250110"]],
      [day(-1), [{ name: "id" }], null],
    ]) {
      const discovered = await discoverProject(project, { partialParse: false });
      const adapter = new DuckDbAdapter();
      const queries = [];
      const batches = [];
      adapter.relationExists = async () => true;
      adapter.getColumnsInRelation = async () => columns;
      adapter.execute = async (sql) => {
        queries.push(sql);
        return { columns: ["max"], rows: [[checkpoint]], rowCount: 1 };
      };
      adapter.createModel = async ({ microbatch }) => batches.push(microbatch.id);
      const runResults = new RunResultsCollector(project, "run", {}, false, "duckdb");
      const execution = executeSelectedModels({ args: parseArguments(["run"]), project, profile, adapter, discovered, runResults });
      if (expected === null) {
        await assert.rejects(execution);
        assert.equal(runResults.results[0].status, "error");
        assert.match(runResults.results[0].message, /event_time.*does not exist/);
        assert.deepEqual(queries, []);
      } else {
        await execution;
        assert.deepEqual(batches, expected);
        assert.equal(queries.length, 1);
        assert.match(queries[0], /^SELECT MAX\("occurred_at"\) FROM /);
        assert.equal(runResults.results[0].status, "success");
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resumes BigQuery ingestion partitions without a physical event-time column", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-01-10T12:00:00Z") });
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-bigquery-microbatch-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(
      path.join(root, "models/daily.sql"),
      "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-07', lookback=1, partition_by={'field': 'occurred_at', 'data_type': 'timestamp', 'time_ingestion_partitioning': true}) }}\nselect 1 as id, timestamp '2025-01-10 00:00:00' as occurred_at",
    );
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "bigquery",
      database: "project",
      schema: "analytics",
      threads: 4,
      target: { type: "bigquery" },
      credentials: {},
    };
    const adapter = new AdbcAdapter("bigquery");
    const queries = [];
    const batches = [];
    adapter.connect = async () => {};
    adapter.close = async () => {};
    adapter.withExecutionContext = async (action) => action();
    adapter.relationExists = async () => true;
    adapter.getColumnsInRelation = async () => {
      throw new Error("Ingestion partitions have no physical event-time column");
    };
    adapter.execute = async (sql) => {
      queries.push(sql);
      return { columns: ["max"], rows: [["2025-01-09"]], rowCount: 1 };
    };
    adapter.createModel = async ({ microbatch }) => {
      batches.push(microbatch.id);
    };
    const runResults = new RunResultsCollector(project, "run", {}, false, "bigquery");
    await executeSelectedModels({ args: parseArguments(["run"]), project, profile, adapter, discovered, runResults });
    assert.match(queries[0], /^SELECT MAX\(`_PARTITIONTIME`\) FROM /);
    assert.equal(queries.length, 1);
    assert.deepEqual(batches, ["20250107", "20250108", "20250109", "20250110"]);
    assert.equal(runResults.results[0].status, "success");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
