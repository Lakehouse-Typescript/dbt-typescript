import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { parseArguments } from "../dist/cli/arguments.js";
import { executeSelectedModels, runDataTests } from "../dist/cli/model-execution.js";
import { TemplateRenderer } from "../dist/compiler/renderer.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { RunResultsCollector } from "../dist/project/run-results.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-data-tests-"));
  try {
    await mkdir(path.join(root, "models"));
    await mkdir(path.join(root, "tests"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: demo\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    await writeFile(
      path.join(root, "models", "properties.yml"),
      [
        "version: 2",
        "models:",
        "  - name: orders",
        "    columns:",
        "      - name: id",
        "        data_tests: [not_null]",
        "      - name: status",
        "        data_tests: [not_null]",
        "unit_tests:",
        "  - name: orders_unit",
        "    model: orders",
        "    given: []",
        "    expect: {rows: [{id: 1}]}",
      ].join("\n"),
    );
    for (const name of ["first", "second", "third"]) {
      await writeFile(path.join(root, "tests", name + ".sql"), "select 1 as id where false");
    }
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    await run({ project, discovered });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function runner({ project, discovered }, response) {
  const events = [];
  const results = [];
  const profile = { adapterType: "duckdb", schema: "main", threads: 1, target: {} };
  const adapter = {
    type: "duckdb",
    quote: (value) => '"' + value + '"',
    renderRelation: ({ database, schema, identifier }) => [database, schema, identifier].filter(Boolean).join("."),
    connect: async () => events.push("connect"),
    close: async () => events.push("close"),
    execute: async (sql) => {
      events.push(sql);
      return response(events);
    },
  };
  return {
    events,
    results,
    run: (options = {}) =>
      runDataTests({
        project,
        discovered,
        profile,
        adapter,
        nodes: discovered.nodes,
        sourceNodes: discovered.sources,
        select: "first second third",
        runResults: { add: (entry) => results.push(entry) },
        ...options,
      }),
  };
}

test("closes the adapter when there is no discovery context or selected test", async () => {
  const events = [];
  const adapter = {
    type: "duckdb",
    connect: async () => events.push("connect"),
    close: async () => events.push("close"),
  };
  const summary = await runDataTests({
    project: { root: process.cwd(), config: { name: "demo", targetPath: "target" } },
    profile: { adapterType: "duckdb", schema: "main", threads: 1, target: {} },
    adapter,
    nodes: [],
    sourceNodes: [],
    resourceTypes: ["model"],
  });

  assert.deepEqual(summary, { passed: 0, warned: 0, failed: 0 });
  assert.deepEqual(events, ["connect", "close"]);
});

test("reports missing discovery for singular and attached tests, including batches", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stderr, "write", () => true);
  await fixture(async (context) => {
    const generic = context.discovered.nodes.filter((node) => node.testType === "generic");
    assert.equal(generic.length, 2);
    const select = ["first", ...generic.map((node) => node.name)].join(" ");
    for (const batchTests of [false, true]) {
      const execution = runner(context, () => {
        throw new Error("No query should run without discovery");
      });
      const summary = await execution.run({ discovered: undefined, select, resourceTypes: ["test"], batchTests });
      assert.deepEqual(summary, { passed: 0, warned: 0, failed: 3 });
      assert.equal(execution.results.length, 3);
      assert.ok(execution.results.every((entry) => entry.status === "error" && /Project discovery is required to execute singular tests/.test(entry.message)));
      assert.deepEqual(execution.events, ["connect", "close"]);
    }
  });
});

test("requires discovery for selected unit tests and closes the adapter", async (t) => {
  t.mock.method(console, "log", () => {});
  await fixture(async (context) => {
    assert.equal(context.discovered.unitTests.length, 1);
    const execution = runner(context, () => {
      throw new Error("No query should run without discovery");
    });
    await assert.rejects(
      execution.run({ discovered: undefined, unitTests: context.discovered.unitTests, select: "orders_unit", resourceTypes: ["unit_test"] }),
      { code: "UNIT_TEST_CONTEXT_MISSING" },
    );
    assert.deepEqual(execution.events, ["connect", "close"]);
  });
});

test("reports empty queries and non-Error adapter failures without stopping later tests", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stderr, "write", () => true);
  await fixture(async (context) => {
    const first = context.discovered.nodes.find((node) => node.name === "first");
    assert.ok(first);
    first.rawCode = "{{ '' }}";
    const second = context.discovered.nodes.find((node) => node.name === "second");
    assert.ok(second);
    second.rawCode = ";;;";
    let executions = 0;
    const execution = runner(context, () => {
      executions++;
      throw "warehouse unavailable";
    });
    assert.deepEqual(await execution.run(), { passed: 0, warned: 0, failed: 3 });
    assert.equal(executions, 1);
    const messages = new Map(execution.results.map((entry) => [entry.unique_id, entry.message]));
    assert.match(messages.get(first.uniqueId), /compiled to an empty query/);
    assert.match(messages.get(second.uniqueId), /compiled to an empty query/);
    assert.ok(execution.results.some((entry) => entry.message === "warehouse unavailable"));
    assert.equal(execution.events.at(-1), "close");
  });
});

