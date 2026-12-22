import assert from "node:assert/strict";
import test from "node:test";
import { DependencyGraph } from "../dist/graph/dependency-graph.js";

function fixture() {
  const make = (type, name, dependsOn = [], extra = {}) => ({
    uniqueId: `${type}.pkg.${name}`,
    resourceType: type,
    name,
    packageName: "pkg",
    path: `models/${name}.sql`,
    fqn: ["pkg", name],
    tags: [],
    dependsOn,
    config: {},
    ...extra,
  });
  const source = make("source", "orders", [], { sourceName: "raw" });
  const base = make("model", "base", [source.uniqueId], {
    tags: ["daily"],
    config: { materialized: "table", meta: { team_name: ["finance", "data"] }, group: "finance", access: "public" },
  });
  const stage = make("model", "stage", [base.uniqueId], { version: 1, latestVersion: 2, versionOrder: "numeric", tags: ["daily"] });
  const mart = make("model", "mart", [stage.uniqueId], { version: 2, latestVersion: 2, versionOrder: "numeric" });
  const future = make("model", "future", [], { version: 3, latestVersion: 2, versionOrder: "numeric" });
  const generic = make("test", "unique_base", [base.uniqueId], { testType: "generic", testMetadata: { name: "unique" } });
  const singular = make("test", "check", [], { testType: "singular" });
  const unit = make("unit_test", "stage_case", [stage.uniqueId]);
  const metric = make("metric", "revenue", [mart.uniqueId]);
  const semantic = make("semantic_model", "orders_semantic", [base.uniqueId]);
  const saved = make("saved_query", "query", [metric.uniqueId]);
  const exposure = make("exposure", "dashboard", [mart.uniqueId]);
  const graph = new DependencyGraph([source, base, stage, mart, future, generic, singular, unit, metric, semantic, saved, exposure]);
  return { graph, source, base, stage, mart, future, generic, singular, unit, metric, semantic, saved, exposure };
}

test("matches glob character classes and literal punctuation in selectors", () => {
  const names = ["alpha", "beta", "delta", "zeta", "[z-a]", "literal+name", "square["].map((name) => ({
    uniqueId: `model.pkg.${name}`,
    resourceType: "model",
    name,
    packageName: "pkg",
    fqn: ["pkg", name],
    tags: [],
    dependsOn: [],
    config: {},
  }));
  const graph = new DependencyGraph(names);
  const selected = (pattern) => [...graph.select(`fqn:pkg.${pattern}`)].map((id) => id.slice("model.pkg.".length)).sort();
  assert.deepEqual(selected("[a-d]*"), ["alpha", "beta", "delta"]);
  assert.deepEqual(selected("[!a-d]eta"), ["zeta"]);
  assert.deepEqual(selected("?eta"), ["beta", "zeta"]);
  assert.deepEqual(selected("[z-a]"), ["[z-a]"]);
  assert.deepEqual(selected("square["), ["square["]);
  assert.deepEqual(selected("literal+name"), ["literal+name"]);
});

test("selects resources by method, version, config, and graph depth", () => {
  const { graph, source, base, stage, mart, future, generic, singular, unit, metric, semantic, saved, exposure } = fixture();
  const cases = [
    ["source:raw.orders", [source]],
    ["tag:daily", [base, stage]],
    ["group:finance", [base]],
    ["access:public", [base]],
    ["config:meta.team-name:finance", [base]],
    ["config.materialized:table", [base]],
    ["file:base", [base]],
    ["path:models/mart.sql", [mart]],
    ["fqn:pkg.stage", [stage]],
    ["package:pkg", [source, base, stage, mart, future, generic, singular, unit, semantic, saved, exposure].concat([])],
    ["version:old", [stage]],
    ["version:latest", [mart]],
    ["version:prerelease", [future]],
    ["test_name:unique", [generic]],
    ["test_type:data", [generic, singular]],
    ["test_type:generic", [generic]],
    ["unit_test:stage*", [unit]],
    ["semantic_model:orders_semantic", [semantic]],
    ["saved_query:query", [saved]],
    ["exposure:dashboard", [exposure]],
    ["1+mart", [stage, mart]],
    ["base+1", [base, stage, generic, semantic]],
    ["@stage", [source, base, stage, mart, unit, metric, exposure, saved]],
    ["tag:daily,config.materialized:table", [base]],
  ];
  for (const [expression, expected] of cases) {
    const actual = graph.select(expression);
    if (expression === "package:pkg") assert.ok(actual.has(base.uniqueId));
    else assert.deepEqual([...actual].sort(), expected.map((node) => node.uniqueId).sort(), expression);
  }
  assert.deepEqual([...graph.ancestors([mart.uniqueId], 1)], [mart.uniqueId, stage.uniqueId]);
  assert.deepEqual(
    graph.topologicalSort([mart.uniqueId, base.uniqueId]).map((node) => node.uniqueId),
    [base.uniqueId, mart.uniqueId],
  );
});

