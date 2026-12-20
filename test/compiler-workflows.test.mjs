import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { registerAdapter } from "../dist/adapter/registry.js";
import { compileProject, parseProject, propagationTargetForNode } from "../dist/compiler/compiler.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-compiler-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: compiler_fixture\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "base.sql"), "select {{ var('value', 1) }} as id");
    await writeFile(path.join(root, "models", "prep.sql"), "{{ config(materialized='ephemeral') }}\nselect * from {{ ref('base') }}");
    await writeFile(path.join(root, "models", "report.sql"), "select * from {{ ref('prep') }}");
    await writeFile(path.join(root, "models", "other.sql"), "select 9 as id");
    const project = await loadProject(root);
    const discover = () => discoverProject(project, { partialParse: false });
    await run({ root, project, discover });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("closes owned adapters when a later adapter cannot be created during parsing", async () => {
  await fixture(async ({ project, discover }) => {
    const closed = [];
    const failure = new Error("adapter creation failed");
    registerAdapter("parse_first", () => {
      const adapter = new DuckDbAdapter();
      adapter.type = "parse_first";
      adapter.close = async () => {
        closed.push("parse_first");
        throw new Error("cleanup failed");
      };
      return adapter;
    });
    registerAdapter("parse_second", () => {
      throw failure;
    });
    const connection = (type) => ({ adapterType: type, schema: "main", threads: 1, target: { type } });
    const profile = {
      ...connection("parse_first"),
      targetName: "dev",
      adapters: { parse_second: { defaultConnection: 0, connections: [connection("parse_second")] } },
    };
    await assert.rejects(parseProject({ project, discovered: await discover(), profile }), (error) => error === failure);
    assert.deepEqual(closed, ["parse_first"]);
  });
});

test("loads and caches remote schemas for strict compilation", async () => {
  await fixture(async ({ root, project, discover }) => {
    await writeFile(path.join(root, "models", "sources.yml"), "version: 2\nsources:\n  - name: raw\n    schema: main\n    tables: [{name: orders}]\n");
    await writeFile(
      path.join(root, "models", "report.sql"),
      "{{ config(materialized='incremental', static_analysis='strict') }} select id from {{ source('raw', 'orders') }}",
    );
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => `"${name}"`,
      renderRelation: ({ database, schema, identifier }) => [database, schema, identifier].filter(Boolean).join("."),
      relationExists: async (relation) => {
        calls.push(["exists", relation.identifier]);
        return true;
      },
      getColumnsInRelation: async (relation) => {
        calls.push(["columns", relation.identifier]);
        return [{ name: "id", type: "INTEGER" }];
      },
    };
    const compile = async () => compileProject({ project, discovered: await discover(), select: "report", adapter, execute: true, staticAnalysis: "strict" });
    const first = await compile();
    assert.deepEqual(first.errors, []);
    assert.ok(calls.some(([kind, name]) => kind === "columns" && name === "orders"));
    assert.ok(calls.some(([kind, name]) => kind === "columns" && name === "report"));
    const count = calls.length;
    assert.deepEqual((await compile()).errors, []);
    assert.equal(calls.length, count);
    await rm(path.join(root, "target", "private"), { recursive: true, force: true });
    adapter.getColumnsInRelation = async () => {
      throw new Error("warehouse unavailable");
    };
    await assert.rejects(compile(), (error) => error.code === "SCHEMA_INTROSPECTION_FAILED" && error.message.includes("warehouse unavailable"));
  });
});

