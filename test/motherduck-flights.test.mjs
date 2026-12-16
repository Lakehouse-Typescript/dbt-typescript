import assert from "node:assert/strict";
import test from "node:test";
import { duckDbFlightsConfig, duckDbPythonSubmissionMethod, MotherDuckFlightRunner } from "../dist/adapter/duckdb/motherduck-flights.js";

function modelOptions(values = {}) {
  return {
    code: "def model(dbt, session):\n    return session.sql('select 1')\n",
    config: {},
    relation: { database: "analytics", schema: "main", identifier: "model_name" },
    isIncremental: false,
    refs: { base: '"analytics"."main"."base"' },
    sources: { "raw.orders": '"analytics"."raw"."orders"' },
    modelPackageName: "project",
    outputRelation: { database: "analytics", schema: "main", identifier: "model_name" },
    ...values,
  };
}

function runtime(values = {}) {
  return {
    thisSql: '"analytics"."main"."model_name"',
    outputSql: '"analytics"."main"."model_name"',
    outputSchemaSql: '"analytics"."main"',
    settingsSql: ["SET timezone = 'UTC'"],
    duckdbVersion: "v1.2.3",
    ...values,
  };
}

function queryResult(rows = []) {
  return { rows, columns: [] };
}

function sqlStringArgument(sql, name) {
  const prefix = name + " := '";
  const start = sql.indexOf(prefix);
  if (start < 0) return undefined;
  let value = "";
  for (let index = start + prefix.length; index < sql.length; index += 1) {
    if (sql[index] !== "'") {
      value += sql[index];
      continue;
    }
    if (sql[index + 1] === "'") {
      value += "'";
      index += 1;
      continue;
    }
    return value;
  }
  return undefined;
}

function createFlightQuery(options = {}) {
  const calls = [];
  const query = async (sql) => {
    calls.push(sql);
    if (sql.includes("MD_LIST_FLIGHTS")) return queryResult(typeof options.flights === "function" ? options.flights(calls) : (options.flights ?? []));
    if (sql.includes("MD_CREATE_FLIGHT")) {
      if (options.createError) throw options.createError;
      options.createdFields = [sqlStringArgument(sql, "source_code"), sqlStringArgument(sql, "requirements_txt")];
      return queryResult(options.createRows ?? [["flight-id"]]);
    }
    if (sql.includes("MD_UPDATE_FLIGHT")) {
      if (options.updateError) throw options.updateError;
      return queryResult();
    }
    if (sql.includes("MD_GET_FLIGHT(")) return queryResult(options.currentVersion ?? [[1]]);
    if (sql.includes("MD_GET_FLIGHT_VERSION"))
      return queryResult(options.currentFields === "created" ? [options.createdFields] : (options.currentFields ?? []));
    if (sql.includes("MD_GET_FLIGHT_RUN")) return queryResult([(options.runResults ?? [["SUCCEEDED", 0]]).shift() ?? []]);
    if (sql.includes("MD_RUN_FLIGHT")) return queryResult(options.runRows ?? [[7]]);
    if (sql.includes("MD_CANCEL_FLIGHT_RUN")) {
      if (options.cancelError) throw options.cancelError;
      return queryResult();
    }
    if (sql.includes("MD_GET_FLIGHT_LOGS")) {
      if (options.logsError) throw options.logsError;
      return queryResult(options.logRows ?? []);
    }
    return queryResult();
  };
  return { calls, query };
}

async function withClock(run) {
  const originalNow = Date.now;
  const originalTimeout = globalThis.setTimeout;
  let now = 0;
  Date.now = () => now;
  globalThis.setTimeout = (callback, delay = 0) => {
    now += Number(delay);
    callback();
    return 0;
  };
  try {
    return await run(() => now);
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalTimeout;
  }
}

