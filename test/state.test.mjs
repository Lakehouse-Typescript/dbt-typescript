import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { buildStateSelectors, loadState } from "../dist/project/state.js";

function model(name, options = {}) {
  return {
    unique_id: `model.analytics.${name}`,
    resource_type: "model",
    package_name: "analytics",
    name,
    path: `models/${name}.sql`,
    original_file_path: `models/${name}.sql`,
    fqn: ["analytics", name],
    checksum: { name: "sha256", checksum: options.checksum ?? "same" },
    raw_code: options.rawCode ?? "select 1 as id",
    config: { materialized: options.materialized ?? "table" },
    database: "warehouse",
    schema: options.schema ?? "main",
    alias: name,
    columns: { id: { data_type: "integer" } },
    depends_on: { nodes: [] },
  };
}

function manifest(nodes) {
  return {
    metadata: { project_name: "analytics", adapter_type: "duckdb" },
    nodes: Object.fromEntries(nodes.map((node) => [node.unique_id, node])),
    macros: {},
  };
}

test("loads state manifests, run results, freshness, and deferrable relations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-"));
  const modelId = "model.analytics.orders";
  const sourceId = "source.analytics.raw.orders";
  try {
    await writeFile(
      path.join(root, "manifest.json"),
      JSON.stringify({
        metadata: { project_name: "analytics" },
        nodes: { [modelId]: { ...model("orders"), unique_id: modelId, relation_name: '"warehouse"."main"."orders"' } },
        sources: { [sourceId]: { unique_id: sourceId, resource_type: "source", source_name: "raw", name: "orders" } },
      }),
    );
    await writeFile(
      path.join(root, "run_results.json"),
      JSON.stringify({
        results: [
          { unique_id: modelId, status: "success" },
          { unique_id: sourceId, status: "pass" },
        ],
      }),
    );
    await writeFile(path.join(root, "sources.json"), JSON.stringify({ results: [{ unique_id: sourceId, max_loaded_at: "2026-12-14T10:00:00Z" }] }));

    const state = await loadState(root);
    assert.equal(state.resources.has(modelId), true);
    assert.equal(state.resources.has(sourceId), true);
    assert.equal(state.resultStatuses.get("success").has(modelId), true);
    assert.equal(state.resultStatuses.get("pass").has(sourceId), true);
    assert.equal(state.sourceFreshness.get(sourceId), Date.parse("2026-12-14T10:00:00Z"));
    assert.deepEqual(state.deferredRelations.get(modelId).relation, { identifier: "orders", database: "warehouse", schema: "main" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports malformed state manifests with their artifact path", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-invalid-"));
  try {
    await writeFile(path.join(root, "manifest.json"), "not json");
    await assert.rejects(loadState(root), (error) => error.code === "STATE_MANIFEST_INVALID" && error.filePath.endsWith("manifest.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("classifies new, modified, unmodified, result, and fresher state selectors", () => {
  const previous = manifest([model("stable"), model("body"), model("config"), model("relation")]);
  const current = manifest([
    model("stable"),
    model("body", { checksum: "changed" }),
    model("config", { materialized: "view" }),
    model("relation", { schema: "reporting" }),
    model("new_model"),
  ]);
  const selectors = buildStateSelectors(current, previous, new Map([["fail", new Set(["model.analytics.body"])]]), {
    current: new Map([
      ["source.analytics.raw.orders", 200],
      ["source.analytics.raw.new", 300],
    ]),
    previous: new Map([["source.analytics.raw.orders", 100]]),
  });

  assert.deepEqual([...selectors.get("new")], ["model.analytics.new_model"]);
  assert.deepEqual([...selectors.get("modified.body")], ["model.analytics.body"]);
  assert.deepEqual([...selectors.get("modified.configs")], ["model.analytics.config"]);
  assert.deepEqual([...selectors.get("modified.relation")], ["model.analytics.relation"]);
  assert.deepEqual([...selectors.get("unmodified")], ["model.analytics.stable"]);
  assert.deepEqual([...selectors.get("result:fail")], ["model.analytics.body"]);
  assert.deepEqual([...selectors.get("source_status:fresher")], ["source.analytics.raw.orders", "source.analytics.raw.new"]);
});