test("expands named selectors and validates selector definitions", () => {
  const { graph, base, stage, mart } = fixture();
  const named = new Map([
    ["models", { definition: { method: "resource_type", value: "model" } }],
    [
      "chain",
      { definition: { method: "fqn", value: "pkg.stage", parents: true, parents_depth: 1, children: true, children_depth: 1, indirect_selection: "cautious" } },
    ],
    ["union", { union: ["base", { method: "selector", value: "chain" }], exclude: ["mart"] }],
    ["intersection", { intersection: [{ method: "selector", value: "models" }, "tag:daily"] }],
    ["cycle", "selector:cycle"],
  ]);
  const selected = graph.selectDetailed("selector:chain", undefined, undefined, undefined, named);
  assert.ok(selected.ids.has(base.uniqueId));
  assert.ok(selected.ids.has(stage.uniqueId));
  assert.ok(selected.ids.has(mart.uniqueId));
  assert.ok(selected.criteria.some((criterion) => criterion.mode === "cautious"));
  assert.ok(!graph.select("selector:union", undefined, undefined, undefined, named).has(mart.uniqueId));
  assert.deepEqual([...graph.select("selector:intersection", undefined, undefined, undefined, named)].sort(), [base.uniqueId, stage.uniqueId].sort());
  assert.throws(() => graph.select("selector:cycle", undefined, undefined, undefined, named), { code: "SELECTOR_CYCLE" });
  for (const definition of [
    { union: [], intersection: [] },
    { intersection: [] },
    { method: "tag" },
    { method: "tag", value: "daily", parents: "yes" },
    { method: "tag", value: "daily", children: true, children_depth: -1 },
    { method: "tag", value: "daily", indirect_selection: "bad" },
    { method: "selector", value: "models", parents: true },
    { method: "selector", value: "models", indirect_selection: "eager" },
    { union: [], typo: true },
    { intersection: ["base"], typo: true },
    { exclude: ["base"], typo: true },
    { tag: [] },
    {},
  ]) {
    assert.throws(() => graph.select("selector:invalid", undefined, undefined, undefined, new Map([["invalid", definition], ...named])), {
      code: "INVALID_SELECTOR_YAML",
    });
  }
});

test("subtracts exclusions within a union", () => {
  const { graph, base, stage } = fixture();
  const named = new Map([
    [
      "filtered",
      {
        definition: { union: ["tag:daily", { exclude: [{ method: "fqn", value: "pkg.stage" }] }] },
      },
    ],
  ]);
  const selected = graph.selectDetailed("selector:filtered", undefined, undefined, undefined, named);
  assert.deepEqual([...selected.ids], [base.uniqueId]);
  assert.ok(selected.criteria.every((criterion) => !criterion.ids.has(stage.uniqueId)));
});

test("selects state and result resources and reports missing state", () => {
  const { graph, base } = fixture();
  const state = new Map([
    ["modified", new Set([base.uniqueId])],
    ["result:error", new Set([base.uniqueId])],
    ["source_status:fresher", new Set([base.uniqueId])],
  ]);
  for (const selector of ["state:modified", "result:error", "source_status:fresher"]) {
    assert.deepEqual([...graph.select(selector, undefined, undefined, state)], [base.uniqueId]);
    assert.throws(() => graph.select(selector), { code: "STATE_REQUIRED" });
  }
  assert.throws(() => graph.select("result:error", undefined, undefined, new Map()), { code: "STATE_RUN_RESULTS_NOT_FOUND" });
  assert.throws(() => graph.select("source_status:fresher", undefined, undefined, new Map()), { code: "STATE_SOURCE_RESULTS_NOT_FOUND" });
  for (const selector of ["unknown:x", "tag:", "+", "config:bad", "config..x:y", "state:unknown", "result:unknown", "source_status:unknown"]) {
    assert.throws(() => graph.select(selector, undefined, undefined, state), { code: "INVALID_SELECTOR" }, selector);
  }
});

test("selects metric parents and expands YAML child-parent operators", () => {
  const { graph, source, base, stage, mart, unit } = fixture();
  assert.deepEqual([...graph.select("metric:revenue")], [mart.uniqueId]);
  const named = new Map([
    ["family", { definition: { method: "fqn", value: "pkg.stage", childrens_parents: true, children_depth: 1 } }],
    ["neighbors", { definition: { method: "fqn", value: "pkg.stage", parents: true, parents_depth: 1, children: true, children_depth: 1 } }],
  ]);
  const selected = (name) => [...graph.select(`selector:${name}`, undefined, undefined, undefined, named)].sort();
  assert.deepEqual(selected("family"), [source, base, stage, mart, unit].map((node) => node.uniqueId).sort());
  assert.deepEqual(selected("neighbors"), [base, stage, mart, unit].map((node) => node.uniqueId).sort());

  const orphan = { ...stage, uniqueId: "metric.pkg.orphan", resourceType: "metric", name: "orphan", dependsOn: [] };
  assert.throws(() => new DependencyGraph([orphan]).select("metric:orphan"), { code: "SELECTION_EMPTY" });
});

