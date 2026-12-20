import assert from "node:assert/strict";
import test from "node:test";
import { analyze, Schema } from "sqllens";
import { rewriteSqlForUdfTypes, sqlUdfSignatures, udfSignaturesForAdapter } from "../dist/compiler/udf-static-analysis.js";

function signature(name, argumentTypes, returns, options = {}) {
  return {
    names: Array.isArray(name[0]) ? name : [name.split(".")],
    arguments: argumentTypes.map(({ name: argumentName, dataType, optional = false }) => ({
      ...(argumentName ? { name: argumentName } : {}),
      dataType,
      optional,
    })),
    returns,
    aggregate: options.aggregate ?? false,
    ...(options.returnBody ? { returnBody: options.returnBody } : {}),
  };
}

function rewrite(sql, signatures, dialect = "duckdb", adapterType = dialect, schema = {}) {
  const analysis = analyze(sql, dialect, { schema });
  return rewriteSqlForUdfTypes({ analyzed: { sql, mapOffset: (offset) => offset }, signatures, dialect, adapterType, analysis, schema });
}

test("parses SQL UDF signatures, modifiers, qualified quoted names, and optional arguments", () => {
  const sql = `
-- CREATE FUNCTION ignored(x INT) RETURNS INT;
CREATE OR REPLACE TEMPORARY SECURE AGGREGATE FUNCTION "analytics"."sum_amount"(
  IN amount DECIMAL(12, 2),
  OUT note VARCHAR DEFAULT 'a,b; c',
  VARIADIC values ARRAY<STRUCT<key VARCHAR, value INT>>
) RETURNS NUMBER(18, 2) LANGUAGE SQL AS $body$ SELECT amount; END; $body$;
CREATE FUNCTION IF NOT EXISTS [dbo].[flagged]([enabled] BOOLEAN) RETURN BOOLEAN AS 'true';
CREATE FUNCTION plain(x INT) RETURNS TABLE (value INT);
CREATE FUNCTION set_value(x INT) RETURNS SETOF INT;
CREATE FUNCTION trigger_value(x INT) RETURNS TRIGGER;
CREATE PROCEDURE ignored_procedure();
`;
  const signatures = sqlUdfSignatures(sql);
  assert.equal(signatures.length, 2);
  assert.deepEqual(signatures[0], {
    names: [["analytics", "sum_amount"]],
    arguments: [
      { name: "amount", dataType: "DECIMAL(12, 2)", optional: false },
      { name: "note", dataType: "VARCHAR", optional: true },
      { name: "values", dataType: "ARRAY<STRUCT<key VARCHAR, value INT>>", optional: false },
    ],
    returns: "NUMBER(18, 2)",
    aggregate: true,
  });
  assert.deepEqual(signatures[1], {
    names: [["dbo", "flagged"]],
    arguments: [{ name: "enabled", dataType: "BOOLEAN", optional: false }],
    returns: "BOOLEAN",
    aggregate: false,
  });
});

test("parses alternative SQL declarations while skipping malformed and unsupported forms", () => {
  const source = [
    "CREATE OR REPLACE FUNCTION f(x INT) RETURNS BIGINT AS 'x';",
    "CREATE FUNCTION IF NOT EXISTS g(x TEXT DEFAULT 'fallback') RETURNS VARCHAR;",
    "CREATE EXTERNAL FUNCTION h(x UUID) RETURNS JSON LANGUAGE PYTHON;",
    "CREATE FUNCTION missing_close(x INT RETURNS INT;",
    "CREATE OR REPLACE NO FUNCTION invalid(x INT) RETURNS INT;",
    "SELECT 1;",
  ].join("\n");
  const signatures = sqlUdfSignatures(source);
  assert.deepEqual(
    signatures.map(({ names, returns, aggregate }) => ({ names, returns, aggregate })),
    [
      { names: [["f"]], returns: "BIGINT", aggregate: false },
      { names: [["g"]], returns: "VARCHAR", aggregate: false },
      { names: [["h"]], returns: "JSON", aggregate: false },
    ],
  );
  assert.equal(signatures[1].arguments[0].optional, true);
  assert.deepEqual(sqlUdfSignatures("CREATE FUNCTION ignored(x INT) LANGUAGE SQL;"), []);
});

