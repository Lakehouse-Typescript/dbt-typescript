import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProjectSelectors } from "../dist/project/selectors.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-selector-yaml-"));
  try {
    const write = (source) => writeFile(path.join(root, "selectors.yml"), source);
    await run(root, write);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const code = (expected) => (error) => error.code === expected;

test("validates nested selector lists and rejects recursive lists", () =>
  fixture(async (root, write) => {
    await write("selectors: [{name: daily, definition: [{tag: daily}, {tag: active}]}]");
    const [selector] = await loadProjectSelectors(root);
    assert.deepEqual(selector.definition, [{ tag: "daily" }, { tag: "active" }]);
    await write("selectors: [{name: recursive, definition: &cycle [*cycle]}]");
    await assert.rejects(loadProjectSelectors(root), code("INVALID_SELECTOR_YAML"));
  }));

test("loads selectors with target defaults and nested definitions", async () =>
  fixture(async (root, write) => {
    assert.deepEqual(await loadProjectSelectors(root), []);
    await write("");
    assert.deepEqual(await loadProjectSelectors(root), []);
    await write(
      [
        "version: 2",
        "selectors:",
        "  - name: daily",
        "    description: Daily models",
        "    default: \"{{ target.name == 'prod' }}\"",
        "    definition:",
        "      union:",
        "        - method: tag",
        "          value: daily",
        "          parents: true",
        "          parents_depth: 2",
        "          indirect_selection: cautious",
        "        - intersection:",
        "            - method: resource_type",
        "              value: model",
        "            - tag: active",
        "      exclude:",
        "        - tag: archived",
        "  - name: others",
        "    default: false",
        "    definition: 'tag:other'",
      ].join("\n"),
    );
    const selectors = await loadProjectSelectors(root, { targetName: "prod" });
    assert.equal(selectors[0].default, true);
    assert.equal(selectors[0].description, "Daily models");
    assert.equal(selectors[0].definition.union[0].parents_depth, 2);
    assert.equal(selectors[1].default, undefined);
    await assert.rejects(loadProjectSelectors(root), code("PROFILE_TARGET_NOT_FOUND"));
    const other = await loadProjectSelectors(root, { targetName: "dev" });
    assert.equal(other[0].default, undefined);
  }));

test("defers Jinja defaults while rendering the rest of the file", async () =>
  fixture(async (root, write) => {
    await write(
      [
        "selectors:",
        "  - name: daily",
        "    default: >-",
        "      {{ target.name == 'prod' }}",
        "    definition: {tag: placeholder}",
        "  - name: weekly",
        "    default: \"{{ target.name == 'dev' }}\"",
        "    definition: {tag: weekly}",
      ].join("\n"),
    );
    let rendered;
    const selectors = await loadProjectSelectors(root, {
      resolveDefaults: false,
      render(source) {
        rendered = source;
        return source.replace("placeholder", "daily");
      },
    });
    assert.match(rendered, /__DBT_TYPESCRIPT_DEFERRED_SELECTOR_DEFAULT_/);
    assert.equal(selectors[0].definition.tag, "daily");
    assert.equal(selectors[0].default, undefined);
    assert.match(selectors[1].name, /weekly/);
  }));

test("validates selector structure, options and defaults", async () =>
  fixture(async (root, write) => {
    const cases = [
      ["selectors: [", "INVALID_SELECTOR_YAML"],
      ["version: []\nselectors: []", "INVALID_SELECTOR_YAML"],
      ["selectors: {}", "INVALID_SELECTOR_YAML"],
      ["selectors: [{name: a}]", "INVALID_SELECTOR_YAML"],
      ["selectors: [{name: a, definition: {tag: x}, description: 3}]", "INVALID_SELECTOR_YAML"],
      ["selectors: [{name: a, default: true, definition: x}, {name: b, default: true, definition: y}]", "MULTIPLE_DEFAULT_SELECTORS"],
      ["selectors: [{name: a, default: 3, definition: x}]", "INVALID_SELECTOR_YAML"],
      ...[
        "{union: [], intersection: []}",
        "{intersection: []}",
        "{union: 2}",
        "{union: [], extra: 1}",
        "{method: tag}",
        "{method: tag, value: []}",
        "{method: tag, value: x, extra: 1}",
        "{method: tag, value: x, parents: 1}",
        "{method: tag, value: x, children_depth: -1}",
        "{method: tag, value: x, indirect_selection: wrong}",
        "{method: selector, value: x, parents: true}",
        "{method: selector, value: x, indirect_selection: eager}",
        "{exclude: x}",
        "{exclude: [], tag: x}",
        "{tag: []}",
        "{tag: null}",
        "{tag: x, path: y}",
        "null",
      ].map((definition) => ["selectors: [{name: a, definition: " + definition + "}]", "INVALID_SELECTOR_YAML"]),
    ];
    for (const [source, expected] of cases) {
      await write(source);
      await assert.rejects(loadProjectSelectors(root), code(expected), source);
    }
    await write("selectors: [{name: a, definition: x}, {name: a, definition: y}]");
    await assert.rejects(loadProjectSelectors(root), code("DUPLICATE_SELECTOR"));
  }));

test("handles selector defaults in CRLF files and preserves deferred templates", async () =>
  fixture(async (root, write) => {
    const source = [
      "# __DBT_TYPESCRIPT_DEFERRED_SELECTOR_DEFAULT_",
      "selectors:",
      "  - name: production",
      "    default: >-",
      "      {{ target.name == 'prod' }}",
      "    definition: {tag: daily}",
      "  - name: development",
      "    default: \"{{ target.name == 'dev' }}\"",
      "    definition: {tag: weekly}",
      "  - name: static",
      "    default: false",
      "    definition: {tag: monthly}",
      "other: value",
    ].join("\r\n");
    await write(source);
    let protectedSource;
    const deferred = await loadProjectSelectors(root, {
      resolveDefaults: false,
      render: (value) => {
        protectedSource = value;
        return value;
      },
    });
    assert.equal(deferred.length, 3);
    assert.ok(deferred.every((selector) => selector.default === undefined));
    assert.doesNotMatch(protectedSource, /target\.name/);
    assert.match(protectedSource, /other: value/);
    const resolved = await loadProjectSelectors(root, { targetName: "dev" });
    assert.equal(resolved[1].default, true);
    assert.equal(resolved[0].default, undefined);
  }));

test("reports recursive selectors, invalid template defaults and unreadable files", async () =>
  fixture(async (root, write) => {
    await write("selectors: [{name: cyclic, definition: &cycle {exclude: [*cycle]}}]");
    await assert.rejects(loadProjectSelectors(root), { code: "INVALID_SELECTOR_YAML" });
    await write('selectors: [{name: broken, default: "{{ target. }}", definition: x}]');
    await assert.rejects(loadProjectSelectors(root, { targetName: "dev" }), { code: "INVALID_SELECTOR_YAML" });
    await write("selectors: [{name: broken, default: \"{{ 'bad' | as_bool }}\", definition: x}]");
    await assert.rejects(loadProjectSelectors(root, { targetName: "dev" }), { code: "INVALID_SELECTOR_YAML" });
    await rm(path.join(root, "selectors.yml"));
    await mkdir(path.join(root, "selectors.yml"));
    await assert.rejects(loadProjectSelectors(root), { code: "INVALID_SELECTOR_YAML" });
  }));

test("protects quoted, unquoted and block Jinja defaults while rendering selectors", () =>
  fixture(async (root, write) => {
    await write(
      [
        "selectors:",
        "  - name: unquoted",
        "    default: {{ target.name == 'prod' }}",
        "    definition: {tag: placeholder}",
        "  - name: quoted",
        "    default: \"{{ target.name == 'dev' }}\"",
        "    definition: {tag: daily}",
        "  - name: block",
        "    default: >-",
        "      {{ target.name == 'test' }}",
        "    definition: {tag: weekly}",
      ].join("\r\n"),
    );
    let rendered;
    const selectors = await loadProjectSelectors(root, {
      resolveDefaults: false,
      render(source) {
        rendered = source;
        return source.replace("placeholder", "active");
      },
    });
    assert.equal((rendered.match(/__DBT_TYPESCRIPT_DEFERRED_SELECTOR_DEFAULT_/g) ?? []).length, 3);
    assert.deepEqual(
      selectors.map((selector) => selector.definition.tag),
      ["active", "daily", "weekly"],
    );
    assert.ok(selectors.every((selector) => selector.default === undefined));
  }));

test("evaluates nullable defaults and accepts nullable selector exclusions", () =>
  fixture(async (root, write) => {
    await write(
      [
        "selectors:",
        "  - name: disabled",
        "    default: null",
        "    definition: {union: [], exclude: null}",
        "  - name: enabled",
        '    default: "{{ true | as_bool }}"',
        "    definition: {method: tag, value: active, exclude: null}",
      ].join("\n"),
    );
    const selectors = await loadProjectSelectors(root, { targetName: "dev" });
    assert.deepEqual(
      selectors.map((selector) => selector.default),
      [undefined, true],
    );
  }));

test("protects nested quotes in selector defaults during deferred rendering", () =>
  fixture(async (root, write) => {
    await write(
      [
        "selectors:",
        "  - name: double",
        '    default: "{{ target.name == "prod" }}"',
        "    definition: {tag: daily}",
        "  - name: single",
        "    default: '{{ target.name == 'dev' }}'",
        "    definition: {tag: weekly}",
      ].join("\n"),
    );
    let protectedSource;
    const selectors = await loadProjectSelectors(root, {
      resolveDefaults: false,
      render(source) {
        protectedSource = source;
        return source;
      },
    });
    assert.equal((protectedSource.match(/__DBT_TYPESCRIPT_DEFERRED_SELECTOR_DEFAULT_/g) ?? []).length, 2);
    assert.doesNotMatch(protectedSource, /target\.name/);
    assert.deepEqual(
      selectors.map(({ name, definition }) => [name, definition.tag]),
      [
        ["double", "daily"],
        ["single", "weekly"],
      ],
    );
  }));

test("surfaces selector access failures other than missing files", () =>
  fixture(async (root) => {
    await symlink("selectors.yml", path.join(root, "selectors.yml"));
    await assert.rejects(loadProjectSelectors(root), { code: "ELOOP" });
  }));