test("interprets warehouse boolean values and prioritizes errors over warnings", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async (context) => {
    const rows = [
      [2, "TRUE", 1],
      [1, false, "true"],
      [0, 0, false],
    ];
    const execution = runner(context, () => ({ rows: [rows.shift()] }));
    assert.deepEqual(await execution.run(), { passed: 1, warned: 1, failed: 1 });
    assert.deepEqual(
      execution.results.map((entry) => entry.status),
      ["fail", "warn", "pass"],
    );
    assert.deepEqual(
      execution.results.map((entry) => [entry.adapter_response.error_if_matched, entry.adapter_response.warn_if_matched]),
      [
        [true, false],
        [false, true],
        [false, false],
      ],
    );
  });
});

test("records invalid data test summaries and closes the connection", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async (context) => {
    for (const rows of [[], [[-1, false, false]], [["not a number", false, false]]]) {
      const execution = runner(context, () => ({ rows }));
      const summary = await execution.run({ select: "first" });
      assert.deepEqual(summary, { passed: 0, warned: 0, failed: 1 });
      assert.equal(execution.results[0].status, "error");
      assert.match(execution.results[0].message, /failure summary|non-negative number/);
      assert.equal(execution.events.at(-1), "close");
    }
  });
});

test("skips remaining data tests on cancellation and fail fast", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async (context) => {
    let cancelled = false;
    const interrupted = runner(context, () => {
      cancelled = true;
      return { rows: [[0, false, false]] };
    });
    assert.deepEqual(await interrupted.run({ isCancellationRequested: () => cancelled }), { passed: 1, warned: 0, failed: 0 });
    assert.deepEqual(interrupted.results.map((entry) => entry.status).sort(), ["pass", "skipped", "skipped"]);
    assert.ok(interrupted.results.filter((entry) => entry.status === "skipped").every((entry) => /interrupted/.test(entry.message)));
    assert.equal(interrupted.events.at(-1), "close");

    const failFast = runner(context, () => ({ rows: [[1, true, true]] }));
    assert.deepEqual(await failFast.run({ failFast: true }), { passed: 0, warned: 0, failed: 1 });
    assert.deepEqual(failFast.results.map((entry) => entry.status).sort(), ["fail", "skipped", "skipped"]);
    assert.ok(failFast.results.filter((entry) => entry.status === "skipped").every((entry) => /fail-fast/.test(entry.message)));
    assert.equal(failFast.events.at(-1), "close");
  });
});

test("reports incomplete and invalid batch summaries for every member", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async (context) => {
    for (const rows of [[], [["", 0]], [["unknown", -1]], [["unknown", "invalid"]]]) {
      const execution = runner(context, () => ({ rows }));
      const select = context.discovered.nodes
        .filter((node) => node.testType === "generic")
        .map((node) => node.name)
        .join(" ");
      const summary = await execution.run({ select, resourceTypes: ["test"], batchTests: true });
      assert.deepEqual(summary, { passed: 0, warned: 0, failed: 2 });
      assert.equal(execution.results.length, 2);
      assert.ok(execution.results.every((entry) => entry.status === "error" && /did not return|invalid result row/.test(entry.message)));
      assert.equal(execution.events.filter((event) => event.includes("__dbt_batch_test_")).length, 1);
      assert.equal(execution.events.at(-1), "close");
    }
  });
});

test("runs the remaining batch member individually when another fails to compile", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stderr, "write", () => true);
  const renderExecuting = TemplateRenderer.prototype.renderExecuting;
  await fixture(async ({ project, discovered: initialDiscovery }) => {
    const tests = initialDiscovery.nodes.filter((node) => node.testType === "generic");
    assert.equal(tests.length, 2);
    t.mock.method(TemplateRenderer.prototype, "renderExecuting", async function (node, ...args) {
      if (node.uniqueId === tests[0].uniqueId) throw new Error("test compilation failed");
      return renderExecuting.call(this, node, ...args);
    });
    const profile = { adapterType: "duckdb", schema: "main", threads: 1, target: {} };
    for (const queryFails of [false, true]) {
      const discovered = await discoverProject(project, { partialParse: false });
      const adapter = new DuckDbAdapter();
      const queries = [];
      adapter.execute = async (sql) => {
        queries.push(sql);
        if (queryFails) throw new Error("warehouse unavailable");
        return { columns: ["failures", "should_error", "should_warn"], rows: [[0, false, false]], rowCount: 1 };
      };
      const runResults = new RunResultsCollector(project, "build", {}, false, "duckdb");
      const result = await executeSelectedModels({
        args: parseArguments(["build", "--select", tests.map((node) => node.name).join(" "), "--batch-tests"]),
        project,
        profile,
        adapter,
        discovered,
        runResults,
        preparsed: true,
      });
      assert.deepEqual(result.testResult, { passed: queryFails ? 0 : 1, warned: 0, failed: queryFails ? 2 : 1 });
      assert.equal(queries.length, 1);
      assert.ok(queries[0].includes("__dbt_test_result"));
      assert.deepEqual(
        runResults.results.map(({ unique_id, status }) => [unique_id, status]).sort(),
        [
          [tests[0].uniqueId, "error"],
          [tests[1].uniqueId, queryFails ? "error" : "pass"],
        ].sort(),
      );
      assert.match(runResults.results.find((entry) => entry.unique_id === tests[0].uniqueId).message, /test compilation failed/);
      if (queryFails) assert.match(runResults.results.find((entry) => entry.unique_id === tests[1].uniqueId).message, /warehouse unavailable/);
    }
  });
});
