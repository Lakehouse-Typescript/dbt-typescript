import assert from "node:assert/strict";
import test from "node:test";
import { commandHelpText, generateShellCompletions, HELP_TEXT, parseArguments } from "../dist/cli/arguments.js";

test("parses repeated selection, execution and logging options", () => {
  const args = parseArguments([
    "run",
    "--select",
    "orders",
    "-s",
    "customers",
    "--exclude=tag:slow",
    "--exclude",
    "old",
    "--threads=4",
    "--vars",
    "{region: west, limit: 2}",
    "--state-mode",
    "read-write",
    "--sample",
    "2025-01-01",
    "--event-time-start",
    "2025-01-01",
    "--event-time-end",
    "2025-02-01",
    "--log-format",
    "JSON",
    "--log-level",
    "WARN",
    "--log-format-file",
    "text",
    "--log-level-file",
    "trace",
    "--full-refresh",
    "--no-use-colors",
  ]);
  assert.equal(args.select, "orders customers");
  assert.equal(args.exclude, "tag:slow old");
  assert.equal(args.threads, 4);
  assert.deepEqual(args.vars, { region: "west", limit: 2 });
  assert.equal(args.stateMode, "read-write");
  assert.equal(args.sampleOptionProvided, true);
  assert.equal(args.logFormat, "json");
  assert.equal(args.logLevel, "warn");
  assert.equal(args.logLevelFile, "trace");
  assert.equal(parseArguments(["show", "--no-introspect"]).introspect, false);
  assert.equal(args.useColors, false);
});

test("collects every selector following select and exclude flags", () => {
  const args = parseArguments(["run", "-s", "a", "b", "--exclude=c", "d", "--threads", "2"]);
  assert.equal(args.select, "a b");
  assert.equal(args.exclude, "c d");
  assert.deepEqual(args.positional, []);
});

test("validates options and command combinations", () => {
  for (const args of [
    ["run", "--models", "orders"],
    ["run", "--select"],
    ["run", "--threads", "-1"],
    ["run", "--vars", "[1]"],
    ["run", "--vars", "{a: ["],
    ["run-operation", "macro", "--args", "null"],
    ["run", "--selector", "one", "--select", "two"],
    ["run", "--select", "one", "--selector", "two"],
    ["run", "--event-time-start", "2025-01-01"],
    ["run", "--indirect-selection", "invalid"],
    ["run", "--static-analysis", "invalid"],
    ["run", "--state-mode", "bad"],
    ["run", "--sample="],
    ["test", "--sample", "yesterday"],
    ["run", "--log-format", "bad"],
    ["run", "--log-level-file", "bad"],
    ["run", "--warn-error", "--warn-error-options", "{}"],
    ["run", "--skip-profile-setup"],
    ["run", "--connection"],
    ["run", "--add-package", "foo"],
    ["deps", "--source", "local"],
    ["deps", "--add-package", "foo", "--source", "bad"],
    ["run", "--schema", "x"],
    ["run", "--jinja-render-mode", "symbolic"],
    ["format", "--jinja-render-mode", "bad"],
    ["run", "--printer-width", "wide"],
    ["run", "--feature"],
    ["run", "--unknown"],
  ])
    assert.throws(() => parseArguments(args), { code: "CLI_USAGE" }, args.join(" "));
});

test("handles command aliases, deprecated flags and shell completion", () => {
  assert.equal(parseArguments(["fmt", "--layout", "indent=2"]).command, "format");
  assert.equal(parseArguments(["lint", "--jinja-render-mode", "TURBO"]).jinjaRenderMode, "turbo");
  assert.equal(parseArguments(["init", "-s"]).skipProfileSetup, true);
  const deps = parseArguments(["deps", "--add-package", "first", "--add-package=second", "--source", "git"]);
  assert.deepEqual(deps.addPackages, ["first", "second"]);
  assert.equal(deps.packageSource, "git");
  assert.deepEqual(parseArguments(["parse", "--partial-parse", "--record-timing-info", "out.json"]).deprecatedCliFlags, [
    "--partial-parse",
    "--record-timing-info",
  ]);
  assert.match(commandHelpText("run", []), /run/i);
  for (const shell of ["bash", "elvish", "fish", "powershell", "zsh"]) assert.ok(generateShellCompletions(shell)?.length);
  assert.equal(generateShellCompletions("unknown"), undefined);
});