test("infers BigQuery SQL UDF return types from function bodies and accepts adapter metadata", () => {
  const signatures = sqlUdfSignatures(
    [
      "CREATE TEMP FUNCTION add_one(x INT64) AS (x + 1);",
      "CREATE TEMP FUNCTION fixed_value() AS (1);",
      "CREATE TEMP FUNCTION generic_identity(x ANY TYPE) AS (x);",
      "CREATE TEMP FUNCTION no_inference(x ANY TYPE) AS (x + 1);",
    ].join("\n"),
    "bigquery",
  );
  assert.deepEqual(
    signatures.map(({ names, returns, returnBody }) => ({ names, returns, returnBody })),
    [
      { names: [["add_one"]], returns: "INT64", returnBody: undefined },
      { names: [["fixed_value"]], returns: "INT64", returnBody: undefined },
      { names: [["generic_identity"]], returns: "", returnBody: "x" },
      { names: [["no_inference"]], returns: "", returnBody: "x + 1" },
    ],
  );

  const metadata = {
    language: "sql",
    type: "scalar",
    arguments: [{ name: "value", dataType: "INT", defaultValue: 0 }],
    returns: { dataType: "VARCHAR" },
  };
  const node = {
    resourceType: "function",
    name: "display_value",
    alias: "format_value",
    database: "analytics",
    schema: "public",
    config: { adapter: "snowflake" },
    functionMetadata: metadata,
    functionOverloads: [{ metadata: { ...metadata, type: "aggregate", arguments: [{ name: "value", dataType: "FLOAT" }] } }],
  };
  const collected = udfSignaturesForAdapter({
    adapterType: "snowflake",
    nodes: [node, { ...node, alias: "skip_other_adapter", adapter: "postgres" }, { ...node, resourceType: "model" }],
    sqlSources: ["CREATE FUNCTION from_sql(x INT) RETURNS INT;"],
  });
  assert.equal(collected.length, 3);
  assert.deepEqual(collected[0].names, [
    ["format_value"],
    ["public", "format_value"],
    ["analytics", "public", "format_value"],
    ["display_value"],
    ["public", "display_value"],
  ]);
  assert.equal(collected[0].arguments[0].optional, true);
  assert.equal(collected[1].aggregate, true);
  assert.deepEqual(collected[2].names, [["from_sql"]]);
});

test("infers structured BigQuery function returns and preserves unresolved bodies", () => {
  const signatures = sqlUdfSignatures(
    [
      "CREATE TEMP FUNCTION pair() AS (STRUCT(1 AS id, 'x' AS label));",
      "CREATE TEMP FUNCTION values_array() AS ([1, 2]);",
      "CREATE TEMP FUNCTION identity(x ARRAY<INT64>) AS (x);",
    ].join("\n"),
    "bigquery",
  );
  assert.match(signatures[0].returns, /^STRUCT<.*INT64, .*STRING>$/);
  assert.equal(signatures[1].returnBody, "[1, 2]");
  assert.equal(signatures[2].returns, "ARRAY<INT64>");
  assert.equal(signatures[2].returnBody, undefined);
});

test("preserves structured types when resolving a generic BigQuery identity function", () => {
  const signatures = sqlUdfSignatures("CREATE TEMP FUNCTION identity_value(x ANY TYPE) AS (x);", "bigquery");
  const schema = new Schema({
    events: {
      payload: "STRUCT<id: INT64, label: STRING>",
      history: "ARRAY<STRUCT<id: INT64, label: STRING>>",
      count: "INT64",
      weight: "FLOAT64",
      raw: "BYTES",
    },
  });
  const result = rewrite(
    "SELECT identity_value(payload), identity_value(history), identity_value(count), identity_value(weight), identity_value(raw) FROM events",
    signatures,
    "bigquery",
    "bigquery",
    schema,
  );
  assert.equal(
    result.analyzed.sql,
    "SELECT CAST(payload AS STRUCT<`id` INT64, `label` STRING>), CAST(history AS ARRAY<STRUCT<`id` INT64, `label` STRING>>), CAST(count AS INT64), CAST(weight AS FLOAT64), CAST(raw AS BYTES) FROM events",
  );
  assert.deepEqual(result.failures, []);
});

test("preserves BigQuery scalar and nested return types in inferred functions", () => {
  const cases = [
    ["DATE(2025, 1, 2)", "DATE"],
    ["TIME(12, 34, 56)", "TIME"],
    ['b"abc"', "BYTES"],
    ["CAST(1 AS NUMERIC)", "NUMERIC"],
    ["ST_GEOGPOINT(1, 2)", "GEOGRAPHY"],
    ["CAST(NULL AS JSON)", "JSON"],
    ["CAST(NULL AS ARRAY<STRING>)", "ARRAY<STRING>"],
  ];
  const source = cases.map(([body], index) => `CREATE TEMP FUNCTION f${index}() AS (${body});`).join("\n");
  assert.deepEqual(
    sqlUdfSignatures(source, "bigquery").map((entry) => entry.returns),
    cases.map(([, type]) => type),
  );
  const struct = sqlUdfSignatures("CREATE TEMP FUNCTION f() AS (STRUCT(DATE(2025, 1, 2), 1.5));", "bigquery")[0];
  assert.match(struct.returns, /^STRUCT<`[^`]+` DATE, `[^`]+` FLOAT64>$/);
});

test("rewrites matching calls and preserves comments, strings, and source offsets", () => {
  const analyzed = { sql: "SELECT f(1)", mapOffset: (offset) => offset + 10 };
  const result = rewriteSqlForUdfTypes({
    analyzed,
    signatures: [signature("f", [{ name: "x", dataType: "INT" }], "VARCHAR")],
    dialect: "duckdb",
    adapterType: "duckdb",
    analysis: analyze(analyzed.sql, "duckdb"),
    schema: {},
  });
  assert.equal(result.changed, true);
  assert.equal(result.analyzed.sql, "SELECT CAST(1 AS VARCHAR)");
  assert.deepEqual(result.failures, []);
  assert.equal(result.analyzed.mapOffset(0), 10);
  assert.equal(result.analyzed.mapOffset(7), 17);
  assert.equal(result.analyzed.mapOffset(12), 19);
  assert.equal(result.analyzed.mapOffset(result.analyzed.sql.length), 21);

  const source = "SELECT f(2), 'f(3)' AS text -- f(4)\n/* f(5) */ 6";
  const preserved = rewrite(source, [signature("f", [{ dataType: "INT" }], "INT")]);
  assert.equal(preserved.analyzed.sql, "SELECT CAST(2 AS INT), 'f(3)' AS text -- f(4)\n/* f(5) */ 6");
  assert.deepEqual(preserved.failures, []);
});

