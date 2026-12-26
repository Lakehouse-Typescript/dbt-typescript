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
  assert.throws(() => graph.topologicalSort(["model.analytics.missing"]), {
    code: "RESOURCE_NOT_FOUND",
    message: /model\.analytics\.missing/,
  });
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

test("traverses and orders every three-model dependency graph", () => {
  const names = ["first", "second", "third"];
  const edges = names.flatMap((_name, parent) => names.flatMap((_other, child) => (parent === child ? [] : [[parent, child]])));

  for (let mask = 0; mask < 1 << edges.length; mask += 1) {
    const nodes = names.map((name) => resource(name));
    const links = edges.filter((_edge, index) => (mask & (1 << index)) !== 0);
    for (const [parent, child] of links) nodes[child].dependsOn.push(nodes[parent].uniqueId);
    const graph = new DependencyGraph(nodes);

    for (const seeds of [[0], [1, 2], [0, 0]]) {
      for (const depth of [0, 1, 2, Number.POSITIVE_INFINITY]) {
        for (const reverse of [false, true]) {
          const expected = new Set(seeds);
          let frontier = new Set(seeds);
          for (let step = 0; step < depth && frontier.size > 0; step += 1) {
            const next = new Set();
            for (const [parent, child] of links) {
              const from = reverse ? child : parent;
              const to = reverse ? parent : child;
              if (frontier.has(from) && !expected.has(to)) next.add(to);
            }
            for (const id of next) expected.add(id);
            frontier = next;
          }
          const actual = graph[reverse ? "ancestors" : "descendants"](
            seeds.map((index) => nodes[index].uniqueId),
            depth,
          );
          assert.deepEqual(actual, new Set([...expected].map((index) => nodes[index].uniqueId)), `graph ${mask}, depth ${depth}, reverse ${reverse}`);
        }
      }
    }

    const reachable = names.map((_name, from) => names.map((_other, to) => links.some(([parent, child]) => parent === from && child === to)));
    for (let via = 0; via < names.length; via += 1) {
      for (let from = 0; from < names.length; from += 1) {
        for (let to = 0; to < names.length; to += 1) reachable[from][to] ||= reachable[from][via] && reachable[via][to];
      }
    }
    if (reachable.some((row, index) => row[index])) {
      assert.throws(() => graph.topologicalSort(), { code: "DEPENDENCY_CYCLE" }, `graph ${mask}`);
    } else {
      const order = graph.topologicalSort().map((node) => node.uniqueId);
      for (const [parent, child] of links) assert.ok(order.indexOf(nodes[parent].uniqueId) < order.indexOf(nodes[child].uniqueId), `graph ${mask}`);
    }
  }
});

test("orders deep chains even when the last model comes first", () => {
  const nodes = Array.from({ length: 20_000 }, (_, i) => resource(String(i), { dependsOn: i ? [`model.analytics.${i - 1}`] : [] }));
  const graph = new DependencyGraph([...nodes].reverse());
  assert.deepEqual(graph.topologicalSort(), nodes);
  assert.deepEqual(graph.topologicalSort([nodes.at(-1).uniqueId, nodes[0].uniqueId]), [nodes[0], nodes.at(-1)]);
});

test("reports only the cycle reached through unselected parents", () => {
  const graph = new DependencyGraph(["leaf", "a", "b"].map((name, i) => resource(name, { dependsOn: [`model.analytics.${i === 1 ? "b" : "a"}`] })));
  assert.throws(() => graph.topologicalSort(["model.analytics.leaf"]), {
    code: "DEPENDENCY_CYCLE",
    message: "Dependency cycle detected: a -> b -> a",
  });
});

test("treats selector method names as ordinary resources without a colon", () => {
  const names = ["state", "result", "source_status", "selector", "config", "metric"];
  const nodes = names.map((name) => resource(name));
  const graph = new DependencyGraph(nodes);
  for (const node of nodes) assert.deepEqual([...graph.select(node.name)], [node.uniqueId]);
  assert.deepEqual([...graph.select("config.sql")], ["model.analytics.config"]);
  assert.deepEqual(
    [...graph.select(names.join(" "), "state result")],
    nodes.slice(2).map((node) => node.uniqueId),
  );
  assert.throws(() => graph.select("state:modified"), { code: "STATE_REQUIRED" });
  assert.throws(() => graph.select("selector:missing"), { code: "SELECTOR_NOT_FOUND" });
  assert.throws(() => graph.select("config:"), { code: "INVALID_SELECTOR" });
});

test("bulk selection preserves term order, ambiguous names, version aliases and graph expansion", () => {
  const base = resource("base", { tags: ["daily"] });
  const other = { ...base, tags: [], uniqueId: "model.other.base", packageName: "other", fqn: ["other", "base"] };
  const stage = { ...resource("stage", { dependsOn: [base.uniqueId] }), version: 2, originalFilePath: "models\\stg.sql" };
  const mart = resource("mart", { dependsOn: [stage.uniqueId] });
  const graph = new DependencyGraph([base, other, stage, mart]);
  const terms = [
    ["mart", [mart]],
    ["base", [base, other]],
    ["stage.v2", [stage]],
    ["stage_v2", [stage]],
    ["stg.sql", [stage]],
    ["stg", [stage]],
    ["analytics.base", [base]],
    [other.uniqueId, [other]],
    ["base+1", [base, other, stage]],
    ["+stage", [stage, base]],
    ["@base", [base, other, stage, mart]],
    ["ma*", [mart]],
    ["base", [base, other]],
  ];
  const expression = terms.map(([term]) => term).join(" ");
  const selection = graph.selectDetailed(expression, undefined, undefined, undefined, undefined, "cautious");
  assert.deepEqual([...selection.ids], [mart.uniqueId, base.uniqueId, other.uniqueId, stage.uniqueId]);
  assert.deepEqual(
    selection.criteria.map(({ ids }) => [...ids]),
    terms.map(([, nodes]) => nodes.map((node) => node.uniqueId)),
  );
  assert.ok(selection.criteria.every(({ mode }) => mode === "cautious"));
  assert.deepEqual([...graph.select("base,tag:daily stage,ma*")], [base.uniqueId]);
  stage.originalFilePath = "models/new_stage.sql";
  assert.deepEqual([...graph.select("new_stage mart")], [stage.uniqueId, mart.uniqueId]);
});

test("looks up a list of exact names in a single pass over the graph", () => {
  let reads = 0;
  const nodes = Array.from({ length: 100 }, (_, index) => ({
    ...resource(`orders_${index}`),
    get fqn() {
      reads++;
      return ["analytics", `orders_${index}`];
    },
  }));
  const graph = new DependencyGraph(nodes);
  const selected = graph.select(nodes.map((node) => node.name).join(" "));
  assert.equal(selected.size, nodes.length);
  assert.ok(reads <= nodes.length, `read ${reads} qualified names for ${nodes.length} resources`);
});
