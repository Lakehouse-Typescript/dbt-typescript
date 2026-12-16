import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CATALOG_TYPES, readCatalogs, resolveCatalogModelConfig } from "../dist/project/catalogs.js";

async function projectDirectory(source) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-catalogs-"));
  if (source !== undefined) await writeFile(path.join(root, "catalogs.yml"), source);
  return root;
}

async function withCatalogs(source, options = {}) {
  const root = await projectDirectory(source);
  try {
    return await readCatalogs({ projectRoot: root, useV2: true, render: (value) => value, ...options });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("lists supported catalog types and reads version 2 definitions", async () => {
  assert.deepEqual(CATALOG_TYPES, [
    "horizon",
    "glue",
    "s3_tables",
    "biglake_metastore",
    "unity",
    "hive_metastore",
    "ducklake",
    "local_filesystem",
    "iceberg_rest",
  ]);
  const root = await projectDirectory(
    [
      "catalogs:",
      "  - name: lake",
      "    type: iceberg_rest",
      "    table_format: iceberg",
      "    config:",
      "      duckdb:",
      "        attach_as: lake_db",
      "      default:",
      "        token: secret",
    ].join("\n"),
  );
  try {
    let renderedPath;
    const result = await readCatalogs({
      projectRoot: root,
      useV2: true,
      render: (source, filePath) => {
        renderedPath = filePath;
        return source;
      },
    });
    assert.equal(renderedPath, path.join(root, "catalogs.yml"));
    assert.deepEqual(result, [
      {
        name: "lake",
        type: "iceberg_rest",
        tableFormat: "iceberg",
        config: { duckdb: { attach_as: "lake_db" }, default: { token: "secret" } },
        originalFilePath: path.join(root, "catalogs.yml"),
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reads legacy catalogs and normalizes built-in and linked database settings", async () => {
  const root = await projectDirectory(
    [
      "catalogs:",
      "  - name: lake",
      "    active_write_integration: rest",
      "    write_integrations:",
      "      - name: rest",
      "        catalog_type: built_in",
      "        table_format: iceberg",
      "        catalog_linked_database: analytics",
      "        region: us-east-1",
      "        adapter_properties:",
      "          credential: role",
    ].join("\n"),
  );
  try {
    const result = await readCatalogs({ projectRoot: root, useV2: false, adapterType: "duckdb", render: (source) => source });
    assert.deepEqual(result[0], {
      name: "lake",
      type: "horizon",
      tableFormat: "iceberg",
      config: { duckdb: { catalog_linked_database: "analytics", region: "us-east-1", credential: "role", catalog_database: "analytics" } },
      originalFilePath: path.join(root, "catalogs.yml"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("returns an empty catalog list when the project has no catalog file", async () => {
  const root = await projectDirectory();
  try {
    assert.deepEqual(await readCatalogs({ projectRoot: root, useV2: true, render: (source) => source }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rethrows catalog file system errors other than a missing file", async () => {
  const root = await projectDirectory();
  try {
    await mkdir(path.join(root, "catalogs.yml"));
    await assert.rejects(readCatalogs({ projectRoot: root, useV2: true, render: (source) => source }), { code: "EISDIR" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects malformed YAML and invalid v2 catalog definitions", async () => {
  const invalidSources = [
    ["other: true"].join("\n"),
    ["unexpected: true"].join("\n"),
    ["catalogs: {}"].join("\n"),
    ["catalogs:", "  - name: lake", "    type: unsupported", "    table_format: iceberg"].join("\n"),
    ["catalogs:", "  - name: ' ' ", "    type: glue", "    table_format: iceberg"].join("\n"),
    ["catalogs:", "  - name: lake", "    type: glue", "    table_format: ' '"].join("\n"),
    ["catalogs:", "  - name: lake", "    type: glue", "    table_format: iceberg", "    extra: true"].join("\n"),
    ["catalogs:", "  - name: lake", "    type: glue", "    table_format: iceberg", "    config: []"].join("\n"),
    ["catalogs:", "  - name: lake", "    type: glue", "    table_format: iceberg", "    config:", "      '  ': {}"].join("\n"),
    ["catalogs:", "  - name: lake", "    type: glue", "    table_format: iceberg", "  - name: lake", "    type: glue", "    table_format: iceberg"].join("\n"),
    ["catalogs:", "  - name: lake", "    type: ["].join("\n"),
  ];
  for (const source of invalidSources) {
    await assert.rejects(withCatalogs(source), (error) => error.code === "INVALID_CATALOGS");
  }
});

test("rejects malformed legacy integrations and duplicate catalog names", async () => {
  const invalidSources = [
    ["catalogs:", "  - name: lake", "    active_write_integration: rest", "    write_integrations: []"].join("\n"),
    [
      "catalogs:",
      "  - name: lake",
      "    active_write_integration: rest",
      "    write_integrations:",
      "      - name: rest",
      "        catalog_type: unknown",
      "        table_format: iceberg",
    ].join("\n"),
    [
      "catalogs:",
      "  - name: lake",
      "    active_write_integration: rest",
      "    write_integrations:",
      "      - name: rest",
      "        catalog_type: glue",
      "        table_format: iceberg",
      "      - name: rest",
      "        catalog_type: glue",
      "        table_format: iceberg",
    ].join("\n"),
    ["catalogs:", "  - name: lake", "    active_write_integration: absent", "    write_integrations: []"].join("\n"),
    ["catalogs:", "  - name: lake", "    active_write_integration: ' ' ", "    write_integrations: []"].join("\n"),
    [
      "catalogs:",
      "  - name: lake",
      "    active_write_integration: rest",
      "    write_integrations:",
      "      - name: rest",
      "        catalog_type: glue",
      "        table_format: iceberg",
      "        adapter_properties: []",
    ].join("\n"),
    [
      "catalogs:",
      "  - name: lake",
      "    active_write_integration: rest",
      "    write_integrations:",
      "      - name: rest",
      "        catalog_type: glue",
      "        table_format: iceberg",
      "    extra: true",
    ].join("\n"),
  ];
  for (const source of invalidSources) {
    await assert.rejects(withCatalogs(source, { useV2: false }), (error) => error.code === "INVALID_CATALOGS");
  }
  const duplicates = [
    "catalogs:",
    "  - name: lake",
    "    active_write_integration: rest",
    "    write_integrations:",
    "      - name: rest",
    "        catalog_type: glue",
    "        table_format: iceberg",
    "  - name: lake",
    "    active_write_integration: rest",
    "    write_integrations:",
    "      - name: rest",
    "        catalog_type: glue",
    "        table_format: iceberg",
  ].join("\n");
  await assert.rejects(withCatalogs(duplicates, { useV2: false }), /defined more than once/);
});

test("reports invalid legacy catalog structure", async () => {
  for (const [document, message] of [
    [{ extra: true }, /Unexpected top-level key "extra"/],
    [{ catalogs: {} }, /catalogs must be a list/],
    [{ catalogs: [{ name: "lake", active_write_integration: "rest", write_integrations: [], extra: true }] }, /Unexpected key "extra"/],
    [{ catalogs: [{ name: "lake", active_write_integration: "rest", write_integrations: {} }] }, /write_integrations must be a list/],
  ]) {
    await assert.rejects(withCatalogs(JSON.stringify(document), { useV2: false }), { code: "INVALID_CATALOGS", message });
  }
});

test("resolves model catalog properties and applies adapter-specific defaults", () => {
  const catalogs = [
    {
      name: "lake",
      type: "iceberg_rest",
      tableFormat: "iceberg",
      originalFilePath: "catalogs.yml",
      config: {
        duckdb: { attach_as: "attached", default_schema: "bronze", catalog_database: "warehouse" },
        default: { token: "fallback" },
      },
    },
  ];
  const original = { schema: "custom" };
  assert.equal(resolveCatalogModelConfig(original, catalogs, "duckdb", "model.sql"), original);
  const resolved = resolveCatalogModelConfig({ catalogName: " lake ", keep: true }, catalogs, "duckdb", "model.sql");
  assert.deepEqual(resolved, {
    attach_as: "attached",
    default_schema: "bronze",
    catalog_database: "warehouse",
    table_format: "iceberg",
    catalog_type: "iceberg_rest",
    catalogName: " lake ",
    keep: true,
    catalog_name: "lake",
    database: "attached",
    schema: "bronze",
  });
  const explicit = resolveCatalogModelConfig({ catalog_name: "lake", schema: "silver", database: "override" }, catalogs, "duckdb", "model.sql");
  assert.equal(explicit.schema, "silver");
  assert.equal(explicit.database, "attached");
  assert.equal(explicit.catalog_database, "warehouse");
  const generic = resolveCatalogModelConfig({ catalog_name: "lake" }, catalogs, "postgres", "model.sql");
  assert.equal(generic.token, "fallback");
  assert.equal(generic.database, undefined);
});

test("validates catalog references and DuckDB configuration", () => {
  const catalog = {
    name: "lake",
    type: "iceberg_rest",
    tableFormat: "iceberg",
    originalFilePath: "catalogs.yml",
    config: { duckdb: { default_schema: "bronze" } },
  };
  const catalogs = [catalog];
  for (const catalog_name of ["", "  ", 42]) {
    assert.throws(
      () => resolveCatalogModelConfig({ catalog_name }, catalogs, "postgres", "model.sql"),
      (error) => error.code === "INVALID_CATALOG_REFERENCE",
    );
  }
  assert.throws(
    () => resolveCatalogModelConfig({ catalog_name: "absent" }, catalogs, "postgres", "model.sql"),
    (error) => error.code === "CATALOG_NOT_FOUND",
  );
  assert.throws(
    () => resolveCatalogModelConfig({ catalog_name: "lake" }, [{ ...catalog, type: "local_filesystem" }], "duckdb", "model.sql"),
    /must use an Iceberg catalog or DuckLake/,
  );
  assert.throws(
    () => resolveCatalogModelConfig({ catalog_name: "lake" }, [{ ...catalog, config: {} }], "duckdb", "model.sql"),
    /requires a duckdb config block/,
  );
  for (const duckdbConfig of [{ attach_as: " " }, { default_schema: " " }]) {
    assert.throws(
      () => resolveCatalogModelConfig({ catalog_name: "lake" }, [{ ...catalog, config: { duckdb: duckdbConfig } }], "duckdb", "model.sql"),
      (error) => error.code === "INVALID_CATALOG_CONFIG",
    );
  }
  assert.throws(
    () => resolveCatalogModelConfig({ catalog_name: "lake" }, [{ ...catalog, config: { default: { catalog_database: " " } } }], "postgres", "model.sql"),
    (error) => error.code === "INVALID_CATALOG_CONFIG",
  );
});
