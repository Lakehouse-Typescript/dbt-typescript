import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";

test("validates Python model destinations and reports missing interpreters", async (t) => {
  const previousInterpreter = process.env.DBT_PYTHON_EXECUTABLE;
  delete process.env.DBT_PYTHON_EXECUTABLE;
  t.after(() => {
    if (previousInterpreter === undefined) delete process.env.DBT_PYTHON_EXECUTABLE;
    else process.env.DBT_PYTHON_EXECUTABLE = previousInterpreter;
  });
  const adapter = new DuckDbAdapter();
  const relation = { schema: "main", identifier: "result" };
  const options = {
    relation,
    outputRelation: relation,
    modelPath: "/tmp/model.py",
    code: "def model(dbt, session): pass",
    config: {},
    refs: {},
    sources: {},
    isIncremental: false,
  };
  try {
    await adapter.connect({
      profileName: "test",
      targetName: "dev",
      adapterType: "duckdb",
      database: "memory",
      path: ":memory:",
      schema: "main",
      threads: 1,
      credentials: {},
      target: { type: "duckdb", python_interpreter: "/nonexistent/dbt-python-interpreter" },
    });
    for (const [overrides, code] of [
      [{ modelPath: undefined }, "PYTHON_MODEL_PATH_MISSING"],
      [{ outputRelation: undefined }, "PYTHON_MODEL_OUTPUT_MISSING"],
      [{ config: { submission_method: 42 } }, "INVALID_MODEL_CONFIG"],
      [{ config: { submission_method: "remote" } }, "INVALID_MODEL_CONFIG"],
      [{ config: { submission_method: "flight" } }, "FLIGHT_TARGET_UNAVAILABLE"],
    ]) {
      await assert.rejects(adapter.createPythonModel({ ...options, ...overrides }), { code });
    }
    await assert.rejects(adapter.createPythonModel(options), (error) => {
      assert.equal(error.code, "PYTHON_MODEL_EXECUTION_FAILED");
      assert.match(error.message, /Python interpreter .* was not found/);
      return true;
    });
  } finally {
    await adapter.close();
  }
});

