import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { DbtError, asDbtError } from "../dist/core/errors.js";
import {
  isDbtSecretEnvironmentVariable,
  redactDbtSecretData,
  redactDbtSecretValues,
  dbtMetadataEnvs,
  loadLocalEnvironmentFile,
} from "../dist/config/environment.js";
import { freshnessPeriodSeconds, validateFreshnessMeasurementMethod, warnOnIncompleteModelFreshnessThresholds } from "../dist/core/freshness.js";
import { jinjaTojsonFilter } from "../dist/core/jinja-serialization.js";
import { escapeRegExp, JINJA_IDENTIFIER_RE } from "../dist/core/jinja-identifiers.js";
import { parseSchemaRefreshInterval, validateSyncConfig } from "../dist/core/schema-refresh-interval.js";
import { toPercentileFraction } from "../dist/core/percentile.js";
import { relationCacheKey } from "../dist/core/relation-cache.js";
import { yamlToJS } from "../dist/core/yaml.js";
import { buildMicrobatchWindows, parseMicrobatchTimestamp } from "../dist/project/microbatch.js";
import { buildSampleWindow } from "../dist/project/sample.js";
import { resolveStateServiceConfig } from "../dist/project/state-service-config.js";
import { createTemplateSourceTracking, instrumentTemplateSource, stripTemplateSourceMarkers } from "../dist/compiler/source-map.js";

test("normalizes freshness periods and warns about invalid thresholds", () => {
  assert.equal(freshnessPeriodSeconds({ count: 2, period: "HOUR" }), 7200);
  for (const value of [
    null,
    [],
    "1 day",
    { count: 0, period: "day" },
    { count: 1.5, period: "day" },
    { count: 1, period: "week" },
    { count: 1, period: "constructor" },
    { count: 1, period: "__proto__" },
    { count: 1, period: 1 },
  ]) {
    assert.equal(freshnessPeriodSeconds(value), undefined);
  }

  const previousWrite = process.stderr.write;
  const warnings = [];
  process.stderr.write = (chunk) => {
    warnings.push(String(chunk));
    return true;
  };
  try {
    warnOnIncompleteModelFreshnessThresholds({ resourceName: "orders", freshness: null, filePath: "models/orders.yml" });
    warnOnIncompleteModelFreshnessThresholds({
      resourceName: "orders",
      freshness: { warn_after: { count: 0, period: "day" }, error_after: { count: 2, period: "hour" } },
      filePath: "models/orders.yml",
    });
    warnOnIncompleteModelFreshnessThresholds({ resourceName: "orders", freshness: { warn_after: { count: 0, period: "day" } }, filePath: "models/orders.yml" });
  } finally {
    process.stderr.write = previousWrite;
  }
  assert.equal(warnings.length, 2);
});

test("validates source freshness measurement methods", () => {
  const base = { resourceName: "orders", freshness: { warn_after: { count: 1, period: "day" } }, filePath: "models/orders.yml" };
  assert.throws(
    () => validateFreshnessMeasurementMethod({ ...base, loadedAtField: "created_at", loadedAtQuery: "select max(created_at)" }),
    (error) => error.code === "INVALID_FRESHNESS_CONFIG",
  );
  assert.throws(
    () => validateFreshnessMeasurementMethod({ ...base, loadedAtField: undefined, loadedAtQuery: undefined, materialized: "Ephemeral" }),
    /not supported for ephemeral/,
  );
  assert.throws(
    () => validateFreshnessMeasurementMethod({ ...base, loadedAtField: " ", loadedAtQuery: "", materialized: "view" }),
    /requires loaded_at_field or loaded_at_query/,
  );
  assert.doesNotThrow(() => validateFreshnessMeasurementMethod({ ...base, loadedAtField: "loaded_at", loadedAtQuery: undefined, materialized: "view" }));
  assert.doesNotThrow(() =>
    validateFreshnessMeasurementMethod({ ...base, freshness: {}, loadedAtField: undefined, loadedAtQuery: undefined, materialized: "view" }),
  );
  assert.doesNotThrow(() => validateFreshnessMeasurementMethod({ ...base, freshness: [], loadedAtField: undefined, loadedAtQuery: undefined }));
});