test("preserves PostgreSQL dollar-quoted text and comments around function declarations", () => {
  const signatures = sqlUdfSignatures(
    `
    CREATE FUNCTION choose(value INT -- DEFAULT = 3
    ) -- RETURNS TEXT
    RETURNS INT AS $body$ SELECT value; $body$ LANGUAGE SQL;
  `,
    "postgres",
  );
  assert.deepEqual(signatures[0].arguments, [{ name: "value", dataType: "INT -- DEFAULT = 3", optional: false }]);
  const sql = "SELECT choose(42), $tag$choose(1), -- text$tag$ AS literal, $$choose(2)$$ AS other -- choose(3)\n/* choose(4) */";
  const result = rewrite(sql, signatures, "postgres");
  assert.equal(result.analyzed.sql, sql.replace("choose(42)", "CAST(42 AS INT)"));
  assert.deepEqual(result.failures, []);
});

test("parses UDF defaults and qualified names containing SQL trivia", () => {
  const declarations = [
    "CREATE FUNCTION f(value TEXT DEFAULT $tag$DEFAULT = 'a,b';$tag$) RETURNS TEXT AS $$ SELECT value $$ LANGUAGE SQL;",
    "CREATE FUNCTION g(value TEXT /* DEFAULT 'x' */ DEFAULT concat('a,b', 'c')) RETURNS TEXT LANGUAGE SQL AS $$ SELECT value $$;",
    "CREATE FUNCTION public /* schema */ . h(IN value -- comment\n INT, suffix TEXT = 'x') RETURNS TEXT LANGUAGE SQL AS $$ SELECT value $$;",
  ];
  const parsed = sqlUdfSignatures(declarations.join("\n"), "postgres");
  assert.deepEqual(
    parsed.map(({ names, arguments: args, returns }) => ({ names, args, returns })),
    [
      { names: [["f"]], args: [{ name: "value", dataType: "TEXT", optional: true }], returns: "TEXT" },
      { names: [["g"]], args: [{ name: "value", dataType: "TEXT /* DEFAULT 'x' */", optional: true }], returns: "TEXT" },
      {
        names: [["public", "h"]],
        args: [
          { name: "value", dataType: "INT", optional: false },
          { name: "suffix", dataType: "TEXT", optional: true },
        ],
        returns: "TEXT",
      },
    ],
  );
});

test("matches overloads by argument type, arity, optional parameters, and named arguments", () => {
  const overloaded = [signature("f", [{ name: "value", dataType: "INT" }], "INT"), signature("f", [{ name: "value", dataType: "VARCHAR" }], "VARCHAR")];
  assert.equal(rewrite("SELECT f(1)", overloaded).analyzed.sql, "SELECT CAST(1 AS INT)");
  assert.equal(rewrite("SELECT f('text')", overloaded).analyzed.sql, "SELECT CAST('text' AS VARCHAR)");

  const optional = signature(
    "g",
    [
      { name: "first", dataType: "INT" },
      { name: "second", dataType: "INT", optional: true },
    ],
    "INT",
  );
  assert.equal(rewrite("SELECT g(1)", [optional]).analyzed.sql, "SELECT CAST(1 AS INT)");
  const named = rewrite("SELECT g(second => 2, first => 1)", [optional], "trino", "trino");
  assert.equal(named.analyzed.sql, "SELECT CAST( 2 AS INT)");
  assert.deepEqual(named.failures, []);
});

test("reports wrong argument types, arities, and ambiguous overloads", () => {
  const integer = signature("f", [{ name: "value", dataType: "INT" }], "INT");
  const mismatch = rewrite("SELECT f(TRUE)", [integer]);
  assert.match(mismatch.failures[0].message, /does not accept argument types/);
  assert.equal(mismatch.failures[0].offset, 7);

  const arity = rewrite("SELECT f(1, 2)", [integer]);
  assert.match(arity.failures[0].message, /has no overload accepting 2 arguments/);
  assert.equal(arity.analyzed.sql, "SELECT f(1, 2)");

  const ambiguous = rewrite("SELECT f(NULL)", [integer, signature("f", [{ name: "value", dataType: "VARCHAR" }], "VARCHAR")]);
  assert.match(ambiguous.failures[0].message, /matches overloads with different return types/);
});

