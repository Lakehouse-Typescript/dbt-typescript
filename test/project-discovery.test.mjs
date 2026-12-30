import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stringify } from "yaml";
import { loadProject } from "../dist/config/project.js";
import { TemplateRenderer } from "../dist/compiler/renderer.js";
import {
  discoverProject,
  findDocsBlock,
  getProjectConfiguration,
  getProjectParsePerformance,
  loadInstalledProjectConfigs,
  macroSignaturesInSource,
} from "../dist/project/discover.js";
import { buildManifest, buildSemanticManifest, manifestArtifactPath } from "../dist/project/manifest.js";

test("resolves documentation in the current, root, and explicitly named packages", () => {
  const docs = [
    { name: "overview", packageName: "dependency", contents: "Dependency" },
    { name: "overview", packageName: "root", contents: "Root" },
    { name: "overview", packageName: "current", contents: "Current" },
    { name: "other", packageName: "dependency", contents: "Other" },
  ];
  assert.equal(findDocsBlock(docs, "overview", "current", "root")?.contents, "Current");
  assert.equal(findDocsBlock(docs, "overview", "missing", "root")?.contents, "Root");
  assert.equal(findDocsBlock(docs, "other", "missing", "root")?.contents, "Other");
  assert.equal(findDocsBlock(docs, "dependency.overview", "current", "root")?.contents, "Dependency");
  assert.equal(findDocsBlock(docs, "overview", "current", "root", "dependency")?.contents, "Dependency");
  assert.equal(findDocsBlock(docs, "missing.overview", "current", "root"), undefined);
});

test("resolves scalar, listed, and empty exposure dependencies", () =>
  projectFixture(async ({ discover }) => {
    const exposure = { type: "dashboard", owner: { name: "Finance" } };
    const result = await discover({
      sources: [{ name: "raw", tables: [{ name: "orders" }] }],
      exposures: [
        { ...exposure, name: "scalar", depends_on: "ref('orders')" },
        { ...exposure, name: "listed", depends_on: ["ref('analytics', 'orders')", "source('raw', 'orders')"] },
        { ...exposure, name: "empty", depends_on: null },
      ],
    });
    const byName = new Map(result.exposures.map((entry) => [entry.name, entry]));
    assert.deepEqual(byName.get("scalar").dependsOn, ["model.analytics.orders"]);
    assert.deepEqual(byName.get("listed").dependsOn, ["model.analytics.orders", "source.analytics.raw.orders"]);
    assert.deepEqual(byName.get("listed").refs, [{ name: "orders", packageName: "analytics" }]);
    assert.deepEqual(byName.get("empty").dependsOn, []);
  }));

test("rejects duplicate resource identities across discovery types", () =>
  projectFixture(async ({ root, write, discover }) => {
    const semantic = { name: "order_semantics", model: "ref('orders')", measures: [{ name: "order_count", agg: "count" }] };
    const metric = { name: "order_count", type: "simple", type_params: { measure: "order_count" } };
    const exposure = { name: "dashboard", type: "dashboard", owner: { name: "Finance" } };
    const group = { name: "finance", owner: { name: "Finance" } };
    const unit = { name: "order_example", model: "orders", given: [], expect: { rows: [] } };
    for (const [properties, code] of [
      [{ semantic_models: [semantic, semantic] }, "DUPLICATE_SEMANTIC_MODEL"],
      [{ semantic_models: [semantic], metrics: [metric, metric] }, "DUPLICATE_METRIC"],
      [
        { semantic_models: [semantic], metrics: [metric], saved_queries: Array(2).fill({ name: "report", query_params: { metrics: ["order_count"] } }) },
        "DUPLICATE_SAVED_QUERY",
      ],
      [{ exposures: [exposure, exposure] }, "DUPLICATE_EXPOSURE"],
      [{ groups: [group, group] }, "DUPLICATE_GROUP"],
      [{ unit_tests: [unit, unit] }, "DUPLICATE_UNIT_TEST"],
    ]) {
      await assert.rejects(discover(properties), { code }, code);
    }
    await write("models/duplicate.md", "{% docs order_info %}Other details{% enddocs %}");
    await assert.rejects(discover({}), { code: "DUPLICATE_DOC_BLOCK" });
    await rm(path.join(root, "models/duplicate.md"));
    await write("seeds/first/countries.csv", "id\n1\n");
    await write("seeds/second/countries.csv", "id\n2\n");
    await assert.rejects(discover({}), { code: "DUPLICATE_SEED" });
  }));

test("rejects ambiguous and reused version files", () =>
  projectFixture(async ({ write, discover }) => {
    await write("models/shared.sql", "select 1 as id");
    const versions = [
      { v: 1, defined_in: "shared" },
      { v: 2, defined_in: "shared" },
    ];
    await assert.rejects(discover({ models: [{ name: "orders", versions }] }), { code: "MODEL_VERSION_FILE_DUPLICATE" });
    await write("models/other/shared.sql", "select 2 as id");
    await assert.rejects(discover({ models: [{ name: "orders", versions: [versions[0]] }] }), { code: "MODEL_VERSION_FILE_AMBIGUOUS" });
  }));

test("reports project parse timings and paths", () =>
  projectFixture(async ({ discover }) => {
    const discovered = await discover({});
    const performance = getProjectParsePerformance(discovered);
    assert.ok(performance);
    assert.equal(performance.is_partial_parse_enabled, false);
    assert.equal(performance.projects[0].project_name, "analytics");
    assert.ok(performance.projects[0].parsers.length > 0);
    assert.ok(performance.projects[0].path_count > 0);
    assert.ok(performance.parse_project_elapsed >= 0);
  }));

test("warns for source names with spaces and rejects them when the strict flag is enabled", (t) =>
  projectFixture(async ({ write, discover }) => {
    t.mock.method(console, "warn", () => {});
    const properties = { sources: [{ name: "raw data", tables: [{ name: "event rows" }] }] };
    const discovered = await discover(properties);
    assert.equal(discovered.sources[0].sourceName, "raw data");
    assert.equal(discovered.sources[0].name, "event rows");

    await write(
      "dbt_project.yml",
      "name: analytics\nversion: '1.0'\nconfig-version: 2\nflags:\n  require_source_and_semantic_model_names_without_spaces: true\n",
    );
    await assert.rejects(discover(properties), { code: "RESOURCE_NAME_WITH_SPACES" });
  }));

async function projectFixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-discovery-"));
  const write = async (file, content) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  };
  try {
    await write("dbt_project.yml", "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
    await write("models/orders.sql", "select 1 as id, timestamp '2025-01-01' as ordered_at");
    await write("models/report.sql", "select * from {{ ref('orders') }}");
    await write("models/docs.md", "{% docs order_info %}Order details{% enddocs %}");
    await write("macros/labels.sql", "{% macro label(value, prefix='x') %}{{ prefix }}{{ value }}{% endmacro %}");
    const discover = async (properties, options = {}) => {
      await write("models/properties.yml", stringify({ version: 2, ...properties }));
      return discoverProject(await loadProject(root), { partialParse: false, ...options });
    };
    await run({ root, write, discover });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("renders catalog definitions and applies adapter defaults during discovery", () =>
  projectFixture(async ({ write, discover }) => {
    await write(
      "catalogs.yml",
      [
        "catalogs:",
        "  - name: '{{ var(\"catalog_name\") }}'",
        "    type: iceberg_rest",
        "    table_format: iceberg",
        "    config:",
        "      duckdb:",
        "        attach_as: '{{ target.name }}_lake'",
        "        default_schema: curated",
      ].join("\n"),
    );
    const properties = { models: [{ name: "orders", config: { catalog_name: "lake" } }] };
    const options = { target: { type: "duckdb", name: "dev" }, variables: { catalog_name: "lake" } };
    const discovered = await discover(properties, options);
    const orders = discovered.nodes.find((node) => node.name === "orders");
    assert.equal(discovered.catalogs[0].name, "lake");
    assert.equal(orders.database, "dev_lake");
    assert.equal(orders.schema, "curated");
    assert.equal(orders.config.table_format, "iceberg");

    await write("dbt_project.yml", "name: analytics\nversion: '1.0'\nconfig-version: 2\nflags:\n  use_catalogs_v2: false\n");
    await write(
      "catalogs.yml",
      [
        "catalogs:",
        "  - name: '{{ var(\"catalog_name\") }}'",
        "    active_write_integration: rest",
        "    write_integrations:",
        "      - name: rest",
        "        catalog_type: iceberg_rest",
        "        table_format: iceberg",
        "        attach_as: legacy_lake",
        "        default_schema: archive",
      ].join("\n"),
    );
    const legacy = await discover(properties, options);
    const legacyOrders = legacy.nodes.find((node) => node.name === "orders");
    assert.equal(legacyOrders.database, "legacy_lake");
    assert.equal(legacyOrders.schema, "archive");
    assert.equal(legacy.catalogs[0].config.duckdb.attach_as, "legacy_lake");
  }));

test("discovers singular tests and generic test definitions in configured test paths", () =>
  projectFixture(async ({ write, discover }) => {
    await write(
      "dbt_project.yml",
      "name: analytics\nversion: '1.0'\nconfig-version: 2\ntest-paths: [quality]\ndata_tests:\n  analytics:\n    finance:\n      +tags: [finance]\n      +severity: warn\n",
    );
    await write("quality/finance/positive_orders.sql", "select * from {{ ref('orders') }} where id < 0");
    await write("quality/generic/positive.sql", "{% test positive(model, column_name) %}select * from {{ model }} where {{ column_name }} < 0{% endtest %}");
    const discovered = await discover({ models: [{ name: "orders", columns: [{ name: "id", data_tests: ["positive"] }] }] });
    const singular = discovered.nodes.find((node) => node.uniqueId === "test.analytics.positive_orders");
    assert.ok(singular);
    assert.equal(singular.testType, "singular");
    assert.equal(singular.config.severity, "warn");
    assert.deepEqual(singular.config.tags, ["finance"]);
    new TemplateRenderer({ discovered }).render(singular, singular.rawCode);
    assert.deepEqual(singular.dependsOn, ["model.analytics.orders"]);
    assert.ok(discovered.genericTests.some((definition) => definition.name === "positive"));
    const generic = discovered.nodes.find((node) => node.resourceType === "test" && node.testType === "generic");
    assert.ok(generic);
    assert.match(new TemplateRenderer({ discovered }).render(generic, generic.rawCode).sql, /where .*id.* < 0/i);
  }));

test("loads installed project configurations in order and skips unrelated entries", () =>
  projectFixture(async ({ root, write }) => {
    const project = await loadProject(root);
    assert.deepEqual(await loadInstalledProjectConfigs(project), []);
    await write("dbt_packages/.hidden/dbt_project.yml", "name: hidden\nversion: '1.0'\nconfig-version: 2\n");
    await write("dbt_packages/README.md", "Installed packages");
    await write("dbt_packages/incomplete/README.md", "No project configuration");
    for (const name of ["zeta", "alpha"]) {
      await write(
        `dbt_packages/${name}/dbt_project.yml`,
        `name: ${name}\nversion: '1.0'\nconfig-version: 2\nmodels:\n  ${name}:\n    +schema: "{{ var('release') }}"\n`,
      );
    }
    const packages = await loadInstalledProjectConfigs(project, { variables: { release: "2.0" } });
    assert.deepEqual(
      packages.map((entry) => entry.config.name),
      ["alpha", "zeta"],
    );
    assert.deepEqual(
      packages.map((entry) => entry.config.modelConfig[entry.config.name]["+schema"]),
      ["2.0", "2.0"],
    );
  }));

test("reports an installed package path that is a file", () =>
  projectFixture(async ({ root, write }) => {
    await write("dbt_packages", "This path is not a directory.");
    const project = await loadProject(root);
    await assert.rejects(loadInstalledProjectConfigs(project), { code: "ENOTDIR" });
  }));

test("reports duplicate model files with both paths", () =>
  projectFixture(async ({ write, discover }) => {
    await write("models/archive/orders.sql", "select 2 as id");
    await assert.rejects(discover({}), (error) => {
      assert.equal(error.code, "DUPLICATE_MODEL");
      assert.match(error.message, /models[\\/](archive[\\/])?orders\.sql/);
      assert.match(error.message, /archive[\\/]orders\.sql/);
      return true;
    });
  }));

test("validates check property lists and names", () =>
  projectFixture(async ({ write, discover }) => {
    await write("checks/quality.sql", "select 1");
    for (const [checks, code] of [
      ["quality", "INVALID_PROPERTY_YAML"],
      [[{}], "INVALID_CHECK_PROPERTY"],
      [[{ name: "quality" }, { name: "quality" }], "DUPLICATE_CHECK"],
    ]) {
      await write("checks/properties.yml", stringify({ version: 2, checks }));
      await assert.rejects(discover({}), { code });
    }
    await write("checks/properties.yml", stringify({ version: 2, checks: [{ name: "quality", enabled: true }] }));
    const discovered = await discover({});
    assert.ok(discovered.checks.some((check) => check.name === "quality"));
  }));

test("serializes source references on snapshot nodes", () =>
  projectFixture(async ({ write, discover }) => {
    await write(
      "snapshots/order_history.sql",
      "{% snapshot order_history %}{{ config(unique_key='id', strategy='check', check_cols='all') }} select * from {{ source('raw', 'orders') }} {% endsnapshot %}",
    );
    const discovered = await discover({ sources: [{ name: "raw", tables: [{ name: "orders" }] }] });
    const snapshot = discovered.nodes.find((node) => node.resourceType === "snapshot");
    assert.ok(snapshot);
    snapshot.sources = [["raw", "orders"]];
    snapshot.dependsOn = ["source.analytics.raw.orders"];
    const serialized = buildManifest(discovered).nodes[snapshot.uniqueId];
    assert.deepEqual(serialized.sources, [["raw", "orders"]]);
    assert.deepEqual(serialized.depends_on.nodes, ["source.analytics.raw.orders"]);
    assert.notEqual(serialized.sources[0], snapshot.sources[0]);
  }));

test("validates feature flags on projects supplied directly to discovery", () =>
  projectFixture(async ({ root }) => {
    const project = await loadProject(root);
    for (const flag of ["latest_version_pointer_enabled_by_default", "validate_macro_args"]) {
      project.config.raw.flags = { [flag]: "invalid" };
      await assert.rejects(discoverProject(project, { partialParse: false }), (error) => {
        assert.equal(error.code, "INVALID_PROJECT_CONFIG");
        assert.match(error.message, new RegExp(flag));
        assert.equal(error.filePath, project.configPath);
        return true;
      });
    }
  }));

test("rejects conflicting schema origins in property configuration", () =>
  projectFixture(async ({ write, discover }) => {
    const config = { schema_origin: "local", static_analysis_config: { schema_origin: "local" } };
    await assert.rejects(discover({ models: [{ name: "orders", config }] }), { code: "INVALID_SCHEMA_ORIGIN" });
    await assert.rejects(discover({ exposures: [{ name: "dashboard", type: "dashboard", owner: { name: "Finance" }, config }] }), {
      code: "INVALID_SCHEMA_ORIGIN",
      message: /cannot set both schema_origin and static_analysis_config.schema_origin/,
    });
    await write(
      "dbt_project.yml",
      "name: analytics\nversion: '1.0'\nconfig-version: 2\nmodels:\n  analytics:\n    +schema_origin: local\n    +static_analysis_config: {schema_origin: local}\n",
    );
    await assert.rejects(discover({}), { code: "INVALID_SCHEMA_ORIGIN" });
  }));

test("resolves nested documentation and reports missing or cyclic blocks", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write(
      "models/docs.md",
      "{% docs inner %}Inner text{% enddocs %}\n" +
        "{% docs outer %}Before {{ doc('inner') }} after{% enddocs %}\n" +
        "{% docs broken %}{{ doc('missing_inner') }}{% enddocs %}\n" +
        "{% docs cycle %}{{ doc('cycle') }}{% enddocs %}",
    );
    const result = await discover({
      models: [{ name: "orders", description: "{{ doc('outer') }}", columns: [{ name: "id", description: "{{ doc('inner') }}" }] }],
    });
    const orders = result.nodes.find((node) => node.name === "orders");
    assert.equal(orders.description, "Before Inner text after");
    assert.equal(orders.columns[0].description, "Inner text");
    await assert.rejects(discover({ models: [{ name: "orders", description: "{{ doc('broken') }}" }] }), (error) => {
      assert.equal(error.code, "DOC_BLOCK_NOT_FOUND");
      assert.match(error.message, /missing_inner/);
      return true;
    });
    for (const name of ["missing", "cycle"]) {
      await assert.rejects(discover({ models: [{ name: "orders", description: "{{ doc('" + name + "') }}" }] }), (error) => {
        assert.equal(error.code, name === "missing" ? "TEMPLATE_RENDER_ERROR" : "DOC_BLOCK_CYCLE");
        assert.match(error.message, name === "missing" ? /was not found/ : /nested too deeply/i);
        return true;
      });
    }
  });
});

