import assert from "node:assert/strict";
import test from "node:test";
import { renderCreateFunctionSql } from "../dist/adapter/function-sql.js";

const quote = (identifier) => '"' + identifier.replaceAll('"', '""') + '"';

function metadata(overrides = {}) {
  return {
    type: "scalar",
    language: "sql",
    arguments: [{ name: "value", dataType: "INTEGER" }],
    returns: { dataType: "INTEGER" },
    ...overrides,
  };
}

function render(adapterType, options = {}) {
  return renderCreateFunctionSql({
    adapterType,
    relation: "analytics.double_value",
    body: " select value * 2; \n",
    metadata: metadata(),
    quote,
    ...options,
  });
}

test("renders SQL functions for native warehouse dialects", () => {
  const defaultLanguage = metadata();
  delete defaultLanguage.language;
  assert.match(render("postgres", { metadata: defaultLanguage }), /LANGUAGE SQL/);
  assert.equal(
    render("postgres", {
      metadata: metadata({ arguments: [{ name: "value", dataType: "INTEGER", defaultValue: 2 }], volatility: "deterministic" }),
    }),
    'CREATE OR REPLACE FUNCTION analytics.double_value("value" INTEGER DEFAULT 2)\nRETURNS INTEGER\nLANGUAGE SQL IMMUTABLE\nAS $$\nselect value * 2\n$$',
  );
  assert.match(render("postgres", { metadata: metadata({ volatility: "stable" }) }), /LANGUAGE SQL STABLE/);
  assert.match(render("postgres", { metadata: metadata({ volatility: "non-deterministic" }) }), /LANGUAGE SQL VOLATILE/);
  assert.match(render("snowflake", { metadata: metadata({ volatility: "deterministic" }) }), /LANGUAGE SQL\nIMMUTABLE/);
  assert.match(render("snowflake", { metadata: metadata({ volatility: "stable" }) }), /LANGUAGE SQL\nSTABLE/);
  assert.match(render("snowflake", { metadata: metadata({ volatility: "non-deterministic" }) }), /LANGUAGE SQL\nVOLATILE/);
  assert.match(render("snowflake"), /LANGUAGE SQL\nAS/);
  assert.match(render("redshift", { metadata: metadata({ volatility: "deterministic" }) }), /IMMUTABLE/);
  assert.doesNotMatch(render("redshift", { metadata: metadata({ volatility: "non-deterministic" }) }), /IMMUTABLE/);
  assert.throws(
    () => render("redshift", { metadata: metadata({ volatility: "stable" }) }),
    (error) => error.code === "UNSUPPORTED_FUNCTION_CONFIG",
  );
  assert.match(render("bigquery"), /AS \(\nselect value \* 2\n\)/);
  assert.match(render("databricks", { metadata: metadata({ volatility: "deterministic" }) }), /RETURNS INTEGER DETERMINISTIC\nRETURN/);
  assert.match(render("duckdb"), /CREATE OR REPLACE MACRO analytics\.double_value\("value"\) AS/);
  assert.match(
    render("trino", { description: "owner's function", metadata: metadata({ volatility: "non-deterministic" }) }),
    /NOT DETERMINISTIC\nCOMMENT 'owner''s function'\nRETURN/,
  );
  assert.match(render("starburst"), /DETERMINISTIC/);
  assert.throws(
    () => render("unknown"),
    (error) => error.code === "UNSUPPORTED_FUNCTION",
  );
  assert.throws(() => render("bigquery", { metadata: metadata({ arguments: [{ name: "x", dataType: "INT", defaultValue: 2 }] }) }), /default values/);
  assert.throws(() => render("databricks", { metadata: metadata({ arguments: [{ name: "x", dataType: "INT", defaultValue: 2 }] }) }), /default values/);

  const previousWarn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(message);
  try {
    render("trino", { metadata: metadata({ volatility: "stable" }) });
  } finally {
    console.warn = previousWarn;
  }
  assert.match(warnings[0], /ignores stable volatility/);
});