test("applies environment defaults and lets explicit flags override them", (t) => {
  const env = {
    DBT_ENGINE_DEFER: "yes",
    DBT_ENGINE_THREADS: undefined,
    DBT_ENGINE_FULL_REFRESH: "1",
    DBT_ENGINE_EMPTY: "false",
    DBT_ENGINE_INDIRECT_SELECTION: "CAUTIOUS",
    DBT_ENGINE_LOG_FORMAT: "json",
    DBT_STATIC_ANALYSIS: "strict",
    DBT_ENGINE_QUIET: "0",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const args = parseArguments(["run", "--no-defer", "--no-full-refresh", "--indirect-selection", "buildable"]);
  assert.equal(args.defer, false);
  assert.equal(args.fullRefresh, false);
  assert.equal(args.indirectSelection, "buildable");
  assert.equal(args.staticAnalysis, "strict");
  assert.equal(args.logFormat, "json");
  process.env.DBT_ENGINE_DEFER = "perhaps";
  assert.throws(() => parseArguments(["run"]), { code: "CLI_USAGE" });
});

test("renders help for subcommands and aliases and validates their options", () => {
  for (const [command, positional, usage] of [
    ["docs", ["generate"], /dbt-typescript docs generate/],
    ["docs", ["serve"], /dbt-typescript docs serve/],
    ["source", ["freshness"], /dbt-typescript source freshness/],
    ["state", ["explain"], /dbt-typescript state explain/],
    ["system", ["install-drivers"], /dbt-typescript system install-drivers/],
    ["login", ["status"], /dbt-typescript login status/],
    ["fmt", [], /dbt-typescript format/],
    ["ls", [], /dbt-typescript ls\|list/],
  ]) {
    assert.match(commandHelpText(command, positional), usage, command);
  }
  assert.equal(parseArguments(["state", "explain", "-l", "logs/run.log"]).stateLogFile, "logs/run.log");
  assert.deepEqual(parseArguments(["format", "-l", "indent=2"]).layout, ["indent=2"]);
  assert.deepEqual(parseArguments(["source", "freshness", "--output", "target/sources.json"]).deprecatedCliFlags, ["--output"]);
  assert.throws(() => parseArguments(["docs", "serve", "--no-compile"]), { code: "CLI_USAGE" });
});

test("reads execution and logging settings from the environment", (t) => {
  const env = {
    DBT_ENGINE_DEFER: "true",
    DBT_ENGINE_DEFER_STATE: "state/deferred",
    DBT_ENGINE_PROFILES_DIR: " profiles ",
    DBT_ENGINE_TARGET: " prod ",
    DBT_ENGINE_STATE: "state/current",
    DBT_ENGINE_SAMPLE: "2025-01-01",
    DBT_ENGINE_EVENT_TIME_START: "2025-01-01",
    DBT_ENGINE_EVENT_TIME_END: "2025-02-01",
    DBT_ENGINE_LOG_PATH: "logs",
    DBT_ENGINE_LOG_FORMAT: "otel",
    DBT_ENGINE_LOG_LEVEL: "debug",
    DBT_ENGINE_LOG_FORMAT_FILE: "json",
    DBT_ENGINE_LOG_LEVEL_FILE: "trace",
    DBT_ENGINE_USE_COLORS: "no",
    DBT_ENGINE_USE_COLORS_FILE: "yes",
    DBT_ENGINE_HINTS_ENABLED: "0",
    DBT_ENGINE_USE_FAST_TEST_EDGES: "1",
    DBT_ENGINE_PRINT: "false",
    DBT_ENGINE_WRITE_JSON: "true",
    DBT_ENGINE_INTROSPECT: "false",
    DBT_ENGINE_CACHE_SELECTED_ONLY: "true",
    DBT_ENGINE_POPULATE_CACHE: "false",
    DBT_ENGINE_BATCH_TESTS: "true",
    DBT_ENGINE_PARTIAL_PARSE: "false",
    DBT_ENGINE_SQLPARSE: "{MAX_GROUPING_DEPTH: 12}",
    DBT_ENGINE_STATIC_PARSER: "true",
    DBT_ENGINE_WARN_ERROR: "false",
    DBT_WARN_ERROR_OPTIONS: "{warn: [ExampleWarning]}",
    DBT_RESOURCE_TYPES: "model seed",
    DBT_EXCLUDE_RESOURCE_TYPES: "test",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const args = parseArguments(["run", "--log-level=warn", "--no-write-json", "--resource-type=model"]);
  assert.equal(args.deferStateDirectory, "state/deferred");
  assert.equal(args.profilesDirectory, "profiles");
  assert.equal(args.targetName, "prod");
  assert.equal(args.stateDirectory, "state/current");
  assert.equal(args.sample, "2025-01-01");
  assert.equal(args.logFormat, "otel");
  assert.equal(args.logLevel, "warn");
  assert.equal(args.logFormatFile, "json");
  assert.equal(args.logLevelFile, "trace");
  assert.equal(args.useColors, false);
  assert.equal(args.useColorsFile, true);
  assert.equal(args.writeJson, false);
  assert.equal(args.batchTests, true);
  assert.deepEqual(args.sqlParseOptions, { MAX_GROUPING_DEPTH: 12, MAX_GROUPING_TOKENS: null });
  assert.deepEqual(args.warnErrorOptions, { warn: ["ExampleWarning"] });
  assert.equal(args.resourceType, "model");
  assert.equal(args.excludeResourceType, "test");
});

test("validates environment values and deprecated options", (t) => {
  const previous = process.env.DBT_ENGINE_LOG_FORMAT_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.DBT_ENGINE_LOG_FORMAT_FILE;
    else process.env.DBT_ENGINE_LOG_FORMAT_FILE = previous;
  });
  process.env.DBT_ENGINE_LOG_FORMAT_FILE = "otel";
  assert.throws(() => parseArguments(["run"]), /DBT_ENGINE_LOG_FORMAT_FILE/);
  process.env.DBT_ENGINE_LOG_FORMAT_FILE = "json";
  assert.equal(parseArguments(["run"]).logFormatFile, "json");
  const deprecated = parseArguments(["seed", "--show", "--print", "--no-print", "--partial-parse", "--record-timing-info=timing.json"]);
  assert.deepEqual(deprecated.deprecatedCliFlags, ["--show", "--print", "--no-print", "--partial-parse", "--record-timing-info"]);
  for (const args of [
    ["run", "--record-timing-info="],
    ["run", "--printer-width", "--help"],
    ["run", "--partial-parse-file-path="],
    ["run", "--feature", "--help"],
    ["run", "--state-mode=bad"],
    ["run", "--vars={a: 1, a: 2}"],
    ["run", "--warn-error-options=invalid"],
  ])
    assert.throws(() => parseArguments(args), { code: "CLI_USAGE" });
});

