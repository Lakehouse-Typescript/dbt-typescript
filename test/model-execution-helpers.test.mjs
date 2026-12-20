import assert from "node:assert/strict";
import test from "node:test";
import * as execution from "../dist/cli/model-execution.js";

const profile = { adapterType: "duckdb", database: "memory", schema: "main", threads: 4, target: {} };
const project = (flags) => ({ config: { raw: { flags } }, configPath: "/project/dbt_project.yml" });
const node = (name, extra = {}) => ({
  name,
  alias: name,
  uniqueId: "model.demo." + name,
  resourceType: "model",
  packageName: "demo",
  schema: "main",
  config: {},
  rawCode: "select 1",
  dependsOn: [],
  refs: [],
  sources: [],
  ...extra,
});

test("limits concurrent work according to profile and adapter capabilities", async () => {
  const adapter = {
    maxConcurrentNodeLimit: 3,
    maxConcurrentNodes: 2,
    maxConcurrentMicrobatches: 2,
    supportsMicrobatchConcurrency: true,
    withMicrobatchExecutionContext: () => {},
    withExecutionContext: async (action) => "wrapped:" + (await action()),
  };
  assert.equal(execution.executionThreadLimit(profile, adapter), 4);
  assert.equal(execution.executionConcurrencyCeiling(profile, adapter), 3);
  assert.equal(execution.executionConcurrency(profile, adapter), 2);
  assert.equal(execution.microbatchConcurrency(profile, adapter), 2);
  assert.equal(execution.microbatchConcurrency(profile, {}), 1);
  assert.equal(execution.executionThreadLimit({ ...profile, threads: 0 }, adapter), 3);
  assert.equal(await execution.withAdapterExecutionContext(adapter, async () => "ok"), "wrapped:ok");
  assert.equal(await execution.withAdapterExecutionContext({}, async () => "ok"), "ok");
});

test("uses profile fallbacks for concurrency, project flags, and local ClickHouse names", () => {
  const noThreads = { ...profile, threads: 0 };
  assert.ok(execution.executionThreadLimit(noThreads) >= 1);
  assert.ok(execution.executionThreadLimit(noThreads, { maxConcurrentNodeLimit: -1 }) >= 1);
  assert.equal(execution.executionConcurrencyCeiling(profile, { maxConcurrentNodes: 2 }), 2);
  assert.equal(execution.executionConcurrency(noThreads, { maxConcurrentNodes: 0 }), execution.executionThreadLimit(noThreads));
  assert.equal(execution.executionConcurrency(profile, { maxConcurrentNodes: -1 }), profile.threads);
  assert.equal(execution.executionConcurrency(profile, { maxConcurrentNodes: 1.5 }), profile.threads);
  assert.equal(execution.microbatchConcurrency(profile, { supportsMicrobatchConcurrency: true }), 1);
  assert.equal(
    execution.microbatchConcurrency(profile, { supportsMicrobatchConcurrency: true, withMicrobatchExecutionContext() {}, maxConcurrentMicrobatches: 0 }),
    profile.threads,
  );

  assert.equal(execution.projectBatchTests(project(undefined)), undefined);
  assert.equal(execution.projectBatchTests(project({})), undefined);
  assert.equal(execution.projectBatchTests(project({ batch_tests: false })), false);
  for (const flags of [null, [], "invalid"]) {
    assert.throws(() => execution.projectBatchTests(project(flags)), { code: "INVALID_PROJECT_CONFIG" });
  }
  assert.equal(execution.projectSnowflakeDefaultTransientDynamicTables(project({ snowflake_default_transient_dynamic_tables: "invalid" }), {}), false);
  assert.equal(
    execution.projectSnowflakeDefaultTransientDynamicTables(project({ snowflake_default_transient_dynamic_tables: "invalid" }), {
      snowflake_default_transient_dynamic_tables: true,
    }),
    true,
  );

  assert.deepEqual(execution.clickhouseDistributedLocalRelation({ identifier: "orders" }, { ...profile, target: {} }), {
    schema: "main",
    identifier: "orders_local",
  });
  assert.deepEqual(
    execution.clickhouseDistributedLocalRelation({ schema: "analytics", identifier: "orders" }, { ...profile, target: { localDbPrefix: "local_" } }),
    { schema: "local_analytics", identifier: "orders_local" },
  );
});

