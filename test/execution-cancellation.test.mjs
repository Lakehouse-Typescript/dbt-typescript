import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { parseArguments } from "../dist/cli/arguments.js";
import { executeSelectedModels } from "../dist/cli/model-execution.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { RunResultsCollector } from "../dist/project/run-results.js";

test("marks pending models as skipped when execution is interrupted", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-cancel-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    await writeFile(path.join(root, "models", "report.sql"), "select * from {{ ref('orders') }}");
    const project = await loadProject(root);
    const database = path.join(root, "warehouse.duckdb");
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "duckdb",
      database: "warehouse",
      path: database,
      schema: "main",
      threads: 1,
      target: { type: "duckdb", path: database },
      credentials: {},
    };
    const args = parseArguments(["run"]);
    for (const initiallyCancelled of [true, false]) {
      const discovered = await discoverProject(project, { partialParse: false });
      const adapter = new DuckDbAdapter();
      let cancelled = initiallyCancelled;
      const createModel = adapter.createModel.bind(adapter);
      adapter.createModel = async (options) => {
        const result = await createModel(options);
        cancelled = true;
        return result;
      };
      const runResults = new RunResultsCollector(project, "run", {}, false, "duckdb");
      const result = await executeSelectedModels({ args, project, profile, adapter, discovered, runResults, isCancellationRequested: () => cancelled });
      assert.equal(result.modelCount, initiallyCancelled ? 0 : 1);
      assert.deepEqual(runResults.results.map((entry) => [entry.unique_id, entry.status]).sort(), [
        ["model.example.orders", initiallyCancelled ? "skipped" : "success"],
        ["model.example.report", "skipped"],
      ]);
      assert.match(runResults.results.find((entry) => entry.unique_id === "model.example.report").message, /interrupted/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
