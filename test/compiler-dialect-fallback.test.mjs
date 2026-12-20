import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

test("falls back to DuckDB when a dialect resolver fails", async () => {
  const sqlLens = import.meta.resolve("sqllens");
  const replacement = `
    export * from ${JSON.stringify(sqlLens)};
    import { resolveDialect as original } from ${JSON.stringify(sqlLens)};
    export function resolveDialect(name) {
      if (name === "unavailable_fixture") throw new Error("Dialect unavailable");
      return original(name);
    }
  `;
  let replacements = 0;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "sqllens" && context.parentURL?.endsWith("/compiler/compiler.js")) {
        replacements += 1;
        return { url: `data:text/javascript,${encodeURIComponent(replacement)}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { injectEphemeralCtes } = await import("../dist/compiler/compiler.js");
    assert.equal(replacements, 1);
    const parent = { uniqueId: "model.example.prep", alias: "prep", config: { materialized: "ephemeral" }, compiledCode: "select 1 as id" };
    const node = { adapter: "unavailable_fixture", compiledCode: "select (1) as value", dependsOn: [parent.uniqueId] };
    const discovered = { nodes: [parent] };
    const limits = { MAX_GROUPING_DEPTH: 1, MAX_GROUPING_TOKENS: null };
    assert.match(injectEphemeralCtes(node, discovered, undefined, undefined, limits), /__dbt__cte__prep/);
    node.compiledCode = "select ((1)) as value";
    assert.throws(() => injectEphemeralCtes(node, discovered, undefined, undefined, limits), { code: "SQLPARSE_LIMIT_EXCEEDED" });
  } finally {
    hooks.deregister();
  }
});
