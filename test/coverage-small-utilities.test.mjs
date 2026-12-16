import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import nunjucks from "nunjucks";
import { isDbtCdnAdbcDriverName, installDbtCdnAdbcDriver, resolveDbtCdnAdbcDriverForAdapter } from "../dist/adapter/adbc/driver-installer.js";
import { showDbtHint, DBT_HINT_MESSAGES } from "../dist/core/hints.js";
import { installNativeJinjaCaptureFilter, renderNativeJinjaExpression } from "../dist/core/jinja-native.js";
import { isDbtPathIgnored, loadDbtIgnore } from "../dist/project/dbt-ignore.js";
import { dbtLoremIpsum, dbtRandomChoice, dbtRandomRange, dbtRandomSeedArgument, extractDbtRandomCall } from "../dist/compiler/jinja-random.js";
import { validateSemanticModelName } from "../dist/project/semantic-model-name.js";
import { runSystemCommand } from "../dist/cli/system.js";

test("validates semantic model names with file and error context", () => {
  assert.doesNotThrow(() => validateSemanticModelName("orders", "models/orders.yml"));
  assert.doesNotThrow(() => validateSemanticModelName("orders_analytics", "models/orders.yml"));
  assert.throws(
    () => validateSemanticModelName("orders__daily", "models/orders.yml"),
    (error) => error.code === "INVALID_SEMANTIC_MODEL" && error.filePath === "models/orders.yml",
  );
  assert.throws(
    () => validateSemanticModelName("orders__daily", "models/orders.yml", "INVALID_METRIC"),
    (error) => error.code === "INVALID_METRIC" && error.filePath === "models/orders.yml",
  );
});

test("shows hints once per cooldown and tolerates unreadable timestamp storage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-hints-"));
  const timestamp = 10_000_000_000;
  const output = [];
  const originalInfo = console.info;
  console.info = (message) => output.push(message);
  try {
    assert.equal(await showDbtHint("reuse_relations_on_too_many_models", { enabled: false, homeDirectory: root, now: timestamp }), false);
    assert.equal(await showDbtHint("reuse_relations_on_too_many_models", { homeDirectory: root, now: timestamp }), true);
    assert.equal(await showDbtHint("reuse_relations_on_too_many_models", { homeDirectory: root, now: timestamp + 1_000 }), false);
    assert.equal(await showDbtHint("reuse_relations_on_too_many_models", { homeDirectory: root, now: timestamp + 8 * 24 * 60 * 60 * 1_000 }), true);
    assert.equal(output.length, 2);
    assert.ok(output[0].includes(DBT_HINT_MESSAGES.reuse_relations_on_too_many_models));

    const filePath = path.join(root, ".dbt", "hint_ts.json");
    await writeFile(filePath, "{broken");
    assert.equal(await showDbtHint("reuse_relations_on_too_many_models", { homeDirectory: root, now: timestamp + 20 * 24 * 60 * 60 * 1_000 }), true);
    assert.match(await readFile(filePath, "utf8"), /reuse_relations_on_too_many_models/);
    await writeFile(filePath, "[]");
    assert.equal(await showDbtHint("reuse_relations_on_too_many_models", { homeDirectory: root, now: timestamp + 30 * 24 * 60 * 60 * 1_000 }), true);
    await writeFile(filePath, '{"reuse_relations_on_too_many_models":1e999,"other":"invalid"}');
    assert.equal(await showDbtHint("reuse_relations_on_too_many_models", { homeDirectory: root, now: timestamp + 40 * 24 * 60 * 60 * 1_000 }), true);

    const notDirectory = path.join(root, "regular-file");
    await writeFile(notDirectory, "not a directory");
    assert.equal(await showDbtHint("reuse_relations_on_too_many_models", { homeDirectory: notDirectory, now: timestamp }), true);
  } finally {
    console.info = originalInfo;
    await rm(root, { recursive: true, force: true });
  }
});