test("rewrites nested and aggregate calls and infers generic BigQuery return types", () => {
  const nested = rewrite("SELECT outer_fn(inner_fn(1))", [
    signature("outer_fn", [{ name: "value", dataType: "VARCHAR" }], "VARCHAR"),
    signature("inner_fn", [{ name: "value", dataType: "INT" }], "INT"),
  ]);
  assert.equal(nested.analyzed.sql, "SELECT CAST(CAST(1 AS INT) AS VARCHAR)");

  const aggregate = rewrite("SELECT count_text()", [signature("count_text", [], "BIGINT", { aggregate: true })]);
  assert.equal(aggregate.analyzed.sql, "SELECT CAST(MAX(1) AS BIGINT)");

  const generic = rewrite(
    "SELECT identity(1)",
    [signature("identity", [{ name: "x", dataType: "ANY TYPE" }], "", { returnBody: "x + 1" })],
    "bigquery",
    "bigquery",
  );
  assert.equal(generic.analyzed.sql, "SELECT CAST(1 AS INT64)");
  assert.deepEqual(generic.failures, []);
});

test("leaves unmatched functions alone and returns the original SQL when no cast is needed", () => {
  const analyzed = { sql: "SELECT other_fn(1)", mapOffset: (offset) => offset };
  const noSignatures = rewriteSqlForUdfTypes({
    analyzed,
    signatures: [],
    dialect: "duckdb",
    adapterType: "duckdb",
    analysis: analyze(analyzed.sql, "duckdb"),
    schema: {},
  });
  assert.equal(noSignatures.changed, false);
  assert.equal(noSignatures.analyzed, analyzed);

  const unmatched = rewrite(analyzed.sql, [signature("registered", [{ dataType: "INT" }], "INT")]);
  assert.equal(unmatched.changed, false);
  assert.equal(unmatched.analyzed.sql, analyzed.sql);
  assert.deepEqual(unmatched.failures, []);
});

test("resolves qualified names and maps rewritten offsets through nested calls", () => {
  const signatures = [
    signature([["catalog", "analytics", "outer_fn"], ["outer_fn"]], [{ dataType: "INT" }], "BIGINT"),
    signature("analytics.inner_fn", [{ dataType: "INT" }], "INT"),
  ];
  const sql = 'SELECT "catalog" . "analytics" . "outer_fn"(analytics.inner_fn(7)), $$outer_fn(8)$$';
  const result = rewrite(sql, signatures, "postgres", "postgres");
  assert.equal(result.analyzed.sql, "SELECT CAST(CAST(7 AS INT) AS BIGINT), $$outer_fn(8)$$");
  assert.deepEqual(result.failures, []);
  assert.equal(result.analyzed.mapOffset(result.analyzed.sql.indexOf("7")), sql.indexOf("7"));
  assert.equal(result.analyzed.mapOffset(result.analyzed.sql.indexOf("$$")), sql.indexOf("$$"));
  assert.equal(result.analyzed.mapOffset(result.analyzed.sql.length + 10), sql.length);
});

test("selects specific overloads and reports calls that cannot be resolved", () => {
  const signatures = [
    signature("f", [{ name: "x", dataType: "INT64" }], "INT64"),
    signature("f", [{ name: "x", dataType: "STRING" }], "STRING"),
    signature("f", [{ name: "x", dataType: "ANY TYPE" }], "BOOL"),
  ];
  assert.equal(rewrite("SELECT f(1)", signatures, "bigquery").analyzed.sql, "SELECT CAST(1 AS INT64)");
  assert.equal(rewrite("SELECT f('hello')", signatures, "bigquery").analyzed.sql, "SELECT CAST('hello' AS STRING)");
  const unknown = rewrite("SELECT f(NULL)", signatures, "bigquery");
  assert.match(unknown.failures[0].message, /different return types/);

  const named = [
    signature(
      "g",
      [
        { name: "first", dataType: "INT" },
        { name: "second", dataType: "VARCHAR" },
      ],
      "INT",
    ),
    signature(
      "g",
      [
        { name: "first", dataType: "VARCHAR" },
        { name: "second", dataType: "INT" },
      ],
      "VARCHAR",
    ),
  ];
  const result = rewrite("SELECT g(1, 'x')", named, "trino");
  assert.equal(result.analyzed.sql, "SELECT CAST(1 AS INT)");
  assert.deepEqual(result.failures, []);
  assert.equal(rewrite("SELECT g('x', 1)", named, "trino").analyzed.sql, "SELECT CAST('x' AS VARCHAR)");
});

test("parses UDF declarations with nested types, comments, and quoted defaults", () => {
  const signatures = sqlUdfSignatures(`
    /* outer /* inner */ comment */ CREATE FUNCTION f(
      x ARRAY<STRUCT<id INT, label STRING>>,
      y VARCHAR DEFAULT 'a; b, c',
      z DECIMAL(12, 3) = 0
    ) RETURNS ARRAY<STRUCT<id INT, label STRING>> LANGUAGE SQL AS $$ SELECT ';'; $$;
    -- another statement
    CREATE FUNCTION "quoted"(INT, DOUBLE PRECISION) RETURNS BOOLEAN;
  `);
  assert.equal(signatures.length, 2);
  assert.deepEqual(signatures[0].arguments, [
    { name: "x", dataType: "ARRAY<STRUCT<id INT, label STRING>>", optional: false },
    { name: "y", dataType: "VARCHAR", optional: true },
    { name: "z", dataType: "DECIMAL(12, 3)", optional: true },
  ]);
  assert.equal(signatures[0].returns, "ARRAY<STRUCT<id INT, label STRING>>");
  assert.deepEqual(signatures[1].arguments, [
    { dataType: "INT", optional: false },
    { dataType: "DOUBLE PRECISION", optional: false },
  ]);
});

