import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../dist/config/project.js";
import { normalizeSqlParseSettings, parseSqlParseSettings } from "../dist/config/sql-parse.js";
import { discoverProject } from "../dist/project/discover.js";
import {
  QueryCommentRuntime,
  installQueryCommentRuntime,
  installRegisteredQueryCommentRuntime,
  projectAdapterQueries,
  registerProjectQueryCommentRuntime,
  withQueryCommentContext,
} from "../dist/project/query-comment.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-query-comment-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    await run({ root, project, discovered, node: discovered.nodes[0] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("decorates and records queries in their resource context", () =>
  fixture(async ({ root, project, discovered, node }) => {
    project.config.raw["query-comment"] = { comment: "{{ node.unique_id if node else 'internal' }}:{{ thread_id }}", append: true, "job-label": true };
    node.config.labels = { team: "finance", priority: 2 };
    node.config.reservation = " pool ";
    const adapter = { execute: async (sql) => ({ queryId: "query-1", rowCount: 2, bytesScanned: 4, queryCost: 0.1, sql }) };
    const runtime = new QueryCommentRuntime({ project, discovered, profile: { adapterType: "bigquery" } });
    installQueryCommentRuntime(adapter, runtime);
    registerProjectQueryCommentRuntime(root, runtime);
    installRegisteredQueryCommentRuntime(adapter, root);
    const result = await withQueryCommentContext(adapter, node, "worker-1", async () => {
      assert.equal(runtime.jobReservationForCurrentQuery(), "pool");
      assert.equal(runtime.jobLabelsForCurrentQuery().team, "finance");
      return adapter.execute("select 1");
    });
    assert.match(result.sql, /^select 1\n\/\* model\.example\.orders:worker-1 \*\/$/);
    const queries = projectAdapterQueries(root);
    assert.equal(queries.length, 1);
    assert.equal(queries[0].uniqueId, node.uniqueId);
    assert.equal(queries[0].queryId, "query-1");
    assert.equal(queries[0].rowsAffected, 2);
    assert.equal(queries[0].bytesScanned, 4);
    assert.equal(queries[0].queryCost, 0.1);
    await assert.rejects(
      runtime.trackAdapterQuery("bad", async () => {
        throw new Error("failed");
      }),
      /failed/,
    );
    assert.equal(runtime.adapterQueries()[1].errorMessage, "failed");
    assert.equal(runtime.adapterQueries()[1].uniqueId, null);
  }));

test("handles disabled, default and invalid query comments", () =>
  fixture(async ({ project, discovered }) => {
    for (const setting of [null, "", { comment: "" }]) {
      project.config.raw["query-comment"] = setting;
      const runtime = new QueryCommentRuntime({ project, discovered });
      assert.equal(runtime.decorate("select 1"), "select 1");
      await runtime.run(null, undefined, async () => assert.equal(runtime.decorate("select 2"), "select 2"));
    }
    delete project.config.raw["query-comment"];
    const defaultRuntime = new QueryCommentRuntime({ project, discovered, profile: { adapterType: "snowflake", profileName: "dev", targetName: "local" } });
    assert.match(defaultRuntime.decorate("select 1"), /^select 1\n\/\* .*"node_id":"internal"/);
    project.config.raw["query-comment"] = 42;
    assert.throws(() => new QueryCommentRuntime({ project, discovered }), { code: "INVALID_PROJECT_CONFIG" });
    project.config.raw["query-comment"] = "bad */ comment";
    const invalid = new QueryCommentRuntime({ project, discovered });
    assert.throws(() => invalid.decorate("select 1"), { code: "INVALID_QUERY_COMMENT" });
    assert.deepEqual(projectAdapterQueries("missing"), []);
  }));

test("renders native comments and isolates labels between concurrent resources", () =>
  fixture(async ({ project, discovered, node }) => {
    project.config.raw["query-comment"] = {
      comment:
        "{% macro comment_value() %}{{ return({'resource': node.unique_id if node else 'internal', 'priority': 2}) }}{% endmacro %}{{ comment_value() }}",
      "job-label": true,
    };
    const runtime = new QueryCommentRuntime({ project, discovered, profile: { adapterType: "bigquery" } });
    const other = { ...node, uniqueId: "model.example.other", config: { labels: { team: "sales" } } };
    node.config.labels = { team: "finance" };
    const results = await Promise.all(
      [node, other].map((resource) =>
        runtime.run(resource, undefined, async () => {
          await Promise.resolve();
          return { sql: runtime.decorate("select 1"), labels: runtime.jobLabelsForCurrentQuery() };
        }),
      ),
    );
    for (const [index, resource] of [node, other].entries()) {
      assert.match(results[index].sql, new RegExp(resource.uniqueId.replaceAll(".", "\\.")));
      assert.deepEqual(results[index].labels, { resource: resource.uniqueId, priority: "2", team: index === 0 ? "finance" : "sales" });
    }
    assert.deepEqual(runtime.jobLabelsForCurrentQuery(), { resource: "internal", priority: "2" });
  }));

test("renders source query comments and records nullable adapter statistics", () =>
  fixture(async ({ root, project }) => {
    await writeFile(path.join(root, "models", "sources.yml"), "version: 2\nsources:\n  - name: raw\n    tables: [{name: orders}]\n");
    const discovered = await discoverProject(project, { partialParse: false });
    const source = discovered.sources[0];
    source.config.labels = { enabled: false, details: { tier: 2 }, missing: null };
    project.config.raw["query-comment"] = { comment: "{{ node.unique_id if node else 'internal' }}", "job-label": true };
    const runtime = new QueryCommentRuntime({ project, discovered, profile: { adapterType: "bigquery" } });
    await runtime.run(source, undefined, async () => {
      assert.match(runtime.decorate("select 1"), /source\.example\.raw\.orders/);
      assert.deepEqual(runtime.jobLabelsForCurrentQuery(), { query_comment: source.uniqueId, enabled: "false", details: '{"tier":2}', missing: "null" });
      await runtime.trackAdapterQuery("select 1", async () => ({ queryId: null, rowsAffected: null, rowCount: null, bytesScanned: null, queryCost: null }));
      await assert.rejects(
        runtime.trackAdapterQuery("bad", async () => {
          throw "connection closed";
        }),
        (error) => error === "connection closed",
      );
    });
    const [query, failed] = runtime.adapterQueries();
    assert.deepEqual([query.uniqueId, query.queryId, query.rowsAffected, query.bytesScanned, query.queryCost], [source.uniqueId, null, null, null, null]);
    assert.equal(failed.errorMessage, "connection closed");
  }));

test("normalizes and validates SQL parser settings", () => {
  assert.deepEqual(parseSqlParseSettings("{MAX_GROUPING_DEPTH: 0, MAX_GROUPING_TOKENS: 100}", "flag"), { MAX_GROUPING_DEPTH: 0, MAX_GROUPING_TOKENS: 100 });
  assert.deepEqual(normalizeSqlParseSettings({}), { MAX_GROUPING_DEPTH: null, MAX_GROUPING_TOKENS: null });
  for (const value of [null, [], "x", { unknown: 1 }, { a: 1, b: 2 }, { MAX_GROUPING_DEPTH: -1 }, { MAX_GROUPING_TOKENS: 1.5 }]) {
    assert.throws(() => normalizeSqlParseSettings(value), { code: "CLI_USAGE" });
  }
  assert.throws(() => parseSqlParseSettings("[", "flag"), { code: "CLI_USAGE" });
});