test("refreshes expired source schemas and waits for incremental relations to exist", async () => {
  await fixture(async ({ root, project, discover }) => {
    await writeFile(
      path.join(root, "models", "sources.yml"),
      "version: 2\nsources:\n  - name: raw\n    schema: main\n    config: {sync: {schema_refresh_interval: 0s}}\n    tables: [{name: orders}]\n",
    );
    await writeFile(
      path.join(root, "models", "report.sql"),
      "{{ config(materialized='incremental', static_analysis='strict', sync={'schema_refresh_interval': 'never'}) }} select id from {{ source('raw', 'orders') }}",
    );
    const calls = [];
    let reportExists = false;
    const adapter = {
      type: "duckdb",
      quote: (name) => `"${name}"`,
      renderRelation: ({ database, schema, identifier }) => [database, schema, identifier].filter(Boolean).join("."),
      relationExists: async ({ identifier }) => {
        calls.push(["exists", identifier]);
        return reportExists;
      },
      getColumnsInRelation: async ({ identifier }) => {
        calls.push(["columns", identifier]);
        return [{ name: "id", type: "INTEGER" }];
      },
    };
    const compile = async () => compileProject({ project, discovered: await discover(), select: "report", adapter, execute: true, staticAnalysis: "strict" });
    assert.deepEqual((await compile()).errors, []);
    assert.ok(calls.some(([kind, name]) => kind === "exists" && name === "report"));
    assert.ok(!calls.some(([kind, name]) => kind === "columns" && name === "report"));
    reportExists = true;
    assert.deepEqual((await compile()).errors, []);
    assert.ok(calls.some(([kind, name]) => kind === "columns" && name === "report"));
    const reportReads = calls.filter(([kind, name]) => kind === "columns" && name === "report").length;
    assert.deepEqual((await compile()).errors, []);
    assert.equal(calls.filter(([kind, name]) => kind === "columns" && name === "report").length, reportReads);
    assert.equal(calls.filter(([kind, name]) => kind === "columns" && name === "orders").length, 3);
  });
});

test("shares schema lookups for source aliases and uses the shortest refresh interval", async () => {
  await fixture(async ({ root, project, discover }) => {
    await writeFile(
      path.join(root, "models", "sources.yml"),
      [
        "version: 2",
        "sources:",
        "  - name: archive",
        "    schema: main",
        "    config: {sync: {schema_refresh_interval: never}}",
        "    tables: [{name: orders, identifier: shared_orders}]",
        "  - name: live",
        "    schema: main",
        "    config: {sync: {schema_refresh_interval: 0s}}",
        "    tables: [{name: orders, identifier: shared_orders}]",
      ].join("\n"),
    );
    await writeFile(
      path.join(root, "models", "report.sql"),
      "select a.id from {{ source('archive', 'orders') }} a join {{ source('live', 'orders') }} b on a.id = b.id",
    );
    const lookups = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => `"${name}"`,
      renderRelation: ({ database, schema, identifier }) => [database, schema, identifier].filter(Boolean).join("."),
      getColumnsInRelation: async ({ identifier }) => {
        lookups.push(identifier);
        return [{ name: "id", type: "INTEGER" }];
      },
    };
    const compile = async () => compileProject({ project, discovered: await discover(), select: "report", adapter, execute: true, staticAnalysis: "strict" });
    assert.deepEqual((await compile()).errors, []);
    assert.deepEqual(lookups, ["shared_orders"]);
    assert.deepEqual((await compile()).errors, []);
    assert.deepEqual(lookups, ["shared_orders", "shared_orders"]);
    adapter.getColumnsInRelation = async () => {
      throw "warehouse unavailable";
    };
    await assert.rejects(compile(), (error) => error.code === "SCHEMA_INTROSPECTION_FAILED" && error.message.includes("warehouse unavailable"));
  });
});

test("uses project hooks and model SQL headers to analyze UDF calls", async () => {
  await fixture(async ({ root, project }) => {
    await writeFile(
      path.join(root, "dbt_project.yml"),
      [
        "name: compiler_fixture",
        "version: '1.0'",
        "config-version: 2",
        "on-run-start:",
        '  - "CREATE FUNCTION hook_value(x INTEGER) RETURNS INTEGER AS x"',
      ].join("\n"),
    );
    await writeFile(
      path.join(root, "models", "report.sql"),
      "{{ config(static_analysis='strict', sql_header='CREATE FUNCTION header_value(x INTEGER) RETURNS INTEGER AS x') }} select hook_value(1) + header_value(2) as answer",
    );
    const reloaded = await loadProject(root);
    const discovered = await discoverProject(reloaded, { partialParse: false });
    const result = await compileProject({ project: reloaded, discovered, select: "report", staticAnalysis: "strict" });
    assert.deepEqual(result.errors, []);
    const report = result.compiled.find((node) => node.name === "report");
    assert.equal(report.inferredColumns[0].name, "answer");
    assert.ok(report.inferredColumns[0].dataType);
    assert.equal(project.config.name, reloaded.config.name);
  });
});

