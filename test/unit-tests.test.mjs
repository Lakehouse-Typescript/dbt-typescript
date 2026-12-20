import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { executeUnitTest } from "../dist/testing/unit-tests.js";

function profile() {
  return {
    profileName: "analytics",
    targetName: "dev",
    adapterType: "duckdb",
    database: "memory",
    path: ":memory:",
    schema: "main",
    threads: 1,
    credentials: {},
    target: { type: "duckdb", path: ":memory:", schema: "main" },
  };
}

async function withUnitTest(action) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-unit-test-"));
  const adapter = new DuckDbAdapter();
  try {
    await mkdir(path.join(root, "models"), { recursive: true });
    await mkdir(path.join(root, "tests", "fixtures"), { recursive: true });
    await writeFile(path.join(root, "dbt_project.yml"), ["name: analytics", "version: '1.0.0'", "config-version: 2", "model-paths: [models]"].join("\n"));
    await writeFile(path.join(root, "models", "upstream.sql"), "select 1 as value\n");
    await writeFile(path.join(root, "models", "doubled.sql"), "select value * 2 as result from {{ ref('upstream') }}\n");
    await writeFile(
      path.join(root, "models", "schema.yml"),
      [
        "version: 2",
        "unit_tests:",
        "  - name: doubles_upstream_rows",
        "    model: doubled",
        "    given:",
        "      - input: ref('upstream')",
        "        rows:",
        "          - value: 3",
        "    expect:",
        "      rows:",
        "        - result: 6",
      ].join("\n"),
    );
    await writeFile(path.join(root, "tests", "fixtures", "upstream.csv"), "value\n4\n");
    await writeFile(path.join(root, "tests", "fixtures", "upstream.sql"), "select 5 as value\n");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    await adapter.connect(profile());
    const unitTest = discovered.unitTests[0];
    assert.ok(unitTest);
    await action({ root, project, discovered, unitTest, adapter, profile: profile() });
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("runs unit fixtures in a transaction and rolls back on success and failure", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const calls = [];
    adapter.withExecutionContext = async (action) => {
      calls.push("context");
      return action();
    };
    const begin = adapter.beginTransaction.bind(adapter);
    const rollback = adapter.rollbackTransaction.bind(adapter);
    adapter.beginTransaction = async () => {
      calls.push("begin");
      await begin();
    };
    adapter.rollbackTransaction = async () => {
      calls.push("rollback");
      await rollback();
    };
    const options = { project, discovered, adapter, profile: testProfile, staticAnalysis: "off" };
    assert.equal((await executeUnitTest({ ...options, unitTest })).passed, true);
    await assert.rejects(
      executeUnitTest({ ...options, unitTest: { ...unitTest, given: [{ input: "ref('upstream')", format: "csv", rows: 'value\n"unclosed' }] } }),
      { code: "INVALID_UNIT_TEST_FIXTURE" },
    );
    assert.deepEqual(calls, ["context", "begin", "rollback", "context", "begin", "rollback"]);
    const remaining = await adapter.execute("select count(*) from information_schema.tables where table_name like '__dbt_unit_test_%'", { fetch: true });
    assert.deepEqual(remaining.rows, [[0n]]);
  });
});

test("reports a directory used as a unit test fixture", { skip: process.platform !== "linux" }, async () => {
  await withUnitTest(async ({ root, project, discovered, unitTest, adapter, profile: testProfile }) => {
    await mkdir(path.join(root, "tests", "fixtures", "directory.csv"));
    await assert.rejects(
      executeUnitTest({
        unitTest: { ...unitTest, given: [{ input: "ref('upstream')", fixture: "directory.csv" }] },
        project,
        discovered,
        adapter,
        profile: testProfile,
      }),
      { code: "EISDIR" },
    );
    const remaining = await adapter.execute("select count(*) from information_schema.tables where table_name like '__dbt_unit_test_%'", { fetch: true });
    assert.deepEqual(remaining.rows, [[0n]]);
  });
});

