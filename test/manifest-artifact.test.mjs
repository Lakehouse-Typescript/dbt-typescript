import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { loadProject } from "../dist/config/project.js";
import { buildManifest } from "../dist/project/manifest.js";
import { discoverProject } from "../dist/project/discover.js";

test("serializes optional source, reference, constraint, and adapter manifest fields", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-manifest-artifact-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    await writeFile(
      path.join(root, "models", "schema.yml"),
      stringify({
        version: 2,
        sources: [
          {
            name: "raw",
            database: "warehouse",
            schema: "raw_data",
            tables: [{ name: "events", columns: [{ name: "event_id", data_type: "BIGINT" }] }],
          },
        ],
        exposures: [{ name: "dashboard", type: "dashboard", owner: { name: "Analytics" }, depends_on: ["ref('orders')"] }],
      }),
    );

    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    const source = discovered.sources[0];
    const exposure = discovered.exposures[0];
    assert.ok(model && source && exposure);

    model.refs = [["orders"], ["customers", "analytics", 3]];
    model.canonicalRelationAdapter = "bigquery";
    model.constraints = [
      { type: "foreign_key", columns: ["id"], toColumns: ["id"], toRelation: "warehouse.raw_data.customers", toUniqueId: "source.analytics.raw.customers" },
    ];
    source.unrenderedDatabase = null;
    source.unrenderedSchema = undefined;
    source.sourceDescription = "Raw event data";
    source.sourceMeta = { owner: "analytics" };
    source.config.schemaOrigin = "models/schema.yml";
    source.columns[0].codec = "zstd";
    source.columns[0].ttl = "24h";
    exposure.config.enabled = false;
    discovered.exposures.push({
      ...exposure,
      name: "default_dashboard",
      uniqueId: "exposure.analytics.default_dashboard",
      config: { ...exposure.config, enabled: undefined },
    });
    discovered.selectors.push({ name: "orders", definition: { method: "fqn", value: "orders" } });
    discovered.selectors.push({ name: "described", definition: { method: "fqn", value: "orders" }, description: "Described selector" });
    discovered.unitTests.push(
      {
        name: "bare",
        uniqueId: "unit_test.analytics.orders.bare",
        resourceType: "unit_test",
        packageName: "analytics",
        path: "unit_tests/orders.yml",
        originalFilePath: "unit_tests/orders.yml",
        rootPath: root,
        fqn: ["analytics", "orders", "bare"],
        tags: [],
        testType: "unit",
        modelName: model.name,
        modelUniqueId: model.uniqueId,
        given: [{}],
        expect: {},
        dependsOn: [model.uniqueId],
        config: {},
      },
      {
        name: "with_rows",
        uniqueId: "unit_test.analytics.orders.with_rows",
        resourceType: "unit_test",
        packageName: "analytics",
        path: "unit_tests/orders.yml",
        originalFilePath: "unit_tests/orders.yml",
        rootPath: root,
        fqn: ["analytics", "orders", "with_rows"],
        tags: [],
        testType: "unit",
        modelName: model.name,
        modelUniqueId: model.uniqueId,
        given: [{ input: "orders", rows: [{ id: 1 }] }],
        expect: { rows: [{ id: 1 }] },
        dependsOn: [model.uniqueId],
        config: { enabled: false, meta: { owner: "analytics" } },
      },
    );

    const manifest = buildManifest(discovered, { adapterType: "duckdb" });
    const serializedModel = manifest.nodes[model.uniqueId];
    assert.equal(serializedModel.canonical_relation_adapter, "bigquery");
    assert.deepEqual(serializedModel.refs, [
      { name: "orders", version: null },
      { name: "customers", package: "analytics", version: 3 },
    ]);
    assert.deepEqual(serializedModel.constraints[0], { type: "foreign_key", columns: ["id"], to_columns: ["id"] });

    const serializedSource = manifest.sources[source.uniqueId];
    assert.equal(serializedSource.unrendered_database, null);
    assert.equal(Object.hasOwn(serializedSource, "unrendered_schema"), false);
    assert.equal(serializedSource.source_description, "Raw event data");
    assert.deepEqual(serializedSource.source_meta, { owner: "analytics" });
    assert.deepEqual(serializedSource.config.static_analysis_config, { schema_origin: "models/schema.yml" });
    assert.equal(serializedSource.columns.event_id.codec, "zstd");
    assert.equal(serializedSource.columns.event_id.ttl, "24h");
    assert.equal(manifest.exposures[exposure.uniqueId].config.enabled, false);
    assert.equal(manifest.exposures["exposure.analytics.default_dashboard"].config.enabled, true);
    assert.equal(manifest.selectors.orders.default, false);
    assert.equal(Object.hasOwn(manifest.selectors.orders, "description"), false);
    assert.equal(manifest.selectors.described.description, "Described selector");
    assert.deepEqual(manifest.unit_tests["unit_test.analytics.orders.bare"].given, [{ format: "dict", fixture: null }]);
    assert.deepEqual(manifest.unit_tests["unit_test.analytics.orders.bare"].expect, { format: "dict", fixture: null });
    assert.deepEqual(manifest.unit_tests["unit_test.analytics.orders.with_rows"].given, [
      { input: "orders", rows: [{ id: 1 }], format: "dict", fixture: null },
    ]);

    source.unrenderedDatabase = "{{ var('warehouse') }}";
    source.unrenderedSchema = "{{ var('schema') }}";
    source.sourceMeta = undefined;
    source.config.meta = { owner: "analytics" };
    source.unrenderedConfig = { preHook: "select 1" };
    const explicitSourceConfig = buildManifest(discovered, { adapterType: "duckdb" }).sources[source.uniqueId];
    assert.equal(explicitSourceConfig.unrendered_database, "{{ var('warehouse') }}");
    assert.equal(explicitSourceConfig.unrendered_schema, "{{ var('schema') }}");
    assert.deepEqual(explicitSourceConfig.meta, { owner: "analytics" });
    assert.deepEqual(explicitSourceConfig.source_meta, {});
    assert.deepEqual(explicitSourceConfig.unrendered_config, { "pre-hook": "select 1" });

    source.sourceDescription = undefined;
    source.unrenderedDatabase = undefined;
    source.unrenderedSchema = undefined;
    assert.equal(buildManifest(discovered, { adapterType: "duckdb" }).sources[source.uniqueId].source_description, "");

    const defaultManifest = buildManifest(discovered);
    assert.equal(Object.hasOwn(defaultManifest.metadata, "adapter_type"), false);
    const cumulative = {
      name: "rolling",
      uniqueId: "metric.analytics.rolling",
      packageName: "analytics",
      type: "cumulative",
      definition: { input_metric: "revenue", window: "2 days" },
      config: {},
      meta: {},
      tags: [],
      dependsOn: [],
      enabled: true,
      fqn: ["analytics", "rolling"],
    };
    discovered.metrics.push(cumulative);
    assert.deepEqual(buildManifest(discovered).metrics[cumulative.uniqueId].type_params.cumulative_type_params.window, { count: 2, granularity: "day" });
    model.config.group = "constructor";
    cumulative.config.group = "constructor";
    const prototypeGroup = { ...cumulative, uniqueId: "metric.analytics.other", name: "other", config: { group: "__proto__" } };
    discovered.metrics.push(prototypeGroup);
    const groups = JSON.parse(JSON.stringify(buildManifest(discovered).group_map));
    assert.deepEqual(groups.constructor, [model.uniqueId, cumulative.uniqueId]);
    assert.equal(Object.hasOwn(groups, "__proto__"), true);
    assert.deepEqual(Reflect.get(groups, "__proto__"), [prototypeGroup.uniqueId]);
    discovered.metrics.pop();
    delete model.config.group;
    for (const unit of ["constructor", "fortnights"]) {
      cumulative.definition.window = "1 " + unit;
      assert.throws(() => buildManifest(discovered), { code: "INVALID_METRIC_WINDOW" });
    }
    discovered.metrics.pop();
    const invalidFunction = {
      ...model,
      name: "missing_metadata",
      uniqueId: "function.analytics.missing_metadata",
      resourceType: "function",
      functionMetadata: undefined,
    };
    discovered.nodes.push(invalidFunction);
    assert.throws(() => buildManifest(discovered), { code: "INVALID_FUNCTION" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("manifest relation names match compiled refs, physical aliases, and source identifiers", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-manifest-relations-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { compileProject, loadProfile } = await import("../dist/index.js");
  await mkdir(path.join(root, "models"));
  await mkdir(path.join(root, "seeds"));
  await mkdir(path.join(root, "snapshots"));
  await mkdir(path.join(root, "tests"));
  await writeFile(path.join(root, "dbt_project.yml"), "name: trade\nversion: '1.0'\nprofile: trade\nconfig-version: 2\n");
  await writeFile(
    path.join(root, "profiles.yml"),
    stringify({
      trade: { target: "local", outputs: { local: { type: "duckdb", path: ":memory:", schema: "main", threads: 1 } } },
    }),
  );
  await writeFile(
    path.join(root, "models", "sources.yml"),
    stringify({
      version: 2,
      sources: [{ name: "raw", schema: "sales", quoting: { schema: false }, tables: [{ name: "orders", identifier: "order.lines" }] }],
    }),
  );
  await writeFile(
    path.join(root, "models", "lines.sql"),
    "{{ config(materialized='table', alias='Net.Orders') }} select id from {{ source('raw', 'orders') }}",
  );
  await writeFile(path.join(root, "models", "copy.sql"), "{{ config(materialized='ephemeral') }} select id from {{ ref('lines') }}");
  await writeFile(path.join(root, "models", "report.sql"), "select id from {{ ref('copy') }} join {{ ref('premium') }} using (id)");
  await writeFile(
    path.join(root, "snapshots", "history.sql"),
    "{% snapshot history %}{{ config(unique_key='id', strategy='check', check_cols='all') }} select * from {{ ref('lines') }}{% endsnapshot %}",
  );
  await writeFile(path.join(root, "tests", "positive.sql"), "select * from {{ ref('lines') }} where id < 0");
  await writeFile(path.join(root, "seeds", "premium.csv"), "id\n1\n");
  const project = await loadProject(root);
  const profile = await loadProfile(project, { profilesDirectory: root });
  const discovered = await discoverProject(project, { partialParse: false });
  const result = await compileProject({ project, profile, discovered });
  assert.deepEqual(result.errors, []);
  const artifact = JSON.parse(await readFile(result.manifestPath, "utf8"));
  const models = artifact.nodes;
  const source = artifact.sources["source.trade.raw.orders"];
  assert.equal(source.relation_name, '"memory".sales."order.lines"');
  assert.equal(models["model.trade.lines"].relation_name, '"memory"."main"."Net.Orders"');
  assert.equal(models["model.trade.report"].relation_name, '"memory"."main"."report"');
  assert.equal(models["seed.trade.premium"].relation_name, '"memory"."main"."premium"');
  assert.equal(models["snapshot.trade.history"].relation_name, '"memory"."main"."history"');
  assert.equal(models["test.trade.positive"].relation_name, null);
  assert.equal(models["model.trade.copy"].relation_name, null);
  assert.ok(models["model.trade.lines"].compiled_code.includes(source.relation_name));
  for (const id of ["model.trade.lines", "seed.trade.premium"]) {
    assert.ok(models["model.trade.report"].compiled_code.includes(models[id].relation_name));
  }
});
