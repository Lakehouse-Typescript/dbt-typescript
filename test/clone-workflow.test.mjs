import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { parseArguments } from "../dist/cli/arguments.js";
import { cloneSelectedModels } from "../dist/cli/model-execution.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { RunResultsCollector } from "../dist/project/run-results.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-clone-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    for (const name of ["a_clone", "b_existing", "c_same", "d_metric", "e_missing", "f_ephemeral", "g_unmapped"]) {
      const config = name === "f_ephemeral" ? "{{ config(materialized='ephemeral') }} " : "";
      await writeFile(path.join(root, "models", name + ".sql"), config + "select 1 as id");
    }
    const project = await loadProject(root);
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "duckdb",
      database: "warehouse",
      schema: "main",
      threads: 2,
      target: { type: "duckdb", path: path.join(root, "warehouse.duckdb") },
      credentials: {},
    };
    const stateRelations = new Map();
    for (const name of ["a_clone", "b_existing", "c_same", "d_metric", "e_missing", "f_ephemeral"]) {
      stateRelations.set("model.example." + name, {
        relation: { ...(name === "c_same" ? { database: "warehouse" } : {}), schema: name === "c_same" ? "main" : "prod", identifier: name },
        type: name === "d_metric" ? "metric_view" : "table",
      });
    }
    const invoke = async (overrides = {}, options = {}) => {
      const discovered = await discoverProject(project, { partialParse: false });
      const runResults = new RunResultsCollector(project, "clone", {}, false, "duckdb");
      const adapter = new DuckDbAdapter();
      const events = [];
      adapter.connect = async () => events.push("connect");
      adapter.close = async () => events.push("close");
      adapter.relationExists = async ({ schema, identifier }) => {
        events.push("exists " + schema + "." + identifier);
        return schema === "main" ? identifier === "b_existing" : identifier !== "e_missing";
      };
      adapter.createModel = async ({ relation, sql, materialized }) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push({ relation, sql, materialized });
      };
      const args = { ...parseArguments(["clone"]), stateDirectory: root, stateRelations, ...overrides };
      const promise = cloneSelectedModels({ args, project, profile, adapter, discovered, runResults, ...options });
      return { promise, runResults, events };
    };
    await run(invoke);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("clones eligible models and reports each skipped or missing relation", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stderr, "write", () => true);
  await fixture(async (invoke) => {
    const { promise, runResults, events } = await invoke();
    await assert.rejects(promise, { code: "STATE_RELATION_NOT_FOUND" });
    const statuses = Object.fromEntries(runResults.results.map(({ unique_id, status }) => [unique_id.split(".").at(-1), status]));
    assert.deepEqual(statuses, {
      a_clone: "success",
      b_existing: "no-op",
      c_same: "no-op",
      d_metric: "no-op",
      e_missing: "error",
      f_ephemeral: "no-op",
      g_unmapped: "no-op",
    });
    assert.equal(events[0], "connect");
    assert.equal(events.at(-1), "close");
    const writes = events.filter((event) => typeof event === "object");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].materialized, "view");
    assert.match(writes[0].sql, /prod.*a_clone/);
  });
});

test("validates clone options, handles empty selections and forces existing targets", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stderr, "write", () => true);
  await fixture(async (invoke) => {
    for (const overrides of [{ stateDirectory: undefined }, { stateRelations: undefined }, { resourceType: "seed" }]) {
      const { promise, events } = await invoke(overrides);
      await assert.rejects(promise, { code: "CLI_USAGE" });
      assert.deepEqual(events, []);
    }
    const empty = await invoke({ select: "does_not_exist" });
    assert.equal(await empty.promise, 0);
    assert.deepEqual(empty.events, []);
    const refresh = await invoke({ select: "b_existing", fullRefresh: true });
    assert.equal(await refresh.promise, 1);
    assert.equal(refresh.runResults.results[0].status, "success");
    assert.equal(refresh.events.includes("exists main.b_existing"), false);
  });
});

test("marks unstarted clones as skipped when interrupted", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async (invoke) => {
    const { promise, runResults, events } = await invoke({ select: "a_clone b_existing" }, { isCancellationRequested: () => true });
    assert.equal(await promise, 0);
    assert.deepEqual(events, ["connect", "close"]);
    assert.equal(runResults.results.length, 2);
    assert.ok(runResults.results.every((entry) => entry.status === "skipped" && /interrupted/.test(entry.message)));
  });
});