test("cleans up fixture tables when an adapter has no transaction context", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    adapter.withExecutionContext = undefined;
    const options = { unitTest, discovered, project, profile: testProfile, adapter, staticAnalysis: "off" };
    assert.equal((await executeUnitTest(options)).passed, true);
    const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
    target.rawCode = "select nonexistent from {{ ref('upstream') }}";
    await assert.rejects(executeUnitTest(options));
    const remaining = await adapter.execute("select count(*) from information_schema.tables where table_name like '__dbt_unit_test_%'", { fetch: true });
    assert.deepEqual(remaining.rows, [[0n]]);
  });
});

test("executes a dictionary fixture and compares rows inside a transaction", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const result = await executeUnitTest({ unitTest, discovered, project, profile: testProfile, adapter });
    assert.equal(result.passed, true);
    const strictResult = await executeUnitTest({ unitTest, discovered, project, profile: testProfile, adapter, staticAnalysis: "strict" });
    assert.equal(strictResult.passed, true);
    assert.ok(result.timing.compileCompletedAt >= result.timing.compileStartedAt);
    assert.ok(result.timing.completedAt >= result.timing.executeStartedAt);
    const remaining = await adapter.execute("select count(*) as count from information_schema.tables where table_name like '__dbt_unit_test_%'", {
      fetch: true,
    });
    assert.equal(remaining.rows[0][0], 0n);
  });
});

test("executes empty dictionary fixtures with declared input columns", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const upstream = discovered.nodes.find((node) => node.uniqueId === "model.analytics.upstream");
    assert.ok(upstream);
    upstream.columns = [{ name: "value", dataType: "INTEGER" }];
    const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
    assert.ok(target);
    target.rawCode = "select cast(value as integer) * 2 as result from {{ ref('upstream') }}";
    const result = await executeUnitTest({
      unitTest: { ...unitTest, given: [{ input: "ref('upstream')", rows: [] }], expect: { rows: [] } },
      discovered,
      project,
      profile: testProfile,
      adapter,
    });
    assert.equal(result.passed, true);
  });
});

test("creates an empty input relation when neither its fixture nor model declares columns", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const upstream = discovered.nodes.find((node) => node.uniqueId === "model.analytics.upstream");
    const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
    assert.ok(upstream);
    assert.ok(target);
    upstream.columns = [];
    target.rawCode = "select count(*) as result from {{ ref('upstream') }}";

    const result = await executeUnitTest({
      unitTest: { ...unitTest, given: [{ input: "ref('upstream')", rows: [] }], expect: { rows: [{ result: "0" }] } },
      discovered,
      project,
      profile: testProfile,
      adapter,
    });

    assert.equal(result.passed, true, result.detail);
  });
});

test("uses declared columns for an empty incremental this fixture", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
    assert.ok(target);
    target.config.materialized = "incremental";
    target.columns = [{ name: "value", dataType: "INTEGER" }];
    target.rawCode = "select coalesce(sum(value), 0) as value from {{ this }}";

    const result = await executeUnitTest({
      project,
      discovered,
      adapter,
      profile: testProfile,
      staticAnalysis: "off",
      unitTest: { ...unitTest, given: [{ input: "this", rows: [] }], expect: { rows: [{ value: "0" }] } },
    });
    assert.equal(result.passed, true, result.detail);
  });
});

test("preserves warehouse scalar types for empty local fixtures", async () => {
  const previous = process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS;
  process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS = "true";
  try {
    await withUnitTest(async ({ project, discovered, unitTest, profile: testProfile }) => {
      const upstream = discovered.nodes.find((node) => node.name === "upstream");
      const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
      assert.ok(upstream);
      assert.ok(target);
      target.rawCode = "select coalesce(sum(value), 0) as result from {{ ref('upstream') }}";
      for (const [type, dataType] of [
        ["bigquery", "FLOAT64"],
        ["snowflake", "NUMBER(38, 0)"],
      ]) {
        upstream.columns = [{ name: "value", dataType }];
        const result = await executeUnitTest({
          project,
          discovered,
          adapter: new AdbcAdapter(type),
          profile: { ...testProfile, adapterType: type },
          unitTest: {
            ...unitTest,
            config: { ...unitTest.config, compute: "local" },
            given: [{ input: "ref('upstream')", rows: [] }],
            expect: { rows: [{ result: 0 }] },
          },
        });
        assert.equal(result.passed, true, result.detail);
      }
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS;
    else process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS = previous;
  }
});

test("treats inherited object names as ordinary fixture columns", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const upstream = discovered.nodes.find((node) => node.name === "upstream");
    const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
    assert.ok(upstream);
    assert.ok(target);
    upstream.columns = [{ name: "constructor" }];
    target.rawCode = "select count(\"constructor\") as result from {{ ref('upstream') }}";
    const options = { project, discovered, adapter, profile: testProfile, staticAnalysis: "off" };
    for (const [rows, count] of [
      [[], 0],
      [[{ constructor: "value" }, {}], 1],
    ]) {
      const result = await executeUnitTest({
        ...options,
        unitTest: { ...unitTest, given: [{ input: "ref('upstream')", rows }], expect: { rows: [{ result: String(count) }] } },
      });
      assert.equal(result.passed, true, result.detail);
    }
  });
});

