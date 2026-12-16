import assert from "node:assert/strict";
import test from "node:test";
import { setDbtWarningPolicy } from "../dist/core/warnings.js";
import {
  enforcedModelContract,
  hasEnforcedModelContract,
  prepareModelSqlForContract,
  renderContractTableSchema,
  validateModelContractConfiguration,
} from "../dist/core/model-contract.js";

function model(overrides = {}) {
  return {
    name: "orders",
    resourceType: "model",
    originalFilePath: "models/orders.sql",
    config: { contract: { enforced: true }, materialized: "table" },
    columns: [
      { name: "id", dataType: "integer" },
      { name: "label", dataType: "string" },
    ],
    constraints: [],
    ...overrides,
  };
}

function adapter(overrides = {}) {
  return {
    type: "duckdb",
    quote: (value) => `"${value.replaceAll('"', '""')}"`,
    renderRelation: (relation) => [relation.database, relation.schema, relation.identifier].filter(Boolean).join("."),
    getColumnsInQuery: async () => [
      { name: "id", type: "integer" },
      { name: "label", type: "varchar" },
    ],
    relationExists: async () => false,
    getColumnsInRelation: async () => [],
    getModelConstraintSupport: () => "enforced",
    ...overrides,
  };
}

const relation = { database: "analytics", schema: "main", identifier: "orders" };

test("detects and extracts enforced model contract declarations", () => {
  assert.equal(hasEnforcedModelContract({}), false);
  assert.equal(hasEnforcedModelContract({ contract: null }), false);
  assert.equal(hasEnforcedModelContract({ contract: [] }), false);
  assert.equal(hasEnforcedModelContract({ contract: { enforced: true } }), true);

  const source = model({
    config: { contract: { enforced: true, alias_types: false } },
    constraints: [{ type: "primary_key", columns: ["id"] }],
    columns: [{ name: "id", dataType: "BIGINT", constraints: [{ type: "not_null" }] }],
  });
  assert.deepEqual(enforcedModelContract(source), {
    aliasTypes: false,
    columns: [{ name: "id", dataType: "BIGINT", constraints: [{ type: "not_null" }] }],
    constraints: [{ type: "primary_key", columns: ["id"] }],
  });
  assert.equal(enforcedModelContract(model({ config: { contract: { enforced: false } } })), undefined);
});

test("validates contract enforcement, materializations, ClickHouse settings, and incremental policy", () => {
  const plain = model({ config: {} });
  assert.doesNotThrow(() => validateModelContractConfiguration(plain, "table", "duckdb"));
  assert.throws(
    () => validateModelContractConfiguration(model({ config: {}, constraints: [{ type: "check" }] }), "table", "duckdb"),
    (error) => error.code === "INVALID_MODEL_CONTRACT",
  );
  assert.throws(
    () => validateModelContractConfiguration(model({ config: {}, columns: [{ name: "id", dataType: "int", codec: "LZ4" }] }), "table", "clickhouse"),
    (error) => error.code === "INVALID_MODEL_CONTRACT",
  );

  for (const [materialized, type] of [
    ["table", "duckdb"],
    ["view", "duckdb"],
    ["incremental", "duckdb"],
    ["distributed_table", "clickhouse"],
    ["distributed_incremental", "clickhouse"],
    ["materialized_view", "clickhouse"],
    ["streaming_table", "databricks"],
    ["materialized_view", "databricks"],
  ]) {
    const config = materialized.includes("incremental") ? { on_schema_change: "fail" } : {};
    assert.doesNotThrow(() => validateModelContractConfiguration(model({ config: { contract: { enforced: true }, ...config } }), materialized, type));
  }
  assert.throws(
    () => validateModelContractConfiguration(model(), "table_function", "duckdb"),
    (error) => error.code === "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION",
  );
  assert.throws(
    () => validateModelContractConfiguration(model({ config: { contract: { enforced: true }, materialized: "incremental" } }), "incremental", "duckdb"),
    (error) => error.code === "INVALID_MODEL_CONTRACT",
  );
  for (const value of [" ", "\t"]) {
    assert.throws(
      () => validateModelContractConfiguration(model({ columns: [{ name: "id", dataType: "int", codec: value }] }), "table", "clickhouse"),
      /codec must be a non-empty expression/,
    );
    assert.throws(
      () => validateModelContractConfiguration(model({ columns: [{ name: "id", dataType: "int", ttl: value }] }), "table", "clickhouse"),
      /ttl must be a non-empty expression/,
    );
  }
});

