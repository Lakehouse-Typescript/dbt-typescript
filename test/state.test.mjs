import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { buildStateSelectors, loadDeferredRelations, loadSourceFreshnessTimestamps, loadState } from "../dist/project/state.js";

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

test("loads state without optional artifacts and ignores malformed result rows", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-optional-artifacts-"));
  const modelId = "model.analytics.orders";
  try {
    await writeFile(path.join(root, "manifest.json"), JSON.stringify(manifest([model("orders")])));
    const withoutArtifacts = await loadState(root);
    assert.equal(withoutArtifacts.resultStatuses, undefined);
    assert.equal(withoutArtifacts.sourceFreshness, undefined);

    await writeFile(
      path.join(root, "run_results.json"),
      JSON.stringify({
        results: [null, {}, { unique_id: 42, status: "success" }, { unique_id: modelId, status: false }, { unique_id: modelId, status: "custom" }],
      }),
    );
    await writeFile(
      path.join(root, "sources.json"),
      JSON.stringify({ results: [null, {}, { unique_id: 42, max_loaded_at: "2025-01-01T00:00:00Z" }, { unique_id: "source.bad", max_loaded_at: "bad" }] }),
    );
    const withArtifacts = await loadState(root);
    assert.deepEqual([...withArtifacts.resultStatuses.get("custom")], [modelId]);
    assert.equal(withArtifacts.resultStatuses.get("success").size, 0);
    assert.deepEqual([...withArtifacts.sourceFreshness], []);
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

test("reports missing manifests and unreadable state artifacts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-unreadable-"));
  const manifestPath = path.join(root, "manifest.json");
  try {
    await assert.rejects(loadState(root), { code: "STATE_MANIFEST_NOT_FOUND", filePath: manifestPath });
    for (const content of ["[]", '{"nodes": []}']) {
      await writeFile(manifestPath, content);
      await assert.rejects(loadState(root), { code: "STATE_MANIFEST_INVALID", filePath: manifestPath });
    }
    await writeFile(manifestPath, JSON.stringify(manifest([])));
    const resultsPath = path.join(root, "run_results.json");
    await mkdir(resultsPath);
    await assert.rejects(loadState(root), { code: "STATE_RUN_RESULTS_INVALID", filePath: resultsPath });
    await rm(resultsPath, { recursive: true });
    const sourcesPath = path.join(root, "sources.json");
    await mkdir(sourcesPath);
    await assert.rejects(loadSourceFreshnessTimestamps(root), { code: "STATE_SOURCE_RESULTS_INVALID", filePath: sourcesPath });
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

test("tracks contracts, persisted descriptions, and transitive macro changes", () => {
  const old = model("orders");
  old.config.persist_docs = { relation: true, columns: true };
  old.config.contract = { enforced: true };
  old.description = "Original";
  old.columns.id.description = "Identifier";
  old.depends_on.macros = ["macro.analytics.wrapper"];
  const current = structuredClone(old);
  current.description = "Updated";
  current.columns.id.data_type = "bigint";
  current.columns.id.description = "Order identifier";
  const previousManifest = manifest([old]);
  previousManifest.macros = {
    "macro.analytics.wrapper": { unique_id: "macro.analytics.wrapper", macro_sql: "wrapper", depends_on: { macros: ["macro.analytics.helper"] } },
    "macro.analytics.helper": { unique_id: "macro.analytics.helper", macro_sql: "old helper" },
  };
  const currentManifest = manifest([current]);
  currentManifest.macros = structuredClone(previousManifest.macros);
  currentManifest.macros["macro.analytics.helper"].macro_sql = "new helper";
  const selectors = buildStateSelectors(currentManifest, previousManifest);
  for (const key of ["modified", "modified.contract", "modified.persisted_descriptions", "modified.macros"]) {
    assert.deepEqual([...selectors.get(key)], [old.unique_id], key);
  }
  assert.equal(selectors.get("modified.body").size, 0);
});

test("tracks persisted column descriptions independently of relation descriptions", () => {
  const previous = model("orders");
  previous.config.persist_docs = { relation: true, columns: true };
  previous.description = "Orders";
  previous.columns = { id: { data_type: "integer", description: "Identifier" }, status: { data_type: "text", description: "Status" } };
  const current = structuredClone(previous);
  current.columns = { status: current.columns.status, id: { ...current.columns.id, description: "Order identifier" } };
  const selectors = buildStateSelectors(manifest([current]), manifest([previous]));
  assert.deepEqual([...selectors.get("modified.persisted_descriptions")], [previous.unique_id]);
  assert.equal(selectors.get("modified.contract").size, 0);

  current.columns.id.description = "Identifier";
  assert.deepEqual([...buildStateSelectors(manifest([current]), manifest([previous])).get("unmodified")], [previous.unique_id]);
  current.config.persist_docs = { relation: false, columns: false };
  previous.config.persist_docs = { relation: false, columns: false };
  current.columns.id.description = "Unpublished";
  assert.equal(buildStateSelectors(manifest([current]), manifest([previous])).get("modified.persisted_descriptions").size, 0);
});

test("marks resources modified when a transitive macro is removed", () => {
  const resource = model("orders");
  resource.depends_on.macros = ["macro.analytics.wrapper"];
  const previous = manifest([resource]);
  previous.macros = {
    "macro.analytics.wrapper": { macro_sql: "wrapper", depends_on: { macros: ["macro.analytics.helper"] } },
    "macro.analytics.helper": { macro_sql: "helper" },
  };
  const current = structuredClone(previous);
  delete current.macros["macro.analytics.helper"];
  assert.deepEqual([...buildStateSelectors(current, previous).get("modified.macros")], [resource.unique_id]);
});

test("tracks newly dispatched macros for each resource adapter", () => {
  const warehouse = model("warehouse");
  const postgres = model("postgres");
  postgres.adapter = "postgres";
  for (const resource of [warehouse, postgres]) resource.depends_on.macros = ["macro.analytics.wrapper"];
  const previous = manifest([warehouse, postgres]);
  previous.macros = {
    "macro.analytics.wrapper": { name: "wrapper", macro_sql: "{{ adapter.dispatch('calculate')() }}" },
    "macro.analytics.default__calculate": { name: "default__calculate", macro_sql: "default calculation" },
  };
  const current = structuredClone(previous);
  current.macros["macro.analytics.duckdb__calculate"] = { name: "duckdb__calculate", macro_sql: "DuckDB calculation" };

  const selectors = buildStateSelectors(current, previous);
  assert.deepEqual([...selectors.get("modified.macros")], [warehouse.unique_id]);
  assert.deepEqual([...selectors.get("unmodified")], [postgres.unique_id]);
});

test("validates state result artifacts and ignores invalid freshness timestamps", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-results-"));
  try {
    await writeFile(path.join(root, "manifest.json"), JSON.stringify(manifest([model("orders")])));
    await writeFile(path.join(root, "run_results.json"), JSON.stringify({ results: "invalid" }));
    await assert.rejects(loadState(root), { code: "STATE_RUN_RESULTS_INVALID" });
    await writeFile(path.join(root, "sources.json"), JSON.stringify({ results: "invalid" }));
    await assert.rejects(loadSourceFreshnessTimestamps(root), { code: "STATE_SOURCE_RESULTS_INVALID" });
    await writeFile(
      path.join(root, "sources.json"),
      JSON.stringify({
        results: [
          { unique_id: "source.good", max_loaded_at: "2025-01-01T00:00:00Z" },
          { unique_id: "source.bad", max_loaded_at: "invalid" },
        ],
      }),
    );
    assert.deepEqual([...(await loadSourceFreshnessTimestamps(root))], [["source.good", Date.parse("2025-01-01T00:00:00Z")]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads deferred relation types and functions while omitting ephemeral and incomplete nodes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-relations-"));
  try {
    const nodes = {};
    for (const materialized of [
      "metric_view",
      "view",
      "external",
      "table_function",
      "materialized_view",
      "dictionary",
      "streaming_table",
      "table",
      "ephemeral",
    ]) {
      const node = model(materialized, { materialized });
      nodes[node.unique_id] = { ...node, compiled_code: null, tags: ["finance", 123], meta: { owner: "analytics" } };
    }
    nodes["model.analytics.invalid"] = { resource_type: "model" };
    nodes["test.analytics.check"] = { resource_type: "test", name: "check" };
    const functions = {
      "function.analytics.f": { name: "f", alias: "renamed", database: null, schema: "public", relation_name: "public.renamed", package_name: "analytics" },
      "function.analytics.g": { name: "g" },
      "function.analytics.invalid": null,
    };
    const file = path.join(root, "manifest.json");
    await writeFile(file, JSON.stringify({ nodes, functions, metrics: { "metric.analytics.m": { name: "m" } } }));
    const relations = await loadDeferredRelations(file);
    for (const [materialized, expected] of [
      ["metric_view", "metric_view"],
      ["view", "view"],
      ["external", "view"],
      ["table_function", "view"],
      ["materialized_view", "materialized_view"],
      ["dictionary", "dictionary"],
      ["streaming_table", "streaming_table"],
      ["table", "table"],
    ]) {
      const relation = relations.get(`model.analytics.${materialized}`);
      assert.equal(relation.type, expected);
      assert.deepEqual(relation.tags, ["finance"]);
      assert.equal(relation.compiledCode, null);
    }
    assert.equal(relations.has("model.analytics.ephemeral"), false);
    assert.equal(relations.has("model.analytics.invalid"), false);
    assert.equal(relations.has("test.analytics.check"), false);
    assert.deepEqual(relations.get("function.analytics.f"), {
      relation: { identifier: "renamed", database: null, schema: "public" },
      relationName: "public.renamed",
      type: "function",
      name: "f",
      packageName: "analytics",
    });
    assert.deepEqual(relations.get("function.analytics.g"), { relation: { identifier: "g" }, type: "function", name: "g" });
    assert.equal((await loadState(file)).resources.has("metric.analytics.m"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("compares large seeds by path and small seeds by content", () => {
  const seed = { ...model("seed"), unique_id: "seed.analytics.seed", resource_type: "seed", raw_code: "é".repeat(512 * 1024) };
  const previous = manifest([seed]);
  const samePath = { ...seed, raw_code: "ø".repeat(512 * 1024), checksum: { checksum: "changed" } };
  assert.equal(buildStateSelectors(manifest([samePath]), previous).get("modified.body").size, 0);
  const moved = { ...samePath, original_file_path: "seeds/moved.csv" };
  assert.deepEqual([...buildStateSelectors(manifest([moved]), previous).get("modified.body")], [seed.unique_id]);
  const small = { ...seed, raw_code: "id\n1" };
  assert.deepEqual([...buildStateSelectors(manifest([{ ...small, raw_code: "id\n2" }]), manifest([small])).get("modified.body")], [seed.unique_id]);
});

test("compares unrendered relation settings and normalizes configuration keys", () => {
  const previous = model("orders");
  previous.unrendered_database = "{{ env_var('DB') }}";
  previous.unrendered_config = { preHook: ["select 1"], postHook: ["select 2"], uniqueKey: "id" };
  const current = structuredClone(previous);
  current.database = "different_rendered_database";
  current.unrendered_config = { "pre-hook": ["select 1"], "post-hook": ["select 2"], unique_key: "id" };
  let selectors = buildStateSelectors(manifest([current]), manifest([previous]));
  assert.equal(selectors.get("unmodified").has(previous.unique_id), true);
  current.unrendered_database = "{{ env_var('OTHER_DB') }}";
  current.unrendered_config["pre-hook"] = ["select 3"];
  selectors = buildStateSelectors(manifest([current]), manifest([previous]));
  assert.equal(selectors.get("modified.relation").has(previous.unique_id), true);
  assert.equal(selectors.get("modified.configs").has(previous.unique_id), true);
});

test("compares sparse legacy manifests without metadata or macro sections", () => {
  const modelId = "model.analytics.orders";
  const sourceId = "source.analytics.raw.orders";
  const previous = {
    nodes: { [modelId]: { unique_id: modelId, resource_type: "model", name: "orders" }, invalid: null },
    sources: { [sourceId]: { unique_id: sourceId, resource_type: "source", source_description: "Old description" } },
  };
  const current = structuredClone(previous);
  current.sources[sourceId].source_description = "New description";
  const selectors = buildStateSelectors(current, previous);
  assert.deepEqual([...selectors.get("unmodified")], [modelId]);
  assert.deepEqual([...selectors.get("modified.persisted_descriptions")], [sourceId]);
  assert.deepEqual([...selectors.get("modified")], [sourceId]);
});

test("preserves absent and explicitly null databases in deferred relations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-databases-"));
  try {
    const file = path.join(root, "manifest.json");
    const missing = { unique_id: "model.analytics.missing", resource_type: "model", name: "missing" };
    const explicitNull = { unique_id: "model.analytics.null", resource_type: "model", name: "null", database: null };
    await writeFile(file, JSON.stringify({ nodes: { [missing.unique_id]: missing, [explicitNull.unique_id]: explicitNull } }));
    const relations = await loadDeferredRelations(file);
    assert.deepEqual(relations.get(missing.unique_id).relation, { identifier: "missing" });
    assert.deepEqual(relations.get(explicitNull.unique_id).relation, { identifier: "null", database: null });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