test("executes inline CSV, inline SQL, and named file fixtures", async () => {
  await withUnitTest(async ({ root, project, discovered, unitTest, adapter, profile: testProfile }) => {
    const cases = [
      { given: { input: "ref('upstream')", format: "csv", rows: "value\n4\n" }, expect: { rows: [{ result: 8 }] } },
      {
        given: { input: "ref('upstream')", format: "csv", rows: '\uFEFFvalue,flag,label\r\n2,true,"a""b"\r\n4,false,"quoted, comma"\r\n,TRUE,\r\n' },
        expect: { rows: [{ result: 4 }, { result: 8 }, { result: null }] },
      },
      { given: { input: "ref('upstream')", format: "sql", rows: "select 5 as value;" }, expect: { rows: [{ result: 10 }] } },
      { given: { input: "ref('upstream')", fixture: "upstream.csv" }, expect: { rows: [{ result: 8 }] } },
      { given: { input: "ref('upstream')", fixture: "upstream.sql" }, expect: { rows: [{ result: 10 }] } },
    ];
    for (const fixture of cases) {
      const result = await executeUnitTest({
        unitTest: { ...unitTest, given: [fixture.given], expect: fixture.expect },
        discovered,
        project,
        profile: testProfile,
        adapter,
      });
      assert.equal(result.passed, true);
    }
    await writeFile(path.join(root, "tests", "fixtures", "bad.csv"), 'value\n"unclosed\n');
    await assert.rejects(
      executeUnitTest({
        unitTest: { ...unitTest, given: [{ input: "ref('upstream')", fixture: "bad.csv" }] },
        discovered,
        project,
        profile: testProfile,
        adapter,
      }),
      (error) => error.code === "INVALID_UNIT_TEST_FIXTURE",
    );
  });
});

test("resolves extensionless fixture files by format and configured test paths", async () => {
  await withUnitTest(async ({ root, project, discovered, unitTest, adapter, profile: testProfile }) => {
    await writeFile(path.join(root, "tests", "values.csv"), "value\n6\n");
    await writeFile(path.join(root, "tests", "values.sql"), "select 7 as value");
    const options = { project, discovered, adapter, profile: testProfile, staticAnalysis: "off" };
    for (const [format, expected] of [
      [undefined, 12],
      ["csv", 12],
      ["sql", 14],
    ]) {
      const result = await executeUnitTest({
        ...options,
        unitTest: { ...unitTest, given: [{ input: "ref('upstream')", fixture: "values", format }], expect: { rows: [{ result: expected }] } },
      });
      assert.equal(result.passed, true, format ?? "default");
    }
    await assert.rejects(
      executeUnitTest({
        ...options,
        unitTest: { ...unitTest, given: [{ input: "ref('upstream')", fixture: "upstream.csv", format: "sql" }] },
      }),
      { code: "INVALID_UNIT_TEST_FIXTURE" },
    );
  });
});

test("rejects duplicate inputs and malformed references before executing fixtures", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const options = { project, discovered, adapter, profile: testProfile, staticAnalysis: "off" };
    const input = { input: "ref('upstream')", rows: [{ value: 3 }] };
    for (const [given, code] of [
      [[input, input], "DUPLICATE_UNIT_TEST_INPUT"],
      [[{ ...input, input: "ref()" }], "INVALID_UNIT_TEST_INPUT"],
      [[{ ...input, input: "source('raw')" }], "INVALID_UNIT_TEST_INPUT"],
      [[{ ...input, input: "ref('missing', 'upstream')" }], "REF_NOT_FOUND"],
      [[{ ...input, input: "source('raw', 'missing')" }], "SOURCE_NOT_FOUND"],
    ]) {
      await assert.rejects(executeUnitTest({ ...options, unitTest: { ...unitTest, given } }), { code });
    }
    const result = await adapter.execute("select count(*) from information_schema.tables where table_name like '__dbt_unit_test_%'", { fetch: true });
    assert.deepEqual(result.rows, [[0n]]);
  });
});

