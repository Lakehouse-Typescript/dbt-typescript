import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { runDataTests } from "../dist/cli/model-execution.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { RunResultsCollector } from "../dist/project/run-results.js";

test("reports each test when a batch query fails or returns incomplete results", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stderr, "write", () => true);
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-batch-errors-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id, 'a' as status");
    await writeFile(
      path.join(root, "models", "schema.yml"),
      "version: 2\nmodels:\n  - name: orders\n    columns:\n      - name: id\n        data_tests: [unique]\n      - name: status\n        data_tests: [unique]\n",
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
      target: { type: "duckdb", path: path.join(root, "warehouse.duckdb") },
      credentials: {},
    };
    for (const failure of ["query", "invalid", "missing"]) {
      const discovered = await discoverProject(project, { partialParse: false });
      const tests = discovered.nodes.filter((node) => node.resourceType === "test");
      assert.equal(tests.length, 2);
      const adapter = new DuckDbAdapter();
      const execute = adapter.execute.bind(adapter);
      let batched = false;
      adapter.execute = async (sql, options) => {
        if (!sql.includes("__dbt_batch_test_")) return execute(sql, options);
        batched = true;
        if (failure === "query") throw new Error("warehouse unavailable");
        return { columns: ["unique_id", "failures"], rows: failure === "invalid" ? [["", -1]] : [], rowCount: 0 };
      };
      const runResults = new RunResultsCollector(project, "test", {}, false, "duckdb");
      const result = await runDataTests({
        project,
        profile,
        adapter,
        discovered,
        nodes: discovered.nodes,
        sourceNodes: discovered.sources,
        batchTests: true,
        runResults,
      });
      assert.equal(batched, true);
      assert.deepEqual(result, { passed: 0, warned: 0, failed: 2 });
      assert.ok(runResults.results.every((entry) => entry.status === "error"));
      assert.match(runResults.results[0].message, failure === "query" ? /warehouse unavailable/ : /invalid result row|did not return/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("records successful batches and stops scheduling tests after cancellation", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-batch-success-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id, 'a' as status");
    await writeFile(
      path.join(root, "models", "schema.yml"),
      "version: 2\nmodels:\n  - name: orders\n    columns:\n      - name: id\n        data_tests: [not_null]\n      - name: status\n        data_tests: [not_null]\n",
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
      target: { type: "duckdb", path: path.join(root, "warehouse.duckdb") },
      credentials: {},
    };
    for (const cancelled of [false, true]) {
      const discovered = await discoverProject(project, { partialParse: false });
      const adapter = new DuckDbAdapter();
      const execute = adapter.execute.bind(adapter);
      let batchQueries = 0;
      adapter.execute = async (sql, options) => {
        if (!sql.includes("__dbt_batch_test_")) return execute(sql, options);
        batchQueries++;
        return {
          columns: ["unique_id", "failures"],
          rows: discovered.nodes.filter((node) => node.resourceType === "test").map((node) => [node.uniqueId, 0]),
          rowCount: 2,
        };
      };
      const runResults = new RunResultsCollector(project, "test", {}, false, "duckdb");
      const result = await runDataTests({
        project,
        profile,
        adapter,
        discovered,
        nodes: discovered.nodes,
        sourceNodes: discovered.sources,
        batchTests: true,
        runResults,
        isCancellationRequested: () => cancelled,
      });
      assert.deepEqual(result, { passed: cancelled ? 0 : 2, warned: 0, failed: 0 });
      assert.equal(batchQueries, cancelled ? 0 : 1);
      assert.equal(runResults.results.length, 2);
      if (cancelled) assert.ok(runResults.results.every((entry) => entry.status === "skipped" && /interrupted/.test(entry.message)));
      else assert.ok(runResults.results.every((entry) => entry.adapter_response.batch_test_count === 2));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