test("applies dialect specific scalar coercions to UDF calls", () => {
  const integer = signature("f", [{ name: "value", dataType: "INT" }], "INT");
  const postgres = rewrite("SELECT f('12')", [integer], "postgres");
  assert.equal(postgres.analyzed.sql, "SELECT CAST('12' AS INT)");
  assert.deepEqual(postgres.failures, []);

  const bigquery = rewrite("SELECT f('12'), f(TRUE)", [integer], "bigquery");
  assert.equal(bigquery.analyzed.sql, "SELECT f('12'), f(TRUE)");
  assert.deepEqual(
    bigquery.failures.map(({ message }) => message),
    ["User-defined function f does not accept argument types (string)", "User-defined function f does not accept argument types (boolean)"],
  );

  const tsql = rewrite("SELECT f(TRUE)", [integer], "tsql");
  assert.equal(tsql.analyzed.sql, "SELECT CAST(TRUE AS INT)");
  assert.deepEqual(tsql.failures, []);
});

test("uses warehouse aliases when checking UDF argument coercions", () => {
  const integer = signature("f", [{ name: "value", dataType: "INT" }], "INT");
  for (const [dialect, warehouse, acceptsString] of [
    ["duckdb", "lakecompute", true],
    ["databricks", "spark", true],
    ["trino", "starburst", false],
    ["trino", "athena", false],
  ]) {
    const result = rewrite("SELECT f('12')", [integer], dialect, warehouse);
    assert.equal(result.failures.length === 0, acceptsString, warehouse);
    assert.equal(result.changed, acceptsString, warehouse);
  }
});

test("reports each unresolved call at its original offset", () => {
  const integer = signature("f", [{ name: "value", dataType: "INT" }], "INT");
  const sql = "SELECT f(1), f(2), f()";
  const result = rewrite(sql, [integer]);
  assert.equal(result.analyzed.sql, "SELECT CAST(1 AS INT), CAST(2 AS INT), f()");
  assert.deepEqual(result.failures, [{ message: "User-defined function f has no overload accepting 0 arguments", offset: sql.indexOf("f()") }]);
  assert.equal(result.analyzed.mapOffset(result.analyzed.sql.indexOf("f()")), sql.indexOf("f()"));
});

test("parses UDF declarations across nested comments, quoted identifiers, and dollar bodies", () => {
  const sql = [
    '/* outer /* inner ; */ comment */ CREATE /* option */ OR REPLACE FUNCTION "odd""schema"."fn"("x" INT DEFAULT 1, y ARRAY<STRUCT<a INT, b STRING>>) RETURNS STRUCT<a INT, b STRING> AS $body$ SELECT \';\' $body$;',
    "-- a semicolon ; in a comment\r\nCREATE FUNCTION [dbo].[next]]name]([value] VARCHAR(10) = 'it''s;ok') RETURN VARCHAR(10) AS 'value';",
    "CREATE FUNCTION `project`.`dataset`.`f`() RETURNS INT64 AS $$ SELECT 1; $$;",
    "CREATE OR WRONG FUNCTION skipped() RETURNS INT; CREATE FUNCTION IF EXISTS skipped() RETURNS INT;",
    "CREATE FUNCTION bad.() RETURNS INT; CREATE FUNCTION no_args RETURNS INT;",
  ].join("\n");
  const parsed = sqlUdfSignatures(sql);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0].names, [[`odd"schema`, "fn"]]);
  assert.equal(parsed[0].arguments[0].optional, true);
  assert.match(parsed[0].arguments[1].dataType, /ARRAY<STRUCT<a INT, b STRING>>/);
  assert.deepEqual(parsed[1].names, [["dbo", "next]name"]]);
  assert.equal(parsed[1].arguments[0].optional, true);
  assert.deepEqual(parsed[2].names, [["project", "dataset", "f"]]);
});

test("skips unterminated UDF bodies and malformed argument lists without losing earlier declarations", () => {
  for (const suffix of ["CREATE FUNCTION bad(x INT", "CREATE FUNCTION bad(x INT) RETURNS TABLE (id INT)", "/* unterminated", "SELECT $body$unterminated"]) {
    const parsed = sqlUdfSignatures(`CREATE FUNCTION valid() RETURNS INT; ${suffix}`);
    assert.deepEqual(
      parsed.map(({ names }) => names),
      [[["valid"]]],
    );
  }
});

test("ignores line comments between a return type and its function body", () => {
  const parsed = sqlUdfSignatures("CREATE FUNCTION f(x INT) RETURNS INT -- AS is mentioned here\n AS 'x';");
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].returns, "INT");
  assert.deepEqual(parsed[0].arguments, [{ name: "x", dataType: "INT", optional: false }]);
});

