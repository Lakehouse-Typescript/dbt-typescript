import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { discoverProject } from "../dist/project/discover.js";
import { loadProject } from "../dist/config/project.js";

async function discoverLongGenericTest(config = "") {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-generic-test-name-"));
  const modelName = `orders_${"m".repeat(72)}`;
  const columnName = `customer_${"c".repeat(32)}`;
  try {
    await mkdir(path.join(root, "models"), { recursive: true });
    await mkdir(path.join(root, "macros"), { recursive: true });
    await writeFile(path.join(root, "dbt_project.yml"), [
      "name: generated_test_names",
      "version: '1.0.0'",
      "config-version: 2",
      "vars:",
      "  test_severity: warn",
      "  environment: development"
    ].join("\n"));
    await writeFile(path.join(root, "models", `${modelName}.sql`), `select 1 as ${columnName}\n`);
    await writeFile(path.join(root, "models", "schema.yml"), [
      "version: 2",
      "models:",
      `  - name: ${modelName}`,
      "    columns:",
      `      - name: ${columnName}`,
      "        data_tests:",
      "          - column_non_empty:",
      ...(config ? config.split("\n").map((line) => `              ${line}`) : ["              arguments: {}"])
    ].join("\n"));
    await writeFile(path.join(root, "macros", "column_non_empty.sql"), [
      "{% test column_non_empty(model, column_name) %}",
      "select * from {{ model }} where {{ column_name }} is null",
      "{% endtest %}"
    ].join("\n"));

    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const generatedTest = discovered.nodes.find((node) => node.resourceType === "test");
    assert.ok(generatedTest, "project discovery should create the generic test");
    return { root, generatedTest };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

test("sets config aliases to auto-truncated generic test names", async () => {
  const { root, generatedTest } = await discoverLongGenericTest();
  try {
    assert.ok(generatedTest.name.length <= 100);
    assert.match(generatedTest.name, /_[a-f0-9]{10}$/);
    assert.equal(generatedTest.alias, generatedTest.name);
    assert.equal(generatedTest.config.alias, generatedTest.name);
    assert.equal(generatedTest.unrenderedConfig?.alias, generatedTest.name);
    assert.equal(generatedTest.testConfigBase?.alias, generatedTest.name);
    assert.equal(generatedTest.checksum.name, "none");
    assert.ok(generatedTest.rawCode.includes(`config(alias="${generatedTest.name}")`));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves an explicit alias for an auto-truncated generic test", async () => {
  const { root, generatedTest } = await discoverLongGenericTest([
    "config:",
    "  alias: short_custom_alias"
  ].join("\n"));
  try {
    assert.ok(generatedTest.name.length <= 100);
    assert.equal(generatedTest.alias, generatedTest.name);
    assert.equal(generatedTest.config.alias, "short_custom_alias");
    assert.equal(generatedTest.unrenderedConfig?.alias, "short_custom_alias");
    assert.ok(generatedTest.rawCode.includes('config(alias="short_custom_alias")'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renders Jinja config expressions inside generated generic tests", async () => {
  const { root, generatedTest } = await discoverLongGenericTest([
    "config:",
    "  severity: \"{{ var('test_severity', 'error') }}\"",
    "  meta:",
    "    owner: analytics",
    "    environment: \"{{ var('environment') }}\""
  ].join("\n"));
  try {
    assert.ok(generatedTest.rawCode.includes("severity=var('test_severity', 'error')"));
    assert.ok(generatedTest.rawCode.includes('meta={"environment":var(\'environment\'),"owner":"analytics"}'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
