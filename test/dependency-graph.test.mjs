import assert from "node:assert/strict";
import test from "node:test";
import { DependencyGraph } from "../dist/graph/dependency-graph.js";

function resource(name, options = {}) {
  const resourceType = options.resourceType ?? "model";
  return {
    uniqueId: `${resourceType}.analytics.${name}`,
    name,
    resourceType,
    packageName: "analytics",
    path: `${resourceType === "seed" ? "seeds" : "models"}/${name}.${resourceType === "seed" ? "csv" : "sql"}`,
    fqn: ["analytics", name],
    tags: options.tags ?? [],
    dependsOn: options.dependsOn ?? [],
    config: options.config ?? {},
  };
}

function graphFixture() {
  const base = resource("base");
  const stage = resource("stage", { dependsOn: [base.uniqueId], tags: ["nightly"] });
  const mart = resource("mart", { dependsOn: [stage.uniqueId], tags: ["nightly"] });
  const seed = resource("orders", { resourceType: "seed" });
  return { graph: new DependencyGraph([base, stage, mart, seed]), base, stage, mart, seed };
}

test("selects nodes by tag and intersects selector criteria", () => {
  const { graph, stage, mart } = graphFixture();
  assert.deepEqual(graph.select("tag:nightly,resource_type:model"), new Set([stage.uniqueId, mart.uniqueId]));
});

test("expands parent selectors to descendants and applies exclusions", () => {
  const { graph, base, stage, mart } = graphFixture();
  assert.deepEqual(graph.select("base+"), new Set([base.uniqueId, stage.uniqueId, mart.uniqueId]));
  assert.deepEqual(graph.select("base+", "stage"), new Set([base.uniqueId, mart.uniqueId]));
});

test("orders selected resources by dependency", () => {
  const { graph, base, stage, mart } = graphFixture();
  assert.deepEqual(
    graph.topologicalSort([mart.uniqueId, stage.uniqueId, base.uniqueId]).map((node) => node.uniqueId),
    [base.uniqueId, stage.uniqueId, mart.uniqueId],
  );
});

test("resolves named selectors containing unions", () => {
  const { graph, stage, mart, seed } = graphFixture();
  const selectors = new Map([["nightly_or_seed", { definition: { union: ["tag:nightly", "resource_type:seed"] } }]]);
  assert.deepEqual(
    graph.select("selector:nightly_or_seed", undefined, undefined, undefined, selectors),
    new Set([stage.uniqueId, mart.uniqueId, seed.uniqueId]),
  );
});

test("selects the remaining resources from an exclude-only definition", () => {
  const { graph, base, seed } = graphFixture();
  const selectors = new Map([["without_nightly", { definition: { exclude: ["tag:nightly"] } }]]);
  const selection = graph.selectDetailed("selector:without_nightly", undefined, undefined, undefined, selectors);
  assert.deepEqual(selection.ids, new Set([base.uniqueId, seed.uniqueId]));
  assert.deepEqual(selection.criteria[0].ids, selection.ids);
});

test("reports invalid selectors, duplicate resource ids, and dependency cycles", () => {
  const { graph, base } = graphFixture();
  assert.throws(() => graph.select("unknown:value"), { code: "INVALID_SELECTOR" });
  assert.throws(() => new DependencyGraph([base, base]), { code: "DUPLICATE_RESOURCE" });

  const first = resource("first", { dependsOn: ["model.analytics.second"] });
  const second = resource("second", { dependsOn: [first.uniqueId] });
  assert.throws(() => new DependencyGraph([first, second]).topologicalSort(), { code: "DEPENDENCY_CYCLE" });
});
