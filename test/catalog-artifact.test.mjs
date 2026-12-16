import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../dist/config/project.js";
import { buildCatalogArtifact, writeCatalogArtifact } from "../dist/project/catalog.js";
import { discoverProject } from "../dist/project/discover.js";

async function withProject(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-catalog-artifact-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
    for (const name of ["orders", "empty", "broken", "string_broken", "temporary", "function_model"]) {
      await writeFile(path.join(root, "models", `${name}.sql`), "select 1 as id");
    }
    await writeFile(
      path.join(root, "models", "properties.yml"),
      [
        "version: 2",
        "models:",
        "  - name: orders",
        "    description: Orders",
        "    columns:",
        "      - name: id",
        "        description: Order ID",
        "      - name: declared",
        "  - name: temporary",
        "    config: {materialized: ephemeral}",
        "  - name: function_model",
        "    config: {materialized: table_function, parameters: ['id integer']}",
        "sources:",
        "  - name: raw",
        "    schema: raw_data",
        "    tables:",
        "      - name: orders",
        "        identifier: order_records",
        "        columns: [{name: id, description: Source ID}]",
      ].join("\n"),
    );
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    await run({ project, discovered });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("builds catalog artifacts from warehouse columns and preserves declared descriptions", async () => {
  await withProject(async ({ project, discovered }) => {
    const calls = [];
    const adapter = {
      type: "duckdb",
      setProjectQuotingPolicy(policy) {
        calls.push(["quoting", policy]);
      },
      async connect(profile, catalogs) {
        calls.push(["connect", profile, catalogs]);
      },
      async close() {
        calls.push(["close"]);
      },
      async getColumnsInRelation(relation) {
        calls.push(["columns", relation]);
        if (relation.identifier === "empty") return [];
        if (relation.identifier === "broken") throw new Error("warehouse unavailable");
        if (relation.identifier === "string_broken") throw "warehouse failed without an Error";
        return [
          { name: "id", type: "INTEGER" },
          { name: "extra", type: "" },
        ];
      },
    };
    const profile = { adapterType: "duckdb", database: "warehouse", schema: "public" };
    const catalog = await buildCatalogArtifact({
      project,
      discovered,
      profile,
      adapter,
      invocationId: "catalog-run",
      invocationStartedAt: new Date("2025-01-01T00:00:00Z"),
    });
    assert.equal(catalog.metadata.invocation_id, "catalog-run");
    assert.equal(catalog.metadata.invocation_started_at, "2025-01-01T00:00:00.000Z");
    assert.deepEqual(catalog.nodes["model.analytics.orders"].columns, {
      id: { type: "INTEGER", index: 1, name: "id", comment: "Order ID" },
      extra: { type: "UNKNOWN", index: 2, name: "extra", comment: null },
    });
    assert.equal(catalog.sources["source.analytics.raw.orders"].columns.id.comment, "Source ID");
    assert.equal(catalog.sources["source.analytics.raw.orders"].metadata.name, "order_records");
    assert.equal(catalog.nodes["model.analytics.function_model"].metadata.type, "view");
    assert.equal(catalog.nodes["model.analytics.temporary"], undefined);
    assert.deepEqual(catalog.errors, [
      "model.analytics.broken: warehouse unavailable",
      "No warehouse columns were found for model.analytics.empty",
      "model.analytics.string_broken: warehouse failed without an Error",
    ]);
    assert.equal(calls[0][0], "quoting");
    assert.equal(calls[1][0], "connect");
    assert.equal(calls.at(-1)[0], "close");
    assert.ok(!calls.some(([kind, relation]) => kind === "columns" && relation.identifier === "function_model"));
    assert.ok(calls.some(([kind, relation]) => kind === "columns" && relation.identifier === "order_records" && relation.schema === "raw_data"));
    const file = await writeCatalogArtifact(project, catalog);
    assert.equal(file, path.join(project.root, "target", "catalog.json"));
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), catalog);
  });
});

test("uses declared columns without a warehouse and limits selected resources", async () => {
  await withProject(async ({ project, discovered }) => {
    const catalog = await buildCatalogArtifact({ project, discovered, selectedIds: new Set(["model.analytics.orders"]) });
    assert.deepEqual(Object.keys(catalog.nodes), ["model.analytics.orders"]);
    assert.deepEqual(catalog.sources, {});
    assert.equal(catalog.errors, null);
    assert.equal(catalog.nodes["model.analytics.orders"].columns.declared.type, "UNKNOWN");
    assert.equal(catalog.nodes["model.analytics.orders"].columns.id.comment, "Order ID");
  });
});

test("uses a null database when neither a node nor the profile defines one", async () => {
  await withProject(async ({ project, discovered }) => {
    const relations = [];
    const adapter = {
      type: "duckdb",
      setProjectQuotingPolicy() {},
      async connect() {},
      async close() {},
      async getColumnsInRelation(relation) {
        relations.push(relation);
        return [];
      },
    };
    await buildCatalogArtifact({ project, discovered, profile: { adapterType: "duckdb", schema: "public" }, adapter });
    assert.ok(relations.some((relation) => relation.identifier === "order_records" && relation.database === null));
  });
});