test("renders aggregate SQL functions and rejects unsupported forms", () => {
  const aggregate = metadata({ type: "aggregate", arguments: [{ name: "value", dataType: "INT" }] });
  assert.match(render("bigquery", { metadata: aggregate }), /CREATE OR REPLACE AGGREGATE FUNCTION [\s\S]*RETURNS INTEGER\nAS \(/);
  assert.throws(
    () => render("bigquery", { metadata: metadata({ ...aggregate, arguments: [{ name: "x", dataType: "INT", defaultValue: 1 }] }) }),
    /do not support default argument values/,
  );
  assert.throws(
    () => render("postgres", { metadata: aggregate }),
    (error) => error.code === "UNSUPPORTED_FUNCTION_TYPE",
  );
  assert.throws(
    () => render("postgres", { body: " ; \n " }),
    (error) => error.code === "EMPTY_FUNCTION",
  );
  assert.throws(
    () => render("postgres", { metadata: metadata({ type: "table" }) }),
    (error) => error.code === "UNSUPPORTED_FUNCTION_TYPE",
  );
});

test("renders Python functions and validates warehouse-specific settings", () => {
  const python = metadata({ language: "python" });
  const bigquery = render("bigquery", {
    body: "return value * 2",
    metadata: python,
    config: { runtime_version: "3.11", entry_point: "double", packages: ["numpy", "pandas==2.0"] },
  });
  assert.match(bigquery, /runtime_version = 'python-3\.11'/);
  assert.match(bigquery, /entry_point = 'double'/);
  assert.match(bigquery, /packages = \['numpy', 'pandas==2\.0'\]/);
  assert.match(bigquery, /AS r'''/);
  assert.match(render("bigquery", { body: "'''docstring'''", metadata: python, config: { runtimeVersion: 3.11, entryPoint: "double" } }), /AS r"""/);
  assert.match(
    render("bigquery", { body: "return value", metadata: python, config: { runtime_version: "python-3.11", entry_point: "run" } }),
    /runtime_version = 'python-3\.11'/,
  );
  assert.match(render("databricks", { body: "return value", metadata: python }), /LANGUAGE PYTHON\nAS \$\$\nreturn value\n\$\$/);
  assert.match(
    render("snowflake", {
      body: "return VALUE",
      metadata: metadata({ language: "python", arguments: [{ name: "value", dataType: "INT", defaultValue: 3 }], volatility: "stable" }),
      config: { runtime_version: "3.12", entry_point: "run", packages: ["owner's-package"] },
    }),
    /value INT DEFAULT 3[\s\S]*STABLE[\s\S]*PACKAGES = \('owner''s-package'\)/,
  );
  assert.match(
    render("snowflake", {
      body: "aggregate",
      metadata: metadata({ type: "aggregate", language: "python", volatility: "non-deterministic" }),
      config: { runtime_version: "3.11", entry_point: "aggregate" },
    }),
    /AGGREGATE FUNCTION[\s\S]*LANGUAGE PYTHON/,
  );
  assert.throws(
    () => render("postgres", { body: "x", metadata: python }),
    (error) => error.code === "UNSUPPORTED_FUNCTION_LANGUAGE",
  );
  assert.throws(() => render("bigquery", { body: "x", metadata: python, config: {} }), /requires config\.runtime_version/);
  assert.throws(() => render("bigquery", { body: "x", metadata: python, config: { runtime_version: "3.11" } }), /requires config\.entry_point/);
  assert.throws(
    () =>
      render("snowflake", {
        body: "x",
        metadata: metadata({ language: "python", type: "aggregate", volatility: "stable" }),
        config: { runtime_version: "3.11", entry_point: "run" },
      }),
    /only support non-deterministic volatility/,
  );
  assert.throws(
    () => render("bigquery", { body: "''' and \"\"\"", metadata: python, config: { runtime_version: "3.11", entry_point: "run" } }),
    /both triple quote delimiters/,
  );
  assert.throws(() => render("snowflake", { body: "invalid $$ delimiter", metadata: python }), /cannot contain the \$\$ delimiter/);
  assert.throws(
    () => render("bigquery", { body: "x", metadata: python, config: { runtime_version: "3.11", entry_point: "run", packages: [""] } }),
    (error) => error.code === "INVALID_FUNCTION_CONFIG",
  );
  assert.throws(
    () => render("databricks", { body: "x", metadata: metadata({ language: "python", type: "aggregate" }) }),
    (error) => error.code === "UNSUPPORTED_FUNCTION_TYPE",
  );
});

test("renders JavaScript functions and validates package and volatility settings", () => {
  const javascript = metadata({ language: "javascript" });
  assert.match(render("bigquery", { body: "return x", metadata: { ...javascript, volatility: "deterministic" } }), /DETERMINISTIC\nLANGUAGE js/);
  assert.match(render("bigquery", { body: "return x", metadata: { ...javascript, volatility: "non-deterministic" } }), /NOT DETERMINISTIC\nLANGUAGE js/);
  assert.match(
    render("snowflake", {
      body: "return VALUE",
      metadata: { ...javascript, volatility: "deterministic" },
      config: { snowflake: { quote_args: false } },
    }),
    /FUNCTION analytics\.double_value\(value INTEGER\)[\s\S]*LANGUAGE JAVASCRIPT\nIMMUTABLE/,
  );
  assert.match(render("snowflake", { metadata: { ...javascript, volatility: "stable" } }), /LANGUAGE JAVASCRIPT\nSTABLE/);
  assert.match(render("snowflake", { metadata: { ...javascript, volatility: "non-deterministic" } }), /LANGUAGE JAVASCRIPT\nVOLATILE/);
  assert.throws(() => render("bigquery", { metadata: { ...javascript, volatility: "stable" } }), /do not support stable volatility/);
  assert.throws(
    () => render("duckdb", { metadata: javascript }),
    (error) => error.code === "UNSUPPORTED_FUNCTION_LANGUAGE",
  );
  assert.throws(
    () => render("bigquery", { metadata: { ...javascript, type: "aggregate" } }),
    (error) => error.code === "UNSUPPORTED_FUNCTION_TYPE",
  );
  assert.throws(() => render("bigquery", { metadata: javascript, config: { packages: ["lodash"] } }), /only supported for Python/);
  assert.throws(() => render("bigquery", { metadata: { ...javascript, arguments: [{ name: "value", dataType: "INT", defaultValue: 1 }] } }), /default values/);
  assert.throws(() => render("snowflake", { metadata: javascript, body: "$$" }), /cannot contain the \$\$ delimiter/);
  assert.throws(
    () => render("unknown", { metadata: { ...javascript, language: "wasm" } }),
    (error) => error.code === "UNSUPPORTED_FUNCTION_LANGUAGE",
  );
});