test("parses Flight profile settings and selects Python submission methods", () => {
  assert.deepEqual(duckDbFlightsConfig(undefined), {
    enabledByDefault: false,
    timeoutSec: 3600,
    pollIntervalSec: 2,
    logLines: 0,
    requirements: [],
  });
  assert.deepEqual(
    duckDbFlightsConfig({
      enabled_by_default: true,
      access_token_name: " TOKEN ",
      max_runtime_sec: 0,
      instance_type: " small ",
      timeout_sec: 20,
      poll_interval_sec: 0.5,
      log_lines: 4,
      log_url_template: "https://logs/{flight_id}/{run_number}",
      requirements: [" pandas >= 1 ", " ", "numpy"],
      duckdb_version: "1.2.3",
    }),
    {
      enabledByDefault: true,
      accessTokenName: "TOKEN",
      maxRuntimeSec: 0,
      instanceType: "SMALL",
      timeoutSec: 20,
      pollIntervalSec: 0.5,
      logLines: 4,
      logUrlTemplate: "https://logs/{flight_id}/{run_number}",
      requirements: ["pandas >= 1", "numpy"],
      duckdbVersion: "1.2.3",
    },
  );
  assert.equal(duckDbPythonSubmissionMethod({}, duckDbFlightsConfig(undefined)), "local");
  assert.equal(duckDbPythonSubmissionMethod({}, duckDbFlightsConfig({ enabled_by_default: true })), "flight");
  assert.equal(duckDbPythonSubmissionMethod({ submission_method: " LOCAL " }, duckDbFlightsConfig({ enabled_by_default: true })), "local");
  assert.equal(duckDbPythonSubmissionMethod({ submission_method: "Flight" }, duckDbFlightsConfig(undefined)), "flight");
  assert.throws(() => duckDbFlightsConfig([]), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ typo: true }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ enabled_by_default: "yes" }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ requirements: "numpy" }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ requirements: ["numpy", 1] }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ access_token_name: " " }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ max_runtime_sec: -1 }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ max_runtime_sec: 1.5 }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ instance_type: "" }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ timeout_sec: 0 }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ timeout_sec: 1.5 }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ poll_interval_sec: -1 }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ log_lines: -1 }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ log_lines: 1.1 }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ log_url_template: "" }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbFlightsConfig({ duckdb_version: "" }), { code: "INVALID_PROFILE" });
  assert.throws(() => duckDbPythonSubmissionMethod({ submission_method: 3 }, duckDbFlightsConfig(undefined)), { code: "INVALID_MODEL_CONFIG" });
  assert.throws(() => duckDbPythonSubmissionMethod({ submission_method: "remote" }, duckDbFlightsConfig(undefined)), { code: "INVALID_MODEL_CONFIG" });
});

test("creates a Flight, includes runtime and requirements, and runs it to success", async () => {
  const { calls, query } = createFlightQuery();
  const messages = [];
  const config = duckDbFlightsConfig({
    access_token_name: "MD_TOKEN",
    max_runtime_sec: 90,
    instance_type: "small",
    requirements: ["Pandas>=1.2", "numpy==1.26", "requests>=2"],
  });
  const runner = new MotherDuckFlightRunner(config, query, (level, message) => messages.push([level, message]));
  await runner.submit(modelOptions({ config: { packages: ["pandas==2.0", "scikit-learn", "git+https://example.test/pkg.git"] } }), runtime());
  assert.equal(calls.length, 4);
  assert.match(calls[0], /MD_LIST_FLIGHTS/);
  assert.match(calls[1], /MD_CREATE_FLIGHT/);
  assert.match(calls[1], /name := 'dbt-project-analytics-main-model_name'/);
  assert.match(calls[1], /access_token_name := 'MD_TOKEN'/);
  assert.match(calls[1], /max_runtime_sec := 90/);
  assert.match(calls[1], /instance_type := 'SMALL'/);
  assert.match(calls[1], /duckdb==1\.2\.3/);
  assert.match(calls[1], /requests>=2/);
  assert.match(calls[1], /pandas==2\.0/);
  assert.match(calls[1], /scikit-learn/);
  assert.match(calls[1], /git\+https:\/\/example\.test\/pkg\.git/);
  assert.match(calls[1], /CREATE OR REPLACE TEMP VIEW/);
  assert.match(calls[1], /SET timezone/);
  assert.match(calls[2], /MD_RUN_FLIGHT/);
  assert.match(calls[3], /MD_GET_FLIGHT_RUN/);
  assert.deepEqual(
    messages.map(([level]) => level),
    ["debug", "debug"],
  );
});

