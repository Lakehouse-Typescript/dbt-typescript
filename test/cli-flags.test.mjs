import assert from "node:assert/strict";
import test from "node:test";
import { parseArguments } from "../dist/cli/arguments.js";

test("applies boolean flags in order", () => {
  const flags = [
    ["debug", "--debug", "--no-debug"],
    ["quiet", "--quiet", "--no-quiet"],
    ["writeJson", "--write-json", "--no-write-json"],
    ["introspect", "--introspect", "--no-introspect"],
    ["cacheSelectedOnly", "--cache-selected-only", "--no-cache-selected-only"],
    ["populateCache", "--populate-cache", "--no-populate-cache"],
    ["verbose", "--verbose", "--no-verbose"],
    ["useColors", "--use-colors", "--no-use-colors"],
    ["useColorsFile", "--use-colors-file", "--no-use-colors-file"],
    ["hintsEnabled", "--hints-enabled", "--no-hints-enabled"],
    ["useFastTestEdges", "--use-fast-test-edges", "--no-use-fast-test-edges"],
    ["staticParser", "--static-parser", "--no-static-parser"],
    ["fullRefresh", "--full-refresh", "--no-full-refresh"],
    ["failFast", "--fail-fast", "--no-fail-fast"],
    ["warnError", "--warn-error", "--no-warn-error"],
    ["empty", "--empty", "--no-empty"],
    ["storeFailures", "--store-failures", "--no-store-failures"],
    ["defer", "--defer", "--no-defer"],
    ["favorState", "--favor-state", "--no-favor-state"],
    ["generateInfoSchema", "--write-index", "--no-write-index"],
  ];
  for (const [property, enabled, disabled] of flags) {
    assert.equal(parseArguments(["run", "--help", disabled, enabled])[property], true, enabled);
    assert.equal(parseArguments(["run", "--help", enabled, disabled])[property], false, disabled);
  }
});

test("parses command specific flags and repeated options", () => {
  assert.equal(parseArguments(["debug", "--connection"]).connection, true);
  assert.equal(parseArguments(["debug", "--config-dir"]).configDir, true);
  assert.equal(parseArguments(["docs", "generate", "--no-compile"]).docsNoCompile, true);
  assert.equal(parseArguments(["docs", "generate", "--no-compile", "--compile"]).docsNoCompile, false);
  assert.equal(parseArguments(["init", "-s"]).skipProfileSetup, true);
  assert.equal(parseArguments(["build", "--batch-tests", "--skip-checks"]).batchTests, true);
  assert.equal(parseArguments(["run", "--version-check", "--no-version-check"]).noVersionCheck, true);
  assert.equal(parseArguments(["run", "--no-version-check", "--version-check"]).versionCheck, true);
  assert.deepEqual(parseArguments(["run", "--feature=one", "--feature", "two"]).features, ["one", "two"]);
  assert.deepEqual(parseArguments(["man", "--schema", "project", "profile", "--pre-schema=project"]).schema, ["project", "profile"]);
  assert.deepEqual(parseArguments(["man", "--pre-schema=project"]).preSchema, ["project"]);
  assert.deepEqual(parseArguments(["format", "--layout", "indent=2", "--layout=width=80"]).layout, ["indent=2", "width=80"]);
  assert.deepEqual(parseArguments(["list", "--output-keys", "name unique_id", "--output-keys=resource_type"]).outputKeys, [
    "name",
    "unique_id",
    "resource_type",
  ]);
  assert.deepEqual(parseArguments(["parse", "--printer-width=100", "--partial-parse-file-path", "cache", "-r=timing"]).deprecatedCliFlags, [
    "--printer-width",
    "--partial-parse-file-path",
    "-r",
  ]);
});

test("rejects missing or malformed option values", (t) => {
  const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  t.after(() => {
    if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
  });
  for (const args of [
    ["run", "--feature"],
    ["run", "--sample", "--help"],
    ["run", "--state-mode"],
    ["parse", "--printer-width=bad"],
    ["parse", "--partial-parse-file-path="],
    ["parse", "--record-timing-info"],
    ["run", "--select=orders", "--selector=name"],
    ["run", "--selector=name", "--select=orders"],
    ["run", "--threads=1.5"],
    ["run", "--warn-error", "--warn-error-options={} ".trim()],
    ["deps", "--add-package=name", "--source=unknown"],
    ["run", "--export-to-otlp"],
  ]) {
    assert.throws(() => parseArguments(args), { code: "CLI_USAGE" }, args.join(" "));
  }
});