test("parses schema refresh intervals and validates sync mappings", () => {
  assert.equal(parseSchemaRefreshInterval(undefined), undefined);
  assert.equal(parseSchemaRefreshInterval(null), undefined);
  assert.equal(parseSchemaRefreshInterval(" never "), undefined);
  assert.equal(parseSchemaRefreshInterval("1w, 2 days 3hours"), 9 * 24 * 60 * 60 * 1000 + 3 * 60 * 60 * 1000);
  assert.equal(parseSchemaRefreshInterval("1.5ms 500us"), 2);
  assert.equal(parseSchemaRefreshInterval("1000000ns"), 1);
  assert.throws(() => parseSchemaRefreshInterval(","), { code: "INVALID_SCHEMA_REFRESH_INTERVAL" });
  assert.throws(
    () => parseSchemaRefreshInterval(""),
    (error) => error.code === "INVALID_SCHEMA_REFRESH_INTERVAL",
  );
  assert.throws(
    () => parseSchemaRefreshInterval(" "),
    (error) => error.code === "INVALID_SCHEMA_REFRESH_INTERVAL",
  );
  assert.throws(() => parseSchemaRefreshInterval("fast"), /duration such as/);
  assert.throws(() => parseSchemaRefreshInterval("2fortnights"), /supported duration unit/);
  assert.throws(() => parseSchemaRefreshInterval("2h30minutes later"), /duration such as/);
  assert.throws(() => parseSchemaRefreshInterval("366d"), /must not exceed 1 year/);

  assert.deepEqual(validateSyncConfig({ schema_refresh_interval: "30m" }), { schema_refresh_interval: "30m" });
  assert.deepEqual(validateSyncConfig({ schema_refresh_interval: null }), {});
  assert.deepEqual(validateSyncConfig({}), {});
  for (const value of [null, [], "sync"]) assert.throws(() => validateSyncConfig(value), /must be a mapping/);
  assert.throws(() => validateSyncConfig({ other: true }), /does not support/);
  assert.throws(() => validateSyncConfig({ schema_refresh_interval: 5 }), /must be a string/);
});