test("reuses current Flights, updates changed configuration, and recovers from create conflicts", async () => {
  const config = duckDbFlightsConfig(undefined);
  const currentOptions = { currentFields: "created" };
  const { calls: currentCalls, query: currentQuery } = createFlightQuery(currentOptions);
  const currentRunner = new MotherDuckFlightRunner(config, currentQuery);
  await currentRunner.submit(modelOptions(), runtime());
  await currentRunner.submit(modelOptions(), runtime());
  assert.equal(
    currentCalls.some((sql) => sql.includes("MD_UPDATE_FLIGHT")),
    false,
  );

  const { calls: updateCalls, query: updateQuery } = createFlightQuery({
    flights: [["existing-id", "dbt-project-analytics-main-model_name"]],
    currentVersion: [[3]],
    currentFields: [["old source", "old requirements"]],
  });
  await new MotherDuckFlightRunner(config, updateQuery).submit(modelOptions(), runtime());
  assert.equal(
    updateCalls.some((sql) => sql.includes("MD_UPDATE_FLIGHT")),
    true,
  );

  let listCalls = 0;
  const existingAfterCreate = createFlightQuery({
    createError: new Error("Flight already exists"),
    flights: () => (++listCalls === 1 ? [] : [["shared-id", "custom_name"]]),
    currentVersion: [[1]],
    currentFields: [["old source", "old requirements"]],
  });
  await new MotherDuckFlightRunner(config, existingAfterCreate.query).submit(modelOptions({ flightName: "custom_name" }), runtime());
  assert.equal(
    existingAfterCreate.calls.some((sql) => sql.includes("MD_CREATE_FLIGHT")),
    true,
  );

  const inaccessible = createFlightQuery({ createError: new Error("Flight already exists"), flights: [] });
  await assert.rejects(new MotherDuckFlightRunner(config, inaccessible.query).submit(modelOptions({ flightName: "custom_name" }), runtime()), {
    code: "FLIGHT_NAME_CONFLICT",
  });
  assert.equal(duckDbPythonSubmissionMethod({ submission_method: "local" }, config), "local");
});

test("validates output, names, requirements, and Flight API responses", async () => {
  const config = duckDbFlightsConfig(undefined);
  const runner = new MotherDuckFlightRunner(config, async () => queryResult());
  await assert.rejects(runner.submit(modelOptions({ outputRelation: undefined }), runtime()), { code: "PYTHON_MODEL_OUTPUT_MISSING" });
  await assert.rejects(runner.submit(modelOptions({ flightName: "///" }), runtime()), { code: "INVALID_FLIGHT_NAME" });
  await assert.rejects(runner.submit(modelOptions({ flightName: "a".repeat(201) }), runtime()), { code: "INVALID_FLIGHT_NAME" });
  await assert.rejects(runner.submit(modelOptions({ config: { packages: "numpy" } }), runtime()), { code: "INVALID_MODEL_CONFIG" });
  await assert.rejects(runner.submit(modelOptions({ config: { packages: ["x".repeat(21000)] } }), runtime()), { code: "FLIGHT_REQUIREMENTS_TOO_LARGE" });
  await assert.rejects(runner.submit(modelOptions({ code: "x".repeat(210000), modelPath: "models/large.py" }), runtime()), {
    code: "FLIGHT_SOURCE_TOO_LARGE",
  });
  await assert.rejects(new MotherDuckFlightRunner(config, createFlightQuery({ createRows: [[]] }).query).submit(modelOptions(), runtime()), {
    code: "FLIGHT_CREATE_FAILED",
  });
  await assert.rejects(new MotherDuckFlightRunner(config, createFlightQuery({ runRows: [[]] }).query).submit(modelOptions(), runtime()), {
    code: "FLIGHT_RUN_FAILED",
  });
  const badModelInstance = createFlightQuery();
  await assert.rejects(new MotherDuckFlightRunner(config, badModelInstance.query).submit(modelOptions({ config: { instance_type: 4 } }), runtime()), {
    code: "INVALID_MODEL_CONFIG",
  });
});