test("validates check properties and column metadata at discovery time", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("checks/quality.sql", "select 1");
    for (const definition of [
      { name: "quality", enabled: "yes" },
      { name: "quality", severity: 1 },
      { name: "quality", config: [] },
      { name: "quality", config: { selection_filter_on: [] } },
      { name: "quality", config: { selection_filter_on: ["id", 1] } },
    ]) {
      await write("checks/properties.yml", stringify({ version: 2, checks: [definition] }));
      await assert.rejects(discover({}), { code: "INVALID_CHECK_CONFIG" }, JSON.stringify(definition));
    }
    await write("checks/properties.yml", stringify({ version: 2, checks: [{ name: "quality" }] }));
    for (const column of [
      { name: "id", codec: 1 },
      { name: "id", ttl: false },
    ]) {
      await assert.rejects(discover({ models: [{ name: "orders", columns: [column] }] }), { code: "INVALID_PROPERTY_YAML" });
    }
    for (const model of [
      { name: "orders", tests: ["unique"], data_tests: ["unique"] },
      { name: "orders", data_tests: [null] },
      { name: "orders", data_tests: [{}] },
    ]) {
      await assert.rejects(discover({ models: [model] }), { code: "INVALID_PROPERTY_YAML" });
    }
    for (const [model, code] of [
      [{ name: "orders", config: { static_analysis_config: { schema_origin: "local" } } }, "LOCAL_SCHEMA_NOT_DECLARED"],
      [{ name: "orders", config: { static_analysis_config: { schema_origin: "local" } }, columns: [{ name: "id" }] }, "LOCAL_SCHEMA_NOT_DECLARED"],
      [{ name: "orders", config: { static_analysis_config: { schema_origin: "remote" } } }, "INVALID_SCHEMA_ORIGIN"],
    ]) {
      await assert.rejects(discover({ models: [model] }), { code });
    }
  });
});

test("enforces resource naming flags and validates property documents", async (t) => {
  await projectFixture(async ({ write, discover }) => {
    t.mock.method(console, "warn", () => {});
    await write("seeds/orders.csv", "id\n1\n");
    const config = "name: analytics\nversion: '1.0'\nconfig-version: 2\n";
    await write("dbt_project.yml", config + "flags:\n  require_unique_project_resource_names: true\n");
    await assert.rejects(discover({}), { code: "DUPLICATE_RESOURCE_NAME" });
  });
  await projectFixture(async ({ write, discover }) => {
    t.mock.method(console, "warn", () => {});
    const source = { sources: [{ name: "raw data", tables: [{ name: "orders" }] }] };
    const config = "name: analytics\nversion: '1.0'\nconfig-version: 2\n";
    await write("dbt_project.yml", config + "flags:\n  require_source_and_semantic_model_names_without_spaces: true\n");
    await assert.rejects(discover(source), { code: "RESOURCE_NAME_WITH_SPACES" });
    for (const flag of ["latest_version_pointer_enabled_by_default", "validate_macro_args"]) {
      await write("dbt_project.yml", config + `flags:\n  ${flag}: invalid\n`);
      await assert.rejects(discover({}), { code: "INVALID_PROJECT_CONFIG" });
    }
    await write("dbt_project.yml", config);
    for (const document of ["[]", "version: 1", "version: 2\nunexpected: true"]) {
      await write("models/invalid.yml", document);
      await assert.rejects(discover({}), { code: "INVALID_PROPERTY_YAML" }, document);
    }
  });
});

test("warns about duplicate resource names when uniqueness is optional", async (t) => {
  await projectFixture(async ({ write, discover }) => {
    const warnings = [];
    t.mock.method(console, "warn", (message) => warnings.push(message));
    await write("seeds/orders.csv", "id\n1\n");
    const result = await discover({});
    assert.ok(result.nodes.some((node) => node.uniqueId === "model.analytics.orders"));
    assert.ok(result.nodes.some((node) => node.uniqueId === "seed.analytics.orders"));
    assert.ok(warnings.some((message) => message.includes("DuplicateNameDistinctNodeTypesDeprecation") && message.includes("orders")));
  });
});

test("reports property YAML errors consistently with parallel parsing enabled or disabled", async () => {
  await projectFixture(async ({ root, write, discover }) => {
    await write("models/bad.yml", "version: 2\nmodels: [unterminated\n");
    const project = await loadProject(root);
    const errors = [];
    for (const noParallel of [false, true]) {
      await assert.rejects(discoverProject(project, { partialParse: false, noParallel }), (error) => {
        errors.push({ code: error.code, message: error.message, filePath: error.filePath });
        return true;
      });
    }
    assert.deepEqual(errors[0], errors[1]);
    assert.equal(errors[0].code, "INVALID_PROPERTY_YAML");
    assert.equal(errors[0].filePath, path.join(root, "models/bad.yml"));
    await write("models/bad.yml", "version: 2\nmodels: []\n");
    assert.ok((await discover({})).nodes.some((node) => node.name === "orders"));
  });
});

test("records qualified macro dependencies and documented arguments in the manifest", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("macros/wrapper.sql", "{% macro wrapper(value) %}{{ analytics.label(value) }}{% endmacro %}");
    await write(
      "macros/properties.yml",
      stringify({ version: 2, macros: [{ name: "label", arguments: [{ name: "value", type: "string", description: "Text to label" }] }] }),
    );
    await write("models/orders.sql", "select {{ wrapper('order') }} as label, {{ analytics.label('id') }} as id");
    const manifest = buildManifest(await discover({}));
    assert.deepEqual(manifest.macros["macro.analytics.label"].arguments, [{ name: "value", type: "string", description: "Text to label" }]);
    assert.deepEqual(manifest.macros["macro.analytics.wrapper"].depends_on.macros, ["macro.analytics.label"]);
    assert.deepEqual(new Set(manifest.nodes["model.analytics.orders"].depends_on.macros), new Set(["macro.analytics.wrapper", "macro.analytics.label"]));
  });
});

test("warns about resource paths prefixed with plus and enforces the project flag", async (t) => {
  await projectFixture(async ({ write, discover }) => {
    const config = "name: analytics\nversion: '1.0'\nconfig-version: 2\nmodels:\n  analytics:\n    +sales:\n      +tags: [sales]\n";
    await write("models/+sales/sales_orders.sql", "select 1 as id");
    await write("models/+sales/sales_hidden.sql", "select 2 as id");
    const properties = { models: [{ name: "sales_hidden", config: { enabled: false } }] };
    const warnings = [];
    t.mock.method(console, "warn", (message) => warnings.push(message));
    await write("dbt_project.yml", config);
    const result = await discover(properties);
    assert.ok(result.nodes.some((node) => node.name === "sales_orders"));
    assert.ok(warnings.some((message) => message.includes("+sales")));
    await write("dbt_project.yml", `${config}flags:\n  require_resource_names_without_plus_prefix: true\n`);
    await assert.rejects(discover(properties), { code: "INVALID_RESOURCE_PATH" });
  });
});

test("discovers snapshot blocks with inherited settings and validates duplicate definitions", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write(
      "dbt_project.yml",
      "name: analytics\nversion: '1.0'\nconfig-version: 2\nsnapshots:\n  analytics:\n    +tags: [history]\n    +target_schema: history\n",
    );
    await write(
      "snapshots/sales/history.sql",
      "{% snapshot orders_history %}select * from {{ ref('orders') }}{% endsnapshot %}\n" +
        "{% snapshot disabled_history %}select 2 as id{% endsnapshot %}\n" +
        "{% snapshot empty_history %}  {% endsnapshot %}",
    );
    const properties = {
      snapshots: [
        { name: "orders_history", description: "Order history", config: { alias: "orders_archive" }, columns: [{ name: "id", data_type: "integer" }] },
        { name: "disabled_history", config: { enabled: false } },
      ],
    };
    const result = await discover(properties);
    const history = result.nodes.find((node) => node.name === "orders_history");
    assert.equal(history.uniqueId, "snapshot.analytics.orders_history");
    assert.equal(history.schema, "history");
    assert.equal(history.alias, "orders_archive");
    assert.equal(history.description, "Order history");
    assert.ok(history.tags.includes("history"));
    assert.equal(history.columns[0].name, "id");
    assert.ok(result.disabledNodes.some((node) => node.name === "disabled_history"));
    assert.ok(!result.nodes.some((node) => node.name === "empty_history"));
    await write("snapshots/duplicate.sql", "{% snapshot orders_history %}select 1{% endsnapshot %}");
    await assert.rejects(discover(properties), { code: "DUPLICATE_SNAPSHOT" });
  });
});

test("discovers analysis files with legacy and corrected names and inherited settings", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("queries/finance/revenue.sql", "select 1 as revenue");
    await write("queries/finance/hidden.sql", "select 2 as revenue");
    await write("queries/finance/templated.sql.j2", "select {{ 3 }} as revenue");
    const properties = {
      analyses: [
        { name: "revenue", description: "Revenue", tags: ["finance"] },
        { name: "hidden", config: { enabled: false } },
      ],
    };
    const config = "name: analytics\nversion: '1.0'\nconfig-version: 2\nanalysis-paths: [queries]\n";
    await write("dbt_project.yml", config);
    const legacy = await discover(properties);
    const old = legacy.nodes.find((node) => node.name === "revenue");
    assert.equal(old.uniqueId, "analysis.analytics.revenue");
    assert.equal(old.description, "Revenue");
    assert.ok(old.tags.includes("finance"));
    assert.ok(!legacy.nodes.some((node) => node.name === "hidden" || node.name === "templated"));
    await write(
      "dbt_project.yml",
      config +
        "flags:\n  require_corrected_analysis_fqns: true\n  allow_jinja_file_extensions: true\nanalyses:\n  analytics:\n    finance:\n      +schema: finance_schema\n      +tags: [inherited]\n",
    );
    const corrected = await discover(properties);
    const revenue = corrected.nodes.find((node) => node.name === "revenue");
    assert.equal(revenue.uniqueId, "analysis.analytics.revenue");
    assert.equal(revenue.schema, "finance_schema");
    assert.deepEqual(revenue.tags, ["inherited", "finance"]);
    assert.equal(corrected.nodes.find((node) => node.name === "templated").rawCode, "select {{ 3 }} as revenue");
    assert.equal(corrected.disabledNodes.find((node) => node.name === "hidden").resourceType, "analysis");
  });
});

test("validates state and static analysis configuration on model properties", async () => {
  await projectFixture(async ({ discover }) => {
    for (const config of [
      { state: { compare_unrendered_code: true, ignore_external_modifications: false } },
      { static_analysis_config: { schema_origin: "local" } },
      { static_analysis_config: { schemaOrigin: "analysis" } },
      { "pre-hook": "select 1", "post-hook": ["select 2"] },
    ]) {
      const discovered = await discover({ models: [{ name: "orders", config, columns: [{ name: "id", data_type: "integer" }] }] });
      assert.ok(discovered.nodes.find((node) => node.name === "orders"));
    }
    for (const [config, code] of [
      [{ state: [] }, "INVALID_STATE_CONFIG"],
      [{ state: { compare_unrendered_code: "yes" } }, "INVALID_STATE_CONFIG"],
      [{ state: { ignoreExternalModifications: 1 } }, "INVALID_STATE_CONFIG"],
      [{ schema_origin: "unknown" }, "INVALID_SCHEMA_ORIGIN"],
      [{ schema_origin: "local" }, "INVALID_SCHEMA_ORIGIN"],
      [{ static_analysis_config: "local" }, "INVALID_SCHEMA_ORIGIN"],
      [{ static_analysis_config: { unexpected: true } }, "INVALID_SCHEMA_ORIGIN"],
      [{ static_analysis_config: { schema_origin: "unknown" } }, "INVALID_SCHEMA_ORIGIN"],
      [{ schema_origin: "local", static_analysis_config: { schema_origin: "remote" } }, "INVALID_SCHEMA_ORIGIN"],
      [{ static_analysis: "invalid" }, "INVALID_STATIC_ANALYSIS_MODE"],
      [{ compute: "invalid" }, "INVALID_UNIT_TEST_CONFIG"],
      [{ event_time: " " }, "INVALID_MICROBATCH_CONFIG"],
    ]) {
      await assert.rejects(discover({ models: [{ name: "orders", config }] }), (error) => error.code === code, JSON.stringify(config));
    }
  });
});

test("discovers time spines and validates declared granularity columns", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/calendar.sql", "select 1 as date_day, 2 as fiscal_week, 3 as fiscal_month");
    const columns = [{ name: "date_day", granularity: "day" }, { name: "fiscal_week" }, { name: "fiscal_month" }];
    const timeSpine = {
      standard_granularity_column: "date_day",
      custom_granularities: [{ name: "fiscal_week", column_name: "fiscal_week" }],
    };
    const project = await discover({ models: [{ name: "calendar", columns, time_spine: timeSpine }] });
    assert.deepEqual(project.nodes.find((node) => node.name === "calendar").timeSpine, {
      standardGranularityColumn: "date_day",
      customGranularities: [{ name: "fiscal_week", columnName: "fiscal_week" }],
    });
    const semantic = buildSemanticManifest(project, buildManifest(project));
    assert.ok(semantic.project_configuration.time_spine_table_configurations.some((entry) => entry.column_name === "date_day" && entry.grain === "day"));
    for (const invalid of [
      false,
      {},
      { standard_granularity_column: "missing" },
      { standard_granularity_column: "fiscal_week" },
      { ...timeSpine, custom_granularities: [{ name: "Fiscal", column_name: "fiscal_week" }] },
      { ...timeSpine, custom_granularities: [{ name: "x", column_name: "missing" }] },
      { ...timeSpine, custom_granularities: [{ name: "x", column_name: "date_day" }] },
      {
        ...timeSpine,
        custom_granularities: [
          { name: "x", column_name: "fiscal_week" },
          { name: "x", column_name: "fiscal_month" },
        ],
      },
    ]) {
      await assert.rejects(discover({ models: [{ name: "calendar", columns, time_spine: invalid }] }), { code: "INVALID_TIME_SPINE" });
    }
    await write("models/metricflow_time_spine.sql", "select 1 as date_day");
    const legacy = await discover({});
    const legacyNode = legacy.nodes.find((node) => node.name === "metricflow_time_spine");
    assert.deepEqual(legacyNode.timeSpine, { standardGranularityColumn: "date_day", customGranularities: [] });
    assert.equal(legacyNode.columns[0].granularity, "day");
  });
});