test("reports semantic export limitations while writing the artifacts", async (t) => {
  await fixture(async ({ root, project, discover }) => {
    await writeFile(
      path.join(root, "models", "properties.yml"),
      "version: 2\nmodels:\n  - name: base\n    semantic_model: true\n    columns:\n      - name: external_id\n        entity: {type: natural}\n",
    );
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    const result = await parseProject({ project, discovered: await discover() });
    assert.deepEqual(result.errors, []);
    assert.ok(warnings.some((warning) => warning.includes("I078 NATURAL_ENTITY_DROPPED external_id")));
    const document = JSON.parse(await readFile(path.join(root, "target", "osi_document.json"), "utf8"));
    assert.equal(document.semantic_model[0].datasets[0].name, "base");
  });
});

test("parses dependencies and compiles selected models with ephemeral SQL", async () => {
  await fixture(async ({ project, discover }) => {
    const parsed = await parseProject({ project, discovered: await discover(), variables: { value: 42 } });
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.resourceCount, 4);
    assert.ok(parsed.graph.ancestors(["model.compiler_fixture.report"]).has("model.compiler_fixture.base"));
    const compiled = await compileProject({ project, discovered: await discover(), select: "report", variables: { value: 42 } });
    assert.deepEqual(compiled.errors, []);
    assert.deepEqual(
      compiled.selected.map((node) => node.name),
      ["report"],
    );
    const report = compiled.compiled.find((node) => node.name === "report");
    assert.match(report.compiledCode, /__dbt__cte__prep/);
    assert.match(report.compiledCode, /base/);
    const manifest = JSON.parse(await readFile(compiled.manifestPath, "utf8"));
    assert.ok(manifest.nodes["model.compiler_fixture.report"]);
  });
});

test("continues independent compilation after a template failure", async () => {
  await fixture(async ({ root, project, discover }) => {
    await writeFile(path.join(root, "models", "bad.sql"), "select {{ var('missing') }} as id");
    const discovered = await discover();
    const parsed = await parseProject({ project, discovered, continueOnError: true });
    const result = await compileProject({
      project,
      discovered,
      continueOnError: true,
      skipStaticAnalysis: true,
      preparsedGraph: parsed.graph,
      preparseErrors: parsed.errors,
      preparseSkippedIds: parsed.skippedIds,
    });
    assert.ok(result.errors.some(({ node }) => node.name === "bad"));
    assert.ok(result.compiled.some((node) => node.name === "other"));
  });
});

test("reports each independent template failure once and skips its descendants", async () => {
  await fixture(async ({ root, project, discover }) => {
    await writeFile(path.join(root, "models", "bad.sql"), "select {{ var('first_missing') }} as id");
    await writeFile(path.join(root, "models", "also_bad.sql"), "select {{ var('second_missing') }} as id");
    await writeFile(path.join(root, "models", "dependent.sql"), "select * from {{ ref('bad') }}");
    const discovered = await discover();
    const parsed = await parseProject({ project, discovered, continueOnError: true });
    const result = await compileProject({
      project,
      discovered,
      continueOnError: true,
      skipStaticAnalysis: true,
      preparsedGraph: parsed.graph,
      preparseErrors: parsed.errors,
      preparseSkippedIds: parsed.skippedIds,
    });
    assert.deepEqual(result.errors.map(({ node }) => node.name).sort(), ["also_bad", "bad"]);
    assert.ok(result.compiled.some((node) => node.name === "other"));
    assert.ok(!result.compiled.some((node) => node.name === "dependent"));
  });
});