test("validates contract columns and model-level constraint references", () => {
  const cases = [
    [model({ columns: [] }), "declares no columns", "INVALID_MODEL_CONTRACT"],
    [
      model({
        columns: [
          { name: "id", dataType: "int" },
          { name: "ID", dataType: "int" },
        ],
      }),
      /more than once/,
      "INVALID_MODEL_CONTRACT",
    ],
    [model({ columns: [{ name: "id", dataType: " " }] }), /missing data_type/, "INVALID_MODEL_CONTRACT"],
    [
      model({ columns: [{ name: "id", dataType: "int", constraints: [{ type: "primary_key" }, { type: "primary_key" }] }] }),
      /composite primary_key/,
      "INVALID_MODEL_CONSTRAINT",
    ],
    [model({ constraints: [{ type: "unique" }] }), /requires columns/, "INVALID_MODEL_CONSTRAINT"],
    [model({ constraints: [{ type: "check", columns: ["missing"] }] }), /unknown column/, "INVALID_MODEL_CONSTRAINT"],
    [model({ constraints: [{ type: "custom", columns: ["id", "ID"] }] }), /repeats column/, "INVALID_MODEL_CONSTRAINT"],
  ];
  for (const [candidate, message, code] of cases) {
    assert.throws(
      () => validateModelContractConfiguration(candidate, "table", "duckdb"),
      (error) => error.code === code && (typeof message === "string" ? error.message.includes(message) : message.test(error.message)),
    );
  }
  assert.doesNotThrow(() => validateModelContractConfiguration(model({ constraints: [{ type: "unique", columns: ["ID", "label"] }] }), "table", "duckdb"));
});

test("renders adapter type aliases, ClickHouse options, and BigQuery not-null constraints", () => {
  const postgres = adapter({ type: "postgres" });
  const schema = renderContractTableSchema(postgres, {
    aliasTypes: true,
    columns: [
      { name: "display", dataType: " string ", constraints: [{ type: "not_null" }] },
      { name: "count", dataType: "int" },
    ],
    constraints: [{ type: "unique", columns: ["display", "count"], name: "uq_orders" }],
  });
  assert.match(schema, /"display" text NOT NULL/);
  assert.match(schema, /"count" int/);
  assert.match(schema, /CONSTRAINT "uq_orders" UNIQUE \("display", "count"\)/);

  const clickhouse = renderContractTableSchema(adapter({ type: "clickhouse" }), {
    aliasTypes: true,
    columns: [{ name: "id", dataType: "int", codec: "ZSTD(3)", ttl: "created_at + INTERVAL 1 DAY" }],
  });
  assert.equal(clickhouse, '"id" int CODEC(ZSTD(3)) TTL created_at + INTERVAL 1 DAY');

  const bigquery = renderContractTableSchema(adapter({ type: "bigquery", getModelConstraintSupport: () => "enforced" }), {
    aliasTypes: false,
    columns: [
      { name: "id", dataType: "int" },
      { name: "email", dataType: "string" },
    ],
    constraints: [{ type: "not_null", columns: ["id", "email"] }],
  });
  assert.match(bigquery, /"id" int NOT NULL/);
  assert.match(bigquery, /"email" string NOT NULL/);
  assert.doesNotMatch(bigquery, /CHECK/);
});