test("handles repeated and indirect references while tracing microbatch this usage", () => {
  const first = node("first", { config: { materialized: "ephemeral" }, rawCode: "{{ unknown_macro() }}" });
  const second = node("second", { config: { materialized: "ephemeral" }, rawCode: "select 1", dependsOn: [first.uniqueId] });
  first.dependsOn = [second.uniqueId];
  const child = node("child", { rawCode: "select 1", dependsOn: [first.uniqueId, second.uniqueId] });
  const discovered = { nodes: [first, second, child], macroFiles: [{ source: "{% macro unknown_macro() %}select 1{% endmacro %}" }] };
  assert.equal(execution.microbatchModelUsesThis(child, discovered), false);
  first.rawCode = "{{ this }}";
  assert.equal(execution.microbatchModelUsesThis(child, discovered), true);
});

test("detects this references through ephemeral models and nested macros", () => {
  assert.equal(execution.jinjaUsesThis("select 'this'"), false);
  assert.equal(execution.jinjaUsesThis("{{ this }}"), true);
  assert.deepEqual([...execution.jinjaMacroCalls("{{ foo() }} {% if bar() %}x{% endif %}")].sort(), ["bar", "foo"]);
  const parent = node("prep", { config: { materialized: "ephemeral" }, rawCode: "{{ outer() }}" });
  const child = node("child", { dependsOn: [parent.uniqueId] });
  const discovered = {
    nodes: [parent, child],
    macroFiles: [{ source: ["{% macro outer() %}{{ inner() }}{% endmacro %}", "{% macro inner() %}{{ this }}{% endmacro %}"].join("\n") }],
  };
  assert.equal(execution.microbatchModelUsesThis(child, discovered), true);
  parent.config.materialized = "table";
  assert.equal(execution.microbatchModelUsesThis(child, discovered), false);
  discovered.macroFiles[0].source = "{% macro outer() %}{{ adapter.dispatch('inner')() }}{% endmacro %}\n{% macro other() %}{{ this }}{% endmacro %}";
  parent.config.materialized = "ephemeral";
  assert.equal(execution.microbatchModelUsesThis(child, discovered), true);
});

test("resolves project flags with command and environment precedence", (t) => {
  const previous = { fail: process.env.DBT_ENGINE_FAIL_FAST, batch: process.env.DBT_ENGINE_BATCH_TESTS };
  t.after(() => {
    if (previous.fail === undefined) delete process.env.DBT_ENGINE_FAIL_FAST;
    else process.env.DBT_ENGINE_FAIL_FAST = previous.fail;
    if (previous.batch === undefined) delete process.env.DBT_ENGINE_BATCH_TESTS;
    else process.env.DBT_ENGINE_BATCH_TESTS = previous.batch;
  });
  delete process.env.DBT_ENGINE_FAIL_FAST;
  delete process.env.DBT_ENGINE_BATCH_TESTS;
  const userSettingsFlags = { fail_fast: true, batch_tests: true };
  assert.equal(execution.shouldFailFast({ userSettingsFlags }, project(undefined)), true);
  assert.equal(execution.shouldBatchTests({ userSettingsFlags }, project(undefined)), true);
  assert.equal(execution.shouldFailFast({ userSettingsFlags }, project({ fail_fast: false })), false);
  assert.equal(execution.shouldBatchTests({ userSettingsFlags }, project({ batch_tests: false })), false);
  const config = project({ fail_fast: true, batch_tests: true, enable_truthy_nulls_equals_macro: true });
  assert.equal(execution.shouldFailFast({}, config), true);
  assert.equal(execution.shouldBatchTests({}, config), true);
  assert.equal(execution.projectNullSafeKeyEquality(config), true);
  process.env.DBT_ENGINE_FAIL_FAST = "no";
  process.env.DBT_ENGINE_BATCH_TESTS = "0";
  assert.equal(execution.shouldFailFast({}, config), false);
  assert.equal(execution.shouldBatchTests({}, config), false);
  assert.equal(execution.shouldFailFast({ failFast: true }, config), true);
  assert.equal(execution.shouldBatchTests({ batchTests: true }, config), true);
  assert.throws(
    () => execution.parseBooleanEnvironment("maybe", "flag"),
    (error) => error.code === "CLI_USAGE",
  );
  assert.throws(
    () => execution.projectBatchTests(project({ batch_tests: "true" })),
    (error) => error.code === "INVALID_PROJECT_CONFIG",
  );
  assert.throws(
    () => execution.projectFailFast(project([])),
    (error) => error.code === "INVALID_PROJECT_CONFIG",
  );
  assert.throws(
    () => execution.projectFailFast(project({ fail_fast: "true" })),
    (error) => error.code === "INVALID_PROJECT_CONFIG" && error.message.includes("fail_fast"),
  );
  assert.equal(execution.projectSnowflakeDefaultTransientDynamicTables(project({}), { snowflake_default_transient_dynamic_tables: true }), true);
  assert.equal(
    execution.projectSnowflakeDefaultTransientDynamicTables(project({ snowflake_default_transient_dynamic_tables: false }), {
      snowflake_default_transient_dynamic_tables: true,
    }),
    false,
  );
});