test("discovers linked models, sources, metrics, saved queries, groups, and exposures", async () => {
  await projectFixture(async ({ discover }) => {
    const project = await discover({
      models: [
        { name: "orders", description: "{{ doc('order_info') }}", columns: [{ name: "id", data_tests: ["unique", "not_null"] }] },
        { name: "report", config: { group: "finance" } },
      ],
      sources: [{ name: "raw", schema: "raw_data", tables: [{ name: "orders", identifier: "order_records" }] }],
      groups: [{ name: "finance", owner: { name: "Finance", email: "finance@example.com" } }],
      semantic_models: [
        {
          name: "orders",
          model: "ref('orders')",
          defaults: { agg_time_dimension: "ordered_at" },
          entities: [{ name: "order", type: "primary", expr: "id" }],
          dimensions: [{ name: "ordered_at", type: "time", type_params: { time_granularity: "day" } }],
          measures: [{ name: "order_count", agg: "count", expr: "id" }],
        },
      ],
      metrics: [{ name: "order_count", type: "simple", type_params: { measure: "order_count" } }],
      saved_queries: [{ name: "orders_by_day", query_params: { metrics: ["order_count"], group_by: ["Dimension('order__ordered_at')"] } }],
      exposures: [
        {
          name: "sales_dashboard",
          type: "dashboard",
          owner: { email: "finance@example.com" },
          maturity: "high",
          depends_on: ["ref('report')", "source('raw', 'orders')", "metric('order_count')"],
        },
      ],
    });
    assert.equal(project.nodes.find((node) => node.name === "orders").description, "Order details");
    assert.equal(project.sources[0].identifier, "order_records");
    assert.equal(project.semanticModels[0].modelUniqueId, "model.analytics.orders");
    assert.ok(project.metrics[0].dependsOn.includes(project.semanticModels[0].uniqueId));
    assert.equal(project.savedQueries[0].name, "orders_by_day");
    assert.equal(project.groups[0].name, "finance");
    assert.ok(project.exposures[0].dependsOn.includes("model.analytics.report"));
    assert.ok(project.exposures[0].dependsOn.includes("source.analytics.raw.orders"));
    assert.equal(findDocsBlock(project.docs, "order_info", "analytics", "analytics").contents, "Order details");
    assert.deepEqual(
      macroSignaturesInSource("{% macro label(value, prefix='x') %}x{% endmacro %}").map((entry) => entry.name),
      ["label"],
    );
  });
});

test("merges source quoting across table levels and validates invalid settings", async () => {
  await projectFixture(async ({ discover }) => {
    const source = {
      name: "raw",
      schema: "raw_data",
      quoting: { database: true, schema: false, identifier: true },
      tables: [{ name: "orders", quoting: { schema: true, identifier: null } }],
    };
    const project = await discover({ sources: [source] });
    assert.deepEqual(project.sources[0].quoting, { database: true, schema: true, identifier: true });
    for (const quoting of [false, [], { unknown: true }, { identifier: "yes" }]) {
      await assert.rejects(discover({ sources: [{ ...source, quoting }] }), { code: "INVALID_SOURCE_QUOTING" });
    }
    await assert.rejects(discover({ sources: [{ ...source, tables: [{ name: "orders", quoting: { schema: 1 } }] }] }), {
      code: "INVALID_SOURCE_QUOTING",
    });
  });
});

test("reports deprecated source schema origins once with a bounded table list", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  await projectFixture(async ({ discover }) => {
    const tables = Array.from({ length: 7 }, (_, index) => ({ name: `legacy_table_${index}`, config: { schema_origin: "remote" } }));
    const result = await discover({ sources: [{ name: "legacy_source", tables }] });
    assert.equal(result.sources.length, 7);
    assert.ok(result.sources.every((source) => source.config.schemaOrigin === "remote"));
    assert.ok(warnings.some((warning) => warning.includes("legacy_source.legacy_table_0") && warning.includes("and 2 more")));
  });
});

test("validates resource properties with file context", async () => {
  await projectFixture(async ({ discover }) => {
    const cases = [
      [{ exposures: [{ name: "bad name", type: "dashboard", owner: { name: "A" } }] }, "INVALID_EXPOSURE"],
      [{ exposures: [{ name: "report", type: "unsupported", owner: { name: "A" } }] }, "INVALID_EXPOSURE"],
      [{ exposures: [{ name: "report", type: "dashboard", owner: {} }] }, "INVALID_EXPOSURE"],
      [{ exposures: [{ name: "report", type: "dashboard", owner: { name: "A" }, depends_on: ["ref(var('name'))"] }] }, "INVALID_EXPOSURE_DEPENDENCY"],
      [{ groups: [{ name: "finance", owner: {} }] }, "INVALID_GROUP"],
      [{ semantic_models: [{ name: "orders", model: "bad()" }] }, "INVALID_SEMANTIC_MODEL"],
      [{ metrics: [{ name: "bad", type: "unknown" }] }, "INVALID_METRIC"],
      [{ saved_queries: [{ name: "empty", query_params: {} }] }, "INVALID_SAVED_QUERY"],
    ];
    for (const [properties, code] of cases) {
      await assert.rejects(discover(properties), (error) => error.code === code, JSON.stringify(properties));
    }
  });
});

test("reads macro documentation and validates argument annotations", async () => {
  await projectFixture(async ({ write, discover }) => {
    const properties = {
      macros: [
        {
          name: "label",
          description: "{{ doc('order_info') }}",
          arguments: [
            { name: "value", type: "dict[string, list[optional[integer]]]", description: "{{ doc('order_info') }}" },
            { name: "prefix", type: "string" },
          ],
          docs: { show: true, node_color: "blue" },
          config: { meta: { owner: "finance" } },
        },
      ],
    };
    await write("macros/properties.yml", stringify({ version: 2, ...properties }));
    const project = await discover({});
    const macro = project.macroProperties.get("analytics.label");
    assert.equal(macro.description, "Order details");
    assert.equal(macro.arguments[0].description, "Order details");
    assert.equal(macro.docsShow, true);
    assert.equal(macro.nodeColor, "blue");
    assert.equal(macro.meta.owner, "finance");
    for (const [definition, code] of [
      [{}, "INVALID_MACRO_PROPERTY"],
      [{ name: "label", arguments: "value" }, "INVALID_MACRO_PROPERTY"],
      [{ name: "label", arguments: [{}] }, "INVALID_MACRO_PROPERTY"],
      [{ name: "label", arguments: [{ name: "value" }, { name: "value" }] }, "DUPLICATE_MACRO_ARGUMENT"],
      [{ name: "label", docs: { show: "yes" } }, "INVALID_MACRO_PROPERTY"],
      [{ name: "label", docs: { node_color: 42 } }, "INVALID_MACRO_PROPERTY"],
    ]) {
      await write("macros/properties.yml", stringify({ version: 2, macros: [definition] }));
      await assert.rejects(discover({}), { code });
    }
    await write("macros/properties.yml", stringify({ version: 2, macros: [{ name: "label" }, { name: "label" }] }));
    await assert.rejects(discover({}), { code: "DUPLICATE_MACRO_PROPERTY" });
  });
});

test("validates constraint declarations during discovery", async () => {
  await projectFixture(async ({ discover }) => {
    for (const constraint of [
      {},
      { type: "unknown" },
      { type: "unique", name: "" },
      { type: "unique", columns: [] },
      { type: "unique", warn_unsupported: "yes" },
      { type: "check" },
      { type: "foreign_key" },
      { type: "unique", to_columns: ["id"] },
    ]) {
      await assert.rejects(discover({ models: [{ name: "orders", constraints: [constraint] }] }), { code: "INVALID_PROPERTY_YAML" });
    }
  });
});

test("validates check properties in the check directory", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("checks/bad.sql", "select 1");
    await write("checks/properties.yml", "version: 2\nchecks:\n  - name: bad\n    severity: fatal\n");
    await assert.rejects(discover({}), (error) => error.code === "INVALID_CHECK_CONFIG");
    await write("checks/properties.yml", "version: 2\nchecks:\n  - name: bad\n    severity: warn\n    config:\n      selection_filter_on: id\n");
    const project = await discover({});
    assert.equal(project.checks[0].name, "bad");
    assert.equal(project.checks[0].config.severity, "warn");
  });
});

test("serializes project resources and semantic metadata into manifests", async () => {
  await projectFixture(async ({ discover }) => {
    const project = await discover({
      models: [{ name: "orders", description: "Orders", columns: [{ name: "id", data_tests: ["unique"] }] }],
      sources: [{ name: "raw", schema: "raw_data", tables: [{ name: "orders" }] }],
      groups: [{ name: "finance", owner: { name: "Finance" } }],
      semantic_models: [
        {
          name: "orders",
          model: "ref('orders')",
          defaults: { agg_time_dimension: "ordered_at" },
          entities: [{ name: "order", type: "primary", expr: "id" }],
          dimensions: [{ name: "ordered_at", type: "time", type_params: { time_granularity: "day" } }],
          measures: [{ name: "order_count", agg: "count", expr: "id" }],
        },
      ],
      metrics: [
        { name: "order_count", type: "simple", type_params: { measure: "order_count" } },
        { name: "rolling_orders", type: "cumulative", type_params: { cumulative_type_params: { metric: "order_count", window: "7 days" } } },
      ],
      saved_queries: [{ name: "orders_by_day", query_params: { metrics: ["order_count"], group_by: ["Dimension('order__ordered_at')"] } }],
      exposures: [{ name: "dashboard", type: "dashboard", owner: { name: "Finance" }, depends_on: ["ref('orders')"] }],
    });
    const manifest = buildManifest(project, { invocationId: "fixture", invocationStartedAt: new Date("2025-01-01T00:00:00Z") });
    assert.equal(manifest.metadata.invocation_id, "fixture");
    assert.equal(manifest.nodes["model.analytics.orders"].description, "Orders");
    assert.equal(manifest.sources["source.analytics.raw.orders"].name, "orders");
    assert.equal(manifest.macros["macro.analytics.label"].name, "label");
    assert.equal(manifest.groups["group.analytics.finance"].name, "finance");
    assert.equal(manifest.exposures["exposure.analytics.dashboard"].type, "dashboard");
    const semantic = buildSemanticManifest(project, manifest);
    assert.equal(semantic.semantic_models[0].node_relation.alias, "orders");
    assert.equal(semantic.metrics.find((entry) => entry.name === "order_count").type, "simple");
    assert.deepEqual(semantic.metrics.find((entry) => entry.name === "rolling_orders").type_params.cumulative_type_params.window, {
      count: 7,
      granularity: "day",
    });
    assert.equal(semantic.saved_queries[0].name, "orders_by_day");
  });
});

test("serializes conversion properties in semantic manifests", async () => {
  await projectFixture(async ({ discover }) => {
    const project = await discover({
      semantic_models: [{ name: "orders", model: "ref('orders')", measures: [{ name: "order_count", agg: "count", expr: "id" }] }],
      metrics: [{ name: "order_count", type: "simple", type_params: { measure: "order_count" } }],
    });
    const base = project.metrics[0];
    project.metrics.push({
      ...base,
      name: "conversion",
      uniqueId: "metric.analytics.conversion",
      type: "conversion",
      definition: {
        base_metric: "order_count",
        conversion_metric: "order_count",
        entity: "customer",
        window: "7 days",
        constant_properties: { status: "status" },
      },
    });
    const manifest = buildManifest(project);
    const conversion = buildSemanticManifest(project, manifest).metrics.find((entry) => entry.name === "conversion");
    assert.deepEqual(conversion.type_params.conversion_type_params.constant_properties, [{ base_property: "status", conversion_property: "status" }]);
    assert.equal(manifestArtifactPath(project.project), path.join("target", "manifest.json"));
  });
});

test("normalizes metric inputs, windows, and aggregation options in manifests", async () => {
  await projectFixture(async ({ discover }) => {
    const project = await discover({
      semantic_models: [{ name: "orders", model: "ref('orders')", measures: [{ name: "order_count", agg: "count", expr: "id" }] }],
      metrics: [{ name: "order_count", type: "simple", type_params: { measure: "order_count" } }],
    });
    const base = project.metrics[0];
    const metric = (name, type, definition) => ({ ...base, name, uniqueId: "metric.analytics." + name, semanticModelName: "orders", type, definition });
    project.metrics = [
      metric("percentile", "simple", {
        type_params: { measure: { name: "order_count", alias: "orders", filter: "status = 'open'" }, percentile: 95, percentile_type: "discrete" },
        non_additive_dimension: { name: "ordered_at", window_agg: "max", group_by: ["customer"] },
        join_to_timespine: true,
        fill_nulls_with: 0,
      }),
      metric("rolling", "cumulative", {
        type_params: { cumulative_type_params: { metric: "order_count", window: "2 wks" } },
        grain_to_date: "month",
        period_agg: "sum",
      }),
      metric("change", "derived", {
        expr: "current - prior",
        input_metrics: [
          { name: "order_count", alias: "current" },
          { metric: "order_count", alias: "prior", offset_window: "1 mo" },
        ],
      }),
      metric("conversion", "conversion", {
        base_metric: { name: "order_count", fill_nulls_with: null },
        conversion_metric: "order_count",
        entity: "customer",
        calculation: "conversion_rate",
        window: "7 days",
        constant_properties: { country: "country_code" },
      }),
    ];
    const metrics = buildSemanticManifest(project, buildManifest(project)).metrics;
    const params = (name) => metrics.find((entry) => entry.name === name).type_params;
    assert.deepEqual(params("percentile").metric_aggregation_params.agg_params, { percentile: 0.95, use_discrete_percentile: true });
    assert.deepEqual(params("percentile").metric_aggregation_params.non_additive_dimension, {
      name: "ordered_at",
      window_choice: "max",
      window_groupings: ["customer"],
    });
    assert.deepEqual(params("percentile").measure.filter, { where_filters: [{ where_sql_template: "status = 'open'" }] });
    assert.equal(params("percentile").measure.fill_nulls_with, 0);
    assert.deepEqual(params("rolling").cumulative_type_params.window, { count: 2, granularity: "week" });
    assert.deepEqual(params("change").metrics[1].offset_window, { count: 1, granularity: "month" });
    assert.deepEqual(params("conversion").conversion_type_params.window, { count: 7, granularity: "day" });
    assert.deepEqual(params("conversion").conversion_type_params.constant_properties, [{ base_property: "country", conversion_property: "country_code" }]);
    for (const window of ["bad window", "3 fortnights"]) {
      project.metrics = [metric("invalid", "cumulative", { input_metric: "order_count", window })];
      assert.throws(() => buildManifest(project), { code: "INVALID_METRIC_WINDOW" });
    }
  });
});

test("infers derived metric dependencies outside SQL strings and function calls", async () => {
  await projectFixture(async ({ discover }) => {
    const expression = [
      "order_count + order_count()",
      "'order_count'",
      String.raw`'escaped\' order_count'`,
      '"doubled""order_count"',
      "`backtick``order_count`",
    ].join(" + ");
    const discovered = await discover({
      semantic_models: [{ name: "orders", model: "ref('orders')", measures: [{ name: "order_count", agg: "count", expr: "id" }] }],
      metrics: [
        { name: "order_count", type: "simple", type_params: { measure: "order_count" } },
        { name: "derived_count", type: "derived", expr: expression },
      ],
    });

    const derived = discovered.metrics.find((metric) => metric.name === "derived_count");
    assert.deepEqual(derived.dependencyNames, [{ kind: "metric", name: "order_count" }]);
    assert.deepEqual(derived.dependsOn, ["metric.analytics.order_count"]);
  });
});

test("serializes legacy and nested metric definitions consistently", async () => {
  await projectFixture(async ({ discover }) => {
    const project = await discover({
      semantic_models: [{ name: "orders", model: "ref('orders')", measures: [{ name: "order_count", agg: "count", expr: "id" }] }],
      metrics: [{ name: "order_count", type: "simple", type_params: { measure: "order_count" } }],
    });
    const base = project.metrics[0];
    const metric = (name, type, definition) => ({ ...base, name, uniqueId: `metric.analytics.${name}`, type, definition });
    project.metrics = [
      metric("ratio", "ratio", {
        numerator: { metric: "order_count", alias: "current", filter: "status = 'open'" },
        denominator: "order_count",
      }),
      metric("derived", "derived", {
        expr: "current + prior",
        metrics: [
          { name: "order_count", alias: "current" },
          { metric: "order_count", alias: "prior", offset_window: "2 hours" },
        ],
        type_params: { input_measures: [{ measure: "order_count", join_to_timespine: false, fill_nulls_with: null }] },
      }),
      metric("rolling", "cumulative", {
        input_metric: { name: "order_count", offset_to_grain: "day" },
        window: { count: 3, granularity: "day" },
        join_to_timespine: false,
      }),
      metric("conversion", "conversion", {
        type_params: {
          conversion_type_params: {
            base_measure: { measure: "order_count", join_to_timespine: true },
            conversion_measure: "order_count",
            window: "1 week",
            constant_properties: [{ base_property: "country", conversion_property: "country" }],
          },
        },
      }),
    ];
    const manifest = buildManifest(project);
    const params = (name) => manifest.metrics[`metric.analytics.${name}`].type_params;
    assert.deepEqual(params("ratio").numerator, {
      name: "order_count",
      alias: "current",
      filter: { where_filters: [{ where_sql_template: "status = 'open'" }] },
    });
    assert.deepEqual(params("ratio").denominator, { name: "order_count" });
    assert.deepEqual(params("derived").metrics[1].offset_window, { count: 2, granularity: "hour" });
    assert.deepEqual(params("derived").input_measures[0], { name: "order_count", join_to_timespine: false, fill_nulls_with: null });
    assert.deepEqual(params("rolling").cumulative_type_params, {
      metric: { name: "order_count", offset_to_grain: "day" },
      window: { count: 3, granularity: "day" },
      join_to_timespine: false,
    });
    assert.deepEqual(params("conversion").conversion_type_params, {
      base_measure: { name: "order_count", join_to_timespine: true },
      conversion_measure: { name: "order_count" },
      window: { count: 1, granularity: "week" },
      constant_properties: [{ base_property: "country", conversion_property: "country" }],
    });
  });
});

