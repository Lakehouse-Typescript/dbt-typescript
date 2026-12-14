import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { injectEphemeralCtes } from "../dist/compiler/compiler.js";
import { ProjectYamlRenderer, TemplateRenderer } from "../dist/compiler/renderer.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

async function createProject(modelSql) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-renderer-test-"));
  try {
    await mkdir(path.join(root, "models"), { recursive: true });
    await writeFile(path.join(root, "dbt_project.yml"), ["name: renderer_fixture", "version: '1.0.0'", "config-version: 2"].join("\n"));
    await writeFile(path.join(root, "models", "answer.sql"), modelSql);
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    return { root, discovered };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

test("renders model Jinja with project variables", async () => {
  const { root, discovered } = await createProject("select {{ var('answer') }} as answer\n");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const renderer = new TemplateRenderer({ discovered, variables: { answer: 42 }, execute: false });
    assert.equal(renderer.render(model).sql.trim(), "select 42 as answer");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports the model path once for Jinja syntax errors", async () => {
  const { root, discovered } = await createProject("select 1 as answer\n");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const renderer = new TemplateRenderer({ discovered, execute: false });
    assert.throws(
      () => renderer.render(model, "{{ broken"),
      (error) => {
        assert.equal(error.code, "TEMPLATE_RENDER_ERROR");
        assert.match(error.message, /Could not render models\/answer\.sql/);
        assert.doesNotMatch(error.message, /unknown path/i);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renders project YAML variables and MetricFlow references with a restricted context", async () => {
  const { root, discovered } = await createProject("select 1 as answer\n");
  try {
    const renderer = new ProjectYamlRenderer({
      project: discovered.project,
      resourceProjects: discovered.resourceProjects,
      macroFiles: discovered.macroFiles,
      docs: discovered.docs,
      variables: { answer: 42 },
      targetName: "ci",
      target: { type: "duckdb", schema: "main" },
    });
    const projectFile = path.join(root, "dbt_project.yml");
    assert.equal(renderer.render("{{ target.name }}-{{ var('answer') }}", projectFile, "renderer_fixture").trim(), "ci-42");
    assert.equal(
      renderer.renderSchema("{{ Metric('revenue', group_by=['customer_id']) }}", projectFile, "renderer_fixture").trim(),
      `"{{Metric('revenue', group_by=['customer_id'])}}"`,
    );
    assert.throws(
      () => renderer.render("{{ ref('orders') }}", projectFile, "renderer_fixture"),
      (error) => error.code === "TEMPLATE_RENDER_ERROR" && error.message.includes("ref() is not available in properties.yml or selectors.yml"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function ephemeralFixture(compiledCode, language = "sql") {
  const parent = {
    uniqueId: "model.analytics.prep",
    name: "prep",
    alias: "prep",
    config: { materialized: "ephemeral" },
    compiledCode: "select 0 as id",
  };
  const node = {
    language,
    rawCode: "select * from prep",
    compiledCode,
    dependsOn: [parent.uniqueId],
  };
  return { node, discovered: { nodes: [parent] }, parent };
}

test("injects compiled ephemeral SQL as a quoted CTE", () => {
  const { node, discovered, parent } = ephemeralFixture("select * from prep");
  const sql = injectEphemeralCtes(node, discovered, new Map([[parent.uniqueId, "select 1 as id"]]));
  assert.match(sql, /^with "__dbt__cte__prep" as \(\nselect 1 as id\n\) select \* from prep$/);
});

test("inserts ephemeral CTEs after the recursive keyword in an existing WITH clause", () => {
  const { node, discovered } = ephemeralFixture("with recursive sequence as (select 1) select * from sequence");
  const sql = injectEphemeralCtes(node, discovered);
  assert.match(sql, /^with recursive "__dbt__cte__prep" as \(\nselect 0 as id\n\),\s+sequence as/);
});

test("preserves SQL when no ephemeral dependency is available and preserves Python source", () => {
  const { node } = ephemeralFixture("select 1");
  assert.equal(injectEphemeralCtes(node, { nodes: [] }), "select 1");

  const python = ephemeralFixture(undefined, "python").node;
  python.compiledCode = "select 2";
  assert.equal(injectEphemeralCtes(python, { nodes: [] }), "select 2");
});