test("skips descendants when schema naming fails during compilation", async () => {
  await fixture(async ({ root, project, discover }) => {
    const parsed = await parseProject({ project, discovered: await discover() });
    await mkdir(path.join(root, "macros"));
    await writeFile(
      path.join(root, "macros", "schema.sql"),
      "{% macro generate_schema_name(custom_schema_name, node) %}" +
        "{% if node.name == 'base' %}{{ exceptions.raise_compiler_error('invalid schema') }}{% endif %}" +
        "{{ return('main') }}{% endmacro %}",
    );
    const result = await compileProject({
      project,
      discovered: await discover(),
      preparsedGraph: parsed.graph,
      continueOnError: true,
      skipStaticAnalysis: true,
    });
    assert.ok(result.errors.some(({ node, error }) => node.name === "base" && /invalid schema/.test(error.message)));
    assert.ok(result.compiled.some((node) => node.name === "other"));
    assert.ok(!result.compiled.some((node) => ["prep", "report"].includes(node.name)));
  });
});

test("enforces SQL grouping limits while compiling ephemeral references", async () => {
  await fixture(async ({ root, project, discover }) => {
    await writeFile(
      path.join(root, "models", "report.sql"),
      "with existing as (select [1, 2] as items) select case when true then (select count(*) from {{ ref('prep') }}) else 0 end as n from existing",
    );
    const compile = async (SQLPARSE) => compileProject({ project, discovered: await discover(), select: "report", runtimeFlags: { SQLPARSE } });
    const successful = await compile({ MAX_GROUPING_DEPTH: 8, MAX_GROUPING_TOKENS: 50 });
    assert.equal(successful.errors.length, 0);
    assert.match(successful.compiled.find((node) => node.name === "report").compiledCode, /__dbt__cte__prep/);
    await assert.rejects(compile({ MAX_GROUPING_DEPTH: 0 }), { code: "SQLPARSE_LIMIT_EXCEEDED" });
    await assert.rejects(compile({ MAX_GROUPING_TOKENS: 1 }), { code: "SQLPARSE_LIMIT_EXCEEDED" });
    await assert.rejects(compile({ MAX_GROUPING_DEPTH: -1 }), { code: "CLI_USAGE" });
  });
});

test("validates model access and group boundaries during parsing", async () => {
  await fixture(async ({ root, project, discover }) => {
    const base = path.join(root, "models", "base.sql");
    const report = path.join(root, "models", "report.sql");
    await writeFile(path.join(root, "models", "groups.yml"), "version: 2\ngroups:\n  - name: finance\n    owner: {name: Finance}\n");
    const parse = async () => parseProject({ project, discovered: await discover() });
    await writeFile(base, "{{ config(access='private', group='finance') }} select 1 as id");
    await assert.rejects(parse(), { code: "REF_ACCESS_DENIED" });
    await writeFile(path.join(root, "models", "prep.sql"), "{{ config(materialized='ephemeral', group='finance') }} select * from {{ ref('base') }}");
    await writeFile(report, "{{ config(group='finance') }} select * from {{ ref('prep') }}");
    const valid = await parse();
    assert.ok(valid.graph.ancestors(["model.compiler_fixture.report"]).has("model.compiler_fixture.base"));
    for (const [config, code] of [
      ["access='invalid'", "INVALID_MODEL_ACCESS"],
      ["access='private'", "PRIVATE_MODEL_WITHOUT_GROUP"],
      ["access='public', materialized='ephemeral'", "INVALID_MODEL_ACCESS"],
      ["group='missing'", "GROUP_NOT_FOUND"],
    ]) {
      await writeFile(base, `{{ config(${config}) }} select 1 as id`);
      await assert.rejects(parse(), { code }, config);
    }
  });
});