test("groups only compatible generic tests and resolves resource type filters", () => {
  const generic = (name, config = {}) =>
    node(name, { resourceType: "test", testType: "generic", testMetadata: { name: "not_null", attachedNode: "model.demo.orders" }, config });
  const a = generic("a");
  const b = generic("b");
  const excluded = generic("c", { severity: "warn" });
  assert.equal(execution.batchTestGroupKey(excluded, false), undefined);
  assert.equal(execution.batchTestGroupKey(a, true), undefined);
  assert.deepEqual([...execution.batchTestGroups([a, b, excluded], false).values()], [[a, b]]);
  assert.deepEqual(execution.resourceTypes({ resourceType: "model test model", excludeResourceType: "test" }), ["model"]);
  assert.deepEqual(execution.resourceTypes({ excludeResourceType: "analysis" }, ["model", "analysis"]), ["model"]);
  assert.equal(execution.resourceTypes({}), undefined);
  assert.deepEqual(execution.listResourceTypes({ resourceType: "default" }, ["model", "analysis", "test"]), ["model", "test"]);
  assert.deepEqual(execution.listResourceTypes({ resourceType: "all", excludeResourceType: "test" }, ["model", "test"]), ["model"]);
  assert.deepEqual(execution.resourceTypeInvocationArgs({ resourceType: "model test", excludeResourceType: "analysis" }), {
    resource_type: ["model", "test"],
    exclude_resource_types: ["analysis"],
  });
});

test("keeps generic tests out of batches when any batch exclusion is configured", () => {
  const keys = [
    "severity",
    "error_if",
    "errorIf",
    "warn_if",
    "warnIf",
    "fail_calc",
    "failCalc",
    "limit",
    "where",
    "store_failures",
    "storeFailures",
    "store_failures_as",
    "storeFailuresAs",
    "sql_header",
    "sqlHeader",
  ];
  const generic = (name, extra = {}) =>
    node(name, {
      resourceType: "test",
      testType: "generic",
      testMetadata: { name: "unique", attachedNode: "model.demo.orders", ...extra.testMetadata },
      config: {},
      ...extra,
    });
  for (const property of ["testConfigBase", "testConfigOverrides", "config"]) {
    for (const key of keys) {
      const nullable = generic("nullable");
      nullable[property] = { [key]: null };
      assert.ok(execution.batchTestGroupKey(nullable, false), `${property}.${key}=null`);
      const excluded = generic("excluded");
      excluded[property] = { [key]: false };
      assert.equal(execution.batchTestGroupKey(excluded, false), undefined, `${property}.${key}=false`);
    }
  }
  assert.equal(execution.batchTestGroupKey(generic("namespaced", { testMetadata: { namespace: "package" } }), false), undefined);
  assert.equal(
    execution.batchTestGroupKey(generic("adapter", { config: { adapter: " PostgreSQL " } }), false),
    "model.demo.orders\u0000unique\u0000postgresql",
  );
  assert.deepEqual(execution.batchTestGroups([generic("duckdb"), generic("postgres", { config: { adapter: "postgres" } })], false), new Map());
});