test("infers columns from SQL fixtures during strict static analysis", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const options = { project, discovered, adapter, profile: testProfile, staticAnalysis: "strict" };
    const result = await executeUnitTest({
      ...options,
      unitTest: {
        ...unitTest,
        given: [{ input: "ref('upstream')", format: "sql", rows: "select 7 as value" }],
        expect: { rows: [{ result: 14 }] },
      },
    });
    assert.equal(result.passed, true, result.detail);
  });
});

test("returns a row mismatch result and reports invalid inputs and missing fixtures", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const mismatch = await executeUnitTest({
      unitTest: { ...unitTest, expect: { rows: [{ result: 99 }] } },
      discovered,
      project,
      profile: testProfile,
      adapter,
    });
    assert.equal(mismatch.passed, false);
    assert.match(mismatch.detail, /expected 1 rows and received 1/);

    const invalidInputs = [
      { ...unitTest, given: [{ input: "ref('missing')", rows: [] }] },
      { ...unitTest, given: [{ input: "ref('upstream')", format: "csv", rows: 1 }] },
      { ...unitTest, given: [{ input: "ref('upstream')", format: "sql", rows: "" }] },
      { ...unitTest, given: [{ input: "unknown('upstream')", rows: [] }] },
      { ...unitTest, given: [{ input: "ref('upstream')", fixture: "../escape.csv" }] },
      { ...unitTest, given: [{ input: "ref('upstream')", fixture: "missing.csv" }] },
      { ...unitTest, given: [{ input: "ref('upstream')", fixture: "upstream.csv", format: "sql" }] },
      { ...unitTest, given: [{ input: "source('raw', 'table')", rows: [] }] },
      {
        ...unitTest,
        given: [
          { input: "ref('upstream')", rows: [] },
          { input: "ref('upstream')", rows: [] },
        ],
      },
    ];
    const codes = [
      "REF_NOT_FOUND",
      "INVALID_UNIT_TEST_FIXTURE",
      "INVALID_UNIT_TEST_FIXTURE",
      "INVALID_UNIT_TEST_INPUT",
      "INVALID_UNIT_TEST_FIXTURE",
      "UNIT_TEST_FIXTURE_NOT_FOUND",
      "INVALID_UNIT_TEST_FIXTURE",
      "SOURCE_NOT_FOUND",
      "DUPLICATE_UNIT_TEST_INPUT",
    ];
    for (const [index, invalidUnitTest] of invalidInputs.entries()) {
      await assert.rejects(
        executeUnitTest({ unitTest: invalidUnitTest, discovered, project, profile: testProfile, adapter }),
        (error) => error.code === codes[index],
      );
    }
    await assert.rejects(
      executeUnitTest({
        unitTest: { ...unitTest, modelUniqueId: "model.analytics.missing" },
        discovered,
        project,
        profile: testProfile,
        adapter,
      }),
      (error) => error.code === "UNIT_TEST_MODEL_NOT_FOUND",
    );
  });
});

test("validates expected fixtures and uses declared columns for empty inputs", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const options = { discovered, project, profile: testProfile, adapter, staticAnalysis: "off" };
    for (const fixture of [
      { input: "", rows: [] },
      { input: "ref('upstream')", fixture: "upstream.csv", format: "dict" },
      { input: "ref('upstream')", format: "sql", rows: 1 },
    ]) {
      await assert.rejects(executeUnitTest({ ...options, unitTest: { ...unitTest, given: [fixture] } }), { code: "INVALID_UNIT_TEST_FIXTURE" });
    }
    await assert.rejects(executeUnitTest({ ...options, unitTest: { ...unitTest, expect: { format: "sql", rows: " ; " } } }), {
      code: "INVALID_UNIT_TEST_FIXTURE",
    });
    const upstream = discovered.nodes.find((node) => node.name === "upstream");
    upstream.columns = [{ name: "value", dataType: "INTEGER" }];
    for (const rows of ["invalid", [null], [[1]]]) {
      await assert.rejects(executeUnitTest({ ...options, unitTest: { ...unitTest, given: [{ input: "ref('upstream')", rows }] } }), {
        code: "INVALID_UNIT_TEST_FIXTURE",
      });
    }
    discovered.nodes.find((node) => node.name === "doubled").rawCode = "select cast(value as integer) * 2 as result from {{ ref('upstream') }}";
    for (const fixture of [
      { input: "ref('upstream')", rows: [] },
      { input: "ref('upstream')", format: "csv", rows: "value\n" },
    ]) {
      const result = await executeUnitTest({ ...options, unitTest: { ...unitTest, given: [fixture], expect: { rows: [] } } });
      assert.equal(result.passed, true, result.detail);
    }
  });
});