test("dispatches project macros and resolves materialization and incremental overrides", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write(
      "macros/overrides.sql",
      [
        "{% macro duckdb__decorate(value) %}duckdb:{{ value }}{% endmacro %}",
        "{% macro default__decorate(value) %}default:{{ value }}{% endmacro %}",
        "{% macro get_incremental_custom_sql(arg) %}select {{ arg }}{% endmacro %}",
        "{% materialization table, adapter='duckdb' %}select 1{% endmaterialization %}",
      ].join("\n"),
    );
    const discovered = await discover({});
    const node = discovered.nodes.find((entry) => entry.name === "orders");
    node.config.materialized = "table";
    const renderer = new TemplateRenderer({ discovered });
    assert.equal(renderer.render(node, "{{ adapter.dispatch('decorate')('x') }}").sql, "duckdb:x");
    assert.equal(renderer.render(node, "{{ adapter.dispatch('decorate', 'dbt')('y') }}").sql, "duckdb:y");
    assert.equal(renderer.materializationMacroName(node), "materialization_table_duckdb");
    assert.equal(renderer.incrementalStrategyMacroName(node, "custom"), "get_incremental_custom_sql");
    assert.equal(renderer.incrementalStrategyMacroName(node, "invalid-name"), undefined);
    assert.throws(() => renderer.render(node, "{{ adapter.dispatch('absent', 'missing')() }}"), { code: "MACRO_DISPATCH_NOT_FOUND" });
  });
});

test("discovers function overloads and validates function properties", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("functions/double_value.sql", "x * 2");
    await write("functions/double_text.sql", "concat(x, x)");
    const properties = {
      name: "double_value",
      arguments: [{ name: "x", data_type: "INTEGER" }],
      returns: { data_type: "INTEGER" },
      tags: ["documented"],
      config: { volatility: "deterministic", tags: ["configured"] },
      overloads: [{ defined_in: "double_text", arguments: [{ name: "x", data_type: "VARCHAR" }], returns: { data_type: "VARCHAR" } }],
    };
    const load = async (definition) => {
      await write("functions/properties.yml", stringify({ version: 2, functions: [definition] }));
      return discover({});
    };
    const project = await load(properties);
    const fn = project.nodes.find((node) => node.resourceType === "function");
    assert.equal(fn.functionMetadata.volatility, "deterministic");
    assert.deepEqual(fn.tags, ["documented"]);
    assert.equal(fn.functionOverloads[0].metadata.returns.dataType, "VARCHAR");
    const serialized = buildManifest(project).functions[fn.uniqueId];
    assert.equal(serialized.language, fn.functionMetadata.language);
    assert.equal(serialized.overloads[0].defined_in, "double_text");
    assert.equal(serialized.overloads[0].arguments[0].data_type, "VARCHAR");
    assert.equal(serialized.overloads[0].returns.data_type, "VARCHAR");
    assert.equal(serialized.overloads[0].raw_code, "concat(x, x)");
    for (const [changes, code] of [
      [{ config: { type: "table" } }, "UNSUPPORTED_FUNCTION_TYPE"],
      [{ config: { volatility: "unknown" } }, "INVALID_FUNCTION"],
      [
        {
          arguments: [
            { name: "x", data_type: "INT" },
            { name: "x", data_type: "INT" },
          ],
        },
        "INVALID_FUNCTION",
      ],
      [{ returns: {} }, "INVALID_FUNCTION"],
      [{ overloads: [{ defined_in: "../outside" }] }, "INVALID_FUNCTION_OVERLOAD"],
      [{ overloads: [{ defined_in: "missing" }] }, "FUNCTION_OVERLOAD_FILE_NOT_FOUND"],
      [{ overloads: [{ defined_in: "double_value" }] }, "INVALID_FUNCTION_OVERLOAD"],
    ]) {
      await assert.rejects(load({ ...properties, ...changes }), { code });
    }
  });
});

test("validates function signatures and inherits overload return metadata", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("functions/double_value.sql", "x * 2");
    await write("functions/double_text.sql", "concat(x, x)");
    const signature = {
      name: "double_value",
      config: { type: "aggregate", volatility: "stable" },
      description: "{{ doc('order_info') }}",
      arguments: [{ name: "x", data_type: "INTEGER", description: "Input", default_value: 2 }],
      returns: { data_type: "INTEGER", description: "Doubled value" },
      overloads: [{ defined_in: "double_text", arguments: [{ name: "x", data_type: "VARCHAR", default_value: "" }] }],
    };
    const load = async (functions) => {
      await write("functions/properties.yml", stringify({ version: 2, functions }));
      return discover({});
    };
    const project = await load([signature]);
    const fn = project.nodes.find((node) => node.resourceType === "function");
    assert.equal(fn.description, "Order details");
    assert.equal(fn.functionMetadata.type, "aggregate");
    assert.equal(fn.functionMetadata.arguments[0].defaultValue, 2);
    assert.deepEqual(fn.functionOverloads[0].metadata.returns, { dataType: "INTEGER", description: "Doubled value" });
    assert.equal(fn.functionOverloads[0].metadata.arguments[0].defaultValue, "");
    for (const [change, code] of [
      [{ name: "" }, "INVALID_FUNCTION"],
      [{ config: { type: 3 } }, "INVALID_FUNCTION"],
      [{ arguments: null }, "INVALID_FUNCTION"],
      [{ arguments: [{ name: "x" }] }, "INVALID_FUNCTION"],
      [{ arguments: [{ data_type: "INT" }] }, "INVALID_FUNCTION"],
      [{ overloads: {} }, "INVALID_FUNCTION_OVERLOAD"],
      [{ overloads: [{ defined_in: "double_text.sql" }] }, "INVALID_FUNCTION_OVERLOAD"],
      [{ overloads: [{ defined_in: "/double_text" }] }, "INVALID_FUNCTION_OVERLOAD"],
      [{ overloads: [{ defined_in: "double_text" }, { defined_in: "double_text" }] }, "INVALID_FUNCTION_OVERLOAD"],
      [{ overloads: [{ defined_in: "double_text", returns: {} }] }, "INVALID_FUNCTION"],
    ]) {
      await assert.rejects(load([{ ...signature, ...change }]), { code }, JSON.stringify(change));
    }
    await assert.rejects(load([signature, signature]), { code: "DUPLICATE_FUNCTION" });
  });
});

test("resolves versioned models, column inheritance, and versioned unit tests", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/customer_v1.sql", "select 1 as id");
    await write("models/customer_current.sql", "select 2 as id, 'A' as name");
    const project = await discover({
      models: [
        {
          name: "customer",
          description: "Customer records",
          latest_version: 2,
          columns: [{ name: "id", description: "Identifier" }, { name: "legacy" }],
          versions: [
            { v: 1, columns: [{ include: ["id"] }], deprecation_date: "2025-01-01" },
            { v: 2, defined_in: "customer_current", columns: [{ include: "*", exclude: ["legacy"] }, { name: "name" }] },
          ],
        },
      ],
      unit_tests: [
        {
          name: "customer_id",
          model: "customer",
          versions: { include: [1, 2], exclude: [1] },
          given: [{ input: "ref('orders')", format: "dict", rows: [{ id: 1 }] }],
          expect: { rows: [{ id: 2 }] },
        },
      ],
      exposures: [{ name: "customer_report", type: "dashboard", owner: { name: "Finance" }, depends_on: ["ref('customer', version=1)", "ref('customer')"] }],
    });
    const versions = project.nodes.filter((node) => node.name === "customer");
    assert.deepEqual(versions.map((node) => node.version).sort(), [1, 2]);
    assert.deepEqual(
      versions.find((node) => node.version === 1).columns.map((column) => column.name),
      ["id"],
    );
    assert.deepEqual(
      versions.find((node) => node.version === 2).columns.map((column) => column.name),
      ["id", "name"],
    );
    assert.equal(versions.find((node) => node.version === 1).deprecationDate, "2025-01-01");
    assert.equal(versions.find((node) => node.version === 2).alias, "customer_v2");
    assert.deepEqual(
      project.unitTests.map((unit) => unit.uniqueId),
      ["unit_test.analytics.customer_id.v2"],
    );
    assert.deepEqual(new Set(project.exposures[0].dependsOn), new Set(["model.analytics.customer.v1", "model.analytics.customer.v2"]));
  });
});

test("merges version pointer settings and grants through project and model layers", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write(
      "dbt_project.yml",
      stringify({
        name: "analytics",
        version: "1.0",
        "config-version": 2,
        models: {
          analytics: { "+latest_version_pointer": { enabled: false, alias: "current_customers" }, "+grants": { select: ["reader"], insert: ["writer"] } },
        },
      }),
    );
    await write("models/customer_v1.sql", "select 1 as id");
    await write("models/customer_v2.sql", "select 2 as id");
    const project = await discover({
      models: [
        {
          name: "customer",
          latest_version: 2,
          config: { latest_version_pointer: { enabled: true }, grants: { "+select": ["analyst", "reader"] } },
          versions: [{ v: 1 }, { v: 2, config: { latest_version_pointer: { alias: "active_customers" }, grants: { insert: ["admin"] } } }],
        },
      ],
    });
    const versions = project.nodes.filter((node) => node.name === "customer");
    const first = versions.find((node) => node.version === 1);
    const latest = versions.find((node) => node.version === 2);
    assert.deepEqual(first.config.latestVersionPointer, { enabled: true, alias: "current_customers" });
    assert.deepEqual(latest.config.latestVersionPointer, { enabled: true, alias: "active_customers" });
    assert.deepEqual(latest.config.grants, { select: ["reader", "analyst"], insert: ["admin"] });
    assert.deepEqual(latest.unrenderedConfig.latestVersionPointer, { enabled: true, alias: "active_customers" });
  });
});

test("validates model version declarations and unit test fixtures", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/customer_v1.sql", "select 1 as id");
    const cases = [
      [{ models: [{ name: "customer", versions: [] }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "customer", versions: [{ v: "" }] }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "customer", versions: [{ v: 1 }, { v: "1" }] }] }, "DUPLICATE_MODEL_VERSION"],
      [{ models: [{ name: "customer", versions: [{ v: 1, defined_in: "bad.sql" }] }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "customer", versions: [{ v: 1, defined_in: "../outside" }] }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "customer", versions: [{ v: 1, columns: [{ include: ["id"] }, { include: "*" }] }] }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "customer", versions: [{ v: 1, columns: [{ include: ["id"], exclude: ["id"] }] }] }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "customer", versions: [{ v: 1, columns: [{ include: false }] }] }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "customer", latest_version: 1 }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "customer", latest_version: 2, versions: [{ v: 1 }] }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "customer", versions: [{ v: 1, defined_in: "absent" }] }] }, "MODEL_VERSION_FILE_NOT_FOUND"],
      [{ unit_tests: [{ name: "bad", model: "orders", versions: { other: [1] }, expect: {} }] }, "INVALID_UNIT_TEST"],
      [{ unit_tests: [{ name: "bad", model: "orders", versions: { include: [1, "1"] }, expect: {} }] }, "INVALID_UNIT_TEST"],
      [{ unit_tests: [{ name: "bad", model: "orders", given: [{ format: "xml", input: "x" }], expect: {} }] }, "INVALID_UNIT_TEST"],
      [{ unit_tests: [{ name: "bad", model: "orders", given: [{ rows: [] }], expect: {} }] }, "INVALID_UNIT_TEST"],
      [{ unit_tests: [{ name: "bad", model: "orders" }] }, "INVALID_UNIT_TEST"],
    ];
    for (const [properties, code] of cases) {
      await assert.rejects(discover(properties), (error) => error.code === code, JSON.stringify(properties));
    }
  });
});

test("preserves named unit test fixtures in the manifest", () =>
  projectFixture(async ({ discover }) => {
    const project = await discover({
      unit_tests: [
        {
          name: "orders_from_files",
          model: "orders",
          given: [{ input: "ref('orders')", format: "csv", fixture: "orders.csv" }],
          expect: { format: "sql", fixture: "expected_orders.sql" },
        },
      ],
    });
    const manifest = buildManifest(project, { invocationId: "fixture", invocationStartedAt: new Date("2025-01-01T00:00:00Z") });
    const unitTest = manifest.unit_tests["unit_test.analytics.orders_from_files"];
    assert.deepEqual(unitTest.given, [{ input: "ref('orders')", format: "csv", fixture: "orders.csv" }]);
    assert.deepEqual(unitTest.expect, { format: "sql", fixture: "expected_orders.sql" });
  }));

test("reports invalid discovery flags, model access, and exposure dependencies", async () => {
  await projectFixture(async ({ write, discover }) => {
    const config = "name: analytics\nversion: '1.0'\nconfig-version: 2\n";
    for (const flag of ["latest_version_pointer_enabled_by_default", "validate_macro_args"]) {
      await write("dbt_project.yml", config + `flags:\n  ${flag}: invalid\n`);
      await assert.rejects(discover({}), { code: "INVALID_PROJECT_CONFIG" });
    }
    await write("dbt_project.yml", config);
    for (const [properties, code] of [
      [{ models: [{ name: "orders", config: { access: "internal" } }] }, "INVALID_MODEL_ACCESS"],
      [{ models: [{ name: "orders", config: { access: "private" } }] }, "PRIVATE_MODEL_WITHOUT_GROUP"],
      ...[
        ["ref('missing', version=2)", "EXPOSURE_REF_NOT_FOUND"],
        ["source('raw', 'missing')", "EXPOSURE_SOURCE_NOT_FOUND"],
        ["metric('missing')", "EXPOSURE_METRIC_NOT_FOUND"],
        ["source('raw')", "INVALID_EXPOSURE_DEPENDENCY"],
        ["metric(2)", "INVALID_EXPOSURE_DEPENDENCY"],
        ["ref('orders', unexpected=1)", "INVALID_EXPOSURE_DEPENDENCY"],
      ].map(([dependency, code]) => [{ exposures: [{ name: "report", type: "dashboard", owner: { name: "Finance" }, depends_on: [dependency] }] }, code]),
    ]) {
      await assert.rejects(discover(properties), { code }, JSON.stringify(properties));
    }
  });
});

test("validates saved query exports and query parameters", async () => {
  await projectFixture(async ({ discover }) => {
    const base = { name: "report", query_params: { metrics: ["revenue"] } };
    for (const [definition, code] of [
      [{ ...base, query_params: { metrics: [] } }, "INVALID_SAVED_QUERY"],
      [{ ...base, query_params: { metrics: [""] } }, "INVALID_SAVED_QUERY"],
      [{ ...base, query_params: { metrics: ["revenue"], group_by: [1] } }, "INVALID_SAVED_QUERY"],
      [{ ...base, query_params: { metrics: ["revenue"], where: [1] } }, "INVALID_SAVED_QUERY"],
      [{ ...base, exports: [{}] }, "INVALID_SAVED_QUERY"],
      [{ ...base, exports: [{ name: "x" }, { name: "x" }] }, "DUPLICATE_SAVED_QUERY_EXPORT"],
      [{ ...base, exports: [{ name: "x", config: { export_as: "ephemeral" } }] }, "INVALID_SAVED_QUERY"],
    ]) {
      await assert.rejects(discover({ saved_queries: [definition] }), { code }, JSON.stringify(definition));
    }
  });
});

