import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { injectEphemeralCtes } from "../dist/compiler/compiler.js";
import { ProjectYamlRenderer, TemplateRenderer } from "../dist/compiler/renderer.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

async function createProject(modelSql, macroSource) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-renderer-test-"));
  try {
    await mkdir(path.join(root, "models"), { recursive: true });
    if (macroSource) await mkdir(path.join(root, "macros"), { recursive: true });
    await writeFile(path.join(root, "dbt_project.yml"), ["name: renderer_fixture", "version: '1.0.0'", "config-version: 2"].join("\n"));
    await writeFile(path.join(root, "models", "answer.sql"), modelSql);
    if (macroSource) await writeFile(path.join(root, "macros", "math.sql"), macroSource);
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

test("executes run_query results and rerenders the model with adapter rows", async () => {
  const { root, discovered } = await createProject("select 1 as answer\n");
  const adapterQueries = [];
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const adapter = {
      type: "duckdb",
      quote: (identifier) => `"${identifier.replaceAll('"', '""')}"`,
      renderRelation: ({ database, schema, identifier }) =>
        [database, schema, identifier]
          .filter(Boolean)
          .map((part) => `"${part}"`)
          .join("."),
      execute: async (sql) => {
        adapterQueries.push(sql);
        return { columns: ["value"], columnTypes: ["INTEGER"], rows: [[7]], rowCount: 1 };
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    const rendered = await renderer.renderExecuting(model, "{% set result = run_query('select 7 as value') %}\nselect {{ result.rows[0].value }} as answer");

    assert.equal(rendered.sql, "select 7 as answer");
    assert.deepEqual(rendered.runQueries, ["select 7 as value"]);
    assert.deepEqual(adapterQueries, ["select 7 as value"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renders nested project macros into model SQL", async () => {
  const macroSource = ["{% macro twice(value) %}{{ value * 2 }}{% endmacro %}", "{% macro answer() %}{{ twice(21) }}{% endmacro %}"].join("\n");
  const { root, discovered } = await createProject("select {{ answer() }} as answer\n", macroSource);
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const renderer = new TemplateRenderer({ discovered, execute: false });
    assert.equal(renderer.render(model).sql, "select 42 as answer");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renders common Jinja tests and collection filters", async () => {
  const { root, discovered } = await createProject("select 1 as answer\n");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const renderer = new TemplateRenderer({
      discovered,
      variables: {
        values: [1, 2, 3, 4],
        labels: { zulu: 9, alpha: 1 },
      },
      execute: false,
    });
    const rendered = renderer.render(
      model,
      [
        "{% set values = var('values') %}",
        "{% set labels = var('labels') %}",
        "{% if values is sequence and values[1] is even and values[3] is divisibleby(2) %}",
        "select {{ values | sum }} as total, '{{ values | batch(2) | first | join(',') }}' as first_pair, '{{ labels | dictsort | first | join(':') }}' as first_label",
        "{% else %}",
        "select 'invalid' as result",
        "{% endif %}",
      ].join("\n"),
    );

    assert.match(rendered.sql, /select 10 as total, '1,2' as first_pair, 'alpha:1' as first_label/);
    assert.doesNotMatch(rendered.sql, /invalid/);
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