test("skips optional static analysis and rejects unsupported test targets and fixture shapes", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const off = await executeUnitTest({
      unitTest: { ...unitTest, given: [{ input: "ref('upstream')", rows: [{ value: 3 }] }] },
      discovered,
      project,
      profile: testProfile,
      adapter,
      staticAnalysis: "off",
    });
    assert.equal(off.passed, true);

    const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
    target.config.materialized = "metric_view";
    await assert.rejects(
      executeUnitTest({ unitTest, discovered, project, profile: testProfile, adapter }),
      (error) => error.code === "UNSUPPORTED_UNIT_TEST_MODEL",
    );
    target.config.materialized = "materialized_view";
    await assert.rejects(
      executeUnitTest({ unitTest, discovered, project, profile: testProfile, adapter }),
      (error) => error.code === "UNSUPPORTED_UNIT_TEST_MODEL",
    );
    target.config.materialized = "table";

    await assert.rejects(
      executeUnitTest({
        unitTest: { ...unitTest, given: [{ input: "ref('upstream')", rows: "invalid mapping" }] },
        discovered,
        project,
        profile: testProfile,
        adapter,
      }),
      (error) => error.code === "INVALID_UNIT_TEST_FIXTURE",
    );
  });
});

test("validates and executes experimental local warehouse unit tests", async () => {
  const previous = process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS;
  try {
    await withUnitTest(async ({ project, discovered, unitTest, profile: testProfile }) => {
      const local = { ...unitTest, config: { ...unitTest.config, compute: "local" } };
      const options = { unitTest: local, discovered, project, profile: testProfile, adapter: new AdbcAdapter("bigquery") };
      delete process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS;
      await assert.rejects(executeUnitTest(options), { code: "LOCAL_UNIT_TESTS_EXPERIMENTAL" });
      process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS = "true";
      await assert.rejects(executeUnitTest({ ...options, unitTest: { ...local, config: { ...local.config, staticAnalysis: "off" } } }), {
        code: "LOCAL_UNIT_TEST_STATIC_ANALYSIS_OFF",
      });
      await assert.rejects(executeUnitTest({ ...options, adapter: { type: "duckdb" } }), { code: "LOCAL_UNIT_TEST_ADAPTER_UNSUPPORTED" });
      for (const node of discovered.nodes) {
        if (node.name === "upstream") node.columns = [{ name: "value", dataType: "INTEGER" }];
        if (node.name === "doubled") node.columns = [{ name: "result", dataType: "INTEGER" }];
      }
      const snowflake = await executeUnitTest({ ...options, adapter: new AdbcAdapter("snowflake"), profile: { ...testProfile, adapterType: "snowflake" } });
      assert.equal(snowflake.passed, true);
      const target = discovered.nodes.find((node) => node.name === "doubled");
      target.rawCode = "select 6 as result";
      const bigquery = await executeUnitTest({ ...options, unitTest: { ...local, given: [] }, profile: { ...testProfile, adapterType: "bigquery" } });
      assert.equal(bigquery.passed, true);
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS;
    else process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS = previous;
  }
});

test("renders this, variables, environment overrides and SQL headers in unit tests", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const target = discovered.nodes.find((node) => node.name === "doubled");
    target.rawCode = "select value * {{ var('factor') }} + {{ env_var('EXTRA') }} as result from {{ this }}";
    const options = { discovered, project, adapter, profile: testProfile, staticAnalysis: "off" };
    const result = await executeUnitTest({
      ...options,
      unitTest: {
        ...unitTest,
        config: { ...unitTest.config, sql_header: "-- {{ var('header') }}" },
        overrides: { vars: { factor: 3, header: "fixture" }, env_vars: { EXTRA: 1 } },
        given: [{ input: "this", rows: [{ value: 3 }] }],
        expect: { format: "sql", rows: "select 10 as result;" },
      },
    });
    assert.equal(result.passed, true);
    await assert.rejects(executeUnitTest({ ...options, unitTest: { ...unitTest, given: [{}] } }), { code: "INVALID_UNIT_TEST_FIXTURE" });
    target.rawCode = "select value * 2 as result from {{ ref('upstream') }}";
    await assert.rejects(executeUnitTest({ ...options, unitTest: { ...unitTest, given: [] } }), { code: "UNIT_TEST_INPUT_MISSING" });
    await assert.rejects(executeUnitTest({ ...options, unitTest: { ...unitTest, given: [{ input: "this", format: "csv", rows: 12 }] } }), {
      code: "INVALID_UNIT_TEST_FIXTURE",
    });
  });
});