test("builds runtime options and formats relations and hooks", (t) => {
  const previous = process.env.DBT_ENGINE_FAIL_FAST;
  delete process.env.DBT_ENGINE_FAIL_FAST;
  t.after(() => {
    if (previous === undefined) delete process.env.DBT_ENGINE_FAIL_FAST;
    else process.env.DBT_ENGINE_FAIL_FAST = previous;
  });
  const args = {
    command: "run",
    defer: true,
    favorState: true,
    failFast: false,
    fullRefresh: true,
    empty: false,
    storeFailures: true,
    threads: 3,
    stateDirectory: "state",
  };
  const options = execution.stateRenderingOptions(args, new Set(["model.demo.orders"]), undefined, "Thread-2");
  assert.equal(options.runtimeFlags.WHICH, "run");
  assert.equal(options.runtimeFlags.FULL_REFRESH, true);
  assert.equal(options.runtimeFlags.FAIL_FAST, false);
  assert.equal(options.threadId, "Thread-2");
  assert.deepEqual(execution.rendererStateOptions(options), options);
  assert.deepEqual(execution.stateInvocationArgs(args), { state: "state", defer: true, favor_state: true });
  assert.deepEqual(execution.threadInvocationArgs(args), { threads: 3 });
  assert.deepEqual(execution.relationFor(node("orders", { schema: "", database: null }), profile), {
    database: "memory",
    schema: "main",
    identifier: "orders",
  });
  assert.deepEqual(
    execution.clickhouseDistributedLocalRelation({ identifier: "orders" }, { ...profile, target: { local_db_prefix: "local_", local_suffix: "_shard" } }),
    { schema: "local_main", identifier: "orders_shard" },
  );
  assert.deepEqual(execution.hookSqlValues(["select 1", [{ sql: "select 2" }, null]]), ["select 1", "select 2"]);
  assert.equal(execution.hasConfiguredResourceHooks(node("x", { config: { pre_hook: ["select 1"] } })), true);
  assert.equal(execution.hasConfiguredResourceHooks(node("x", { config: { pre_hook: " " } })), false);
  assert.equal(execution.unitTestDisplayName({ name: "example", version: 2 }), "example (v2)");
  assert.equal(execution.parsedDate("bad"), undefined);
  assert.equal(execution.parsedDate("2025-01-01").toISOString(), "2025-01-01T00:00:00.000Z");
});

test("recognizes configured pre and post hooks in each supported spelling", () => {
  for (const key of ["preHook", "pre_hook", "pre-hook", "postHook", "post_hook", "post-hook"]) {
    for (const value of [[], "   ", null, undefined]) {
      assert.equal(execution.hasConfiguredResourceHooks(node("hooks", { config: { [key]: value } })), false, `${key}=${String(value)}`);
    }
    for (const value of [["select 1"], "select 1", 0]) {
      assert.equal(execution.hasConfiguredResourceHooks(node("hooks", { config: { [key]: value } })), true, `${key}=${String(value)}`);
    }
  }
});

test("routes Python references and rejects ephemeral or unresolved inputs", () => {
  const orders = node("orders");
  const python = node("python", { refs: [["orders"]], sources: [["raw", "orders"]], dependsOn: [orders.uniqueId] });
  const source = { packageName: "demo", sourceName: "raw", name: "orders", schema: "raw", identifier: "orders" };
  const discovered = { nodes: [orders], sources: [source] };
  const context = () => ({ profile, adapter: { type: "duckdb", renderRelation: (parts) => parts.schema + "." + parts.identifier } });
  assert.deepEqual(execution.resolvePythonModelRelations(python, discovered, context), {
    refs: { orders: "main.orders" },
    sources: { "raw.orders": "raw.orders" },
  });
  orders.config.materialized = "ephemeral";
  assert.throws(
    () => execution.resolvePythonModelRelations(python, discovered, context),
    (error) => error.code === "INVALID_PYTHON_REFERENCE",
  );
  python.refs = [["missing"]];
  assert.throws(
    () => execution.resolvePythonModelRelations(python, discovered, context),
    (error) => error.code === "REF_NOT_FOUND",
  );
});

test("closes adapters after connection and cleanup failures", async () => {
  const events = [];
  const first = { connect: async () => events.push("connect first"), close: async () => events.push("close first") };
  const second = {
    connect: async () => {
      events.push("connect second");
      throw new Error("connection failed");
    },
    close: async () => events.push("close second"),
  };
  const multi = { ...profile, adapters: { postgres: { defaultConnection: "main", connections: { main: { schema: "public", threads: 2, target: {} } } } } };
  await assert.rejects(
    execution.connectAdapterMap(
      multi,
      new Map([
        ["duckdb", first],
        ["postgres", second],
      ]),
    ),
    /connection failed/,
  );
  assert.deepEqual(events, ["connect first", "connect second", "close second", "close first"]);
  const close = await execution.connectAdapterMap(
    profile,
    new Map([
      [
        "duckdb",
        {
          connect: async () => {},
          close: async () => {
            throw new Error("close failed");
          },
        },
      ],
    ]),
  );
  await assert.rejects(close(), /close failed/);
});