test("combines nested selector lists, complements, and graph depths", () => {
  const { graph, source, base, stage, mart, unit, metric, exposure } = fixture();
  const named = new Map([
    ["list", [{ tag: "daily" }, { exposure: "dashboard" }]],
    ["complement", { exclude: [{ tag: "daily" }, { resource_type: "metric" }] }],
    ["models", { intersection: [{ resource_type: "model" }, { exclude: { tag: "daily" } }], exclude: { fqn: "pkg.future" } }],
    ["neighbors", { method: "fqn", value: "pkg.stage", parents: true, parents_depth: 1, children: true, children_depth: 1, indirect_selection: "buildable" }],
    ["family", { method: "fqn", value: "pkg.stage", childrens_parents: true, children_depth: 1 }],
    ["zero", { method: "fqn", value: "pkg.stage", parents: true, children: true, parents_depth: 0, children_depth: 0 }],
  ]);
  const select = (name) => graph.selectDetailed(`selector:${name}`, undefined, undefined, undefined, named);
  const ids = (...nodes) => new Set(nodes.map((node) => node.uniqueId));
  assert.deepEqual(select("list").ids, ids(base, stage, exposure));
  const complement = select("complement").ids;
  for (const node of [base, stage, metric]) assert.equal(complement.has(node.uniqueId), false);
  assert.equal(complement.size, graph.nodes.size - 3);
  assert.deepEqual(select("models").ids, ids(mart));
  const neighbors = select("neighbors");
  assert.deepEqual(neighbors.ids, ids(base, stage, mart, unit));
  assert.ok(neighbors.criteria.some((criterion) => criterion.mode === "buildable"));
  assert.deepEqual(select("family").ids, ids(source, base, stage, mart, unit));
  assert.deepEqual(select("zero").ids, ids(stage));
  for (const options of [{ parents: null }, { children: "yes" }, { parents: true, parents_depth: 0.5 }, { childrens_parents: true, children_depth: -1 }]) {
    const invalid = new Map([["invalid", { method: "fqn", value: "pkg.stage", ...options }]]);
    assert.throws(() => graph.select("selector:invalid", undefined, undefined, undefined, invalid), { code: "INVALID_SELECTOR_YAML" });
  }
});

test("selects unit tests by qualified names and expands unbounded parents", () => {
  const { graph, source, base, stage, unit } = fixture();
  for (const selector of ["unit_test:pkg.stage_case", "unit_test:unit_test.pkg.stage_case"]) {
    assert.deepEqual([...graph.select(selector)], [unit.uniqueId]);
  }
  for (const parents_depth of [undefined, null]) {
    const named = new Map([["upstream", { method: "fqn", value: "pkg.stage", parents: true, parents_depth }]]);
    assert.deepEqual(
      [...graph.select("selector:upstream", undefined, undefined, undefined, named)].sort(),
      [base.uniqueId, source.uniqueId, stage.uniqueId].sort(),
    );
  }
});

test("rejects missing or conflicting named selector definitions", () => {
  const { graph } = fixture();
  for (const definition of [undefined, null, 42, { union: [], method: "tag", value: "daily" }, { intersection: [], method: "tag" }]) {
    const named = new Map([["invalid", { definition }]]);
    assert.throws(() => graph.select("selector:invalid", undefined, undefined, undefined, named), { code: "INVALID_SELECTOR_YAML" });
  }
});

test("selects lexical model versions and traverses nested config values", (t) => {
  t.mock.method(console, "warn", () => {});
  const versions = ["alpha", "beta", "gamma"].map((version) => ({
    uniqueId: `model.pkg.orders.${version}`,
    resourceType: "model",
    name: "orders",
    packageName: "pkg",
    path: `models/orders_${version}.sql`,
    fqn: ["pkg", "orders", version],
    tags: [],
    dependsOn: [],
    version,
    latestVersion: "beta",
    versionOrder: "lexical",
    config: { meta: { team: version === "alpha" ? ["finance", "data"] : null } },
  }));
  const graph = new DependencyGraph(versions);
  assert.deepEqual([...graph.select("version:old")], [versions[0].uniqueId]);
  assert.deepEqual([...graph.select("version:prerelease")], [versions[2].uniqueId]);
  assert.deepEqual([...graph.select("config.meta.team:finance")], [versions[0].uniqueId]);
  assert.deepEqual([...graph.select("config.meta.team.name:finance")], []);
  const named = new Map([["invalid", { method: "tag", value: "daily", typo: true }]]);
  assert.throws(() => graph.select("selector:invalid", undefined, undefined, undefined, named), { code: "INVALID_SELECTOR_YAML" });
});