test("preserves argument and return types around SQL comments and quoted defaults", () => {
  const signatures = sqlUdfSignatures(`
    CREATE FUNCTION commented(
      first INT /* type note */,
      second VARCHAR DEFAULT $value$one,two$value$,
      -- argument note
      third ARRAY<INT>
    ) RETURNS VARCHAR /* return note */ LANGUAGE SQL AS $body$ SELECT 'x'; $body$;
    CREATE FUNCTION quoted([a]]b] INT, "name" VARCHAR) RETURNS BOOLEAN;
  `);
  assert.equal(signatures.length, 2);
  assert.equal(signatures[0].arguments.length, 3);
  assert.equal(signatures[0].arguments[1].optional, true);
  assert.equal(signatures[0].returns, "VARCHAR");
  assert.deepEqual(
    signatures[1].arguments.map((argument) => argument.name),
    ["a]b", "name"],
  );
});

test("recognizes parameter names and defaults around SQL comments", () => {
  const signatures = sqlUdfSignatures(`
    CREATE FUNCTION f(
      default_value INT,
      IN /* DEFAULT is a comment */ rate /* type */ INT DEFAULT 5,
      "INT" TEXT,
      label VARCHAR /* DEFAULT is a comment */
    ) RETURNS INT;
  `);
  assert.deepEqual(signatures[0].arguments, [
    { name: "default_value", dataType: "INT", optional: false },
    { name: "rate", dataType: "INT", optional: true },
    { name: "INT", dataType: "TEXT", optional: false },
    { name: "label", dataType: "VARCHAR /* DEFAULT is a comment */", optional: false },
  ]);
});

test("matches overloads using types with comments", () => {
  const signatures = sqlUdfSignatures(`
    CREATE FUNCTION choose(value INT /* DEFAULT is a comment */) RETURNS INT;
    CREATE FUNCTION choose(value TEXT) RETURNS TEXT;
  `);
  const result = rewrite("SELECT choose(42)", signatures, "postgres");
  assert.deepEqual(result.failures, []);
  assert.equal(result.analyzed.sql, "SELECT CAST(42 AS INT)");
});

test("reports named arguments that do not match a declared parameter", () => {
  const declared = signature("f", [{ name: "value", dataType: "INT" }], "INT");
  const result = rewrite("SELECT f(other => 1)", [declared], "trino");
  assert.equal(result.changed, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].message, /does not accept|no overload/);
  assert.deepEqual(rewrite("SELECT f(value => 1)", [declared], "trino").failures, []);
  const two = signature(
    "f",
    [
      { name: "first", dataType: "INT" },
      { name: "second", dataType: "INT" },
    ],
    "INT",
  );
  assert.equal(rewrite("SELECT f(first => 1, first => 2)", [two], "trino").failures.length, 1);
  assert.deepEqual(rewrite("SELECT f(second => 2, first => 1)", [two], "trino").failures, []);
});

test("requires named calls to supply every required parameter before selecting an overload", () => {
  const first = signature(
    "f",
    [
      { name: "first", dataType: "INT" },
      { name: "second", dataType: "INT", optional: true },
    ],
    "INT",
  );
  const second = signature(
    "f",
    [
      { name: "first", dataType: "INT", optional: true },
      { name: "second", dataType: "INT" },
    ],
    "VARCHAR",
  );
  const missing = rewrite("SELECT f(second => 1)", [first], "trino");
  assert.equal(missing.changed, false);
  assert.match(missing.failures[0].message, /does not accept the supplied named arguments/);
  const resolved = rewrite("SELECT f(second => 1)", [first, second], "trino");
  assert.equal(resolved.analyzed.sql, "SELECT CAST( 1 AS VARCHAR)");
  assert.deepEqual(resolved.failures, []);
  assert.deepEqual(rewrite("SELECT f(first => 1)", [first], "trino").failures, []);
});

test("ignores quoted and nested keywords while parsing function return types", () => {
  const declarations = [
    "CREATE FUNCTION f() RETURNS DOUBLE /* type comment */ PRECISION LANGUAGE SQL AS 'x';",
    "CREATE FUNCTION g() RETURNS TIMESTAMP -- type comment\n WITH TIME ZONE LANGUAGE SQL AS 'x';",
    "CREATE FUNCTION h(x INT) $body$ RETURNS $body$ [RETURNS] (RETURNS INT) 'RETURNS' RETURNS INT;",
    "CREATE TEMP FUNCTION inferred(x INT64) /* body comment */ AS (x + 1);",
  ];
  const parsed = sqlUdfSignatures(declarations.join("\n"), "bigquery");
  assert.deepEqual(
    parsed.map(({ names }) => names[0][0]),
    ["f", "g", "h", "inferred"],
  );
  assert.equal(parsed[0].returns, "DOUBLE /* type comment */ PRECISION");
  assert.equal(parsed[1].returns, "TIMESTAMP -- type comment\n WITH TIME ZONE");
  assert.equal(parsed[2].returns, "INT");
  assert.equal(parsed[3].returns, "INT64");
});

test("preserves bracket-quoted return types and escaped closing brackets", () => {
  const parsed = sqlUdfSignatures(
    "CREATE FUNCTION dbo.[make_value]() RETURNS dbo.[Value]]Type] AS 'value'; " +
      "CREATE FUNCTION dbo.[make_other]() RETURNS dbo.[Other Type] LANGUAGE SQL AS 'value';",
  );
  assert.deepEqual(
    parsed.map(({ names, returns }) => [names, returns]),
    [
      [[["dbo", "make_value"]], "dbo.[Value]]Type]"],
      [[["dbo", "make_other"]], "dbo.[Other Type]"],
    ],
  );
});