test("reports failed runs, reads log tails, times out, cancels, and redacts query failures", async () => {
  const failed = createFlightQuery({ runResults: [["FAILED", 1]], logRows: [["line one"], ["line two"]] });
  const logConfig = duckDbFlightsConfig({ log_lines: 2, log_url_template: "https://logs/{flight_id}/{run_number}" });
  await assert.rejects(new MotherDuckFlightRunner(logConfig, failed.query).submit(modelOptions({ modelPath: "models/fail.py" }), runtime()), (error) => {
    assert.equal(error.code, "PYTHON_MODEL_EXECUTION_FAILED");
    assert.match(error.message, /https:\/\/logs\/flight-id\/7/);
    assert.ok(error.message.includes("line one\nline two"));
    assert.equal(error.filePath, "models/fail.py");
    return true;
  });
  assert.equal(
    failed.calls.some((sql) => sql.includes("MD_GET_FLIGHT_LOGS")),
    true,
  );

  const logFailure = createFlightQuery({ runResults: [["CANCELLED", null]], logsError: new Error("log read failed") });
  await assert.rejects(
    new MotherDuckFlightRunner(logConfig, logFailure.query).submit(modelOptions(), runtime()),
    (error) => error.code === "PYTHON_MODEL_EXECUTION_FAILED" && error.message.includes("could not read Flight logs"),
  );

  await withClock(async () => {
    const polling = createFlightQuery({
      runResults: [
        ["RUNNING", null],
        ["SUCCEEDED", 0],
      ],
    });
    await new MotherDuckFlightRunner({ ...duckDbFlightsConfig(undefined), timeoutSec: 10, pollIntervalSec: 1 }, polling.query).submit(
      modelOptions(),
      runtime(),
    );
    assert.equal(polling.calls.filter((sql) => sql.includes("MD_GET_FLIGHT_RUN")).length, 2);

    const timedOut = createFlightQuery({
      runResults: [
        ["RUNNING", null],
        ["CANCELLED", null],
      ],
    });
    await assert.rejects(
      new MotherDuckFlightRunner({ ...duckDbFlightsConfig(undefined), timeoutSec: 0, pollIntervalSec: 0 }, timedOut.query).submit(modelOptions(), runtime()),
      (error) => error.code === "FLIGHT_RUN_TIMEOUT" && error.message.includes("The run was cancelled."),
    );
    assert.equal(
      timedOut.calls.some((sql) => sql.includes("MD_CANCEL_FLIGHT_RUN")),
      true,
    );

    const notCancelled = createFlightQuery({
      runResults: [
        ["RUNNING", null],
        ["RUNNING", null],
      ],
      cancelError: new Error("cancel unavailable"),
      logsError: new Error("logs unavailable"),
    });
    await assert.rejects(
      new MotherDuckFlightRunner({ ...duckDbFlightsConfig({ log_lines: 1 }), timeoutSec: 0, pollIntervalSec: 100 }, notCancelled.query).submit(
        modelOptions(),
        runtime(),
      ),
      (error) => error.code === "FLIGHT_RUN_TIMEOUT" && error.message.includes("could not be confirmed as cancelled"),
    );

    const warnMessages = [];
    const stillRunning = createFlightQuery({
      runResults: [
        ["RUNNING", null],
        ["RUNNING", null],
      ],
    });
    await assert.rejects(
      new MotherDuckFlightRunner({ ...duckDbFlightsConfig(undefined), timeoutSec: 0, pollIntervalSec: 61 }, stillRunning.query, (level, message) =>
        warnMessages.push([level, message]),
      ).submit(modelOptions(), runtime()),
      (error) => error.code === "FLIGHT_RUN_TIMEOUT" && error.message.includes("could not be confirmed as cancelled"),
    );
    assert.deepEqual(
      warnMessages.map(([level]) => level),
      ["debug", "debug", "warn"],
    );
  });

  const secret = "motherduck-secret";
  const failingQuery = async () => {
    throw new Error("request rejected using " + secret);
  };
  await assert.rejects(
    new MotherDuckFlightRunner(duckDbFlightsConfig({ access_token_name: secret }), failingQuery).submit(modelOptions(), runtime()),
    (error) => error.code === "MOTHERDUCK_FLIGHT_QUERY_FAILED" && !error.message.includes(secret) && error.message.includes("***"),
  );
});
