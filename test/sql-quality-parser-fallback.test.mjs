import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("uses lexical linting and fixes when the SQL parser fails", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-sql-parser-fallback-"));
  const parserUrl = import.meta.resolve("sqllens");
  const replacement = `export * from ${JSON.stringify(parserUrl)}; export function parse() { throw new Error("Parser unavailable"); }`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "sqllens" && context.parentURL?.endsWith("/cli/sql-quality.js")) {
        return { url: `data:text/javascript,${encodeURIComponent(replacement)}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { runSqlQualityCommand } = await import("../dist/cli/sql-quality.js");
    const project = { root, configPath: path.join(root, "dbt_project.yml"), config: { name: "example", raw: { flags: {} } } };
    const file = path.join(root, "query.sql");
    await writeFile(
      path.join(root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = postgres\n[sqlfluff:rules:capitalisation.identifiers]\nextended_capitalisation_policy = lower\n[sqlfluff:rules:capitalisation.types]\nextended_capitalisation_policy = upper\n",
    );
    await writeFile(file, "select CustomerId as OrderId, cast(amount as decimal(8, 2)), id::integer from Orders\n");
    const logs = [];
    t.mock.method(console, "log", (message) => logs.push(message));
    const args = { command: "lint", positional: ["query.sql"], rules: "LT02,CP02,CP05", output: "json" };
    assert.equal(await runSqlQualityCommand(args, project), 1);
    const diagnostics = JSON.parse(logs[0]);
    assert.ok(diagnostics.some((entry) => entry.code === "CP02"));
    assert.equal(diagnostics.filter((entry) => entry.code === "CP05").length, 2);
    assert.equal(
      diagnostics.some((entry) => entry.code === "LT02"),
      false,
    );
    await runSqlQualityCommand({ ...args, fix: true }, project);
    const fixed = await readFile(file, "utf8");
    assert.match(fixed, /customerid as orderid/);
    assert.match(fixed, /cast\(amount as DECIMAL\(8, 2\)\),\s*id::INTEGER/);
    assert.match(fixed, /from\s+orders/);
  } finally {
    hooks.deregister();
    await rm(root, { recursive: true, force: true });
  }
});