test("redacts dbt secret values recursively and reads metadata environment entries", async () => {
  const env = {
    DBT_ENV_SECRET_SHORT: "key",
    DBT_ENV_SECRET_LONG: "secret-key",
    DBT_ENV_SECRET_EMPTY: "",
    DBT_ENV_CUSTOM_ENV_TEAM: "analytics",
    DBT_ENV_CUSTOM_ENV_MISSING: undefined,
    UNRELATED: "value",
  };
  assert.equal(isDbtSecretEnvironmentVariable("DBT_ENV_SECRET_TOKEN"), true);
  assert.equal(isDbtSecretEnvironmentVariable("DBT_ENV_CUSTOM_ENV_TEAM"), false);
  assert.equal(redactDbtSecretValues("secret-key and key", env), "***** and *****");
  const instance = new Date(0);
  const data = { key: ["secret-key", { nested: "key" }], instance };
  const redacted = redactDbtSecretData(data, env);
  assert.deepEqual(redacted, { "*****": ["*****", { nested: "*****" }], instance });
  assert.equal(redacted.instance, instance);
  assert.deepEqual(dbtMetadataEnvs(env), { TEAM: "analytics" });

  const previousDirectory = process.cwd();
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "dbt-env-file-"));
  try {
    process.chdir(temporaryDirectory);
    await loadLocalEnvironmentFile();
    await writeFile(path.join(temporaryDirectory, ".env"), "DBT_TEST_LOCAL_ENV=loaded\n");
    await loadLocalEnvironmentFile();
    assert.equal(process.env.DBT_TEST_LOCAL_ENV, "loaded");
  } finally {
    delete process.env.DBT_TEST_LOCAL_ENV;
    process.chdir(previousDirectory);
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("propagates local environment file loading errors other than missing files", async (t) => {
  const previousDirectory = process.cwd();
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "dbt-env-error-"));
  try {
    process.chdir(temporaryDirectory);
    await writeFile(path.join(temporaryDirectory, ".env"), "");
    t.mock.method(process, "loadEnvFile", () => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    });
    await assert.rejects(loadLocalEnvironmentFile(), (error) => error.code === "EACCES");
  } finally {
    process.chdir(previousDirectory);
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("serializes Jinja tojson values with dbt whitespace, escaping, and option checks", () => {
  const context = { code: "INVALID_JSON", filePath: "models/orders.sql" };
  assert.equal(
    jinjaTojsonFilter({ name: "é😀", safe: "<>&\u2028\u2029", list: [1, 2] }, [], context),
    '{"name": "\\u00e9\\ud83d\\ude00", "safe": "\\u003c\\u003e\\u0026\\u2028\\u2029", "list": [1, 2]}',
  );
  assert.equal(jinjaTojsonFilter({ value: 1 }, [2], context), '{\n  "value": 1\n}');
  assert.equal(jinjaTojsonFilter({ value: 1 }, ["--"], context), '{\n--"value": 1\n}');
  assert.equal(jinjaTojsonFilter({ value: 1 }, [{ __keywords: true, indent: 1 }], context), '{\n "value": 1\n}');
  const escapedString = 'quote: " and newline\n';
  assert.equal(JSON.parse(jinjaTojsonFilter(escapedString, [], context)), escapedString);
  for (const args of [[1, 2], [1, { __keywords: true, indent: 2 }], [{ __keywords: true, other: true }], [1.5], [true]]) {
    assert.throws(
      () => jinjaTojsonFilter({ value: 1 }, args, context),
      (error) => error.code === "INVALID_JSON" && error.filePath === context.filePath,
    );
  }
  const circular = {};
  circular.self = circular;
  assert.throws(() => jinjaTojsonFilter(circular, [], context), /could not serialize/);
  assert.throws(
    () => jinjaTojsonFilter(undefined, [], { code: "INVALID_JSON" }),
    (error) => error.code === "INVALID_JSON" && error.filePath === undefined,
  );
});

test("validates Jinja identifiers and escapes regular expression syntax", () => {
  assert.equal(JINJA_IDENTIFIER_RE.test("model_é"), true);
  assert.equal(JINJA_IDENTIFIER_RE.test("1model"), false);
  assert.equal(escapeRegExp("a.b[c]\\d"), "a\\.b\\[c\\]\\\\d");
});

test("normalizes percentile values and relation cache keys", () => {
  assert.equal(toPercentileFraction(0.95, false), 0.95);
  assert.equal(toPercentileFraction(95, true), 0.95);
  for (const value of [NaN, Infinity, "0.95", 0, 1, 101]) assert.equal(toPercentileFraction(value, false), undefined);
  assert.equal(toPercentileFraction(1, true), 0.01);
  assert.equal(toPercentileFraction(100, true), 1);
  assert.equal(relationCacheKey({ identifier: "orders" }), '[null,null,"orders"]');
  assert.equal(relationCacheKey({ database: "warehouse", schema: "analytics", identifier: "orders" }), '["warehouse","analytics","orders"]');
});

test("wraps errors and detects recursive YAML values", () => {
  const cause = new Error("source");
  const original = new DbtError("already dbt", { code: "ORIGINAL", filePath: "dbt_project.yml", cause });
  assert.equal(original.name, "DbtError");
  assert.equal(original.code, "ORIGINAL");
  assert.equal(original.filePath, "dbt_project.yml");
  assert.equal(original.cause, cause);
  assert.equal(asDbtError(original, "ignored"), original);
  const wrapped = asDbtError(cause, "reading project");
  assert.equal(wrapped.message, "reading project: source");
  assert.equal(wrapped.cause, cause);
  assert.equal(asDbtError("broken").message, "broken");
  assert.deepEqual(
    yamlToJS(() => ({ values: new Set([1, 2]), map: new Map([["a", [3]]]) }), { code: "BAD_YAML" }),
    { values: new Set([1, 2]), map: new Map([["a", [3]]]) },
  );
  const shared = {};
  assert.equal(yamlToJS(() => [shared, shared], { code: "BAD_YAML" })[0], shared);
  const recursive = {};
  recursive.child = recursive;
  assert.throws(
    () => yamlToJS(() => recursive, { code: "BAD_YAML", filePath: "schema.yml" }),
    (error) => error.code === "BAD_YAML" && error.filePath === "schema.yml" && /Recursive YAML anchors/.test(error.message),
  );
  assert.throws(
    () =>
      yamlToJS(
        () => {
          throw new RangeError("too deep");
        },
        { code: "BAD_YAML" },
      ),
    /recursion limit/,
  );
  assert.throws(
    () =>
      yamlToJS(
        () => {
          throw "broken";
        },
        { code: "BAD_YAML" },
      ),
    /broken/,
  );
});

test("parses microbatch timestamps and plans each supported window size", () => {
  assert.equal(parseMicrobatchTimestamp("2025-02-03", "begin").toISOString(), "2025-02-03T00:00:00.000Z");
  assert.equal(parseMicrobatchTimestamp("2025-02-03 04:05", "begin").toISOString(), "2025-02-03T04:05:00.000Z");
  assert.equal(parseMicrobatchTimestamp("2025-02-03T04:05+02:00", "begin").toISOString(), "2025-02-03T02:05:00.000Z");
  assert.equal(parseMicrobatchTimestamp(new Date("2025-02-03T00:00:00Z"), "begin").toISOString(), "2025-02-03T00:00:00.000Z");
  assert.throws(() => parseMicrobatchTimestamp("2025-02-03T25:00Z", "begin"), { code: "INVALID_MICROBATCH_CONFIG" });
  for (const value of [undefined, "", "2025-02-30", "not-a-date", new Date(NaN)])
    assert.throws(
      () => parseMicrobatchTimestamp(value, "begin"),
      (error) => error.code === "INVALID_MICROBATCH_CONFIG",
    );

  const now = new Date("2025-03-02T03:20:00Z");
  for (const [batchSize, begin, expectedWindows] of [
    ["hour", "2025-03-02T01:00Z", 3],
    ["day", "2025-03-01", 2],
    ["month", "2025-02-01", 2],
    ["year", "2024-01-01", 2],
  ]) {
    const windows = buildMicrobatchWindows({ batchSize, begin, now });
    assert.equal(windows.length, expectedWindows);
    assert.deepEqual(
      windows.map((window) => window.index),
      Array.from({ length: expectedWindows }, (_value, index) => index),
    );
    assert.ok(windows.every((window) => window.total === expectedWindows && window.eventTimeEnd > window.eventTimeStart));
  }
  assert.deepEqual(buildMicrobatchWindows({ batchSize: "day", begin: "2025-03-01", now: new Date("2025-03-01T00:00Z") }), []);
  const afterCheckpoint = new Date("2025-03-10T00:00:00Z");
  assert.equal(
    buildMicrobatchWindows({ batchSize: "day", begin: "2025-03-01", checkpoint: "2025-03-04", lookback: 0, now: afterCheckpoint })[0].eventTimeStart,
    "2025-03-03 00:00:00",
  );
  assert.equal(
    buildMicrobatchWindows({ batchSize: "day", begin: "2025-03-01", checkpoint: "2025-03-04T12:00Z", lookback: 1, now: afterCheckpoint })[0].eventTimeStart,
    "2025-03-03 00:00:00",
  );
  assert.equal(
    buildMicrobatchWindows({ batchSize: "day", begin: "2025-03-01", eventTimeStart: "2025-03-02T13:00Z", eventTimeEnd: "2025-03-04", now })[0].eventTimeStart,
    "2025-03-02 00:00:00",
  );
  for (const options of [
    { batchSize: "week", begin: "2025-03-01", now },
    { batchSize: "day", begin: "2025-03-01", lookback: -1, now },
    { batchSize: "day", begin: "2025-03-01", eventTimeStart: "2025-03-01", now },
    { batchSize: "day", begin: "2025-03-01", eventTimeStart: "2025-03-04", eventTimeEnd: "2025-03-02", now },
  ])
    assert.throws(
      () => buildMicrobatchWindows(options),
      (error) => ["INVALID_MICROBATCH_CONFIG", "CLI_USAGE"].includes(error.code),
    );
});

test("orders backfill bounds before rounding them to complete UTC batches", () => {
  const plan = (eventTimeStart, eventTimeEnd, batchSize = "day") =>
    buildMicrobatchWindows({ batchSize, begin: "2025-01-01", eventTimeStart, eventTimeEnd }).map((window) => window.id);
  for (const size of ["hour", "day", "month", "year"]) {
    for (const end of ["2025-01-01T15:29Z", "2025-01-01T16:30+01:00", "2025-01-01T15:30:00Z"]) {
      assert.throws(() => plan("2025-01-01T15:30Z", end, size), { code: "CLI_USAGE" });
    }
  }
  assert.throws(() => plan("2025-01-01T00:00:00.000001Z", "2025-01-01T00:00:00.0000010Z"), { code: "CLI_USAGE" });
  assert.throws(() => plan("2025-01-01T00:00:00.000002Z", "2025-01-01T00:00:00.000001Z"), { code: "CLI_USAGE" });
  assert.deepEqual(plan("2025-01-01T00:00:00.000001Z", "2025-01-01T00:00:00.000002Z"), ["20250101"]);
  assert.deepEqual(plan("2025-01-01T23:59:59Z", "2025-01-02T01:00:00.000001+01:00"), ["20250101", "20250102"]);
  assert.deepEqual(plan("2025-01-01T23:59:59Z", "2025-01-02T01:00:00.000000+01:00"), ["20250101"]);
});

test("builds relative and fixed sample windows and rejects invalid samples", () => {
  const now = new Date("2025-03-31T12:30:00Z");
  assert.equal(buildSampleWindow("2 hours", now).eventTimeStart, "2025-03-31 10:30:00+00:00");
  assert.equal(buildSampleWindow("1 day", now).eventTimeStart, "2025-03-30 12:30:00+00:00");
  assert.equal(buildSampleWindow("1 month", now).eventTimeStart, "2025-02-28 12:30:00+00:00");
  assert.equal(buildSampleWindow("1 year", now).eventTimeStart, "2024-03-31 12:30:00+00:00");
  assert.deepEqual(buildSampleWindow("start: 2025-03-01\nend: 2025-03-02"), {
    eventTimeStart: "2025-03-01 00:00:00+00:00",
    eventTimeEnd: "2025-03-02 00:00:00+00:00",
  });
  for (const value of [
    "",
    "0 days",
    "1.5 days",
    "2 days",
    "[]",
    "start: [",
    "start: 2025-03-01\nend: 2025-03-02\nextra: true",
    "start: 2025-03-02\nend: 2025-03-01",
    "start: no-date\nend: 2025-03-02",
  ]) {
    assert.throws(
      () => buildSampleWindow(value, new Date(NaN)),
      (error) => error.code === "INVALID_SAMPLE_CONFIG",
    );
  }
});

test("resolves state service settings, environment overrides, and invalid values", () => {
  const project = {
    config: { raw: { "dbt-cloud": { "state-org-id": "org-from-project", "account-id": 10, "project-id": 20, "account-host": "cloud.test" } } },
  };
  assert.equal(resolveStateServiceConfig({ project, manageStateEnabled: false, environment: {} }), undefined);
  assert.equal(resolveStateServiceConfig({ project, manageStateEnabled: true, environment: { RUN_CACHE_ENABLED: "false" } }), undefined);
  const config = resolveStateServiceConfig({
    project,
    manageStateEnabled: true,
    environment: {
      RUN_CACHE_API_URL: "https://state.test",
      RUN_CACHE_API_CLIENT_TIMEOUT: "45",
      RUN_CACHE_COMPARE_UNRENDERED_CODE: "yes",
      RUN_CACHE_CLONE_TIME_TRAVEL_LIMIT: "2 hours",
      DBT_ENGINE_STATE_OAUTH_CLIENT_ID: "client",
      RUN_CACHE_OAUTH_CLIENT_SECRET: "secret",
      RUN_CACHE_ORG_ID: "org-from-env",
      DBT_CLOUD_PROJECT_ID: "project-from-env",
      RUN_CACHE_DEFER_TO: "staging",
      DBT_ENGINE_STATE_HOME: "/tmp/dbt-state",
    },
  });
  assert.deepEqual(config, {
    address: "state.test:443",
    secure: true,
    timeoutMs: 45_000,
    clientId: "client",
    tokenUrl: "https://auth.state.dbt.com/token",
    authUrl: "https://auth.state.dbt.com",
    deferTo: "staging",
    compareUnrenderedCode: true,
    cloneTimeTravelLimitSeconds: 7200,
    orgId: "org-from-env",
    platformAccountId: "10",
    platformProjectId: "project-from-env",
    platformAccountHost: "cloud.test",
    clientSecret: "secret",
    stateHome: "/tmp/dbt-state",
  });
  assert.equal(
    resolveStateServiceConfig({ project, manageStateEnabled: true, environment: { RUN_CACHE_API_URL: "state.test", RUN_CACHE_API_SECURE: "off" } }).address,
    "state.test:80",
  );
  assert.throws(() => resolveStateServiceConfig({ project, manageStateEnabled: true, environment: { RUN_CACHE_ENABLED: "sometimes" } }), /Expected a boolean/);
  assert.throws(
    () => resolveStateServiceConfig({ project, manageStateEnabled: true, environment: { RUN_CACHE_API_URL: "http://[bad" } }),
    /Invalid RUN_CACHE_API_URL/,
  );
  assert.throws(
    () => resolveStateServiceConfig({ project, manageStateEnabled: true, environment: { RUN_CACHE_API_CLIENT_TIMEOUT: "0" } }),
    /positive number of seconds/,
  );
  assert.throws(
    () => resolveStateServiceConfig({ project, manageStateEnabled: true, environment: { RUN_CACHE_COMPARE_UNRENDERED_CODE: "perhaps" } }),
    /Expected a boolean/,
  );
  assert.throws(
    () => resolveStateServiceConfig({ project, manageStateEnabled: true, environment: { RUN_CACHE_CLONE_TIME_TRAVEL_LIMIT: "1.5h" } }),
    /integer duration/,
  );
  assert.throws(
    () => resolveStateServiceConfig({ project, manageStateEnabled: true, environment: { RUN_CACHE_CLONE_TIME_TRAVEL_LIMIT: "999999999999999999999s" } }),
    /safe integer duration/,
  );
  for (const [value, expected] of [
    ["1", true],
    ["true", true],
    ["t", true],
    ["yes", true],
    ["y", true],
    ["on", true],
    ["0", false],
    ["false", false],
    ["f", false],
    ["no", false],
    ["n", false],
    ["off", false],
  ]) {
    const result = resolveStateServiceConfig({
      project,
      manageStateEnabled: true,
      environment: { RUN_CACHE_COMPARE_UNRENDERED_CODE: value },
    });
    assert.equal(result.compareUnrenderedCode, expected, value);
  }
});

test("parses complete duration suffixes before their shorter aliases", () => {
  const project = { config: { raw: {} } };
  for (const [duration, seconds] of [
    ["2 seconds", 2],
    ["2 secs", 2],
    ["2 minutes", 120],
    ["2 mins", 120],
    ["2 hours", 7200],
    ["2 hrs", 7200],
    ["2 days", 172800],
    ["2 day", 172800],
    ["2", 2],
  ]) {
    const config = resolveStateServiceConfig({ project, manageStateEnabled: true, environment: { RUN_CACHE_CLONE_TIME_TRAVEL_LIMIT: duration } });
    assert.equal(config.cloneTimeTravelLimitSeconds, seconds, duration);
  }
});

test("instruments rendered SQL and maps output spans to source files", () => {
  const tracking = createTemplateSourceTracking();
  const source = " select {{ value }} from {% raw %}{{ literal }}{% endraw %} {# hidden #} ";
  const output = instrumentTemplateSource(
    source,
    [{ start: 0, end: source.length, filePath: "models/orders.sql", sourceStart: 10, sourceText: source }],
    tracking,
  );
  assert.notEqual(output, source);
  assert.equal(tracking.markers.size, 4);
  const stripped = stripTemplateSourceMarkers(output, tracking);
  assert.equal(stripped.sql, source.trim());
  assert.equal(stripped.spans.length, 4);
  assert.ok(stripped.spans.every((span) => span.filePath === "models/orders.sql" && span.outputEnd > span.outputStart));

  const expression = "{{ '}}' }}";
  assert.notEqual(
    instrumentTemplateSource(
      expression,
      [{ start: 0, end: expression.length, filePath: "model.sql", sourceStart: 0, sourceText: expression }],
      createTemplateSourceTracking(),
    ),
    expression,
  );
  assert.equal(instrumentTemplateSource("plain", [], tracking), "plain");
  const unmatched = "{{ never closes";
  assert.notEqual(
    instrumentTemplateSource(
      unmatched,
      [{ start: 0, end: unmatched.length, filePath: "model.sql", sourceStart: 0, sourceText: unmatched }],
      createTemplateSourceTracking(),
    ),
    unmatched,
  );

  const manual = createTemplateSourceTracking();
  const startMarker = `/*__DBT_SOURCE_${manual.markerPrefix}_0_S__*/`;
  const endMarker = `/*__DBT_SOURCE_${manual.markerPrefix}_0_E__*/`;
  manual.markers.set(`${manual.markerPrefix}_0`, { filePath: "model.sql", start: 1, end: 4 });
  const manualResult = stripTemplateSourceMarkers(`${endMarker} \n${startMarker}abc${endMarker}${startMarker}z`, manual);
  assert.equal(manualResult.sql, "abcz");
  assert.equal(manualResult.spans.length, 1);
  assert.deepEqual(stripTemplateSourceMarkers(" plain ", manual), { sql: "plain", spans: [] });
});