test("runs local BigQuery unit tests with ref fixtures", async () => {
  const previous = process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS;
  process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS = "true";
  try {
    await withUnitTest(async ({ project, discovered, unitTest, profile: testProfile }) => {
      const result = await executeUnitTest({
        unitTest: { ...unitTest, config: { ...unitTest.config, compute: "local" } },
        discovered,
        project,
        profile: { ...testProfile, adapterType: "bigquery" },
        adapter: new AdbcAdapter("bigquery"),
      });
      assert.equal(result.passed, true);
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS;
    else process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS = previous;
  }
});

test("executes source and package qualified fixtures and validates SQL expectations", async () => {
  await withUnitTest(async ({ root, project, unitTest, adapter, profile: testProfile }) => {
    await writeFile(
      path.join(root, "models", "sources.yml"),
      [
        "version: 2",
        "sources:",
        "  - name: raw",
        "    schema: raw_data",
        "    tables:",
        "      - name: incoming",
        "        columns: [{name: value, data_type: INTEGER}]",
      ].join("\n"),
    );
    const discovered = await discoverProject(project, { partialParse: false });
    const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
    target.rawCode = "select a.value + b.value as result from {{ ref('analytics', 'upstream') }} a cross join {{ source('raw', 'incoming') }} b";
    const options = { discovered, project, adapter, profile: testProfile, staticAnalysis: "off" };
    const given = [
      { input: "ref('analytics', 'upstream')", rows: [{ value: 2 }] },
      { input: "source('raw', 'incoming')", format: "csv", rows: "value\n3\n" },
    ];
    assert.equal((await executeUnitTest({ ...options, unitTest: { ...unitTest, given, expect: { rows: [{ result: 5 }] } } })).passed, true);
    assert.equal(
      (await executeUnitTest({ ...options, unitTest: { ...unitTest, given, expect: { format: "sql", rows: "select 5 as result;" } } })).passed,
      true,
    );
    await assert.rejects(executeUnitTest({ ...options, unitTest: { ...unitTest, given, expect: { format: "sql", rows: ";" } } }), {
      code: "INVALID_UNIT_TEST_FIXTURE",
    });
    await assert.rejects(executeUnitTest({ ...options, unitTest: { ...unitTest, given, config: { ...unitTest.config, sql_header: 42 } } }), {
      code: "INVALID_DATA_TEST_CONFIG",
    });
  });
});

test("compares CSV fixtures with quoted fields, mixed line endings and typed values", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const target = discovered.nodes.find((node) => node.name === "doubled");
    target.rawCode = "select label, flag, amount, missing from {{ ref('upstream') }}";
    const csv = '\uFEFFlabel,flag,amount,missing\r\n"hello, ""world""\nnext",TRUE,-1.25e2,\r\nplain,false,.5,\r\n\r\n';
    const options = { project, discovered, adapter, profile: testProfile, staticAnalysis: "off" };
    const result = await executeUnitTest({
      ...options,
      unitTest: {
        ...unitTest,
        given: [{ input: "ref('upstream')", format: "csv", rows: csv }],
        expect: { format: "csv", rows: csv },
      },
    });
    assert.equal(result.passed, true);
    for (const rows of ["", ",flag\n1,true", 'label\n"unclosed']) {
      await assert.rejects(
        executeUnitTest({
          ...options,
          unitTest: { ...unitTest, given: [{ input: "ref('upstream')", format: "csv", rows }] },
        }),
        { code: "INVALID_UNIT_TEST_FIXTURE" },
      );
    }
  });
});