test("parses logging, state and maintenance flags", (t) => {
  const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";
  t.after(() => {
    if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
  });
  const args = parseArguments([
    "run",
    "--no-parallel",
    "--no-manage-state",
    "--send-anonymous-usage-stats",
    "--no-send-anonymous-usage-stats",
    "--export-to-otlp",
    "--no-export-to-otlp",
    "--print",
    "--no-print",
    "--clean-project-files-only",
    "--no-clean-project-files-only",
    "--printer-width=100",
    "--partial-parse-file-path",
    "cache.json",
  ]);
  assert.equal(parseArguments(["parse", "--show-all-deprecations"]).showAllDeprecations, true);
  assert.equal(args.noParallel, true);
  assert.equal(args.noManageState, true);
  assert.equal(args.sendAnonymousUsageStats, false);
  assert.equal(args.exportToOtlp, false);
  assert.deepEqual(args.deprecatedCliFlags, [
    "--print",
    "--no-print",
    "--clean-project-files-only",
    "--no-clean-project-files-only",
    "--printer-width",
    "--partial-parse-file-path",
  ]);
  assert.equal(parseArguments(["deps", "--upgrade"]).upgrade, true);
  const lint = parseArguments(["lint", "--fix", "--changed"]);
  assert.equal(lint.fix, true);
  assert.equal(lint.changed, true);
  const man = parseArguments(["man", "--schema=project", "profile", "--pre-schema", "selector"]);
  assert.deepEqual(man.schema, ["project", "profile"]);
  assert.deepEqual(man.preSchema, ["selector"]);
});

