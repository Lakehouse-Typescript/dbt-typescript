import assert from "node:assert/strict";
import test from "node:test";
import { parsePythonModelConfig, pythonModelReferenceTemplate } from "../dist/project/python-model.js";

test("reads literal dbt.config values and ignores Python comments and strings", () => {
  const source = String.raw`
# dbt.config(should_not_be_read=True)
example = "dbt.config(also_ignored='value')"
dbt.config(
    materialized="incremental", # trailing comment with , ) and fake = text
    alias='daily_orders',
    unique_key=["order_id", "line_id"],
    meta={"owner": "analytics", "extra": {"tier": 2}},
    condition="amount == 10", # equals signs inside strings remain data
    enabled=True,
    disabled=False,
    empty=None,
    ratio=1.25e2,
    hex_value=0x10,
    negative=-3,
    tuple_value=(1, 2),
    raw_value=r"line\n",
    multiline='first\
second',
)
dbt.config(materialized="table", added=["new"])
`;
  assert.deepEqual(parsePythonModelConfig(source), {
    materialized: "table",
    alias: "daily_orders",
    unique_key: ["order_id", "line_id"],
    meta: { owner: "analytics", extra: { tier: 2 } },
    condition: "amount == 10",
    enabled: true,
    disabled: false,
    empty: null,
    ratio: 125,
    hex_value: 16,
    negative: -3,
    tuple_value: [1, 2],
    raw_value: String.raw`line\n`,
    multiline: "firstsecond",
    added: ["new"],
  });
});

test("validates Python config arguments and only accepts recursively literal values", () => {
  assert.deepEqual(parsePythonModelConfig("x = 1"), {});
  assert.deepEqual(parsePythonModelConfig("dbt.config()"), {});
  for (const source of [
    "dbt.config(materialized)",
    "dbt.config(1)",
    "dbt.config(materialized=f'table')",
    "dbt.config(value=call())",
    "dbt.config(value={1: 1})",
    "dbt.config(value=[1, object])",
    "dbt.config(1 == 1)",
    "dbt.config(**options)",
  ]) {
    assert.throws(
      () => parsePythonModelConfig(source),
      (error) => error.code === "INVALID_PYTHON_CONFIG",
      source,
    );
  }
  assert.throws(
    () => parsePythonModelConfig("dbt.config(value=(1, 2)"),
    (error) => error.code === "INVALID_PYTHON_MODEL",
  );
});

test("renders Python ref and source calls as Jinja expressions", () => {
  const source = String.raw`
# dbt.ref("ignored")
literal = "dbt.source('ignored', 'string')"
orders = dbt.ref("orders")
package_orders = dbt.ref("analytics", "orders")
versioned = dbt.ref("orders", version=2)
named_version = dbt.ref('customers', v='2')
event_source = dbt.source("raw", "events")
escaped = dbt.ref('quoted\'name')
`;
  assert.equal(
    pythonModelReferenceTemplate(source),
    [
      '{{ ref("orders") }}',
      '{{ ref("analytics", "orders") }}',
      '{{ ref("orders", version=2) }}',
      '{{ ref("customers", v="2") }}',
      `{{ ref(${JSON.stringify("quoted'name")}) }}`,
      '{{ source("raw", "events") }}',
    ].join("\n"),
  );
});

test("rejects invalid Python ref and source arguments and unclosed calls", () => {
  for (const source of [
    "dbt.ref()",
    "dbt.ref('orders', 'analytics', 'extra')",
    "dbt.ref(version=2)",
    "dbt.ref('orders', package='analytics')",
    "dbt.ref(True)",
    "dbt.ref(None)",
    "dbt.source('events')",
    "dbt.source('events', 1)",
    "dbt.source('events', table='orders')",
  ]) {
    assert.throws(
      () => pythonModelReferenceTemplate(source),
      (error) => error.code === "INVALID_PYTHON_REFERENCE",
      source,
    );
  }
  assert.throws(
    () => pythonModelReferenceTemplate("dbt.ref('orders'"),
    (error) => error.code === "INVALID_PYTHON_MODEL",
  );
});

test("reads Python string escapes, numeric bases and nested literals", () => {
  const source = String.raw`
dbt.config(
  escapes="\a\b\f\n\r\t\v\x41\u0042\U00000043\101\q",
  raw=r"\n\x41",
  triple="""first
second""",
  numbers=[-0x10, +0o10, 0b11, 1_000, .5],
  nested={"a": [True, None], "b": (1, 2), "empty": {}},
)
`;
  assert.deepEqual(parsePythonModelConfig(source), {
    escapes: "\x07\b\f\n\r\t\x0bABCAq",
    raw: String.raw`\n\x41`,
    triple: "first\nsecond",
    numbers: [-16, 8, 3, 1000, 0.5],
    nested: { a: [true, null], b: [1, 2], empty: {} },
  });
  for (const value of [String.raw`"\xZZ"`, String.raw`"\U00110000"`, "{'key'}", "{'key': call()}"]) {
    assert.throws(() => parsePythonModelConfig("dbt.config(value=" + value + ")"), { code: "INVALID_PYTHON_CONFIG" });
  }
});

test("reads grouped Python literals and rejects non-finite numbers and byte strings", () => {
  assert.deepEqual(parsePythonModelConfig("dbt.config(values=((1), (), [1, (2)], {'#key': r'#value'}), nested={'a': (True)})"), {
    values: [1, [], [1, 2], { "#key": "#value" }],
    nested: { a: true },
  });
  for (const value of ["1e999", "-1e999", "b'bytes'", "['valid', 1e999]", "{'number': 1e999}"]) {
    assert.throws(() => parsePythonModelConfig("dbt.config(value=" + value + ")"), { code: "INVALID_PYTHON_CONFIG" }, value);
  }
});

test("reads parenthesized Python mapping keys and rejects non-string keys", () => {
  assert.deepEqual(parsePythonModelConfig("dbt.config(meta={('owner'): 'analytics', ('tier'): 2})"), {
    meta: { owner: "analytics", tier: 2 },
  });
  for (const key of ["[1]", "{'nested': 1}"]) {
    assert.throws(() => parsePythonModelConfig("dbt.config(meta={" + key + ": 1})"), { code: "INVALID_PYTHON_CONFIG" });
  }
});

test("ignores calls in trailing comments and quoted Python text", () => {
  const source = `
description = """dbt.config(materialized='view')
dbt.ref('hidden')"""
dbt.config(
    materialized='table', # dbt.config(invalid=unknown) and )
    meta={'note': '# retained'},
)
orders = dbt.ref(
    'orders', # dbt.ref('hidden') and )
    version=2,
)
events = dbt.source('raw', 'events') # dbt.source('ignored', 'table')`;
  assert.deepEqual(parsePythonModelConfig(source), { materialized: "table", meta: { note: "# retained" } });
  assert.equal(pythonModelReferenceTemplate(source), '{{ ref("orders", version=2) }}\n{{ source("raw", "events") }}');
  assert.deepEqual(parsePythonModelConfig('value = """unfinished dbt.config(hidden=True)'), {});
  assert.equal(pythonModelReferenceTemplate('value = \'unfinished dbt.ref("hidden")'), "");
});