test("reports unresolved generic UDF argument types and infers supplied arguments", () => {
  const generic = signature(
    "identity",
    [
      { name: "value", dataType: "ANY TYPE" },
      { name: "other", dataType: "ANY TYPE", optional: true },
    ],
    "",
    { returnBody: "value" },
  );
  const resolved = rewrite("SELECT identity(1, 'x')", [generic], "bigquery");
  assert.equal(resolved.analyzed.sql, "SELECT CAST(1 AS INT64)");
  assert.deepEqual(resolved.failures, []);
  for (const sql of ["SELECT identity(1)", "SELECT identity(NULL, 'x')"]) {
    const unresolved = rewrite(sql, [generic], "bigquery");
    assert.equal(unresolved.changed, false);
    assert.equal(unresolved.failures.length, 1);
  }
});

test("resolves temporal and binary overloads without confusing scalar families", () => {
  for (const [type, literal] of [
    ["DATE", "DATE '2025-01-01'"],
    ["TIMESTAMP", "TIMESTAMP '2025-01-01 00:00:00'"],
    ["BLOB", "CAST('abc' AS BLOB)"],
  ]) {
    const result = rewrite("SELECT typed(" + literal + ")", [signature("typed", [{ name: "value", dataType: type }], "VARCHAR")]);
    assert.deepEqual(result.failures, [], type);
    assert.match(result.analyzed.sql, / AS VARCHAR\)/, type);
  }
});

test("infers nested BigQuery return types from explicitly typed arguments", () => {
  const signatures = sqlUdfSignatures(
    "CREATE TEMP FUNCTION identity(value ANY TYPE) AS (value); " + "CREATE TEMP FUNCTION wrapped(value ANY TYPE) AS (STRUCT(value AS item, 1 AS count));",
    "bigquery",
  );
  const array = rewrite("SELECT identity(CAST(NULL AS ARRAY<STRING>))", signatures, "bigquery");
  assert.deepEqual(array.failures, []);
  assert.equal(array.analyzed.sql, "SELECT CAST(CAST(NULL AS ARRAY<STRING>) AS ARRAY<STRING>)");
  const unresolved = rewrite("SELECT identity(CAST(NULL AS STRUCT<id INT64, label STRING>))", signatures, "bigquery");
  assert.match(unresolved.failures[0].message, /different return types/);
  const wrapped = rewrite("SELECT wrapped(42)", signatures, "bigquery");
  assert.deepEqual(wrapped.failures, []);
  assert.match(wrapped.analyzed.sql, /AS STRUCT<`[^`]+` INT64, `[^`]+` INT64>\)$/);
});

test("matches quoted signature names and structured argument types", () => {
  for (const [dialect, declared, called] of [
    ["postgres", '"odd""name"', '"odd""name"'],
    ["tsql", "[odd]]name]", "[odd]]name]"],
    ["bigquery", "`odd_name`", "`odd_name`"],
  ]) {
    const scalar = rewrite(`SELECT ${called}(1)`, [signature([[declared]], [{ dataType: "INT" }], "INT")], dialect);
    assert.deepEqual(scalar.failures, [], dialect);
    assert.match(scalar.analyzed.sql, /CAST\(1 AS INT\)/, dialect);
  }
  const structured = rewrite("SELECT f(CAST(NULL AS ARRAY<INT64>))", [signature("f", [{ dataType: "ARRAY<INT64>" }], "STRING")], "bigquery");
  assert.deepEqual(structured.failures, []);
  assert.match(structured.analyzed.sql, /AS STRING\)/);
});

test("handles escaped defaults, empty input, and incomplete UDF calls", () => {
  const parsed = sqlUdfSignatures("CREATE FUNCTION escaped(value VARCHAR DEFAULT 'can\\'t, stop') RETURNS VARCHAR;");
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0].arguments, [{ name: "value", dataType: "VARCHAR", optional: true }]);

  const scalar = signature("empty_value", [], "VARCHAR");
  const empty = rewrite("", [scalar]);
  assert.equal(empty.changed, false);
  assert.equal(empty.analyzed.sql, "");
  const zeroArguments = rewrite("SELECT empty_value()", [scalar]);
  assert.equal(zeroArguments.analyzed.sql, "SELECT CAST(NULL AS VARCHAR)");

  const incomplete = rewrite("SELECT empty_value(", [scalar]);
  assert.equal(incomplete.changed, false);
  assert.deepEqual(incomplete.failures, []);
});

test("keeps function metadata scoped to the requested adapter", () => {
  const metadata = {
    language: "sql",
    type: "scalar",
    arguments: [],
    returns: { dataType: "VARCHAR" },
  };
  const base = {
    resourceType: "function",
    name: "display_value",
    alias: "format_value",
    database: "analytics",
    schema: "public",
    config: { adapter: "postgres" },
    functionMetadata: metadata,
  };
  const signatures = udfSignaturesForAdapter({
    adapterType: "duckdb",
    nodes: [
      { ...base, adapter: "duckdb" },
      { ...base, adapter: "postgres" },
      { ...base, functionMetadata: undefined },
      { ...base, resourceType: "model" },
    ],
  });
  assert.equal(signatures.length, 1);
  assert.deepEqual(signatures[0].names, [
    ["format_value"],
    ["public", "format_value"],
    ["analytics", "public", "format_value"],
    ["display_value"],
    ["public", "display_value"],
  ]);
});