test("renders supported constraints and rejects invalid constraint definitions", () => {
  const pg = adapter({ type: "postgres", getModelConstraintSupport: (type) => (type === "unique" ? "unenforced" : "enforced") });
  const sql = renderContractTableSchema(pg, {
    aliasTypes: false,
    columns: [
      { name: "id", dataType: "int", constraints: [{ type: "unique" }] },
      { name: "parent_id", dataType: "int", constraints: [{ type: "foreign_key", toRelation: relation, to_columns: ["id"] }] },
      { name: "active", dataType: "bool" },
    ],
    constraints: [
      { type: "not_null", columns: ["id", "active"] },
      { type: "primary_key", columns: ["id"], name: "pk_orders" },
      { type: "check", expression: "id > 0", warn_unenforced: false },
      { type: "custom", expression: "UNIQUE (active)", warn_unsupported: false },
    ],
  });
  assert.match(sql, /"id" int UNIQUE NOT ENFORCED/);
  assert.match(sql, /REFERENCES analytics\.main\.orders \("id"\)/);
  assert.match(sql, /CHECK \("id" IS NOT NULL AND "active" IS NOT NULL\)/);
  assert.match(sql, /PRIMARY KEY \("id"\)/);
  assert.match(sql, /CHECK \(id > 0\)/);
  assert.match(sql, /UNIQUE \(active\)/);

  const errors = [
    [{ type: "not_null", columns: [] }, "A model-level not_null constraint requires columns"],
    [{ type: "unique", columns: [] }, "A unique constraint requires columns"],
    [{ type: "foreign_key", columns: ["id"] }, "must resolve to a model or source relation"],
    [{ type: "foreign_key", columns: ["id", "active"], toRelation: relation, toColumns: ["id"] }, "same number of local and referenced columns"],
    [{ type: "check", expression: " " }, "requires an expression"],
    [{ type: "custom", expression: "" }, "requires an expression"],
    [{ type: "mystery" }, "is not supported by the duckdb adapter"],
  ];
  for (const [constraint, message] of errors) {
    assert.throws(
      () =>
        renderContractTableSchema(adapter(), {
          aliasTypes: true,
          columns: [{ name: "id", dataType: "int" }],
          constraints: [constraint],
        }),
      (error) => error.message.includes(message),
    );
  }
  assert.throws(
    () => renderContractTableSchema(adapter(), { aliasTypes: true, columns: [{ name: "id", dataType: "" }] }),
    (error) => error.code === "INVALID_MODEL_CONTRACT",
  );
  assert.throws(
    () =>
      renderContractTableSchema(adapter(), {
        aliasTypes: true,
        columns: [{ name: "id", dataType: "int", constraints: [{ type: "unique", columns: ["id"] }] }],
      }),
    (error) => error.code === "INVALID_MODEL_CONSTRAINT",
  );
});

test("renders composite model foreign keys in declared column order", () => {
  const sql = renderContractTableSchema(adapter({ type: "postgres" }), {
    aliasTypes: true,
    columns: [
      { name: "tenant_id", dataType: "integer" },
      { name: "customer_id", dataType: "integer" },
    ],
    constraints: [{ type: "foreign_key", columns: ["tenant_id", "customer_id"], toRelation: relation, toColumns: ["tenant_id", "id"] }],
  });
  assert.match(sql, /FOREIGN KEY \("tenant_id", "customer_id"\) REFERENCES analytics\.main\.orders \("tenant_id", "id"\)/);
});

test("projects validated query columns in declared order and preserves the SQL header", async () => {
  const candidate = model({
    columns: [
      { name: "LABEL", dataType: "string" },
      { name: "ID", dataType: "integer" },
    ],
  });
  let received;
  const sql = await prepareModelSqlForContract({
    adapter: adapter({
      getModelContractQuery: (materialized, query) => {
        assert.equal(materialized, "table");
        assert.equal(query, "select id, label from source;;; ");
        return query;
      },
      getColumnsInQuery: async (query, header) => {
        received = { query, header };
        return [
          { name: "id", type: "integer" },
          { name: "label", type: "varchar" },
        ];
      },
    }),
    node: candidate,
    relation,
    sql: "select id, label from source;;; ",
    sqlHeader: "-- header\n",
    materialized: "table",
  });
  assert.deepEqual(received, { query: "select id, label from source", header: "-- header\n" });
  assert.equal(sql, 'SELECT "label" AS "LABEL", "id" AS "ID" FROM (\nselect id, label from source\n) AS "__dbt_contract_source"');

  const passthrough = await prepareModelSqlForContract({ adapter: adapter(), node: model({ config: {} }), relation, sql: "select 1", materialized: "table" });
  assert.equal(passthrough, "select 1");
});

test("reports query shape and canonical type mismatches", async () => {
  const base = { node: model(), relation, sql: "select * from source", materialized: "table" };
  await assert.rejects(
    prepareModelSqlForContract({ ...base, adapter: adapter({ getColumnsInQuery: undefined }) }),
    (error) => error.code === "UNSUPPORTED_MODEL_CONTRACT_ADAPTER",
  );
  await assert.rejects(
    prepareModelSqlForContract({
      ...base,
      adapter: adapter({
        getColumnsInQuery: async () => [
          { name: "id", type: "integer" },
          { name: "ID", type: "integer" },
        ],
      }),
    }),
    (error) => error.code === "MODEL_CONTRACT_MISMATCH" && error.message.includes("duplicate column"),
  );
  await assert.rejects(
    prepareModelSqlForContract({
      ...base,
      adapter: adapter({
        getColumnsInQuery: async () => [
          { name: "id", type: "integer" },
          { name: "extra", type: "varchar" },
        ],
      }),
    }),
    (error) =>
      error.code === "MODEL_CONTRACT_MISMATCH" && error.message.includes("Missing columns: label") && error.message.includes("Unexpected columns: extra"),
  );
  await assert.rejects(
    prepareModelSqlForContract({
      ...base,
      adapter: adapter({
        type: "postgres",
        getColumnsInQuery: async () => [
          { name: "id", type: "text" },
          { name: "label", type: "varchar" },
        ],
      }),
    }),
    (error) => error.code === "MODEL_CONTRACT_MISMATCH" && error.message.includes("id: expected integer, got text"),
  );
  await assert.doesNotReject(
    prepareModelSqlForContract({
      ...base,
      node: model({
        config: { contract: { enforced: true, alias_types: true } },
        columns: [
          { name: "id", dataType: "string" },
          { name: "label", dataType: "string" },
        ],
      }),
      adapter: adapter({
        type: "postgres",
        getColumnsInQuery: async () => [
          { name: "id", type: "text" },
          { name: "label", type: "text" },
        ],
      }),
    }),
  );
});

