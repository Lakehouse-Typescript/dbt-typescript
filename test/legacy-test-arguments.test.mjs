import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

async function createProject(flags = "", genericTestOptions = ["values: [new, paid]"]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-legacy-test-arguments-"));
  await mkdir(path.join(root, "models"), { recursive: true });
  await writeFile(
    path.join(root, "dbt_project.yml"),
    [
      "name: legacy_test_arguments",
      "version: '1.0.0'",
      "config-version: 2",
      ...(flags ? ["flags:", ...flags.split("\n").map((line) => `  ${line}`)] : []),
    ].join("\n"),
  );
  await writeFile(path.join(root, "models", "orders.sql"), "select 'new' as status\n");
  await writeFile(
    path.join(root, "models", "schema.yml"),
    [
      "version: 2",
      "models:",
      "  - name: orders",
      "    columns:",
      "      - name: status",
      "        data_tests:",
      "          - accepted_values:",
      ...genericTestOptions.map((line) => `              ${line}`),
    ].join("\n"),
  );
  return root;
}

async function discover(root) {
  const project = await loadProject(root);
  return discoverProject(project, { partialParse: false });
}

test("accepts legacy accepted_values arguments and emits a deprecation warning", async () => {
  const root = await createProject();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...values) => warnings.push(values.join(" "));
  try {
    const discovered = await discover(root);
    const generatedTest = discovered.nodes.find((node) => node.resourceType === "test");
    assert.ok(generatedTest, "project discovery should create the accepted_values test");
    assert.match(generatedTest.rawCode, /NOT IN \('new', 'paid'\)/);
    assert.match(warnings.join("\n"), /MissingArgumentsPropertyInGenericTestDeprecation/);
  } finally {
    console.warn = originalWarn;
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps strict generic-test argument validation available by flag", async () => {
  const root = await createProject("require_generic_test_arguments_property: true");
  try {
    await assert.rejects(discover(root), { code: "INVALID_GENERIC_TEST" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("accepts nested generic-test arguments and config", async () => {
  const root = await createProject("", ["arguments:", "  values: [new, paid]", "config:", "  severity: warn"]);
  try {
    const discovered = await discover(root);
    const generatedTest = discovered.nodes.find((node) => node.resourceType === "test");
    assert.ok(generatedTest, "project discovery should create the accepted_values test");
    assert.match(generatedTest.rawCode, /NOT IN \('new', 'paid'\)/);
    assert.equal(generatedTest.config.severity, "warn");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("merges legacy test configuration with nested config", async () => {
  const root = await createProject("", ["values: [new, paid]", "severity: warn", "tags: [legacy]", "config:", "  severity: error"]);
  try {
    const discovered = await discover(root);
    const generatedTest = discovered.nodes.find((node) => node.resourceType === "test");
    assert.equal(generatedTest.config.severity, "error");
    assert.deepEqual(generatedTest.tags, ["legacy"]);
    assert.match(generatedTest.rawCode, /NOT IN \('new', 'paid'\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