test("renders aggregated data tests and validates their arguments", async () => {
  await projectFixture(async ({ discover }) => {
    const project = await discover({
      models: [
        {
          name: "orders",
          data_tests: [
            { aggregated_not_null: { arguments: { column_names: ["id", "ordered_at"] }, config: { where: "id > 0" } } },
            { aggregated_unique: { arguments: { column_names: ["id", "ordered_at"] } } },
          ],
        },
      ],
    });
    const renderer = new TemplateRenderer({ discovered: project });
    const tests = project.nodes.filter((node) => node.resourceType === "test");
    assert.equal(tests.length, 2);
    const notNullNode = tests.find((node) => node.name.startsWith("aggregated_not_null"));
    const uniqueNode = tests.find((node) => node.name.startsWith("aggregated_unique"));
    const notNull = renderer.render(notNullNode, notNullNode.rawCode).sql;
    const unique = renderer.render(uniqueNode, uniqueNode.rawCode).sql;
    assert.match(notNull, /count\(\*\) - count\("id"\)/i);
    assert.match(notNull, /id > 0/);
    assert.match(unique, /group by "ordered_at"/i);
    for (const argumentsValue of [{}, { column_names: [""] }, { column_names: "id" }]) {
      await assert.rejects(discover({ models: [{ name: "orders", data_tests: [{ aggregated_unique: { arguments: argumentsValue } }] }] }), {
        code: "INVALID_GENERIC_TEST",
      });
    }
  });
});

test("renders custom generic test arguments with relations and nested values", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write(
      "macros/custom.sql",
      "{% test custom(model, column_name, target, options, values, optional=none) %}select {{ column_name }} from {{ model }} join {{ target }} on true{% endtest %}",
    );
    const properties = {
      sources: [{ name: "raw", tables: [{ name: "orders" }] }],
      models: [
        {
          name: "orders",
          columns: [
            {
              name: "id",
              data_tests: [
                {
                  custom: {
                    arguments: {
                      target: "source('raw', 'orders')",
                      options: { enabled: true, threshold: 3, fallback: null },
                      values: ["ref('report')", "plain", false],
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const project = await discover(properties);
    const node = project.nodes.find((entry) => entry.resourceType === "test");
    assert.ok(node);
    assert.match(node.rawCode, /target=source\('raw', 'orders'\)/);
    assert.match(node.rawCode, /dbt_dict\('enabled', true, 'threshold', 3, 'fallback', none\)/);
    assert.match(node.rawCode, /values=\[ref\('report'\), 'plain', false\]/);
    assert.match(new TemplateRenderer({ discovered: project }).render(node, node.rawCode).sql, /join .*orders/i);
    for (const args of [{ target: "ref('report')" }, { target: "ref('report')", options: {}, values: [], extra: 1 }]) {
      await assert.rejects(discover({ models: [{ name: "orders", columns: [{ name: "id", data_tests: [{ custom: { arguments: args } }] }] }] }), {
        code: "INVALID_GENERIC_TEST",
      });
    }
  });
});

test("parses macro and generic test signatures with nested and escaped defaults", async () => {
  const signature = String.raw`value, options={'note': 'it\'s (a, b)', 'list': [1, 2]}, label="a, b"`;
  const macro = `{% macro format_value(${signature}) %}{{ value }}{% endmacro %}`;
  assert.deepEqual(macroSignaturesInSource(macro), [{ name: "format_value", args: ["value", "options", "label"], source: macro }]);
  for (const source of ["{% macro incomplete(value", "{% macro incomplete(value) %}body"]) {
    assert.deepEqual(macroSignaturesInSource(source), []);
  }

  await projectFixture(async ({ write, discover }) => {
    await write(
      "macros/custom.sql",
      String.raw`{% test custom(model, column_name, options={'note': 'it\'s (a, b)', 'list': [1, 2]}) %}select {{ column_name }} from {{ model }}{% endtest %}`,
    );
    const project = await discover({ models: [{ name: "orders", columns: [{ name: "id", data_tests: ["custom"] }] }] });
    const node = project.nodes.find((entry) => entry.resourceType === "test");
    assert.ok(node);
    assert.match(new TemplateRenderer({ discovered: project }).render(node, node.rawCode).sql, /select id from .*orders/i);
  });
});

test("resolves namespaced generic tests from installed packages", () =>
  projectFixture(async ({ write, discover }) => {
    await write("macros/positive.sql", "{% test positive(model, column_name) %}select 'root' as origin{% endtest %}");
    await write("dbt_packages/quality/dbt_project.yml", "name: quality\nversion: '1.0'\nconfig-version: 2\n");
    await write("dbt_packages/quality/macros/positive.sql", "{% test positive(model, column_name) %}select 'package' as origin{% endtest %}");
    await write("dbt_packages/quality/models/package_orders.sql", "select 1 as id");
    await write(
      "dbt_packages/quality/models/schema.yml",
      "version: 2\nmodels:\n  - name: package_orders\n    columns:\n      - name: id\n        data_tests:\n          - positive:\n              name: package_override\n",
    );
    const model = (dataTests) => ({ models: [{ name: "orders", columns: [{ name: "id", data_tests: dataTests }] }] });
    const project = await discover(model([{ positive: { name: "root_positive" } }, { "quality.positive": { name: "package_positive" } }]), {
      noParallel: true,
    });
    const root = project.nodes.find((node) => node.name === "root_positive");
    const packaged = project.nodes.find((node) => node.name === "package_positive");
    const overridden = project.nodes.find((node) => node.name === "package_override");
    assert.equal(root.testMetadata.namespace, undefined);
    assert.equal(packaged.testMetadata.namespace, "quality");
    assert.equal(overridden.testMetadata.namespace, undefined);
    assert.match(root.rawCode, /test_positive\(/);
    assert.match(packaged.rawCode, /quality\.test_positive\(/);
    assert.match(overridden.rawCode, /ref\('quality', 'package_orders'\)/);
    const renderer = new TemplateRenderer({ discovered: project });
    assert.match(renderer.render(root, root.rawCode).sql, /'root'/);
    assert.match(renderer.render(packaged, packaged.rawCode).sql, /'package'/);
    await assert.rejects(discover(model(["missing.positive"]), { noParallel: true }), { code: "UNSUPPORTED_GENERIC_TEST" });
    await write("macros/positive.sql", "");
    const withoutRootOverride = await discover({}, { noParallel: true });
    const packageTest = withoutRootOverride.nodes.find((node) => node.name === "package_override");
    assert.equal(packageTest.testMetadata.namespace, undefined);
    assert.match(new TemplateRenderer({ discovered: withoutRootOverride }).render(packageTest, packageTest.rawCode).sql, /'package'/);
  }));

test("resolves metric dependencies from legacy measure and metric mappings", async () => {
  await projectFixture(async ({ discover }) => {
    const project = await discover({
      semantic_models: [
        {
          name: "orders_semantic",
          model: "ref('orders')",
          measures: [
            { name: "amount", agg: "sum", expr: "amount" },
            { name: "order_count", agg: "count", expr: "id" },
          ],
        },
      ],
      metrics: [
        { name: "revenue", type: "simple", type_params: { input_measures: ["amount"] } },
        { name: "orders", type: "simple", type_params: { measure: "order_count" } },
        { name: "average_order", type: "ratio", type_params: { numerator: { metric: "revenue" }, denominator: { metric: "orders" } } },
      ],
    });
    const revenue = project.metrics.find((metric) => metric.name === "revenue");
    const average = project.metrics.find((metric) => metric.name === "average_order");
    assert.deepEqual(revenue.dependencyNames, [{ kind: "measure", name: "amount" }]);
    assert.deepEqual(average.dependencyNames, [
      { kind: "metric", name: "revenue" },
      { kind: "metric", name: "orders" },
    ]);
    assert.deepEqual(average.dependsOn.sort(), ["metric.analytics.orders", "metric.analytics.revenue"]);
  });
});

test("links nested and top-level legacy metric definitions", () =>
  projectFixture(async ({ discover }) => {
    const project = await discover({
      semantic_models: [
        {
          name: "orders_semantic",
          model: "ref('orders')",
          measures: [
            { name: "amount", agg: "sum", expr: "amount" },
            { name: "order_count", agg: "count", expr: "id" },
          ],
        },
      ],
      metrics: [
        { name: "revenue", type: "simple", measure: "amount" },
        { name: "orders", type: "simple", type_params: { measure: "order_count" } },
        { name: "rolling", type: "cumulative", type_params: { cumulative: { measure: "order_count", window: "7 days" } } },
        {
          name: "conversion_by_measure",
          type: "conversion",
          type_params: { conversion_type_params: { base_measure: "order_count", conversion_measure: { measure: "amount" } } },
        },
        { name: "conversion_by_metric", type: "conversion", base_metric: "orders", conversion_metric: { metric: "revenue" } },
        { name: "combined", type: "derived", input_metrics: [{ name: "revenue" }, { metric: "orders" }, "revenue"] },
      ],
    });
    const dependencies = (name) => project.metrics.find((metric) => metric.name === name).dependsOn;
    assert.deepEqual(dependencies("revenue"), ["semantic_model.analytics.orders_semantic"]);
    assert.deepEqual(dependencies("rolling"), ["semantic_model.analytics.orders_semantic"]);
    assert.deepEqual(dependencies("conversion_by_measure"), ["semantic_model.analytics.orders_semantic"]);
    assert.deepEqual(dependencies("conversion_by_metric"), ["metric.analytics.orders", "metric.analytics.revenue"]);
    assert.deepEqual(dependencies("combined"), ["metric.analytics.revenue", "metric.analytics.orders"]);
  }));

test("renders generic test configuration values and omits empty collections", async () => {
  await projectFixture(async ({ discover }) => {
    const model = (config) => ({ models: [{ name: "orders", columns: [{ name: "id", data_tests: [{ not_null: { config } }] }] }] });
    const configured = await discover(model({ limit: 10, store_failures: true, meta: { nested: [true, 2, null], owner: "finance" } }));
    const node = configured.nodes.find((entry) => entry.resourceType === "test");
    assert.ok(node);
    assert.match(node.rawCode, /limit=10/);
    assert.match(node.rawCode, /store_failures=true/);
    assert.match(node.rawCode, /"nested":\[true,2,none\]/);
    const aliases = await discover(model({ storeFailures: true, "fail-calc": "count(*)", warnIf: "> 1" }));
    const aliasNode = aliases.nodes.find((entry) => entry.resourceType === "test");
    assert.match(aliasNode.rawCode, /store_failures=true/);
    assert.match(aliasNode.rawCode, /fail_calc="count\(\*\)"/);
    assert.match(aliasNode.rawCode, /warn_if="> 1"/);
    const empty = await discover(model({ tags: [], meta: {} }));
    const emptyNode = empty.nodes.find((entry) => entry.resourceType === "test");
    assert.ok(emptyNode);
    assert.doesNotMatch(emptyNode.rawCode, /\b(?:tags|meta)=/);
  });
});

test("validates generic test arguments and configuration under strict parsing", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("dbt_project.yml", "name: analytics\nversion: '1.0'\nconfig-version: 2\nflags:\n  require_generic_test_arguments_property: true\n");
    const model = (testDefinition) => ({ models: [{ name: "orders", columns: [{ name: "id", data_tests: [testDefinition] }] }] });
    const valid = await discover(model({ accepted_values: { arguments: { values: [1, 2], quote: false }, config: { severity: "warn" }, name: "valid_ids" } }));
    const node = valid.nodes.find((entry) => entry.name === "valid_ids");
    assert.ok(node);
    assert.match(new TemplateRenderer({ discovered: valid }).render(node, node.rawCode).sql, /NOT IN \(1, 2\)/);
    for (const definition of [
      { not_null: { severity: "warn" } },
      { not_null: { unexpected: 1 } },
      { not_null: { arguments: [] } },
      { not_null: { config: [] } },
      { not_null: { name: " " } },
      { not_null: { description: 12 } },
      { not_null: { arguments: { extra: true } } },
      { accepted_values: { arguments: { values: [1], quote: "yes" } } },
      { accepted_values: { arguments: { values: [{}] } } },
      { relationships: { arguments: { field: "", to: "ref('report')" } } },
      { relationships: { arguments: { field: "id", to: "not a reference" } } },
    ]) {
      await assert.rejects(discover(model(definition)), { code: "INVALID_GENERIC_TEST" }, JSON.stringify(definition));
    }
    await assert.rejects(discover({ models: [{ name: "orders", columns: [{ name: "id", data_tests: ["not_null", "not_null"] }] }] }), {
      code: "DUPLICATE_GENERIC_TEST",
    });
  });
});

test("preserves legacy custom test arguments and validates test filters", async (t) => {
  t.mock.method(console, "warn", () => {});
  await projectFixture(async ({ write, discover }) => {
    await write("macros/custom.sql", "{% test custom(model, column_name, arguments) %}select 1{% endtest %}");
    const model = (definition) => ({ models: [{ name: "orders", columns: [{ name: "id", data_tests: [definition] }] }] });
    const discovered = await discover(model({ custom: { arguments: "legacy" } }));
    const node = discovered.nodes.find((entry) => entry.resourceType === "test");
    assert.match(node.rawCode, /arguments='legacy'/);
    await assert.rejects(discover(model({ not_null: { config: { where: 42 } } })), { code: "INVALID_GENERIC_TEST" });
    await assert.rejects(discover(model("missing_test")), { code: "UNSUPPORTED_GENERIC_TEST" });
  });
});

test("validates named and keyed generic test definitions", async () => {
  await projectFixture(async ({ discover }) => {
    const model = (definition) => ({ models: [{ name: "orders", columns: [{ name: "id", data_tests: [definition] }] }] });
    for (const definition of [
      { not_null: null, unique: null },
      { " ": null },
      { not_null: "invalid" },
      { not_null: [] },
      { test_name: "" },
      { test_name: 42 },
    ]) {
      await assert.rejects(discover(model(definition)), { code: "INVALID_GENERIC_TEST" }, JSON.stringify(definition));
    }
    await assert.rejects(discover(model({})), { code: "INVALID_PROPERTY_YAML" });
    const valid = await discover(model({ test_name: "not_null", name: "named_id_check" }));
    assert.ok(valid.nodes.some((node) => node.name === "named_id_check" && node.testMetadata?.name === "not_null"));
    await assert.rejects(discover({ models: [{ name: "orders", data_tests: ["not_null"] }] }), {
      code: "INVALID_GENERIC_TEST",
      message: /requires a column/,
    });
  });
});

test("renders accepted values as SQL literals with and without quoting", async () => {
  await projectFixture(async ({ discover }) => {
    const values = [null, true, false, 12, -2.5, "1e3", "false", "null"];
    const model = (quote, entries) => ({
      models: [
        { name: "orders", columns: [{ name: "id", data_tests: [{ accepted_values: { arguments: { values: entries, quote }, name: "accepted_ids" } }] }] },
      ],
    });
    const unquoted = await discover(model(false, values));
    const raw = unquoted.nodes.find((node) => node.name === "accepted_ids").rawCode;
    assert.match(raw, /SELECT DISTINCT .* AS value_field FROM/);
    assert.match(raw, /NOT IN \(NULL, TRUE, FALSE, 12, -2\.5, 1e3, FALSE, NULL\)/);
    const quoted = await discover(model(true, ["O'Brien", 42]));
    assert.match(quoted.nodes.find((node) => node.name === "accepted_ids").rawCode, /NOT IN \('O''Brien', '42'\)/);
    await assert.rejects(discover(model(false, ["not_a_literal"])), { code: "INVALID_GENERIC_TEST" });
  });
});

test("discovers semantic definitions embedded in model properties", async () => {
  await projectFixture(async ({ discover }) => {
    const model = {
      name: "orders",
      semantic_model: { name: "order_semantics", label: "Orders", meta: { owner: "finance" } },
      primary_entity: "order",
      agg_time_dimension: "ordered_at",
      columns: [
        { name: "id", entity: { type: "primary", name: "order" } },
        { name: "ordered_at", granularity: "day", dimension: { type: "time" } },
      ],
      derived_semantics: {
        entities: [{ name: "customer", type: "foreign", expr: "customer_id" }],
        dimensions: [{ name: "status", type: "categorical", expr: "status" }],
      },
      metrics: [{ name: "order_count", type: "simple", agg: "count", expr: "id" }],
    };
    const project = await discover({ models: [model] });
    const semantic = project.semanticModels.find((entry) => entry.name === "order_semantics");
    assert.equal(semantic.modelUniqueId, "model.analytics.orders");
    assert.deepEqual(
      semantic.entities.map((entry) => entry.name),
      ["order", "customer"],
    );
    assert.deepEqual(
      semantic.dimensions.map((entry) => entry.name),
      ["ordered_at", "status"],
    );
    assert.equal(project.metrics.find((entry) => entry.name === "order_count").semanticModelName, "order_semantics");
    for (const [overrides, code] of [
      [{ semantic_model: false }, "METRIC_WITHOUT_SEMANTIC_MODEL"],
      [{ agg_time_dimension: "missing" }, "INVALID_SEMANTIC_MODEL"],
      [{ columns: [{ name: "id", entity: { type: "unknown" } }] }, "INVALID_SEMANTIC_MODEL"],
      [{ derived_semantics: { dimensions: [{ name: "time", type: "time", expr: "created_at" }] } }, "INVALID_SEMANTIC_MODEL"],
      [{ metrics: [{ name: "bad", type: "simple", agg: "unknown" }] }, "INVALID_METRIC"],
    ]) {
      await assert.rejects(discover({ models: [{ ...model, ...overrides }] }), { code });
    }
  });
});

test("links derived metrics, disabled resources and qualified exposure references", async () => {
  await projectFixture(async ({ discover }) => {
    const semantic_models = [{ name: "orders_semantic", model: "ref('analytics', 'orders')", measures: [{ name: "orders_count", agg: "count", expr: "id" }] }];
    const metrics = [
      { name: "orders_count", type: "simple", type_params: { measure: { name: "orders_count" } } },
      { name: "rolling_count", type: "cumulative", type_params: { cumulative_type_params: { metric: { name: "orders_count" }, window: "7 days" } } },
      { name: "ratio", type: "derived", type_params: { expr: "rolling_count / analytics.orders_count + length('orders_count')" } },
      { name: "hidden", type: "simple", config: { enabled: false }, type_params: { measure: "orders_count" } },
      { name: "hidden_ratio", type: "ratio", type_params: { numerator: "hidden", denominator: "orders_count" } },
    ];
    const project = await discover({
      semantic_models,
      metrics,
      saved_queries: [{ name: "hidden_query", query_params: { metrics: ["hidden_ratio"] } }],
      sources: [{ name: "raw", tables: [{ name: "orders" }] }],
      exposures: [
        {
          name: "dashboard",
          type: "dashboard",
          owner: { email: ["finance@example.com"] },
          depends_on: ["ref('analytics', 'orders')", "source('raw', 'orders')", "metric('ratio', 'analytics')"],
        },
      ],
    });
    assert.deepEqual(
      new Set(project.metrics.find((metric) => metric.name === "ratio").dependsOn),
      new Set(["metric.analytics.rolling_count", "metric.analytics.orders_count"]),
    );
    assert.ok(project.disabledMetrics.some((metric) => metric.name === "hidden_ratio"));
    assert.ok(project.disabledSavedQueries.some((query) => query.name === "hidden_query"));
    assert.deepEqual(new Set(project.exposures[0].dependsOn), new Set(["model.analytics.orders", "source.analytics.raw.orders", "metric.analytics.ratio"]));
    for (const [extra, code] of [
      [{ metrics: [{ name: "bad", type: "simple", type_params: { measure: "missing" } }] }, "METRIC_MEASURE_NOT_FOUND"],
      [{ metrics: [{ name: "bad", type: "derived", type_params: { input_metrics: ["missing"] } }] }, "METRIC_DEPENDENCY_NOT_FOUND"],
      [{ metrics: [{ name: "bad", type: "cumulative", type_params: { window: "7 days" } }] }, "INVALID_METRIC"],
      [{ saved_queries: [{ name: "bad", query_params: { metrics: ["missing"] } }] }, "SAVED_QUERY_METRIC_NOT_FOUND"],
    ]) {
      await assert.rejects(discover({ semantic_models, ...extra }), { code });
    }
  });
});

test("resolves Jinja metric references and distinguishes disabled exposure dependencies", async () => {
  await projectFixture(async ({ discover }) => {
    const semantic_models = [{ name: "orders_semantic", model: "ref('orders')", measures: [{ name: "orders_count", agg: "count", expr: "id" }] }];
    const metrics = [
      { name: "orders_count", type: "simple", type_params: { measure: "orders_count" } },
      { name: "hidden", type: "simple", config: { enabled: false }, type_params: { measure: "orders_count" } },
      { name: "doubled", type: "derived", type_params: { expr: "{{ Metric('orders_count') }} * 2 + length('hidden')" } },
    ];
    const project = await discover({ semantic_models, metrics });
    assert.deepEqual(project.metrics.find((metric) => metric.name === "doubled").dependsOn, ["metric.analytics.orders_count"]);
    const exposure = { name: "dashboard", type: "dashboard", owner: { name: "Finance" } };
    for (const [reference, code] of [
      ["metric('hidden', 'analytics')", "EXPOSURE_METRIC_DISABLED"],
      ["metric('missing', 'analytics')", "EXPOSURE_METRIC_NOT_FOUND"],
    ]) {
      await assert.rejects(discover({ semantic_models, metrics, exposures: [{ ...exposure, depends_on: [reference] }] }), { code });
    }
  });
});

test("preserves semantic labels, configuration, and disabled embedded metrics", async () => {
  await projectFixture(async ({ discover }) => {
    const model = {
      name: "orders",
      tags: ["finance"],
      semantic_model: { name: "order_semantics", label: "Orders", primary_entity: "order", config: { meta: { owner: "team" } } },
      agg_time_dimension: "ordered_at",
      columns: [
        { name: "id", entity: { name: "order", type: "primary", label: "Order", role: "buyer", expr: "id" } },
        { name: "ordered_at", dimension: { type: "time", granularity: "day", is_partition: true, label: "Date" } },
        { name: "status", dimension: { type: "categorical", expr: "upper(status)" } },
      ],
      derived_semantics: {
        entities: [{ name: "customer", type: "foreign", expr: "customer_id", config: { meta: { owner: "sales" } } }],
        dimensions: [{ name: "month", type: "time", expr: "ordered_at", granularity: "month" }],
      },
      metrics: [{ name: "order_count", type: "simple", agg: "count", expr: "id", label: "Count", tags: ["daily"], config: { enabled: false } }],
    };
    const discovered = await discover({ models: [model] });
    const semantic = discovered.semanticModels.find((entry) => entry.name === "order_semantics");
    assert.equal(semantic.primaryEntity, "order");
    assert.equal(semantic.meta.owner, "team");
    assert.equal(semantic.dimensions.find((entry) => entry.name === "ordered_at").type_params.time_granularity, "day");
    assert.equal(semantic.dimensions.find((entry) => entry.name === "month").type_params.time_granularity, "month");
    assert.equal(semantic.entities.find((entry) => entry.name === "customer").config.meta.owner, "sales");
    assert.ok(discovered.disabledMetrics.some((entry) => entry.name === "order_count" && entry.label === "Count"));
    for (const derived_semantics of [
      { entities: [{ name: "customer", type: "invalid", expr: "customer_id" }] },
      { dimensions: [{ name: "broken", type: "categorical" }] },
      { dimensions: [{ name: "broken", type: "time", expr: "ordered_at" }] },
    ]) {
      await assert.rejects(discover({ models: [{ ...model, derived_semantics }] }), { code: "INVALID_SEMANTIC_MODEL" });
    }
  });
});

test("applies embedded metric settings and inherits semantic model visibility", async () => {
  await projectFixture(async ({ discover }) => {
    const model = {
      name: "orders",
      semantic_model: true,
      agg_time_dimension: "ordered_at",
      columns: [{ name: "ordered_at", dimension: { type: "time", granularity: "day" } }],
      metrics: [
        { name: "visible", type: "simple", agg: "count", expr: "id", enabled: true, group: "finance", meta: { owner: "finance" } },
        { name: "hidden", type: "simple", agg: "count", expr: "id", enabled: false },
      ],
    };
    const groups = [{ name: "finance", owner: { name: "Finance" } }];
    const active = await discover({ models: [model], groups });
    const visible = active.metrics.find((entry) => entry.name === "visible");
    assert.equal(visible.config.group, "finance");
    assert.equal(visible.meta.owner, "finance");
    assert.ok(active.disabledMetrics.some((entry) => entry.name === "hidden"));

    const disabled = await discover({ models: [{ ...model, semantic_model: { enabled: false } }], groups });
    assert.deepEqual(disabled.disabledMetrics.map((entry) => entry.name).sort(), ["hidden", "visible"]);
    assert.equal(disabled.metrics.length, 0);
  });
});

test("resolves semantic models against explicit and latest model versions", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/customer_v1.sql", "select 1 as id");
    await write("models/customer_v2.sql", "select 2 as id");
    const models = [{ name: "customer", latest_version: 2, versions: [{ v: 1 }, { v: 2 }] }];
    const semantic_models = [
      { name: "customer_old", model: "ref('customer', version=1)", measures: [{ name: "old_count", agg: "count" }] },
      { name: "customer_current", model: "ref('customer')", measures: [{ name: "current_count", agg: "count" }] },
    ];
    const result = await discover({ models, semantic_models });
    assert.equal(result.semanticModels.find((model) => model.name === "customer_old").modelUniqueId, "model.analytics.customer.v1");
    assert.equal(result.semanticModels.find((model) => model.name === "customer_current").modelUniqueId, "model.analytics.customer.v2");
    await assert.rejects(discover({ models, semantic_models: [{ name: "missing", model: "ref('customer', version=9)" }] }), {
      code: "SEMANTIC_MODEL_MODEL_NOT_FOUND",
    });
  });
});

test("validates group references on models and semantic resources", async () => {
  await projectFixture(async ({ discover }) => {
    const groups = [{ name: "finance", owner: { name: "Finance" } }];
    const semantic_models = [{ name: "orders_semantic", model: "ref('orders')", measures: [{ name: "count_orders", agg: "count" }] }];
    const result = await discover({ groups, semantic_models, models: [{ name: "orders", config: { access: "private", group: "finance" } }] });
    assert.equal(result.nodes.find((node) => node.name === "orders").groupUniqueId, "group.analytics.finance");
    for (const properties of [
      { models: [{ name: "orders", config: { group: "missing" } }] },
      { semantic_models: [{ ...semantic_models[0], config: { group: "missing" } }] },
    ]) {
      await assert.rejects(discover({ groups, ...properties }), { code: "GROUP_NOT_FOUND" });
    }
  });
});

test("validates semantic model references and group names", async () => {
  await projectFixture(async ({ discover }) => {
    const semantic = { name: "orders_semantic", measures: [{ name: "order_count", agg: "count" }] };
    for (const model of [undefined, null, 42, ["orders"], "ref('orders'", "source('raw', 'orders')", "ref('orders', version=unknown)"]) {
      await assert.rejects(discover({ semantic_models: [{ ...semantic, model }] }), {
        code: "INVALID_SEMANTIC_MODEL",
      });
    }
    for (const model of ["orders", "ref('orders')", "ref('analytics', 'orders')"]) {
      const discovered = await discover({ semantic_models: [{ ...semantic, model }] });
      assert.equal(discovered.semanticModels[0].modelUniqueId, "model.analytics.orders", model);
    }
    for (const group of ["", 42, ["finance"]]) {
      await assert.rejects(discover({ models: [{ name: "orders", config: { group } }] }), { code: "INVALID_GROUP_REFERENCE" });
      await assert.rejects(discover({ semantic_models: [{ ...semantic, model: "ref('orders')", config: { group } }] }), {
        code: "INVALID_GROUP_REFERENCE",
      });
    }
  });
});

test("preserves version-specific descriptions, access, tags, constraints, and metadata", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/customer_v1.sql", "select 1 as id");
    await write("models/customer_v2.sql", "select 2 as id");
    const model = {
      name: "customer",
      description: "Customer records",
      latest_version: 2,
      versions: [
        {
          v: 1,
          description: "{{ doc('order_info') }}",
          access: "public",
          tags: ["legacy"],
          constraints: [{ type: "unique", columns: ["id"] }],
          config: { meta: { owner: "finance" } },
        },
        { v: 2 },
      ],
    };
    const project = await discover({ models: [model] });
    const legacy = project.nodes.find((node) => node.name === "customer" && node.version === 1);
    const current = project.nodes.find((node) => node.name === "customer" && node.version === 2);
    assert.equal(legacy.description, "Order details");
    assert.equal(legacy.config.access, "public");
    assert.ok(legacy.tags.includes("legacy"));
    assert.deepEqual(legacy.constraints[0].columns, ["id"]);
    assert.deepEqual(legacy.config.meta, { owner: "finance" });
    assert.equal(current.description, "Customer records");
    await assert.rejects(discover({ models: [{ ...model, versions: [{ v: 1, constraints: [{ type: "check" }] }, { v: 2 }] }] }), {
      code: "INVALID_PROPERTY_YAML",
    });
  });
});