test("exports Python model inputs, imports results and reports interpreter errors", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-python-execution-"));
  const interpreter = path.join(root, "python-stub");
  const capture = path.join(root, "runner-config.json");
  const adapter = new DuckDbAdapter();
  const relation = { identifier: "result" };
  try {
    await writeFile(
      interpreter,
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const config = JSON.parse(fs.readFileSync(process.argv[4], 'utf8'));",
        `fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(config));`,
        "if (config.modelCode === 'logging') { console.log('model output   '); console.error('warning: sample-secret'); }",
        "if (config.modelCode === 'missing-module') { console.error(\"No module named 'duckdb'\"); process.exit(1); }",
        "if (config.modelCode === 'failure') { console.error('model failed'); process.exit(1); }",
        "fs.copyFileSync(config.refs[0][1], config.outputPath);",
      ].join("\n"),
      { mode: 0o700 },
    );
    await adapter.connect({
      profileName: "test",
      targetName: "dev",
      adapterType: "duckdb",
      database: "memory",
      path: ":memory:",
      schema: "main",
      threads: 1,
      credentials: {},
      target: { type: "duckdb", python_interpreter: interpreter },
    });
    await adapter.execute("create table input as select 42 as id");
    const input = adapter.renderRelation({ schema: "main", identifier: "input" });
    const options = {
      relation,
      outputRelation: relation,
      modelPath: path.join(root, "model.py"),
      code: "def model(dbt, session): pass",
      config: { submission_method: "local" },
      refs: { input },
      sources: { raw: input },
      isIncremental: false,
    };
    await adapter.createPythonModel(options);
    assert.deepEqual((await adapter.execute("select * from result", { fetch: true })).rows, [[42]]);
    let recorded = JSON.parse(await readFile(capture, "utf8"));
    assert.equal(recorded.refs[0][1], recorded.sources[0][1]);
    assert.equal(recorded.thisPath, undefined);
    await assert.rejects(readFile(recorded.outputPath), { code: "ENOENT" });
    const explicitRelation = { ...relation, schema: "main" };
    await adapter.createPythonModel({ ...options, relation: explicitRelation, outputRelation: explicitRelation });
    assert.deepEqual((await adapter.execute("select * from result", { fetch: true })).rows, [[42]]);
    await adapter.createPythonModel({ ...options, isIncremental: true });
    recorded = JSON.parse(await readFile(capture, "utf8"));
    assert.equal(recorded.isIncremental, true);
    assert.ok(recorded.thisPath);
    const previousSecret = process.env.DBT_ENV_SECRET_PYTHON_TEST;
    const stdout = [];
    const stderr = [];
    const log = t.mock.method(console, "log", (message) => stdout.push(message));
    const write = t.mock.method(process.stderr, "write", (message) => {
      stderr.push(String(message));
      return true;
    });
    try {
      process.env.DBT_ENV_SECRET_PYTHON_TEST = "sample-secret";
      await adapter.createPythonModel({ ...options, code: "logging" });
      assert.deepEqual(stdout, ["model output"]);
      assert.deepEqual(stderr, ["warning: *****\n"]);
    } finally {
      log.mock.restore();
      write.mock.restore();
      if (previousSecret === undefined) delete process.env.DBT_ENV_SECRET_PYTHON_TEST;
      else process.env.DBT_ENV_SECRET_PYTHON_TEST = previousSecret;
    }
    for (const [code, message] of [
      ["missing-module", /requires the DuckDB Python package/],
      ["failure", /model failed/],
    ]) {
      await assert.rejects(
        adapter.createPythonModel({ ...options, code }),
        (error) => error.code === "PYTHON_MODEL_EXECUTION_FAILED" && message.test(error.message),
      );
    }
    assert.deepEqual((await adapter.execute("select * from result", { fetch: true })).rows, [[42]]);
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("submits MotherDuck models with connection settings and rejects unreachable targets", async (t) => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const connection = { run: async () => {}, disconnectSync() {} };
  t.mock.method(DuckDBInstance, "create", async () => ({ connect: async () => connection, closeSync() {} }));
  const adapter = new DuckDbAdapter();
  const relation = { database: "warehouse", schema: "main", identifier: "orders" };
  const options = {
    relation,
    outputRelation: relation,
    modelPath: "/project/models/orders.py",
    code: "def model(dbt, session): return session.sql('select 1')",
    config: { submission_method: "flight" },
    refs: {},
    sources: {},
    isIncremental: true,
  };
  const calls = [];
  let version = "";
  t.mock.method(adapter, "execute", async (sql) => {
    calls.push(sql);
    const rows =
      sql === "SELECT version()"
        ? [[version]]
        : sql.includes("MD_CREATE_FLIGHT")
          ? [["flight-id"]]
          : sql.includes("MD_RUN_FLIGHT")
            ? [[1]]
            : sql.includes("MD_GET_FLIGHT_RUN")
              ? [["SUCCEEDED", 0]]
              : [];
    return { columns: [], rows, rowCount: rows.length };
  });
  t.mock.method(adapter, "relationExists", async () => true);
  try {
    await adapter.connect({
      profileName: "test",
      targetName: "dev",
      adapterType: "duckdb",
      database: "warehouse",
      path: "md:warehouse",
      schema: "main",
      threads: 1,
      credentials: {},
      target: { type: "duckdb", settings: { TimeZone: "UTC", motherduck_token: "private-token" }, flights: { duckdb_version: "1.2.3" } },
    });
    await assert.rejects(adapter.createPythonModel({ ...options, outputRelation: { ...relation, database: "local" } }), {
      code: "FLIGHT_TARGET_UNAVAILABLE",
      message: /warehouse/,
    });
    await assert.rejects(adapter.createPythonModel(options), { code: "DUCKDB_VERSION_UNAVAILABLE" });
    version = "v1.2.3";
    await adapter.createPythonModel(options);
    const create = calls.find((sql) => sql.includes("MD_CREATE_FLIGHT"));
    assert.match(create, /duckdb==1\.2\.3/);
    assert.match(create, /TimeZone/);
    assert.match(create, /UTC/);
    assert.doesNotMatch(create, /private-token/);
    assert.match(create, /warehouse/);
    assert.ok(calls.some((sql) => sql.includes("MD_RUN_FLIGHT")));
  } finally {
    await adapter.close();
  }
});

test("rejects local Python execution in MotherDuck SaaS mode", async (t) => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const connection = { run: async () => {}, disconnectSync() {} };
  t.mock.method(DuckDBInstance, "create", async () => ({ connect: async () => connection, closeSync() {} }));
  const adapter = new DuckDbAdapter();
  t.mock.method(adapter, "execute", async (sql) => {
    assert.match(sql, /motherduck_saas_mode/);
    return { columns: ["value"], rows: [["true"]], rowCount: 1 };
  });
  try {
    await adapter.connect({
      profileName: "test",
      targetName: "dev",
      adapterType: "duckdb",
      database: "warehouse",
      path: "md:warehouse",
      schema: "main",
      threads: 1,
      credentials: {},
      target: { type: "duckdb" },
    });
    const relation = { database: "warehouse", schema: "main", identifier: "orders" };
    await assert.rejects(
      adapter.createPythonModel({
        relation,
        outputRelation: relation,
        modelPath: "/project/orders.py",
        code: "def model(): pass",
        config: { submission_method: "local" },
        refs: {},
        sources: {},
        isIncremental: false,
      }),
      { code: "MOTHERDUCK_SAAS_PYTHON_MODEL_UNAVAILABLE" },
    );
  } finally {
    await adapter.close();
  }
});
