import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { loadProjectSelectors } from "../dist/project/selectors.js";

async function withProject(source, action) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-selectors-"));
  try {
    await writeFile(path.join(root, "selectors.yml"), source);
    await action(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("loads selector definitions and evaluates target-based defaults", async () => {
  await withProject(
    [
      "version: 2",
      "selectors:",
      "  - name: production_models",
      "    description: Production models and their dependencies",
      "    default: \"{{ target.name == 'prod' }}\"",
      "    definition:",
      "      method: path",
      "      value: models/marts",
      "      children: true",
      "  - name: quality_checks",
      "    definition:",
      "      union:",
      "        - method: tag",
      "          value: critical",
      "        - method: path",
      "          value: tests/",
    ].join("\n"),
    async (root) => {
      const selectors = await loadProjectSelectors(root, { targetName: "prod", target: { type: "duckdb" } });
      assert.deepEqual(selectors, [
        {
          name: "production_models",
          description: "Production models and their dependencies",
          default: true,
          definition: { method: "path", value: "models/marts", children: true },
        },
        {
          name: "quality_checks",
          definition: {
            union: [
              { method: "tag", value: "critical" },
              { method: "path", value: "tests/" },
            ],
          },
        },
      ]);
    },
  );
});

test("reports malformed selector definitions with their source path", async () => {
  await withProject(
    ["selectors:", "  - name: broken", "    definition:", "      method: path", "      value: models", "      unknown: true"].join("\n"),
    async (root) => {
      await assert.rejects(
        loadProjectSelectors(root),
        (error) => error.code === "INVALID_SELECTOR_YAML" && error.filePath.endsWith("selectors.yml") && error.message.includes("unknown"),
      );
    },
  );
});

test("rejects duplicate selector names and multiple default selectors", async () => {
  await withProject(
    [
      "selectors:",
      "  - name: repeated",
      "    definition: {method: tag, value: core}",
      "  - name: repeated",
      "    definition: {method: path, value: models}",
    ].join("\n"),
    async (root) => {
      await assert.rejects(loadProjectSelectors(root), (error) => error.code === "DUPLICATE_SELECTOR");
    },
  );

  await withProject(
    [
      "selectors:",
      "  - name: first",
      "    default: true",
      "    definition: {method: tag, value: first}",
      "  - name: second",
      "    default: true",
      "    definition: {method: tag, value: second}",
    ].join("\n"),
    async (root) => {
      await assert.rejects(loadProjectSelectors(root), (error) => error.code === "MULTIPLE_DEFAULT_SELECTORS");
    },
  );
});

test("returns no selectors when the project has no selector file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-selectors-"));
  try {
    assert.deepEqual(await loadProjectSelectors(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