test("maps explicit CLI flags to their Jinja names while preserving false values", (t) => {
  const previous = { fail: process.env.DBT_ENGINE_FAIL_FAST, batch: process.env.DBT_ENGINE_BATCH_TESTS };
  t.after(() => {
    for (const [key, value] of [
      ["DBT_ENGINE_FAIL_FAST", previous.fail],
      ["DBT_ENGINE_BATCH_TESTS", previous.batch],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.DBT_ENGINE_FAIL_FAST = "yes";
  process.env.DBT_ENGINE_BATCH_TESTS = "0";
  const base = { command: "run", fullRefresh: false, empty: false, storeFailures: false };
  const defaults = execution.runtimeFlagsForCli(base);
  assert.equal(defaults.FAIL_FAST, true);
  assert.equal(defaults.BATCH_TESTS, false);
  assert.equal(Object.hasOwn(defaults, "CACHE_SELECTED_ONLY"), false);
  const options = {
    ...base,
    failFast: false,
    batchTests: true,
    partialParse: false,
    staticParser: false,
    cacheSelectedOnly: false,
    populateCache: true,
    sample: "10",
    indirectSelection: "cautious",
    warnError: false,
    introspect: false,
    warnErrorOptions: { warn: ["Example"] },
    userSettingsFlags: { debug: true },
    targetPath: "build",
    deferStateDirectory: "state",
    profilesDirectory: "profiles",
    resourceType: "model",
    logPath: "logs",
    logFormat: "json",
    logLevel: "warn",
    logFormatFile: "text",
    logLevelFile: "trace",
    debug: true,
    quiet: false,
    hintsEnabled: false,
    useColors: false,
    useColorsFile: true,
    print: false,
    writeJson: false,
  };
  const flags = execution.runtimeFlagsForCli(options);
  for (const [key, value] of Object.entries({
    FAIL_FAST: false,
    BATCH_TESTS: true,
    PARTIAL_PARSE: false,
    STATIC_PARSER: false,
    CACHE_SELECTED_ONLY: false,
    POPULATE_CACHE: true,
    SAMPLE: "10",
    INDIRECT_SELECTION: "cautious",
    WARN_ERROR: false,
    INTROSPECT: false,
    WARN_ERROR_OPTIONS: options.warnErrorOptions,
    USER_SETTINGS_FLAGS: options.userSettingsFlags,
    TARGET_PATH: "build",
    DEFER_STATE: "state",
    PROFILES_DIR: "profiles",
    RESOURCE_TYPE: "model",
    LOG_PATH: "logs",
    LOG_FORMAT: "json",
    LOG_LEVEL: "warn",
    LOG_FORMAT_FILE: "text",
    LOG_LEVEL_FILE: "trace",
    DEBUG: true,
    QUIET: false,
    HINTS_ENABLED: false,
    USE_COLORS: false,
    USE_COLORS_FILE: true,
    PRINT: false,
    WRITE_JSON: false,
  }))
    assert.deepEqual(flags[key], value, key);
  process.env.DBT_ENGINE_FAIL_FAST = "invalid";
  assert.throws(() => execution.runtimeFlagsForCli(base), { code: "CLI_USAGE" });
  assert.equal(execution.runtimeFlagsForCli(options).FAIL_FAST, false);
});

test("routes unit tests and generic tests through their attached resources", (t) => {
  const key = "DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER";
  const previous = process.env[key];
  process.env[key] = "true";
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const model = node("orders", { config: { adapter: "postgres" } });
  const source = { uniqueId: "source.demo.raw.orders", config: { adapter: "postgres" } };
  const discovered = { nodes: [model], sources: [source] };
  const multi = {
    ...profile,
    defaultAdapterType: "duckdb",
    adapters: { postgres: { defaultConnection: 0, connections: [{ schema: "public", threads: 2, target: { type: "postgres" } }] } },
  };
  const unit = { uniqueId: "unit_test.demo.orders.case", resourceType: "unit_test", modelUniqueId: model.uniqueId, config: {} };
  const generic = { uniqueId: "test.demo.orders", resourceType: "test", testMetadata: { attachedNode: model.uniqueId }, config: {} };
  const sourceTest = { ...generic, testMetadata: { attachedNode: source.uniqueId } };
  for (const resource of [model, unit, generic, sourceTest]) {
    assert.equal(execution.adapterTypeForResource(resource, multi, discovered), "postgres");
    const adapter = {};
    const context = execution.adapterContextForResource(resource, multi, new Map([["postgres", adapter]]), discovered);
    assert.equal(context.adapter, adapter);
    assert.equal(context.profile.schema, "public");
    assert.equal(context.profile.threads, 2);
    assert.throws(() => execution.adapterContextForResource(resource, multi, new Map(), discovered), { code: "ADAPTER_NOT_FOUND" });
  }
  assert.equal(execution.adapterTypeForResource({ ...unit, modelUniqueId: "missing" }, multi, discovered), "duckdb");
  assert.equal(execution.adapterTypeForResource({ ...generic, testMetadata: { attachedNode: "missing" } }, multi, discovered), "duckdb");
  assert.equal(execution.adapterTypeForResource({ ...generic, config: { adapter: "duckdb" } }, multi, discovered), "duckdb");
  assert.throws(() => execution.adapterContextForResource(model, profile, new Map(), discovered), { code: "ADAPTER_NOT_IN_PROFILE" });
});

test("resolves Python references by package and version with warehouse specific names", () => {
  const latest = node("orders", { uniqueId: "model.demo.orders.v2", version: 2, latestVersion: 2, alias: "orders_v2" });
  const older = node("orders", { uniqueId: "model.demo.orders.v1", version: 1, latestVersion: 2, alias: "orders_v1" });
  const seed = node("countries", { uniqueId: "seed.demo.countries", resourceType: "seed" });
  const source = { packageName: "demo", sourceName: "raw", name: "events", database: null, schema: "raw", identifier: "event_rows" };
  const python = node("transform", {
    refs: [["orders"], ["orders", "demo", 1], ["countries"]],
    sources: [["raw", "events"]],
    dependsOn: [latest.uniqueId, older.uniqueId, seed.uniqueId],
  });
  const discovered = { nodes: [older, latest, seed], sources: [source] };
  const context = () => ({ profile: { ...profile, database: "project" }, adapter: { type: "bigquery" } });
  assert.deepEqual(execution.resolvePythonModelRelations(python, discovered, context), {
    refs: { orders: "project.main.orders_v2", "demo.orders.v1": "project.main.orders_v1", countries: "project.main.countries" },
    sources: { "raw.events": "project.raw.event_rows" },
  });
  python.sources = [["raw", "missing"]];
  assert.throws(() => execution.resolvePythonModelRelations(python, discovered, context), { code: "SOURCE_NOT_FOUND" });
  python.sources = [];
  python.refs = [["orders", "other"]];
  assert.throws(() => execution.resolvePythonModelRelations(python, discovered, context), { code: "REF_NOT_FOUND" });
});

test("selects indirect tests according to eager, cautious, buildable, and empty modes", () => {
  const graph = { ancestors: ([id]) => new Set(id === "child" ? ["parent"] : []) };
  const selection = (mode, ids) => ({ criteria: [{ mode, ids: new Set(ids) }] });
  const check = (mode, ids, dependencies) => execution.indirectlySelectedTest(dependencies, selection(mode, ids), graph);
  assert.equal(check("eager", ["parent"], ["parent", "other"]), true);
  assert.equal(check("empty", ["parent"], ["parent"]), false);
  assert.equal(check("cautious", ["parent"], ["parent", "other"]), false);
  assert.equal(check("cautious", ["parent", "other"], ["parent", "other"]), true);
  assert.equal(check("buildable", ["parent"], ["parent", "child"]), true);
  assert.equal(check("buildable", ["parent"], ["parent", "other"]), false);
  assert.equal(check("eager", ["parent"], []), false);
});

test("configures routed adapters and closes only owned adapters when setup fails", async () => {
  const { registerAdapter } = await import("../dist/adapter/registry.js");
  const events = [];
  const methods = [
    "connect",
    "execute",
    "quote",
    "renderRelation",
    "relationExists",
    "getRelationMetadata",
    "getColumnsInRelation",
    "createSchema",
    "dropSchema",
    "dropRelation",
    "renameRelation",
    "expandTargetColumnTypes",
    "createModel",
    "createSnapshot",
    "loadSeed",
  ];
  const makeAdapter = (type) => ({
    type,
    ...Object.fromEntries(methods.map((method) => [method, () => {}])),
    close: async () => events.push(["close", type]),
    setProjectFlags: (flags, overrides) => events.push(["flags", type, flags, overrides]),
    setProjectQuotingPolicy: (policy) => events.push(["quoting", type, policy]),
  });
  registerAdapter("routedtest", () => makeAdapter("routedtest"));
  const defaultAdapter = makeAdapter("duckdb");
  const multi = {
    ...profile,
    adapters: {
      routedtest: { defaultConnection: "main", connections: { main: { schema: "raw", threads: 2, target: {} } } },
      missingtest: { defaultConnection: "main", connections: { main: { schema: "raw", threads: 1, target: {} } } },
    },
  };
  const project = {
    root: "/project",
    config: { raw: { flags: { sample: true } }, quoting: { identifier: true }, adapterQuoting: { routedtest: { schema: false } } },
  };
  const overrides = { sample: false };
  const adapters = await execution.createAdaptersForTypes(multi, defaultAdapter, ["duckdb", "routedtest", "routedtest"], project, overrides);
  assert.deepEqual([...adapters.keys()], ["duckdb", "routedtest"]);
  assert.deepEqual(
    events.filter(([kind]) => kind === "flags"),
    [
      ["flags", "routedtest", { sample: true }, overrides],
      ["flags", "duckdb", { sample: true }, overrides],
      ["flags", "routedtest", { sample: true }, overrides],
    ],
  );
  assert.equal(events.find(([kind, type]) => kind === "quoting" && type === "duckdb")[2].identifier, true);
  assert.equal(events.find(([kind, type]) => kind === "quoting" && type === "routedtest")[2].identifier, null);
  assert.equal(events.find(([kind, type]) => kind === "quoting" && type === "routedtest")[2].schema, false);
  events.length = 0;
  await assert.rejects(execution.createAdaptersForTypes(multi, defaultAdapter, ["routedtest", "missingtest"], project), {
    code: "ADAPTER_NOT_FOUND",
  });
  assert.deepEqual(
    events.filter(([kind]) => kind === "close"),
    [["close", "routedtest"]],
  );
  await adapters.get("routedtest").close();
});

test("preserves deferred relations, sample windows and selection in renderer options", () => {
  const deferredRelations = new Map([["model.demo.orders", { relation: { schema: "prod", identifier: "orders" } }]]);
  const selected = new Set(["model.demo.orders"]);
  const resources = new Set(["model.demo.orders", "test.demo.orders"]);
  const sampleWindow = { start: "2025-01-01", end: "2025-02-01" };
  const args = {
    command: "build",
    fullRefresh: false,
    empty: false,
    storeFailures: false,
    defer: true,
    favorState: true,
    failFast: false,
    batchTests: false,
    deferredRelations,
    sample: "2025-01-01",
    sampleWindow,
    staticAnalysis: "strict",
  };
  const options = execution.stateRenderingOptions(args, selected, resources, "Thread-1");
  assert.equal(options.deferredRelations, deferredRelations);
  assert.equal(options.deferSelectedIds, selected);
  assert.equal(options.selectedResources, resources);
  assert.equal(options.sample, sampleWindow);
  assert.equal(options.storeFailures, false);
  assert.equal(options.runtimeFlags.SAMPLE, args.sample);
  assert.deepEqual(execution.rendererStateOptions(options), options);
  assert.deepEqual(execution.staticAnalysisOptions(args), { staticAnalysis: "strict" });
  assert.deepEqual(execution.staticAnalysisOptions({}), {});
  assert.deepEqual(execution.rendererStateOptions({}), {});
});

test("serializes every explicit false and populated runtime flag", () => {
  const args = {
    command: "run",
    fullRefresh: false,
    empty: false,
    storeFailures: false,
    failFast: false,
    batchTests: false,
    partialParse: false,
    staticParser: false,
    cacheSelectedOnly: false,
    populateCache: false,
    sample: "10 rows",
    defer: false,
    favorState: false,
    indirectSelection: "cautious",
    warnError: false,
    introspect: false,
    warnErrorOptions: { include: ["DBT01"] },
    userSettingsFlags: { partial_parse: false },
    targetPath: "target-custom",
    deferStateDirectory: "defer-state",
    profilesDirectory: "profiles-custom",
    resourceType: "model test",
    logPath: "logs/dbt.log",
    logFormat: "json",
    logLevel: "debug",
    logFormatFile: "text",
    logLevelFile: "trace",
    debug: false,
    quiet: false,
    hintsEnabled: false,
    useColors: false,
    useColorsFile: false,
    useFastTestEdges: true,
    sqlParseOptions: { dialect: "duckdb" },
    print: false,
    writeJson: false,
  };
  assert.deepEqual(execution.runtimeFlagsForCli(args), {
    FULL_REFRESH: false,
    FAIL_FAST: false,
    PARTIAL_PARSE: false,
    STATIC_PARSER: false,
    BATCH_TESTS: false,
    CACHE_SELECTED_ONLY: false,
    POPULATE_CACHE: false,
    EMPTY: false,
    SAMPLE: "10 rows",
    STORE_FAILURES: false,
    WHICH: "run",
    DEFER: false,
    FAVOR_STATE: false,
    INDIRECT_SELECTION: "cautious",
    WARN_ERROR: false,
    INTROSPECT: false,
    WARN_ERROR_OPTIONS: { include: ["DBT01"] },
    USER_SETTINGS_FLAGS: { partial_parse: false },
    TARGET_PATH: "target-custom",
    DEFER_STATE: "defer-state",
    PROFILES_DIR: "profiles-custom",
    RESOURCE_TYPE: "model test",
    LOG_PATH: "logs/dbt.log",
    LOG_FORMAT: "json",
    LOG_LEVEL: "debug",
    LOG_FORMAT_FILE: "text",
    LOG_LEVEL_FILE: "trace",
    DEBUG: false,
    QUIET: false,
    HINTS_ENABLED: false,
    USE_COLORS: false,
    USE_COLORS_FILE: false,
    USE_FAST_TEST_EDGES: true,
    SQLPARSE: { dialect: "duckdb" },
    PRINT: false,
    WRITE_JSON: false,
  });
  assert.deepEqual(
    execution.stateInvocationArgs({
      stateDirectory: "state",
      deferStateDirectory: "defer-state",
      defer: true,
      favorState: true,
      staticAnalysis: "strict",
      stateMode: "read-write",
    }),
    { state: "state", defer_state: "defer-state", defer: true, favor_state: true, static_analysis: "strict", run_cache_mode: "read-write" },
  );
});

test("covers empty defaults for selection, Jinja, project and state helpers", () => {
  const empty = project(undefined);
  assert.equal(execution.projectNullSafeKeyEquality(empty), false);
  assert.equal(execution.unitTestDisplayName({ name: "smoke" }), "smoke");
  assert.deepEqual(execution.jinjaBlocks("plain SQL"), []);
  assert.equal(execution.jinjaUsesThis("this is plain SQL"), false);
  assert.deepEqual(execution.jinjaMacroCalls("plain SQL"), new Set());
  assert.equal(execution.microbatchModelUsesThis(node("orders"), { nodes: [], macroFiles: [] }), false);

  assert.deepEqual(execution.stateInvocationArgs({}), {});
  assert.deepEqual(execution.threadInvocationArgs({}), {});
  assert.deepEqual(execution.resourceTypeValues(undefined), []);
  assert.equal(execution.resourceTypes({}), undefined);
  assert.deepEqual(execution.resourceTypeInvocationArgs({}), {});
  assert.deepEqual(execution.listResourceTypes({ resourceType: "default" }, ["model", "analysis", "test", "test"]), ["model", "test"]);
  assert.deepEqual(
    execution.discoveredResourceTypes({
      nodes: [{ resourceType: "model" }],
      sources: [{ resourceType: "source" }],
      unitTests: [],
      exposures: [],
      semanticModels: [],
      metrics: [],
      savedQueries: [],
      checks: [],
    }),
    ["model", "source"],
  );
  assert.deepEqual(execution.hookSqlValues({}), []);

  assert.equal(execution.writeJsonEnabled({}, empty), true);
  assert.equal(execution.writeJsonEnabled({ writeJson: false }, project({ write_json: true })), false);
  assert.equal(execution.writeJsonEnabled({ userSettingsFlags: { write_json: false } }, empty), false);
  assert.equal(execution.writeJsonEnabled({}, empty, { globalConfig: { write_json: false } }), false);
  assert.equal(execution.parsedDate(0).getTime(), 0);
  assert.equal(execution.parsedDate(new Date("invalid")), undefined);

  const adapter = { maxConcurrentNodeLimit: null, maxConcurrentNodes: 2, supportsMicrobatchConcurrency: false };
  assert.equal(execution.executionConcurrencyCeiling(profile, adapter), 2);
  assert.equal(execution.microbatchConcurrency(profile, adapter), 1);
  assert.deepEqual(execution.relationFor({ alias: "orders", schema: "custom", database: "warehouse" }, profile), {
    database: "warehouse",
    schema: "custom",
    identifier: "orders",
  });
});