test("checks existing incremental contract schemas and full refresh behavior", async () => {
  const candidate = model({
    config: { contract: { enforced: true }, materialized: "incremental", on_schema_change: "append_new_columns" },
    constraints: [{ type: "not_null", columns: ["new_column"] }],
    columns: [
      { name: "id", dataType: "integer" },
      { name: "new_column", dataType: "varchar" },
    ],
  });
  const base = { node: candidate, relation, sql: "select id, new_column", materialized: "incremental" };
  const sourceColumns = async () => [
    { name: "id", type: "integer" },
    { name: "new_column", type: "varchar" },
  ];
  await assert.rejects(
    prepareModelSqlForContract({
      ...base,
      adapter: adapter({ relationExists: async () => true, getColumnsInQuery: sourceColumns, supportsIncrementalContracts: false }),
    }),
    (error) => error.code === "UNSUPPORTED_MODEL_CONTRACT_ADAPTER",
  );
  await assert.rejects(
    prepareModelSqlForContract({
      ...base,
      adapter: adapter({
        relationExists: async () => true,
        getColumnsInQuery: sourceColumns,
        supportsIncrementalContracts: true,
        getColumnsInRelation: async () => [{ name: "id", type: "integer" }],
      }),
    }),
    (error) => error.code === "CONTRACT_CONSTRAINT_REQUIRES_FULL_REFRESH",
  );
  await assert.doesNotReject(
    prepareModelSqlForContract({
      ...base,
      node: model({ ...candidate, constraints: [], config: { ...candidate.config, on_schema_change: "append_new_columns" } }),
      adapter: adapter({
        relationExists: async () => true,
        getColumnsInQuery: sourceColumns,
        supportsIncrementalContracts: true,
        getColumnsInRelation: async () => [{ name: "id", type: "integer" }],
      }),
    }),
  );
  await assert.rejects(
    prepareModelSqlForContract({
      ...base,
      node: model({ ...candidate, constraints: [], config: { ...candidate.config, on_schema_change: "fail" } }),
      adapter: adapter({
        relationExists: async () => true,
        getColumnsInQuery: sourceColumns,
        supportsIncrementalContracts: true,
        getColumnsInRelation: async () => [
          { name: "id", type: "integer" },
          { name: "new_column", type: "integer" },
          { name: "extra", type: "integer" },
        ],
      }),
    }),
    (error) => error.code === "MODEL_CONTRACT_MISMATCH" && error.message.includes("Unexpected columns: extra"),
  );
  await assert.doesNotReject(
    prepareModelSqlForContract({
      ...base,
      fullRefresh: true,
      adapter: adapter({
        relationExists: async () => true,
        getColumnsInQuery: sourceColumns,
        supportsIncrementalContracts: false,
      }),
    }),
  );
});

test("reports incremental target type changes and missing columns independently", async () => {
  const base = {
    node: model({ config: { contract: { enforced: true }, on_schema_change: "fail" } }),
    relation,
    sql: "select id, label from source",
    materialized: "incremental",
  };
  for (const [target, message] of [
    [[{ name: "id", type: "integer" }], /Missing columns: label\. Unexpected columns: none\. Type differences: none/],
    [
      [
        { name: "id", type: "bigint" },
        { name: "label", type: "varchar" },
      ],
      /Missing columns: none\. Unexpected columns: none\. Type differences: id: target is bigint, query is integer/,
    ],
    [
      [
        { name: "id", type: "integer" },
        { name: "label", type: "varchar" },
        { name: "extra", type: "boolean" },
      ],
      /Unexpected columns: extra/,
    ],
  ]) {
    await assert.rejects(
      prepareModelSqlForContract({
        ...base,
        adapter: adapter({ relationExists: async () => true, supportsIncrementalContracts: true, getColumnsInRelation: async () => target }),
      }),
      (error) => error.code === "MODEL_CONTRACT_MISMATCH" && message.test(error.message),
    );
  }
});

