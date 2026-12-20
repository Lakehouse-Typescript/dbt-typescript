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

test("defers multiline selector defaults until a target is available", async () => {
  await withProject(
    ["selectors:", "  - name: production", "    default: >-", "      {{ target.name == 'prod' }}", "    definition: {method: tag, value: production}"].join(
      "\n",
    ),
    async (root) => {
      assert.deepEqual(await loadProjectSelectors(root, { resolveDefaults: false }), [
        { name: "production", definition: { method: "tag", value: "production" } },
      ]);
      assert.equal((await loadProjectSelectors(root, { targetName: "prod" }))[0].default, true);
      assert.equal((await loadProjectSelectors(root, { targetName: "dev" }))[0].default, undefined);
    },
  );
});

test("reports selector default rendering failures with the file path", async () => {
  await withProject(
    ["selectors:", "  - name: broken", '    default: "{{ missing() }}"', "    definition: {method: tag, value: production}"].join("\n"),
    async (root) => {
      await assert.rejects(
        loadProjectSelectors(root, { targetName: "dev" }),
        (error) => error.code === "INVALID_SELECTOR_YAML" && error.filePath === path.join(root, "selectors.yml") && /broken/.test(error.message),
      );
    },
  );
});

test("protects quoted and folded defaults while preserving CRLF and marker text", async () => {
  const marker = "__DBT_TYPESCRIPT_DEFERRED_SELECTOR_DEFAULT_";
  const source = [
    "selectors:",
    "  - name: daily",
    `    description: '${marker}'`,
    `    default: "{{ target.name == 'prod' }}"`,
    "    definition: {method: tag, value: daily}",
    "  - name: weekly",
    "    default: >-",
    "      {{ target.name == 'staging' }}",
    "",
    "    definition: {method: tag, value: weekly}",
    "  - name: local",
    "    default: false",
    "    definition: {method: tag, value: local}",
  ].join("\r\n");
  await withProject(source, async (root) => {
    let renderedSource;
    const selectors = await loadProjectSelectors(root, {
      resolveDefaults: false,
      render: (value) => {
        renderedSource = value;
        return value;
      },
    });
    assert.equal(renderedSource.includes("target.name"), false);
    assert.equal(renderedSource.includes(`${marker}_0__`), true);
    assert.equal(renderedSource.split("\r\n").length, source.split("\r\n").length);
    assert.deepEqual(selectors, [
      { name: "daily", description: marker, definition: { method: "tag", value: "daily" } },
      { name: "weekly", definition: { method: "tag", value: "weekly" } },
      { name: "local", definition: { method: "tag", value: "local" } },
    ]);
  });
});