test("ignores only project paths matched by .dbtignore", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-ignore-"));
  try {
    const empty = await loadDbtIgnore(root);
    assert.equal(isDbtPathIgnored(root, path.join(root, "models", "orders.sql"), empty), false);

    await writeFile(path.join(root, ".dbtignore"), "models/\n*.csv\n");
    const matcher = await loadDbtIgnore(root);
    assert.equal(isDbtPathIgnored(root, root, matcher), false);
    assert.equal(isDbtPathIgnored(root, path.dirname(root), matcher), false);
    assert.equal(isDbtPathIgnored(root, path.join(root, "models"), matcher, true), true);
    assert.equal(isDbtPathIgnored(root, path.join(root, "models", "orders.sql"), matcher), true);
    assert.equal(isDbtPathIgnored(root, path.join(root, "seeds", "orders.csv"), matcher), true);
    assert.equal(isDbtPathIgnored(root, path.join(root, "models", "orders.sql"), matcher, true), true);

    await rm(path.join(root, ".dbtignore"));
    await mkdir(path.join(root, ".dbtignore"));
    await assert.rejects(loadDbtIgnore(root), { code: "EISDIR" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("captures native Jinja values and ignores malformed capture states", () => {
  const environment = new nunjucks.Environment(undefined, { autoescape: false });
  installNativeJinjaCaptureFilter(environment);
  assert.equal(renderNativeJinjaExpression(environment, "(value + 1)", { value: 4 }), 5);
  assert.equal(renderNativeJinjaExpression(environment, "value", { value: new nunjucks.runtime.SafeString("<safe>") }), "<safe>");
  for (const capture of [null, [], "invalid", false, 1]) {
    assert.equal(environment.renderString("{{ 'value' | __dbt_capture_native_value(capture) }}", { capture }), "");
  }
  environment.addFilter("__dbt_capture_native_value", () => "not captured");
  assert.throws(() => renderNativeJinjaExpression(environment, "1", {}), /did not produce a native value/);
});

test("extracts Jinja random seeds and produces deterministic choices and ranges", () => {
  const context = {
    lookup(name) {
      return name === "RAND_SEED" ? 42 : undefined;
    },
  };
  assert.deepEqual(extractDbtRandomCall([1, 2], context), { arguments: [1, 2], seed: 42 });
  assert.deepEqual(extractDbtRandomCall([1, { [dbtRandomSeedArgument]: 7 }], context), { arguments: [1], seed: 7 });
  assert.deepEqual(extractDbtRandomCall([], null), { arguments: [], seed: undefined });
  assert.deepEqual(extractDbtRandomCall([], {}), { arguments: [], seed: undefined });

  assert.equal(dbtRandomChoice(["a", "b", "c"], 13), dbtRandomChoice(["a", "b", "c"], 13));
  assert.equal(dbtRandomChoice("😀xy", 5), dbtRandomChoice("😀xy", 5));
  assert.equal(dbtRandomChoice(new Set(["x", "y"]), 9), dbtRandomChoice(new Set(["x", "y"]), 9));
  assert.throws(
    () => dbtRandomChoice(new Map([["a", 1]]), 3),
    (error) => error.code === "INVALID_JINJA_ARGUMENT",
  );
  assert.throws(
    () => dbtRandomChoice({}, 1),
    (error) => error.code === "INVALID_JINJA_ARGUMENT",
  );
  assert.throws(
    () => dbtRandomChoice([], 1),
    (error) => error.code === "INVALID_JINJA_ARGUMENT",
  );

  assert.equal(dbtRandomRange([4], 11), dbtRandomRange([4], 11));
  assert.equal(dbtRandomRange([2, 10], 11), dbtRandomRange([2, 10], 11));
  assert.equal(dbtRandomRange([{ __keywords: true, n: 2, m: 10 }], 11), dbtRandomRange([{ __keywords: true, n: 2, m: 10 }], 11));
  assert.equal(dbtRandomRange([1, { __keywords: true, m: 9 }], 11), dbtRandomRange([1, { __keywords: true, m: 9 }], 11));
  assert.equal(typeof dbtRandomRange([BigInt(Number.MAX_SAFE_INTEGER) + 10n, BigInt(Number.MAX_SAFE_INTEGER) + 20n], 7), "bigint");

  for (const args of [
    [],
    [1, 2, 3],
    ["1"],
    [1, 1],
    [{ __keywords: true, unexpected: true }],
    [2, { __keywords: true, n: 3 }],
    [1, 2, { __keywords: true, m: 4 }],
  ])
    assert.throws(
      () => dbtRandomRange(args, 1),
      (error) => error.code === "INVALID_JINJA_ARGUMENT",
    );
});

test("validates signed 64-bit bounds for Jinja random ranges", () => {
  const min = -(1n << 63n);
  const max = (1n << 63n) - 1n;
  assert.equal(dbtRandomRange([min, min + 1n], 1), min);
  assert.equal(dbtRandomRange([max - 1n, max], 1), max - 1n);
  for (const args of [[min - 1n, 0], [0, max + 1n], [max + 1n]]) {
    assert.throws(() => dbtRandomRange(args, 1), { code: "INVALID_JINJA_ARGUMENT", message: /signed 64-bit/ });
  }
});

test("renders deterministic lorem ipsum and validates options", () => {
  const options = [{ __keywords: true, n: 2, min: 0, max: 1, html: true }];
  assert.deepEqual(dbtLoremIpsum(options, 3), dbtLoremIpsum(options, 3));
  assert.deepEqual(dbtLoremIpsum(options, 3), { text: "<p>.</p>\n\n<p>.</p>\n\n", html: true });
  assert.equal(dbtLoremIpsum([1, { __keywords: true, min: 1, max: 2 }], 1).text.split("\n\n").length, 2);
  assert.equal(dbtLoremIpsum([{ __keywords: true, n: 0, min: 0, max: 1 }], 4).text, "");
  assert.equal(dbtLoremIpsum([1], 4).text.endsWith("\n\n"), true);
  for (const args of [
    [{ __keywords: true, unknown: true }],
    [1, 2],
    [1, { __keywords: true, n: 2 }],
    [{ __keywords: true, html: "yes" }],
    [{ __keywords: true, min: -1 }],
    [{ __keywords: true, max: Number.MAX_SAFE_INTEGER + 1 }],
  ])
    assert.throws(
      () => dbtLoremIpsum(args, 1),
      (error) => error.code === "INVALID_JINJA_ARGUMENT",
    );
  assert.throws(
    () => dbtLoremIpsum([{ __keywords: true, min: 3, max: 2 }], 1),
    (error) => error.code === "INVALID_JINJA_ARGUMENT",
  );
});

test("validates ADBC driver names without downloading artifacts", async () => {
  assert.equal(isDbtCdnAdbcDriverName("bigquery"), true);
  assert.equal(isDbtCdnAdbcDriverName("community-driver"), false);
  assert.equal(await resolveDbtCdnAdbcDriverForAdapter("unknown"), undefined);
  await assert.rejects(installDbtCdnAdbcDriver("community-driver"), (error) => error.code === "ADBC_DRIVER_NOT_IN_CDN");
});

test("rejects unsupported system command forms without installing drivers", async () => {
  await assert.rejects(runSystemCommand([]), (error) => error.code === "CLI_USAGE");
  await assert.rejects(runSystemCommand(["install-drivers", "--help"]), (error) => error.code === "CLI_USAGE");
});