test("serializes disabled resources and function metadata in the manifest", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("functions/double_value.sql", "x * 2");
    await write(
      "functions/properties.yml",
      stringify({
        version: 2,
        functions: [
          {
            name: "double_value",
            arguments: [{ name: "x", data_type: "INTEGER" }],
            returns: { data_type: "INTEGER" },
            config: { enabled: false },
          },
        ],
      }),
    );
    const discovered = await discover({
      semantic_models: [{ name: "hidden_orders", model: "ref('orders')", config: { enabled: false }, measures: [{ name: "count_orders", agg: "count" }] }],
      metrics: [{ name: "hidden_count", type: "simple", config: { enabled: false }, type_params: { measure: "count_orders" } }],
      saved_queries: [{ name: "hidden_query", config: { enabled: false }, query_params: { metrics: ["hidden_count"] } }],
      exposures: [{ name: "hidden_dashboard", type: "dashboard", owner: { name: "Finance" }, config: { enabled: false }, depends_on: ["ref('orders')"] }],
    });
    const manifest = buildManifest(discovered);
    for (const id of [
      "function.analytics.double_value",
      "semantic_model.analytics.hidden_orders",
      "metric.analytics.hidden_count",
      "saved_query.analytics.hidden_query",
      "exposure.analytics.hidden_dashboard",
    ]) {
      assert.equal(manifest.disabled[id]?.length, 1, id);
    }
    assert.equal(manifest.disabled["function.analytics.double_value"][0].returns.data_type, "INTEGER");
    assert.equal(manifest.disabled["exposure.analytics.hidden_dashboard"][0].type, "dashboard");
  });
});

test("serializes manifest defaults when optional resource metadata is absent", () =>
  projectFixture(async ({ discover }) => {
    const discovered = await discover({});
    const node = discovered.nodes.find((entry) => entry.uniqueId === "model.analytics.orders");
    assert.ok(node);
    node.adapter = undefined;
    node.canonicalRelationAdapter = undefined;
    node.database = undefined;
    node.schema = undefined;
    node.config = {};
    node.columns = [{ name: "id" }];
    node.refs = [["orders", undefined, undefined]];
    node.sources = [];
    node.dependsOn = [];
    node.compiledCode = undefined;
    node.buildPath = undefined;
    node.version = undefined;

    const manifest = buildManifest(discovered, { adapterType: "duckdb" });
    const serialized = manifest.nodes[node.uniqueId];
    assert.equal(serialized.adapter, undefined);
    assert.equal(serialized.database, undefined);
    assert.equal(serialized.config.enabled, true);
    assert.equal(serialized.config.materialized, "view");
    assert.equal(serialized.config.incremental_strategy, null);
    assert.deepEqual(serialized.config.persist_docs, { relation: false, columns: false });
    assert.deepEqual(serialized.columns.id.meta, {});
    assert.equal(serialized.columns.id.description, "");
    assert.equal(serialized.columns.id.quote, null);
    assert.deepEqual(serialized.refs, [{ name: "orders", version: null }]);
    assert.equal(serialized.compiled, false);
    assert.equal(serialized.compiled_code, null);
    assert.deepEqual(serialized.depends_on.functions, []);
  }));