test("renders fixture literals and rejects non-finite values", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const target = discovered.nodes.find((node) => node.name === "doubled");
    target.rawCode = "select value from {{ ref('upstream') }}";
    const options = { project, discovered, adapter, profile: testProfile, staticAnalysis: "off" };
    for (const value of [true, false, null, 7n, 1.25, "O'Brien", { key: "value" }, new Date("2024-01-01T00:00:00Z")]) {
      const result = await executeUnitTest({
        ...options,
        unitTest: { ...unitTest, given: [{ input: "ref('upstream')", rows: [{ value }] }], expect: { rows: [{ value }] } },
      });
      assert.equal(result.passed, true, String(value));
    }
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        executeUnitTest({
          ...options,
          unitTest: { ...unitTest, given: [{ input: "ref('upstream')", rows: [{ value }] }] },
        }),
        { code: "INVALID_UNIT_TEST_FIXTURE" },
      );
    }
  });
});

test("compares nested SQL values independent of object key order", async () => {
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const target = discovered.nodes.find((node) => node.name === "doubled");
    target.rawCode = "select {'b': 2, 'a': 1} as details, [1, 2] as items, from_hex('4142') as payload";
    const options = { project, discovered, adapter, profile: testProfile, staticAnalysis: "off" };
    const expected = "select {'a': 1, 'b': 2} as details, [1, 2] as items, from_hex('4142') as payload";
    const result = await executeUnitTest({ ...options, unitTest: { ...unitTest, given: [], expect: { format: "sql", rows: expected } } });
    assert.equal(result.passed, true, result.detail);
    const mismatch = await executeUnitTest({
      ...options,
      unitTest: { ...unitTest, given: [], expect: { format: "sql", rows: expected.replace("'b': 2", "'b': 3") } },
    });
    assert.equal(mismatch.passed, false);
  });
});

test("uses configured seed types for empty unit test fixtures", async () => {
  await withUnitTest(async ({ root, project, unitTest, adapter, profile: testProfile }) => {
    await mkdir(path.join(root, "seeds"));
    await writeFile(path.join(root, "seeds", "values.csv"), "value\n1\n");
    const discovered = await discoverProject(project, { partialParse: false });
    const seed = discovered.nodes.find((node) => node.resourceType === "seed" && node.name === "values");
    const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
    assert.ok(seed);
    assert.ok(target);
    seed.columns = [{ name: "value" }];
    target.rawCode = "select typeof(max(value)) as value_type from {{ ref('values') }}";
    for (const key of ["columnTypes", "column_types"]) {
      delete seed.config.columnTypes;
      delete seed.config.column_types;
      seed.config[key] = { value: "INTEGER", ignored: null };
      const result = await executeUnitTest({
        project,
        discovered,
        adapter,
        profile: testProfile,
        staticAnalysis: "off",
        unitTest: { ...unitTest, given: [{ input: "ref('values')", rows: [] }], expect: { rows: [{ value_type: "INTEGER" }] } },
      });
      assert.equal(result.passed, true, `${key}: ${result.detail}`);
    }
  });
});

test("reports baseline SQL analysis warnings and rejects strict analysis errors", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(String(message)));
  await withUnitTest(async ({ project, discovered, unitTest, adapter, profile: testProfile }) => {
    const target = discovered.nodes.find((node) => node.uniqueId === unitTest.modelUniqueId);
    target.rawCode = "select from";
    const options = { project, discovered, unitTest: { ...unitTest, given: [] }, adapter, profile: testProfile };
    await assert.rejects(executeUnitTest({ ...options, staticAnalysis: "baseline" }));
    assert.ok(warnings.some((message) => /StaticAnalysis|WARN/.test(message)));
    await assert.rejects(executeUnitTest({ ...options, staticAnalysis: "strict" }), { code: "STATIC_ANALYSIS_FAILED" });
  });
});