test("renders constraints using adapter capability defaults and validates column storage options", () => {
  const fallback = adapter({ getModelConstraintSupport: undefined, supportsModelConstraints: true });
  const contract = {
    aliasTypes: false,
    columns: [{ name: "id", dataType: "integer", constraints: [{ type: "foreign_key", toRelation: relation }] }],
  };
  assert.match(renderContractTableSchema(fallback, contract), /REFERENCES analytics\.main\.orders/);
  assert.equal(renderContractTableSchema({ ...fallback, supportsModelConstraints: false }, contract), '"id" integer');
  for (const option of ["codec", "ttl"]) {
    assert.throws(
      () => renderContractTableSchema(adapter({ type: "clickhouse" }), { aliasTypes: true, columns: [{ name: "id", dataType: "int", [option]: " " }] }),
      { code: "INVALID_MODEL_CONTRACT" },
    );
  }
  const source = model({ columns: [{ name: "id", dataType: "int", codec: "ZSTD", ttl: "created_at + INTERVAL 1 DAY" }] });
  assert.deepEqual(enforcedModelContract(source).columns, source.columns);
});

test("matches warehouse type aliases in enforced contracts", async () => {
  for (const [type, declared, actual] of [
    ["exasol", "string", "VARCHAR(2000000)"],
    ["exasol", "integer", "DECIMAL(18, 0)"],
    ["exasol", "double", "DOUBLE PRECISION"],
    ["exasol", "timestamp without time zone", "TIMESTAMP"],
    ["postgres", "float", "DOUBLE PRECISION"],
    ["postgres", "timestamp with time zone", "TIMESTAMPTZ"],
    ["postgres", "character varying", "VARCHAR"],
    ["duckdb", "text", "VARCHAR"],
    ["duckdb", "float", "REAL"],
    ["duckdb", "double", "DOUBLE PRECISION"],
  ]) {
    const node = model({ columns: [{ name: "value", dataType: declared }] });
    const sql = await prepareModelSqlForContract({
      node,
      relation,
      materialized: "table",
      sql: "select value from source",
      adapter: adapter({ type, getColumnsInQuery: async () => [{ name: "value", type: actual }] }),
    });
    assert.match(sql, /AS "value"/, type + ": " + declared);
  }
  assert.equal(
    renderContractTableSchema(adapter({ type: "exasol" }), {
      aliasTypes: true,
      columns: [{ name: "value", dataType: "string" }],
    }),
    '"value" VARCHAR(2000000)',
  );
});

test("reports unsupported and unenforced constraints according to their warning settings", async (t) => {
  t.mock.method(console, "warn", () => {});
  const node = model({
    columns: [{ name: "id", dataType: "integer", constraints: [{ type: "unique", warn_unenforced: false }] }],
    constraints: [{ type: "check", expression: "id > 0", warn_unsupported: false }],
  });
  const sql = await prepareModelSqlForContract({
    node,
    relation,
    materialized: "table",
    sql: "select 1 as id",
    adapter: adapter({
      getModelConstraintSupport: (type) => (type === "unique" ? "unenforced" : "unsupported"),
      getColumnsInQuery: async () => [{ name: "id", type: "integer" }],
    }),
  });
  assert.match(sql, /SELECT "id" AS "id"/);
  assert.equal(renderContractTableSchema(adapter({ getModelConstraintSupport: () => "unsupported" }), enforcedModelContract(node)), '"id" integer');
});

test("promotes constraint support warnings when configured", async () => {
  const node = model({
    columns: [{ name: "id", dataType: "integer", constraints: [{ type: "unique" }] }],
  });
  const previous = setDbtWarningPolicy({ warnError: true });
  try {
    for (const support of ["unsupported", "unenforced"]) {
      await assert.rejects(
        prepareModelSqlForContract({
          node,
          relation,
          materialized: "table",
          sql: "select 1 as id",
          adapter: adapter({ getModelConstraintSupport: () => support }),
        }),
        (error) => error.code === "DBT_WARNING_AS_ERROR" && error.message.includes("unique"),
      );
    }
  } finally {
    setDbtWarningPolicy(previous);
  }
});