test("records function references separately from model dependencies in manifests", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("functions/double_value.sql", "x * 2");
    await write(
      "functions/properties.yml",
      stringify({
        version: 2,
        functions: [{ name: "double_value", arguments: [{ name: "x", data_type: "INTEGER" }], returns: { data_type: "INTEGER" } }],
      }),
    );
    await write("models/report.sql", "select {{ function('double_value') }}(id) from {{ ref('orders') }}");
    const discovered = await discover({});
    const reportNode = discovered.nodes.find((node) => node.uniqueId === "model.analytics.report");
    new TemplateRenderer({ discovered }).render(reportNode, reportNode.rawCode);
    const manifest = buildManifest(discovered);
    const report = manifest.nodes["model.analytics.report"];
    assert.deepEqual(report.depends_on.functions, ["function.analytics.double_value"]);
    assert.deepEqual(report.depends_on.nodes, ["model.analytics.orders"]);
    assert.deepEqual(report.functions, ["function.analytics.double_value"]);
  });
});

test("serializes function dependencies separately from resource dependencies", () =>
  projectFixture(async ({ write, discover }) => {
    await write("functions/double_value.sql", "x * 2");
    await write("functions/wrapped_value.sql", "{{ function('double_value') }}(x) + 1");
    await write(
      "functions/properties.yml",
      stringify({
        version: 2,
        functions: ["double_value", "wrapped_value"].map((name) => ({
          name,
          arguments: [{ name: "x", data_type: "INTEGER" }],
          returns: { data_type: "INTEGER" },
        })),
      }),
    );
    const discovered = await discover({});
    const wrapper = discovered.nodes.find((node) => node.uniqueId === "function.analytics.wrapped_value");
    new TemplateRenderer({ discovered }).render(wrapper, wrapper.rawCode);
    const serialized = buildManifest(discovered).functions[wrapper.uniqueId];
    assert.deepEqual(serialized.depends_on.functions, ["function.analytics.double_value"]);
    assert.deepEqual(serialized.depends_on.nodes, []);
  }));

test("chooses latest model versions using numeric and lexical ordering", async () => {
  await projectFixture(async ({ write, discover }) => {
    for (const file of ["numeric_one", "numeric_two", "numeric_ten", "lexical_alpha", "lexical_zeta"]) {
      await write(`models/${file}.sql`, "select 1 as id");
    }
    const models = [
      {
        name: "numeric",
        versions: [
          { v: "10", defined_in: "numeric_ten" },
          { v: "2", defined_in: "numeric_two" },
          { v: "1", defined_in: "numeric_one" },
        ],
      },
      {
        name: "lexical",
        versions: [
          { v: "zeta", defined_in: "lexical_zeta" },
          { v: "alpha", defined_in: "lexical_alpha" },
        ],
      },
    ];
    const result = await discover({ models });
    const numeric = result.nodes.find((node) => node.name === "numeric" && String(node.version) === "10");
    const lexical = result.nodes.find((node) => node.name === "lexical" && node.version === "zeta");
    assert.equal(String(numeric.latestVersion), "10");
    assert.equal(numeric.versionOrder, "numeric");
    assert.equal(lexical.latestVersion, "zeta");
    assert.equal(lexical.versionOrder, "lexical");
  });
});

test("validates embedded semantic dimensions and preserves their descriptions", async () => {
  await projectFixture(async ({ discover }) => {
    const model = {
      name: "orders",
      semantic_model: { enabled: false, agg_time_dimension: "ordered_at", label: "Orders" },
      columns: [
        { name: "id", entity: { type: "primary", description: "Order identifier" } },
        { name: "ordered_at", dimension: { type: "time", granularity: "day", description: "Order date" } },
      ],
      metrics: [{ name: "order_count", type: "simple", agg: "count", description: "Number of orders" }],
    };
    const project = await discover({ models: [model] });
    const semantic = project.disabledSemanticModels.find((entry) => entry.name === "orders");
    assert.equal(semantic.aggTimeDimension, "ordered_at");
    assert.equal(semantic.entities[0].description, "Order identifier");
    assert.equal(semantic.dimensions[0].description, "Order date");
    assert.ok(project.disabledMetrics.some((entry) => entry.name === "order_count" && entry.description === "Number of orders"));
    for (const [overrides, code] of [
      [{ semantic_model: "yes" }, "INVALID_SEMANTIC_MODEL"],
      [{ columns: [{ name: "date", dimension: { type: "number" } }] }, "INVALID_SEMANTIC_MODEL"],
      [{ columns: [{ name: "date", dimension: { type: "time" } }] }, "INVALID_SEMANTIC_MODEL"],
      [{ metrics: [{ name: "bad", type: "unknown" }] }, "INVALID_METRIC"],
      [{ metrics: [{ type: "simple", agg: "count" }] }, "INVALID_METRIC"],
    ]) {
      await assert.rejects(discover({ models: [{ ...model, ...overrides }] }), { code });
    }
  });
});

test("resolves qualified package resources and reports ambiguous references", async () => {
  await projectFixture(async ({ write, discover }) => {
    for (const name of ["alpha", "beta"]) {
      const root = `dbt_packages/${name}`;
      await write(`${root}/dbt_project.yml`, `name: ${name}\nversion: '1.0'\nconfig-version: 2\n`);
      await write(`${root}/models/shared.sql`, "select 1 as id");
      await write(
        `${root}/models/properties.yml`,
        stringify({
          version: 2,
          sources: [{ name: "raw", tables: [{ name: "shared" }] }],
          semantic_models: [{ name: "shared_semantic", model: "ref('shared')", measures: [{ name: "shared_count", agg: "count", expr: "id" }] }],
          metrics: [{ name: "volume", type: "simple", type_params: { measure: "shared_count" } }],
        }),
      );
    }
    const exposure = (dependency) => ({
      exposures: [{ name: "dashboard", type: "dashboard", owner: { name: "Finance" }, depends_on: [dependency] }],
    });
    for (const [properties, code] of [
      [exposure("ref('shared')"), "EXPOSURE_REF_AMBIGUOUS"],
      [exposure("source('raw', 'shared')"), "EXPOSURE_SOURCE_AMBIGUOUS"],
      [exposure("metric('volume')"), "EXPOSURE_METRIC_AMBIGUOUS"],
      [{ metrics: [{ name: "ambiguous", type: "simple", type_params: { measure: "shared_count" } }] }, "METRIC_MEASURE_AMBIGUOUS"],
      [{ saved_queries: [{ name: "ambiguous", query_params: { metrics: ["volume"] } }] }, "SAVED_QUERY_METRIC_AMBIGUOUS"],
    ]) {
      await assert.rejects(discover(properties, { noParallel: true }), { code }, JSON.stringify(properties));
    }
    const result = await discover(
      {
        exposures: [{ name: "dashboard", type: "dashboard", owner: { name: "Finance" }, depends_on: ["ref('alpha', 'shared')", "metric('volume', 'beta')"] }],
        saved_queries: [{ name: "qualified", query_params: { metrics: ["alpha.volume", "beta.volume"] } }],
      },
      { noParallel: true },
    );
    assert.deepEqual(new Set(result.exposures[0].dependsOn), new Set(["model.alpha.shared", "metric.beta.volume"]));
    assert.deepEqual(new Set(result.savedQueries[0].dependsOn), new Set(["metric.alpha.volume", "metric.beta.volume"]));
  });
});

test("rejects exposure refs that match more than one refable resource in a package", () =>
  projectFixture(async ({ write, discover }) => {
    await write("analyses/orders.sql", "select * from {{ ref('orders') }}");
    await assert.rejects(discover({ exposures: [{ name: "dashboard", type: "dashboard", owner: { name: "Analytics" }, depends_on: ["ref('orders')"] }] }), {
      code: "EXPOSURE_REF_AMBIGUOUS",
    });
  }));

test("serializes source references, column options, and unrendered configuration", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/report.sql", "select * from {{ source('raw', 'orders') }}");
    const discovered = await discover({
      models: [
        {
          name: "report",
          config: { static_analysis_config: { schema_origin: "local" }, sync: { schema_refresh_interval: "1d" } },
          columns: [{ name: "id", data_type: "UInt64", codec: "ZSTD(1)", ttl: "created_at + INTERVAL 1 DAY" }],
        },
      ],
      sources: [{ name: "raw", schema: "raw_data", tables: [{ name: "orders" }] }],
      exposures: [{ name: "dashboard", type: "dashboard", owner: { name: "Finance" }, depends_on: ["source('raw', 'orders')"] }],
    });
    const report = discovered.nodes.find((node) => node.name === "report");
    const rendered = new TemplateRenderer({ discovered }).render(report, report.rawCode);
    report.sources = rendered.sources;
    const manifest = buildManifest(discovered);
    const serialized = manifest.nodes[report.uniqueId];
    assert.deepEqual(serialized.sources, [["raw", "orders"]]);
    assert.equal(serialized.columns.id.codec, "ZSTD(1)");
    assert.equal(serialized.columns.id.ttl, "created_at + INTERVAL 1 DAY");
    assert.deepEqual(serialized.unrendered_config.static_analysis_config, { schema_origin: "local" });
    assert.deepEqual(manifest.exposures["exposure.analytics.dashboard"].sources, [["raw", "orders"]]);
  });
});

test("inherits schema refresh settings across projects and resource overrides", () =>
  projectFixture(async ({ write, discover }) => {
    await write("dbt_project.yml", "name: analytics\nversion: '1.0'\nconfig-version: 2\nsync: {schema_refresh_interval: 12h}\n");
    for (const [name, sync] of [
      ["finance", "sync: {schema_refresh_interval: 1h}\n"],
      ["sales", ""],
    ]) {
      await write(`dbt_packages/${name}/dbt_project.yml`, `name: ${name}\nversion: '1.0'\nconfig-version: 2\n${sync}`);
      await write(`dbt_packages/${name}/models/orders.sql`, "select 1 as id");
      await write(`dbt_packages/${name}/snapshots/history.sql`, "{% snapshot history %}select 1 as id{% endsnapshot %}");
      await write(
        `dbt_packages/${name}/models/properties.yml`,
        stringify({
          version: 2,
          sources: [{ name: "raw", tables: [{ name: "orders" }, { name: "events", config: { sync: { schema_refresh_interval: "30m" } } }] }],
        }),
      );
    }
    const result = await discover({ models: [{ name: "report", config: { sync: { schema_refresh_interval: "2h" } } }] });
    const interval = (resource) => resource.config.sync?.schema_refresh_interval;
    const node = (id) => result.nodes.find((resource) => resource.uniqueId === id);
    const source = (id) => result.sources.find((resource) => resource.uniqueId === id);
    assert.equal(interval(node("model.analytics.orders")), "12h");
    assert.equal(interval(node("model.analytics.report")), "2h");
    for (const [name, expected] of [
      ["finance", "1h"],
      ["sales", "12h"],
    ]) {
      assert.equal(interval(node(`model.${name}.orders`)), expected);
      assert.equal(interval(node(`snapshot.${name}.history`)), expected);
      assert.equal(interval(source(`source.${name}.raw.orders`)), expected);
      assert.equal(interval(source(`source.${name}.raw.events`)), "30m");
    }
  }));

test("resolves macro dependencies in the current package and the root package", async () => {
  await projectFixture(async ({ discover }) => {
    const discovered = await discover({});
    const original = discovered.macroFiles[0];
    discovered.macroFiles.push(
      { ...original, packageName: "other", source: "{% macro label(value) %}other{% endmacro %}" },
      {
        ...original,
        packageName: "other",
        source: "{% macro use_local() %}{{ label('x') }}{% endmacro %}",
      },
      {
        ...original,
        packageName: "third",
        source: "{% macro use_root() %}{{ label('x') }}{{ other.label('x') }}{% endmacro %}",
      },
    );
    const manifest = buildManifest(discovered);
    assert.deepEqual(manifest.macros["macro.other.use_local"].depends_on.macros, ["macro.other.label"]);
    assert.deepEqual(new Set(manifest.macros["macro.third.use_root"].depends_on.macros), new Set(["macro.analytics.label", "macro.other.label"]));
  });
});

test("validates resource metadata at discovery boundaries", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/customer_v1.sql", "select 1 as id");
    await write("seeds/regions.csv", "id\n1\n");
    const cases = [
      [{ models: [{ name: "customer", versions: [{ v: 1, deprecation_date: 42 }] }] }, "INVALID_MODEL_VERSION"],
      [{ models: [{ name: "orders", deprecation_date: false }] }, "INVALID_MODEL_VERSION"],
      [{ unit_tests: [{ name: "bad", model: "orders", versions: { include: [null] }, expect: {} }] }, "INVALID_UNIT_TEST"],
      [{ unit_tests: [{ name: "bad", model: "orders", versions: { exclude: "1" }, expect: {} }] }, "INVALID_UNIT_TEST"],
      [{ seeds: [{ name: "regions", config: { static_analysis_config: { schema_origin: "local" } } }] }, "INVALID_SCHEMA_ORIGIN"],
      [{ saved_queries: [{ name: "report", query_params: { metrics: ["revenue"] }, config: { export_as: "ephemeral" } }] }, "INVALID_SAVED_QUERY"],
    ];
    for (const [properties, code] of cases) {
      await assert.rejects(discover(properties), { code }, JSON.stringify(properties));
    }
    await write("functions/double_value.sql", "x * 2");
    for (const defaultValue of [null, [], {}]) {
      await write(
        "functions/properties.yml",
        stringify({
          version: 2,
          functions: [
            {
              name: "double_value",
              arguments: [{ name: "x", data_type: "INTEGER", default_value: defaultValue }],
              returns: { data_type: "INTEGER" },
            },
          ],
        }),
      );
      await assert.rejects(discover({}), { code: "INVALID_FUNCTION" });
    }
  });
});

test("restores adapter quoting after manifest relation rendering fails", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("functions/double_value.sql", "x * 2");
    await write(
      "functions/properties.yml",
      stringify({
        version: 2,
        functions: [
          {
            name: "double_value",
            arguments: [{ name: "x", data_type: "INTEGER" }],
            returns: { data_type: "INTEGER" },
            config: { quoting: { identifier: false } },
          },
        ],
      }),
    );
    const discovered = await discover({});
    const policies = [];
    const adapter = {
      type: "duckdb",
      setProjectQuotingPolicy: (policy) => policies.push({ ...policy }),
      renderRelation: ({ identifier }) => {
        if (identifier !== "double_value") {
          return identifier;
        }
        throw new Error("relation rendering failed");
      },
    };
    assert.throws(() => buildManifest(discovered, { adapter }), /relation rendering failed/);
    assert.ok(policies.length >= 3);
    assert.equal(policies.at(-2).identifier, false);
    assert.deepEqual(policies.at(-1), policies[0]);
  });
});

test("validates owner fields and exposure dependency literals", async () => {
  await projectFixture(async ({ discover }) => {
    const exposure = { name: "dashboard", type: "dashboard", owner: { name: "Finance" } };
    for (const owner of [{ name: 3 }, { email: 3 }, { email: ["a@example.com", 4] }, { email: [" "] }]) {
      await assert.rejects(discover({ exposures: [{ ...exposure, owner }] }), { code: "INVALID_EXPOSURE" });
      await assert.rejects(discover({ groups: [{ name: "finance", owner }] }), { code: "INVALID_GROUP" });
    }
    for (const dependency of [4, "orders", "ref(variable)", "ref('orders', unexpected=1)", "source('raw', 3)", "metric(3)"]) {
      await assert.rejects(discover({ exposures: [{ ...exposure, depends_on: [dependency] }] }), { code: "INVALID_EXPOSURE_DEPENDENCY" });
    }
    const result = await discover({ exposures: [{ ...exposure, owner: { email: ["finance@example.com"] }, depends_on: ["ref('orders')"] }] });
    assert.equal(result.exposures[0].name, "dashboard");
  });
});

test("validates configured resource paths and plus-prefixed directories", async () => {
  await projectFixture(async ({ write, discover }) => {
    const config = { name: "analytics", version: "1.0", "config-version": 2 };
    await write("dbt_project.yml", stringify({ ...config, models: { analytics: { missing: { "+materialized": "table" } } } }));
    await assert.rejects(discover({}), { code: "UNUSED_CONFIG_PATH", message: /models\.analytics\.missing/ });

    await write("models/+legacy/orders_legacy.sql", "select 1 as id");
    await write(
      "dbt_project.yml",
      stringify({
        ...config,
        flags: { require_resource_names_without_plus_prefix: true },
        models: { analytics: { "+legacy": { "+materialized": "table" } } },
      }),
    );
    await assert.rejects(discover({}), { code: "INVALID_RESOURCE_PATH" });
    await write("dbt_project.yml", stringify({ ...config, models: { analytics: { "+legacy": { "+materialized": "table" } } } }));
    const project = await discover({});
    assert.equal(project.nodes.find((node) => node.name === "orders_legacy").config.materialized, "table");
  });
});