test("preserves unresolved BigQuery bodies and rejects malformed declarations", () => {
  for (const source of [
    "CREATE TEMP FUNCTION 123(x INT) RETURNS INT;",
    "CREATE TEMP FUNCTION f() LANGUAGE SQL;",
    "CREATE TEMP FUNCTION f() AS something;",
    "CREATE TEMP FUNCTION f() AS (unclosed;",
  ]) {
    assert.deepEqual(sqlUdfSignatures(source, "bigquery"), [], source);
  }
  const [unknown] = sqlUdfSignatures("CREATE TEMP FUNCTION f() AS (STRUCT(NULL AS missing, 1 AS n));", "bigquery");
  assert.equal(unknown.returns, "");
  assert.equal(unknown.returnBody, "STRUCT(NULL AS missing, 1 AS n)");
});

test("reports conflicting return types for equally specific overloads", () => {
  const overloads = [signature("f", [{ name: "x", dataType: "INT64" }], "INT64"), signature("f", [{ name: "x", dataType: "INT64" }], "STRING")];
  const result = rewrite("SELECT f(1)", overloads, "bigquery");
  assert.equal(result.changed, false);
  assert.match(result.failures[0].message, /different return types/);
  assert.equal(result.failures[0].offset, 7);
});

test("preserves quoted custom argument types when resolving PostgreSQL overloads", () => {
  const signatures = sqlUdfSignatures(
    'CREATE FUNCTION format_value(value "order--type") RETURNS INT; CREATE FUNCTION format_value(value TEXT) RETURNS TEXT;',
    "postgres",
  );
  assert.equal(signatures[0].arguments[0].dataType, '"order--type"');
  const result = rewrite("SELECT format_value(1), format_value('abc')", signatures, "postgres");
  assert.equal(result.analyzed.sql, "SELECT format_value(1), CAST('abc' AS TEXT)");
  assert.match(result.failures[0].message, /different return types/);
});

test("infers BigQuery parameter aliases and keeps incomplete bodies for later analysis", () => {
  const signatures = sqlUdfSignatures("CREATE TEMP FUNCTION identity_value(x INT) AS (x); CREATE TEMP FUNCTION incomplete(x INT) AS (x +);", "bigquery");
  assert.equal(signatures[0].returns, "INT64");
  assert.equal(signatures[1].returns, "");
  assert.equal(signatures[1].returnBody, "x +");
});

test("leaves functions with incomplete return metadata for later analysis", () => {
  const incomplete = signature("unknown_value", [{ name: "x", dataType: "INTEGER" }], "");
  const result = rewrite("SELECT unknown_value(1)", [incomplete]);
  assert.equal(result.changed, false);
  assert.equal(result.analyzed.sql, "SELECT unknown_value(1)");
});

test("keeps a call unresolved when its most specific overload has no return type", () => {
  const overloads = [signature("f", [{ name: "x", dataType: "INT64" }], ""), signature("f", [{ name: "x", dataType: "FLOAT64" }], "STRING")];
  const result = rewrite("SELECT f(1)", overloads, "bigquery");
  assert.equal(result.changed, false);
  assert.equal(result.analyzed.sql, "SELECT f(1)");
  assert.match(result.failures[0].message, /different return types/);
});

test("reports ambiguous scalar overloads for a structured argument", () => {
  const overloads = [signature("f", [{ name: "x", dataType: "INT64" }], "STRING"), signature("f", [{ name: "x", dataType: "STRING" }], "INT64")];
  const result = rewrite("SELECT f(CAST(NULL AS ARRAY<INT64>))", overloads, "bigquery");
  assert.equal(result.changed, false);
  assert.match(result.failures[0].message, /different return types/);
});

test("resolves declared argument types in SQL UDF bodies and named calls", () => {
  const identity = signature("f", [{ name: "x", dataType: "INT64" }], "", { returnBody: "x" });
  const positional = rewrite("SELECT f(1)", [identity], "bigquery");
  assert.equal(positional.analyzed.sql, "SELECT CAST(1 AS INT64)");
  assert.deepEqual(positional.failures, []);

  const named = rewrite("SELECT f(x => 1)", [identity], "bigquery");
  assert.match(named.analyzed.sql, /^SELECT CAST\(\s*1 AS INT64\)$/);
  assert.deepEqual(named.failures, []);
});

test("preserves BigQuery bodies when scalar or array return types cannot be represented", () => {
  for (const type of ["UUID", "ARRAY<UUID>"]) {
    const body = `CAST(NULL AS ${type})`;
    assert.deepEqual(sqlUdfSignatures(`CREATE TEMP FUNCTION f() AS (${body});`, "bigquery"), [
      { names: [["f"]], arguments: [], returns: "", returnBody: body, aggregate: false },
    ]);
  }
});