test("resolves foreign key constraints to models and sources", async () => {
  await fixture(async ({ root, project, discover }) => {
    const properties = path.join(root, "models", "constraints.yml");
    const schema = [
      "version: 2",
      "sources:",
      "  - name: raw",
      "    tables: [{name: customers}]",
      "models:",
      "  - name: report",
      "    config: {materialized: table, contract: {enforced: true}}",
      "    columns:",
      "      - name: id",
      "        data_type: integer",
      "        constraints:",
      "          - {type: foreign_key, to: \"ref('base')\", to_columns: [id]}",
      "          - {type: foreign_key, to: \"source('raw', 'customers')\", to_columns: [id]}",
    ].join("\n");
    await writeFile(properties, schema);
    const parsed = await discover();
    await parseProject({ project, discovered: parsed });
    const report = parsed.nodes.find((node) => node.name === "report");
    const constraints = report.columns[0].constraints;
    assert.equal(constraints[0].toUniqueId, "model.compiler_fixture.base");
    assert.equal(constraints[1].toUniqueId, "source.compiler_fixture.raw.customers");
    assert.equal(constraints[0].toRelation.identifier, "base");
    assert.equal(constraints[1].toRelation.identifier, "customers");
    assert.ok(report.dependsOn.includes(constraints[0].toUniqueId));
    assert.ok(report.dependsOn.includes(constraints[1].toUniqueId));

    await writeFile(properties, schema.replace("ref('base')", "42"));
    await assert.rejects(parseProject({ project, discovered: await discover() }), { code: "INVALID_CONSTRAINT_REFERENCE" });
    await writeFile(properties, schema.replace("ref('base')", "ref('prep')"));
    await assert.rejects(parseProject({ project, discovered: await discover() }), { code: "INVALID_CONSTRAINT_REFERENCE" });
  });
});

test("resolves versioned foreign keys and rejects invalid constraint targets", async () => {
  await fixture(async ({ root, project, discover }) => {
    await writeFile(path.join(root, "models", "customer_v1.sql"), "select 1 as id");
    await writeFile(path.join(root, "models", "customer_v2.sql"), "select 2 as id");
    const properties = path.join(root, "models", "constraints.yml");
    const schema = (target) =>
      [
        "version: 2",
        "models:",
        "  - name: customer",
        "    latest_version: 2",
        "    versions: [{v: 1}, {v: 2}]",
        "  - name: report",
        "    config: {materialized: table, contract: {enforced: true}}",
        "    columns:",
        "      - name: id",
        "        data_type: integer",
        "        constraints:",
        `          - {type: foreign_key, to: "${target}", to_columns: [id]}`,
      ].join("\n");
    for (const [target, expected] of [
      ["ref('customer', version=1)", "model.compiler_fixture.customer.v1"],
      ["ref('customer')", "model.compiler_fixture.customer.v2"],
    ]) {
      await writeFile(properties, schema(target));
      const discovered = await discover();
      await parseProject({ project, discovered });
      const constraint = discovered.nodes.find((node) => node.name === "report").columns[0].constraints[0];
      assert.equal(constraint.toUniqueId, expected);
      assert.match(constraint.toRelation.identifier, /^customer_v[12]$/);
    }
    for (const [target, code] of [
      ["ref('customer', version=9)", "TEMPLATE_RENDER_ERROR"],
      ["ref('missing')", "TEMPLATE_RENDER_ERROR"],
      ["ref('base') ~ ref('other')", "INVALID_CONSTRAINT_REFERENCE"],
      ["source('raw', 'missing')", "TEMPLATE_RENDER_ERROR"],
    ]) {
      await writeFile(properties, schema(target));
      await assert.rejects(parseProject({ project, discovered: await discover() }), { code }, target);
    }
  });
});

test("rejects foreign keys without a reference or pointing at ephemeral models", async () => {
  await fixture(async ({ project, discover }) => {
    for (const [target, message] of [
      [undefined, /requires a to reference/],
      [" ", /requires a to reference/],
      ["42", /must reference exactly one/],
      ["ref('prep')", /cannot reference ephemeral model/],
    ]) {
      const discovered = await discover();
      const report = discovered.nodes.find((node) => node.name === "report");
      report.constraints = [{ type: "foreign_key", ...(target === undefined ? {} : { to: target }) }];
      await assert.rejects(parseProject({ project, discovered }), { code: "INVALID_CONSTRAINT_REFERENCE", message });
    }
  });
});