test("normalizes declared legacy time spine columns and merges versioned column tests", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/metricflow_time_spine.sql", "select 1 as date_day, 2 as fiscal_week");
    await write("models/customer_v1.sql", "select 1 as id");
    const project = await discover({
      models: [
        { name: "metricflow_time_spine", columns: [{ name: "date_day", granularity: "week" }, { name: "fiscal_week" }] },
        {
          name: "customer",
          columns: [{ name: "id", description: "Customer ID", data_tests: ["unique"] }],
          versions: [{ v: 1, columns: [{ include: "*" }, { name: "id", data_tests: ["unique", "not_null"] }] }],
        },
      ],
    });
    const spine = project.nodes.find((node) => node.name === "metricflow_time_spine");
    assert.equal(spine.columns[0].granularity, "day");
    assert.equal(spine.columns[1].name, "fiscal_week");
    const customer = project.nodes.find((node) => node.name === "customer");
    assert.equal(customer.columns[0].description, "Customer ID");
    assert.equal(customer.columns[0].tests.length, 2);
  });
});

test("resolves package groups before root groups for models and semantic resources", async () => {
  await projectFixture(async ({ root, write, discover }) => {
    for (const name of ["alpha", "beta"]) {
      const prefix = `dbt_packages/${name}`;
      await write(`${prefix}/dbt_project.yml`, `name: ${name}\nversion: '1.0'\nconfig-version: 2\n`);
      await write(`${prefix}/models/orders.sql`, "select 1 as id");
      await write(
        `${prefix}/models/properties.yml`,
        stringify({
          version: 2,
          ...(name === "alpha" ? { groups: [{ name: "finance", owner: { name: "Alpha" } }] } : {}),
          models: [{ name: "orders", config: { group: "finance" } }],
          semantic_models: [{ name: "orders_semantic", model: "ref('orders')", config: { group: "finance" } }],
        }),
      );
    }
    const result = await discover({ groups: [{ name: "finance", owner: { name: "Root" } }] }, { noParallel: true });
    assert.equal(result.nodes.find((node) => node.uniqueId === "model.alpha.orders").groupUniqueId, "group.alpha.finance");
    assert.equal(result.nodes.find((node) => node.uniqueId === "model.beta.orders").groupUniqueId, "group.analytics.finance");
    assert.equal(result.semanticModels.find((model) => model.packageName === "alpha").config.group, "finance");
    assert.equal(result.semanticModels.find((model) => model.packageName === "beta").config.group, "finance");
    const project = await loadProject(root);
    assert.equal(getProjectConfiguration(project.config), project.config.raw);
  });
});

test("disables saved queries that reference disabled metrics", async () => {
  await projectFixture(async ({ discover }) => {
    const semantic_models = [{ name: "orders_semantic", model: "ref('orders')", measures: [{ name: "order_count", agg: "count" }] }];
    const metrics = [{ name: "hidden", type: "simple", config: { enabled: false }, type_params: { measure: "order_count" } }];
    for (const reference of ["hidden", "analytics.hidden"]) {
      const result = await discover({ semantic_models, metrics, saved_queries: [{ name: "report", query_params: { metrics: [reference] } }] });
      assert.equal(result.savedQueries.length, 0);
      assert.deepEqual(result.disabledSavedQueries[0].dependsOn, ["metric.analytics.hidden"]);
    }
    await assert.rejects(discover({ semantic_models, metrics, saved_queries: [{ name: "report", query_params: { metrics: ["other.hidden"] } }] }), {
      code: "SAVED_QUERY_METRIC_NOT_FOUND",
    });
  });
});

test("merges inherited documentation and scalar tags for embedded semantic resources", () =>
  projectFixture(async ({ write, discover }) => {
    await write(
      "dbt_project.yml",
      stringify({
        name: "analytics",
        version: "1.0",
        "config-version": 2,
        models: {
          analytics: {
            "+docs": { show: true, node_color: "blue" },
            "+tags": "root",
            "+meta": { team: "root" },
            finance: { "+docs": { show: false }, "+tags": ["finance", "root"], "+meta": { owner: "finance" } },
          },
        },
      }),
    );
    await write("models/finance/finance_orders.sql", "select 1 as id, current_timestamp as ordered_at");
    await write(
      "models/finance/properties.yml",
      stringify({
        version: 2,
        groups: [{ name: "finance", owner: { name: "Finance" } }],
        models: [
          {
            name: "finance_orders",
            config: { docs: { node_color: "red" }, tags: "model", meta: { tier: 1 } },
            tags: "property",
            semantic_model: { name: "orders_semantic", group: "finance", meta: { source: "model" } },
            agg_time_dimension: "ordered_at",
            columns: [{ name: "ordered_at", dimension: { type: "time", granularity: "day" } }],
            metrics: [
              {
                name: "order_count",
                type: "simple",
                agg: "count",
                expr: "id",
                group: "finance",
                meta: { owner: "finance" },
                tags: "daily",
                config: { tags: "metric", meta: { priority: 1 } },
              },
            ],
          },
        ],
      }),
    );
    const discovered = await discover({});
    const model = discovered.nodes.find((node) => node.uniqueId === "model.analytics.finance_orders");
    assert.deepEqual(model.fqn, ["analytics", "finance", "finance_orders"]);
    assert.deepEqual(model.config.docs, { show: false, node_color: "red" });
    assert.deepEqual(model.config.meta, { team: "root", owner: "finance", tier: 1 });
    assert.deepEqual(model.tags, ["root", "finance", "model", "property"]);
    const semantic = discovered.semanticModels.find((entry) => entry.name === "orders_semantic");
    assert.equal(semantic.config.group, "finance");
    assert.deepEqual(semantic.meta, { source: "model" });
    const metric = discovered.metrics.find((entry) => entry.name === "order_count");
    assert.equal(metric.config.group, "finance");
    assert.deepEqual(metric.tags, ["property", "daily", "metric"]);
    assert.deepEqual(metric.meta, { owner: "finance", priority: 1 });
  }));

test("skips missing and non-directory resource paths and reserved folders", () =>
  projectFixture(async ({ write, discover }) => {
    await write("dbt_project.yml", "name: analytics\nversion: '1.0'\nconfig-version: 2\nmodel-paths: [models, README.md, missing]\n");
    await write("README.md", "Project notes");
    for (const file of ["models/.hidden.sql", "models/node_modules/ignored.sql", "models/target/ignored.sql", "models/dbt_packages/ignored.sql"]) {
      await write(file, "select 1 as id");
    }
    const discovered = await discover({});
    assert.deepEqual(
      discovered.nodes
        .filter((node) => node.resourceType === "model")
        .map((node) => node.name)
        .sort(),
      ["orders", "report"],
    );
  }));

test("keeps resource folders named after configuration keys out of model settings", () =>
  projectFixture(async ({ write, discover }) => {
    await write(
      "dbt_project.yml",
      stringify({
        name: "analytics",
        version: "1.0",
        "config-version": 2,
        models: {
          analytics: {
            "+schema": "base",
            "+docs": { show: true, node_color: "blue" },
            schema: { "+materialized": "table", "+docs": { show: false } },
            docs: { "+materialized": "table", "+docs": { show: false } },
            finance: { "+schema": "finance", docs: { show: false }, meta: { owner: "finance", tags: ["internal"] } },
          },
        },
      }),
    );
    await write("models/schema/schema_orders.sql", "select 1 as id");
    await write("models/docs/docs_orders.sql", "select 3 as id");
    await write("models/finance/docs.sql", "select 4 as id");
    await write("models/finance/meta.sql", "select 5 as id");
    await write("models/finance/finance_orders.sql", "select 2 as id");
    const discovered = await discover({});
    const schemaModel = discovered.nodes.find((node) => node.name === "schema_orders");
    const financeModel = discovered.nodes.find((node) => node.name === "finance_orders");
    const docsModel = discovered.nodes.find((node) => node.name === "docs_orders");
    const namedDocsModel = discovered.nodes.find((node) => node.name === "docs");
    const namedMetaModel = discovered.nodes.find((node) => node.name === "meta");
    assert.equal(schemaModel.schema, "base");
    assert.equal(schemaModel.config.materialized, "table");
    assert.deepEqual(schemaModel.config.docs, { show: false, node_color: "blue" });
    assert.equal(schemaModel.unrenderedConfig.schema, "base");
    assert.equal(financeModel.schema, "finance");
    assert.deepEqual(financeModel.config.docs, { show: false, node_color: "blue" });
    assert.equal(financeModel.config.finance, undefined);
    assert.equal(financeModel.unrenderedConfig.finance, undefined);
    assert.equal(docsModel.config.materialized, "table");
    assert.deepEqual(docsModel.config.docs, { show: false, node_color: "blue" });
    assert.deepEqual(namedDocsModel.config.docs, { show: false, node_color: "blue" });
    assert.deepEqual(namedMetaModel.config.meta, { owner: "finance", tags: ["internal"] });
  }));

test("validates constraint fields and preserves column metadata", async () => {
  await projectFixture(async ({ discover }) => {
    for (const constraints of [
      { type: "unique" },
      [{ type: "unique", name: 4 }],
      [{ type: "check", expression: 4 }],
      [{ type: "foreign_key", to: 4 }],
      [{ type: "unique", columns: ["id", " "] }],
      [{ type: "foreign_key", to: "ref('report')", to_columns: [null] }],
      [{ type: "unique", warn_unenforced: "false" }],
    ]) {
      await assert.rejects(discover({ models: [{ name: "orders", constraints }] }), { code: "INVALID_PROPERTY_YAML" });
    }
    const discovered = await discover({
      models: [
        {
          name: "orders",
          constraints: [{ type: "unique", name: "orders_id", columns: ["id"], warn_unenforced: false }],
          columns: [
            {
              name: "id",
              data_type: "BIGINT",
              quote: true,
              granularity: "day",
              config: { meta: { owner: "finance" } },
              constraints: [{ type: "not_null" }],
            },
          ],
        },
      ],
    });
    const orders = discovered.nodes.find((node) => node.name === "orders");
    assert.equal(orders.columns[0].quote, true);
    assert.equal(orders.columns[0].granularity, "day");
    assert.deepEqual(orders.columns[0].meta, { owner: "finance" });
    assert.deepEqual(orders.constraints[0].columns, ["id"]);
    assert.equal(orders.constraints[0].warn_unenforced, false);
  });
});

test("builds semantic manifests when referenced models and optional export settings are unavailable", async () => {
  await projectFixture(async ({ discover }) => {
    const discovered = await discover({});
    const manifest = buildManifest(discovered, { adapterType: "duckdb" });
    const stored = {
      ...manifest,
      metadata: { ...manifest.metadata, adapter_type: undefined },
      semantic_models: {
        "semantic_model.analytics.missing": { name: "missing", model: "model.analytics.removed" },
      },
      metrics: {
        "metric.analytics.count": { name: "count", type: "simple" },
      },
      saved_queries: {
        "saved_query.analytics.old": { name: "old" },
        "saved_query.analytics.report": {
          name: "report",
          config: { export_as: "table", schema: "reports" },
          exports: [
            { name: "inherited" },
            { name: "custom", config: { export_as: "view", schema_name: "finance", alias: "daily" } },
            { name: "legacy", config: { schema: "legacy" } },
          ],
        },
      },
    };
    const semantic = buildSemanticManifest(discovered, stored);
    assert.equal(semantic.semantic_models[0].node_relation, null);
    assert.equal(semantic.semantic_models[0].metadata, null);
    assert.equal(semantic.metrics[0].filter, null);
    assert.deepEqual(semantic.saved_queries[0].exports, []);
    assert.deepEqual(semantic.saved_queries[1].exports, [
      { name: "inherited", config: { export_as: "table", schema_name: "reports", alias: null } },
      { name: "custom", config: { export_as: "view", schema_name: "finance", alias: "daily" } },
      { name: "legacy", config: { export_as: "table", schema_name: "legacy", alias: null } },
    ]);
    assert.equal(Object.hasOwn(semantic.metadata, "adapter_type"), false);
    const withDefaults = buildSemanticManifest(discovered, {
      ...stored,
      saved_queries: { report: { name: "report", exports: [{ name: "default" }] } },
    });
    assert.deepEqual(withDefaults.saved_queries[0].exports, [{ name: "default", config: { export_as: "view", schema_name: null, alias: null } }]);
  });
});

test("renders semantic relations and time spines with their own adapter quoting", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/calendar.sql", "select 1 as date_day");
    const discovered = await discover({
      models: [
        { name: "orders", config: { quoting: { identifier: true } } },
        {
          name: "calendar",
          config: { quoting: { identifier: false } },
          columns: [{ name: "date_day", granularity: "day" }],
          time_spine: { standard_granularity_column: "date_day" },
        },
      ],
      semantic_models: [{ name: "orders", model: "ref('orders')", measures: [{ name: "count", agg: "count" }] }],
    });
    discovered.nodes.find((node) => node.name === "orders").adapter = "snowflake";
    discovered.nodes.find((node) => node.name === "calendar").adapter = "bigquery";
    const createAdapter = (type) => {
      const policies = [];
      return {
        type,
        policies,
        setProjectQuotingPolicy: (policy) => policies.push({ ...policy }),
        renderRelation: (relation) => `${type}:${relation.identifier}:${policies.at(-1).identifier}`,
      };
    };
    const snowflake = createAdapter("snowflake");
    const bigquery = createAdapter("bigquery");
    const manifest = buildManifest(discovered, { adapterType: "duckdb" });
    const semantic = buildSemanticManifest(
      discovered,
      manifest,
      undefined,
      new Map([
        ["snowflake", snowflake],
        ["bigquery", bigquery],
      ]),
    );
    assert.equal(semantic.semantic_models[0].node_relation.relation_name, "snowflake:orders:true");
    assert.equal(semantic.project_configuration.time_spine_table_configurations[0].location, "bigquery:calendar:false");
    for (const adapter of [snowflake, bigquery]) assert.deepEqual(adapter.policies.at(-1), adapter.policies[0]);
  });
});

test("uses the default schema origin when static analysis configuration is empty", () =>
  projectFixture(async ({ discover }) => {
    for (const static_analysis_config of [null, {}, { schema_origin: null }]) {
      const result = await discover({ models: [{ name: "orders", config: { static_analysis_config } }] });
      assert.equal(result.nodes.find((node) => node.name === "orders").config.schemaOrigin, undefined);
    }
  }));

test("resolves positional exposure versions and rejects conflicting schema origins", async () => {
  await projectFixture(async ({ write, discover }) => {
    await write("models/customer_v1.sql", "select 1 as id");
    await write("models/customer_v2.sql", "select 2 as id");
    const models = [{ name: "customer", latest_version: 2, versions: [{ v: 1 }, { v: 2 }] }];
    const exposures = [
      {
        name: "customer_report",
        type: "dashboard",
        owner: { name: "Finance" },
        depends_on: ["ref('analytics', 'customer', 1)", "ref('analytics', 'customer', '2')"],
      },
    ];
    const discovered = await discover({ models, exposures });
    assert.deepEqual(new Set(discovered.exposures[0].dependsOn), new Set(["model.analytics.customer.v1", "model.analytics.customer.v2"]));
    await assert.rejects(discover({ models: [{ name: "orders", config: { schema_origin: "local", static_analysis_config: { schema_origin: "remote" } } }] }), {
      code: "INVALID_SCHEMA_ORIGIN",
    });
  });
});

test("reports duplicate model properties across YAML files", () =>
  projectFixture(async ({ write, discover }) => {
    await write("models/other.yml", "version: 2\nmodels:\n  - name: orders\n    data_tests: [unique]\n");
    await assert.rejects(discover({ models: [{ name: "orders", data_tests: ["not_null"] }] }), (error) => {
      assert.equal(error.code, "DUPLICATE_MODEL");
      assert.match(error.message, /properties\.yml/);
      assert.match(error.message, /other\.yml/);
      return true;
    });
  }));