test("validates deprecated options, logging levels and help targets", (t) => {
  const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  t.after(() => {
    if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
  });
  for (const args of [
    ["run", "--log-level", "invalid"],
    ["run", "--export-to-otlp"],
    ["run", "--printer-width=abc"],
    ["run", "--partial-parse-file-path="],
    ["run", "--record-timing-info="],
    ["run", "--models", "orders"],
    ["run", "--help", "--jinja-render-mode", "symbolic"],
    ["run", "--help", "--schema", "project"],
    ["run", "--help", "--skip-profile-setup"],
    ["run", "--help", "--connection"],
    ["run", "--help", "--add-package", "example"],
  ])
    assert.throws(() => parseArguments(args), { code: "CLI_USAGE" }, args.join(" "));
  for (const args of [
    ["docs", "unknown"],
    ["help", "unknown"],
    ["help", "docs", "generate", "extra"],
  ]) {
    assert.throws(() => commandHelpText(args[0], args.slice(1)), { code: "CLI_USAGE" });
  }
});

test("returns root help and accepts an unregistered command without command options", () => {
  assert.equal(commandHelpText("help"), HELP_TEXT);
  assert.equal(parseArguments(["custom-command"]).command, "custom-command");
});

test("treats inherited object keys as unknown command names", () => {
  for (const name of ["constructor", "__proto__"]) {
    assert.equal(parseArguments([name, "argument", "--quiet"]).command, name);
    assert.throws(() => commandHelpText(name), { code: "CLI_USAGE" });
    assert.throws(() => commandHelpText("help", [name, "argument"]), { code: "CLI_USAGE" });
  }
});

test("handles sparse argument lists and blank optional environment values", (t) => {
  const previous = process.env.DBT_ENGINE_LOG_LEVEL_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.DBT_ENGINE_LOG_LEVEL_FILE;
    else process.env.DBT_ENGINE_LOG_LEVEL_FILE = previous;
  });
  process.env.DBT_ENGINE_LOG_LEVEL_FILE = "   ";

  const sparseArguments = new Array(1);
  assert.equal(parseArguments(sparseArguments).command, "help");
  assert.equal(parseArguments(["run"]).logLevelFile, undefined);
});

test("parses state-management flags and reports missing timing values", () => {
  assert.equal(parseArguments(["run", "--manage-state"]).manageState, true);
  assert.equal(parseArguments(["run", "--no-manage-state"]).noManageState, true);
  assert.throws(() => parseArguments(["run", "--record-timing-info"]), { code: "CLI_USAGE" });
  assert.deepEqual(parseArguments(["man", "--schema"]).schema, []);
});

test("guides users from removed model selectors to select", () => {
  for (const option of ["--models", "--model", "-m"]) {
    assert.throws(
      () => parseArguments(["run", option, "orders"]),
      (error) => error.code === "CLI_USAGE" && error.message.includes(option) && error.message.includes("--select"),
    );
  }
  assert.equal(parseArguments(["run", "-s", "orders"]).select, "orders");
});

test("renders inferred command help and collects repeated man schema values", () => {
  assert.match(commandHelpText("build"), /Usage: dbt-typescript build/);
  assert.match(commandHelpText("build"), /Build selected models and execute their data tests/);
  assert.deepEqual(parseArguments(["man", "--schema=core", "adapter", "--pre-schema=types", "runtime", "--schema", "warehouse"]).schema, [
    "core",
    "adapter",
    "warehouse",
  ]);
  assert.deepEqual(parseArguments(["man", "--schema=core", "adapter", "--pre-schema=types", "runtime"]).preSchema, ["types", "runtime"]);
});

test("validates show and check limits before loading a project", () => {
  for (const command of ["show", "check"]) {
    for (const limit of ["1.5", "Infinity", "NaN", "9007199254740992", "-2"]) {
      assert.throws(() => parseArguments([command, "--limit", limit]), { code: "CLI_USAGE" });
    }
    assert.equal(parseArguments([command, "--limit", "0"]).limit, "0");
  }
  assert.throws(() => parseArguments(["show", "--limit", "-1"]), { code: "CLI_USAGE" });
  assert.equal(parseArguments(["check", "--limit", "-1"]).limit, "-1");
});