test("resolves Lake Compute propagation from model and seed catalog settings", () => {
  const profile = {
    adapterType: "lakecompute",
    defaultAdapterType: "snowflake",
    targetName: "dev",
    adapters: { lakecompute: {}, snowflake: {}, databricks: {} },
  };
  const discovered = {
    catalogs: [
      { name: "iceberg", type: "ICEBERG_REST" },
      { name: "other", type: "rest" },
    ],
  };
  const node = { resourceType: "model", adapter: "lakecompute", config: { catalog_name: "iceberg" } };
  assert.equal(propagationTargetForNode(node, profile, discovered), "snowflake");
  assert.equal(
    propagationTargetForNode({ ...node, resourceType: "seed", config: { catalogName: "other", propagate: ["databricks"] } }, profile, discovered),
    "databricks",
  );
  assert.equal(propagationTargetForNode({ ...node, resourceType: "snapshot" }, profile, discovered), undefined);
  assert.throws(() => propagationTargetForNode({ ...node, config: { catalog_name: "iceberg", propagate: ["databricks"] } }, profile, discovered), {
    code: "INVALID_PROPAGATION_TARGET",
  });
});

test("leaves the default warehouse unchanged when the model has no adapter override", () => {
  const profile = { adapterType: "lakecompute", defaultAdapterType: "snowflake", targetName: "dev" };
  const discovered = { catalogs: [{ name: "iceberg", type: "ICEBERG_REST" }] };
  const model = { resourceType: "model", config: { catalog_name: "iceberg" } };
  assert.equal(propagationTargetForNode(model, profile, discovered), undefined);
});

test("reports invalid propagation only for selected models", async () => {
  await fixture(async ({ root, project, discover }) => {
    await writeFile(path.join(root, "models", "other.sql"), "{{ config(propagate='snowflake') }} select 9 as id");
    const profile = { adapterType: "lakecompute", targetName: "dev", schema: "main", target: {}, credentials: {} };
    const compile = async (select) =>
      compileProject({ project, discovered: await discover(), profile, select, continueOnError: true, skipStaticAnalysis: true });

    const selected = await compile("other");
    assert.equal(selected.errors.length, 1);
    assert.equal(selected.errors[0].node.name, "other");
    assert.equal(selected.errors[0].error.code, "INVALID_PROPAGATION_TARGET");

    const unselected = await compile("base");
    assert.deepEqual(unselected.errors, []);
  });
});

test("refreshes propagation metadata when parsing models again", async () => {
  await fixture(async ({ root, project, discover }) => {
    const connection = (type) => ({ name: type, adapterType: type, schema: "main", threads: 1, target: { type } });
    const profile = {
      adapterType: "lakecompute",
      targetName: "dev",
      schema: "main",
      threads: 1,
      target: {},
      credentials: {},
      adapters: {
        lakecompute: { defaultConnection: 0, connections: [connection("lakecompute")] },
        databricks: { defaultConnection: 0, connections: [connection("databricks")] },
        snowflake: { defaultConnection: 0, connections: [connection("snowflake")] },
      },
    };
    for (const [target, expectedCanonical] of [
      [undefined, undefined],
      ["snowflake", undefined],
      ["databricks", "databricks"],
    ]) {
      const config = target ? `{{ config(propagate=['${target}']) }}\n` : "";
      await writeFile(path.join(root, "models", "other.sql"), config + "select 9 as id");
      const discovered = await discover();
      const model = discovered.nodes.find((node) => node.name === "other");
      model.effectivePropagationTarget = "bigquery";
      model.canonicalRelationAdapter = "bigquery";
      await parseProject({ project, discovered, profile });
      assert.equal(model.effectivePropagationTarget, target);
      assert.equal(model.canonicalRelationAdapter, expectedCanonical);
    }
  });
});
