import assert from "node:assert/strict";
import test from "node:test";
import { persistResourceDocs } from "../dist/project/persist-docs.js";

const relation = { database: "warehouse", schema: "analytics", identifier: "orders" };
const project = { name: "demo", version: "1", raw: {} };

function node(overrides = {}) {
  return {
    name: "orders",
    resourceType: "model",
    originalFilePath: "models/orders.sql",
    description: "O'Brien orders",
    config: { persistDocs: { relation: true, columns: true } },
    columns: [
      { name: "id", description: "Order identifier" },
      { name: "Name", description: "Customer's name", quote: true },
      { name: "missing", description: "Not present" },
    ],
    ...overrides,
  };
}

function adapter(type, relationType = "table", overrides = {}) {
  const calls = [];
  const value = {
    type,
    renderRelation: () => '"warehouse"."analytics"."orders"',
    quote: (name) => `"${name.replaceAll('"', '""')}"`,
    getRelationMetadata: async () => ({ type: relationType }),
    getColumnsInRelation: async () => [{ name: "ID" }, { name: "Name" }],
    execute: async (sql) => calls.push(sql),
    calls,
    ...overrides,
  };
  return value;
}

test("skips documentation when disabled or the description and columns are empty", async () => {
  const disabled = adapter("postgres");
  await persistResourceDocs({ adapter: disabled, node: node({ config: {} }), relation, project });
  await persistResourceDocs({
    adapter: disabled,
    node: node({ description: "  ", columns: [], config: { persistDocs: { relation: true, columns: true } } }),
    relation,
    project,
  });
  assert.deepEqual(disabled.calls, []);
});

test("delegates Athena documentation persistence and returns after warning about missing columns", async () => {
  let args;
  const athena = adapter("athena", "table", {
    persistResourceDocs: async (value) => {
      args = value;
      return ["absent"];
    },
  });
  await persistResourceDocs({ adapter: athena, node: node(), relation, project });
  assert.deepEqual(args, { node: node(), relation, project });
  assert.deepEqual(athena.calls, []);
});

test("rejects unsupported adapters and missing relations", async () => {
  await assert.rejects(
    persistResourceDocs({ adapter: adapter("adbc"), node: node(), relation, project }),
    (error) => error.code === "UNSUPPORTED_PERSIST_DOCS",
  );
  await assert.rejects(
    persistResourceDocs({ adapter: adapter("postgres", "table", { getRelationMetadata: async () => undefined }), node: node(), relation, project }),
    (error) => error.code === "PERSIST_DOCS_RELATION_NOT_FOUND" && error.filePath === "models/orders.sql",
  );
});

test("persists relation and case-aware column comments with escaped descriptions", async () => {
  const postgres = adapter("postgres");
  await persistResourceDocs({ adapter: postgres, node: node(), relation, project });
  assert.deepEqual(postgres.calls, [
    'COMMENT ON TABLE "warehouse"."analytics"."orders" IS \'O\'\'Brien orders\'',
    'COMMENT ON COLUMN "warehouse"."analytics"."orders"."ID" IS \'Order identifier\'',
    'COMMENT ON COLUMN "warehouse"."analytics"."orders"."Name" IS \'Customer\'\'s name\'',
  ]);
});

test("formats relation comments for each supported warehouse", async () => {
  const variants = [
    ["duckdb", "table_function", "COMMENT ON MACRO TABLE"],
    ["clickhouse", "table", "ALTER TABLE"],
    ["bigquery", "view", "ALTER VIEW"],
    ["databricks", "view", "COMMENT ON TABLE"],
    ["spark", "view", "ALTER VIEW"],
    ["redshift", "materialized_view", "COMMENT ON TABLE"],
    ["snowflake", "view", "COMMENT ON VIEW"],
  ];
  for (const [type, relationType, prefix] of variants) {
    const warehouse = adapter(type, relationType);
    await persistResourceDocs({
      adapter: warehouse,
      node: node({ config: { persistDocs: { relation: true } }, columns: [] }),
      relation,
      project,
    });
    assert.equal(warehouse.calls.length, 1, `${type} should persist one relation comment`);
    assert.ok(warehouse.calls[0].startsWith(prefix), warehouse.calls[0]);
  }

  const exasolView = adapter("exasol", "view");
  await persistResourceDocs({
    adapter: exasolView,
    node: node({ config: { persistDocs: { relation: true } }, columns: [] }),
    relation,
    project,
  });
  assert.deepEqual(exasolView.calls, []);
});

test("formats warehouse-specific column comments and skips missing exact names", async () => {
  const variants = [
    ["clickhouse", "COMMENT COLUMN"],
    ["exasol", "COMMENT ON TABLE"],
    ["bigquery", "ALTER TABLE"],
    ["spark", "ALTER TABLE"],
    ["databricks", "COMMENT ON COLUMN"],
  ];
  for (const [type, prefix] of variants) {
    const warehouse = adapter(type);
    await persistResourceDocs({
      adapter: warehouse,
      node: node({ description: "", config: { persistDocs: { columns: true } }, columns: [{ name: "id", description: "ID" }] }),
      relation,
      project,
    });
    assert.equal(warehouse.calls.length, 1, `${type} should persist one matching column comment`);
    assert.ok(warehouse.calls[0].includes(prefix), warehouse.calls[0]);
  }
  const exact = adapter("postgres", "table", { getColumnsInRelation: async () => [{ name: "ID" }] });
  await persistResourceDocs({
    adapter: exact,
    node: node({ description: "", config: { persistDocs: { columns: true } }, columns: [{ name: "id", description: "must match exact", quote: true }] }),
    relation,
    project,
  });
  assert.deepEqual(exact.calls, []);
});

test("respects BigQuery no-op flags and rejects unsupported column comment targets", async () => {
  const noOp = adapter("bigquery");
  await persistResourceDocs({
    adapter: noOp,
    node: node({ config: { persistDocs: { relation: true } }, columns: [] }),
    relation,
    project: { ...project, raw: { flags: { bigquery_noop_alter_relation_comment: true } } },
  });
  assert.deepEqual(noOp.calls, []);

  const bigqueryMaterialized = adapter("bigquery", "materialized_view");
  await persistResourceDocs({
    adapter: bigqueryMaterialized,
    node: node({ config: { persistDocs: { relation: true } }, columns: [] }),
    relation,
    project,
  });
  assert.deepEqual(bigqueryMaterialized.calls, []);

  for (const [type, relationType] of [
    ["bigquery", "materialized_view"],
    ["spark", "view"],
    ["duckdb", "table_function"],
  ]) {
    await assert.rejects(
      persistResourceDocs({
        adapter: adapter(type, relationType),
        node: node({ config: { persistDocs: { columns: true } }, columns: [{ name: "id", description: "ID" }] }),
        relation,
        project,
      }),
      (error) => error.code === "UNSUPPORTED_PERSIST_DOCS",
    );
  }

  const exasolView = adapter("exasol", "view");
  await persistResourceDocs({
    adapter: exasolView,
    node: node({ config: { persistDocs: { columns: true } }, columns: [{ name: "id", description: "ID" }] }),
    relation,
    project,
  });
  assert.deepEqual(exasolView.calls, []);
});
