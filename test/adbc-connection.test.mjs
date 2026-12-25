import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tableFromArrays } from "arrow-typescript";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

const table = () => tableFromArrays({ id: [1, 2], label: ["a", "b"] });

test("executes Lake Compute statements and closes readers after failures", async () => {
  const adapter = new AdbcAdapter("lakecompute");
  const calls = [];
  let fail = false;
  const connection = {
    async query() {
      throw new Error("Unexpected direct query");
    },
    async execute() {
      throw new Error("Unexpected direct execution");
    },
    async createStatement() {
      return {
        async setSqlQuery(sql) {
          calls.push(["sql", sql]);
        },
        async bind(params) {
          calls.push(["bind", params]);
        },
        async executeQuery() {
          const data = table();
          return {
            schema: data.schema,
            async *[Symbol.asyncIterator]() {
              if (fail) throw new Error("reader failed");
              yield* data.batches;
            },
            cancel() {
              calls.push(["cancel"]);
            },
          };
        },
        async executeUpdate() {
          return 4;
        },
        async close() {
          calls.push(["close"]);
        },
      };
    },
  };
  adapter.defaultConnection = connection;
  adapter.setQueryCommentRuntime({ decorate: (sql) => "/* lake */ " + sql });
  const result = await adapter.execute("SELECT id, label", { fetch: true });
  assert.deepEqual(result.rows, [
    [1, "a"],
    [2, "b"],
  ]);
  assert.deepEqual(calls.splice(0), [["sql", "/* lake */ SELECT id, label"], ["close"]]);
  assert.equal((await adapter.execute("UPDATE orders")).rowCount, 4);
  assert.deepEqual(calls.splice(0), [["sql", "/* lake */ UPDATE orders"], ["close"]]);
  fail = true;
  await assert.rejects(adapter.execute("SELECT bad", { fetch: true }), /reader failed/);
  assert.deepEqual(calls, [["sql", "/* lake */ SELECT bad"], ["cancel"], ["close"]]);
});

test("binds Lake Compute parameters and preserves errors when cleanup fails", async () => {
  const adapter = new AdbcAdapter("lakecompute");
  const params = table();
  const failure = new Error("query failed");
  const calls = [];
  const connection = {
    async query() {
      throw new Error("Unexpected direct query");
    },
    async execute() {
      throw new Error("Unexpected direct execution");
    },
    async createStatement() {
      return {
        async setSqlQuery(sql) {
          calls.push(sql);
        },
        async bind(value) {
          assert.equal(value, params);
          calls.push("bind");
        },
        async executeQuery() {
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  throw failure;
                },
              };
            },
            async cancel() {
              calls.push("cancel");
              throw new Error("cancel failed");
            },
          };
        },
        async executeUpdate() {
          return 2;
        },
        async close() {
          calls.push("close");
          throw new Error("close failed");
        },
      };
    },
  };
  adapter.defaultConnection = connection;
  adapter.setQueryCommentRuntime({ decorate: (sql) => sql });
  await assert.rejects(connection.query("SELECT ?", params), (error) => error === failure);
  assert.deepEqual(calls.splice(0), ["SELECT ?", "bind", "cancel", "close"]);
  assert.equal(await connection.execute("UPDATE orders SET id = ?", params), 2);
  assert.deepEqual(calls, ["UPDATE orders SET id = ?", "bind", "close"]);
});

class Connection {
  calls = [];
  closed = false;
  async query(sql) {
    this.calls.push(["query", sql]);
    return table();
  }
  async execute(sql) {
    this.calls.push(["execute", sql]);
    return 3;
  }
  async getTableSchema(options) {
    this.calls.push(["schema", options]);
    return table().schema;
  }
  async close() {
    this.closed = true;
  }
}

function connected(type, connection = new Connection()) {
  const adapter = new AdbcAdapter(type);
  adapter.profile = { database: "warehouse", schema: "sales", threads: 3, target: {} };
  adapter.configureNodeConcurrency(adapter.profile);
  adapter.defaultConnection = connection;
  adapter.setQueryCommentRuntime({
    decorate: (sql) => "/* query */ " + sql,
    trackAdapterQuery: async (_sql, run) => run(),
  });
  return { adapter, connection };
}

test("executes and inspects queries through the ADBC connection", async () => {
  const { adapter, connection } = connected("trino");
  const result = await adapter.execute("SELECT id, label", { fetch: true });
  assert.deepEqual(result.columns, ["id", "label"]);
  assert.deepEqual(result.rows, [
    [1, "a"],
    [2, "b"],
  ]);
  assert.deepEqual(await adapter.execute("INSERT INTO orders VALUES (1)"), { columns: [], rows: [], rowCount: 3 });
  const columns = await adapter.getColumnsInRelation({ schema: "sales", identifier: "orders" });
  assert.deepEqual(
    columns.map((column) => column.name),
    ["id", "label"],
  );
  assert.deepEqual(connection.calls.at(-1), ["schema", { catalog: "warehouse", dbSchema: "sales", tableName: "orders" }]);
  const queryColumns = await adapter.getColumnsInQuery("SELECT id, label;");
  assert.deepEqual(
    queryColumns.map((column) => column.name),
    ["id", "label"],
  );
  assert.match(connection.calls.at(-1)[1], /SELECT \* FROM \(SELECT id, label\) AS __dbt_columns LIMIT 0/);
  assert.match(connection.calls[0][1], /^\/\* query \*\//);
  await assert.rejects(adapter.getColumnsInQuery(";"), (error) => error.code === "EMPTY_MODEL");
  await adapter.close();
  assert.equal(connection.closed, true);
  await assert.rejects(adapter.execute("SELECT 1"), (error) => error.code === "ADAPTER_NOT_CONNECTED");
});

test("reads Exasol column metadata and uses its query alias syntax", async () => {
  const { adapter, connection } = connected("exasol");
  const statements = [];
  adapter.execute = async (sql) => {
    statements.push(sql);
    return {
      columns: [],
      rows: [
        ["ID", "DECIMAL(18,0)"],
        [null, "VARCHAR"],
        ["STATUS", null],
      ],
      rowCount: 3,
    };
  };
  try {
    assert.deepEqual(await adapter.getColumnsInRelation({ schema: "SALES", identifier: "ORDERS" }), [{ name: "ID", type: "DECIMAL(18,0)" }]);
    assert.match(statements[0], /sys\.exa_all_columns/);
    assert.match(statements[0], /ORDER BY column_ordinal_position/);
    const columns = await adapter.getColumnsInQuery("SELECT id, label FROM orders;");
    assert.deepEqual(
      columns.map((column) => column.name),
      ["id", "label"],
    );
    assert.match(connection.calls.at(-1)[1], /SELECT \* FROM \(SELECT id, label FROM orders\) dbt_columns WHERE FALSE LIMIT 0/);
  } finally {
    await adapter.close();
  }
});

test("executes separately terminated SQL headers before inspecting Exasol queries", async () => {
  for (const type of ["exasol", "snowflake"]) {
    const { adapter, connection } = connected(type);
    try {
      const columns = await adapter.getColumnsInQuery("SELECT id FROM orders;", "ALTER SESSION SET TIME_ZONE = 'UTC';");
      assert.deepEqual(
        columns.map((column) => column.name),
        ["id", "label"],
      );
      if (type === "exasol") {
        assert.deepEqual(connection.calls[0], ["execute", "/* query */ ALTER SESSION SET TIME_ZONE = 'UTC'"]);
        assert.deepEqual(connection.calls[1], ["query", "/* query */ \nSELECT * FROM (SELECT id FROM orders) dbt_columns WHERE FALSE LIMIT 0"]);
      } else {
        assert.deepEqual(connection.calls, [
          ["query", "/* query */ ALTER SESSION SET TIME_ZONE = 'UTC';\n\nSELECT * FROM (SELECT id FROM orders) AS __dbt_columns LIMIT 0"],
        ]);
      }
    } finally {
      await adapter.close();
    }
  }
});

test("isolates concurrent warehouse connections and closes them after failures", async () => {
  const { adapter, connection } = connected("snowflake");
  const extra = [];
  let databaseClosed = false;
  adapter.database = {
    async connect() {
      const next = new Connection();
      extra.push(next);
      return next;
    },
    async close() {
      databaseClosed = true;
    },
  };
  assert.equal(adapter.maxConcurrentNodes, 1);
  assert.equal(adapter.maxConcurrentNodeLimit, 3);
  const values = await Promise.all(
    [1, 2].map((value) =>
      adapter.withExecutionContext(async () => {
        await adapter.withExecutionContext(() => adapter.execute("SELECT " + value));
        return value;
      }),
    ),
  );
  assert.deepEqual(values, [1, 2]);
  assert.equal(extra.length, 2);
  assert.ok(extra.every((entry) => entry.closed && entry.calls.length === 1));
  await assert.rejects(
    adapter.withMicrobatchExecutionContext(async () => {
      throw new Error("failed");
    }),
    /failed/,
  );
  assert.equal(extra[2].closed, true);
  assert.equal(connection.closed, false);
  await adapter.close();
  assert.equal(connection.closed, true);
  assert.equal(databaseClosed, true);
});

test("handles transactions, interruption and unsupported execution contexts", async () => {
  const { adapter, connection } = connected("redshift");
  await adapter.beginTransaction();
  await adapter.rollbackTransaction();
  await adapter.beginTransaction();
  await adapter.commitTransaction();
  assert.deepEqual(
    connection.calls.map((call) => call[1].replace("/* query */ ", "")),
    ["BEGIN TRANSACTION", "ROLLBACK", "BEGIN TRANSACTION", "COMMIT"],
  );
  assert.equal(await adapter.cancelActiveQuery(), false);
  await assert.rejects(adapter.execute("SELECT 1"), (error) => error.code === "COMMAND_INTERRUPTED");
  await adapter.close();
  const clickhouse = connected("clickhouse");
  await clickhouse.adapter.beginTransaction();
  await clickhouse.adapter.commitTransaction();
  await clickhouse.adapter.rollbackTransaction();
  assert.equal(clickhouse.connection.calls.length, 0);
  assert.equal(await clickhouse.adapter.withExecutionContext(async () => 42), 42);
  await clickhouse.adapter.close();
  await assert.rejects(
    new AdbcAdapter("snowflake").withExecutionContext(async () => 1),
    (error) => error.code === "ADAPTER_NOT_CONNECTED",
  );
});

test("loads seeds in batches with explicit types, nulls and empty mode", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-adbc-seed-"));
  const { adapter, connection } = connected("trino");
  try {
    const filePath = path.join(root, "seed.csv");
    await writeFile(filePath, "id,active,label\n1,true,hello\n2,false,NA\n3,true,O'Brien\n");
    adapter.getRelationMetadata = async () => null;
    const relation = { schema: "sales", identifier: "seed" };
    const config = { column_types: { id: "BIGINT", active: "BOOLEAN", label: "VARCHAR" }, null_values: ["NA"] };
    await adapter.loadSeed({ relation, filePath, config });
    const statements = connection.calls.filter(([kind]) => kind === "execute").map(([, sql]) => sql);
    assert.ok(statements.some((sql) => /CREATE TABLE .*"id" BIGINT/.test(sql)));
    assert.ok(statements.some((sql) => /VALUES \(1, true, 'hello'\), \(2, false, NULL\), \(3, true, 'O''Brien'\)/.test(sql)));
    connection.calls.length = 0;
    await adapter.loadSeed({ relation, filePath, config, empty: true });
    assert.ok(!connection.calls.some(([, sql]) => typeof sql === "string" && sql.includes("INSERT INTO")));
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("applies quoting policies and handles column schema fallback", async () => {
  const { adapter, connection } = connected("snowflake");
  adapter.setProjectQuotingPolicy({ database: false, schema: true, identifier: false });
  assert.equal(adapter.renderRelation({ database: "warehouse", schema: "sales", identifier: "orders" }), 'warehouse."sales".orders');
  connection.getTableSchema = async () => {
    throw new Error("metadata unavailable");
  };
  const columns = await adapter.getColumnsInRelation({ schema: "sales", identifier: "orders" });
  assert.deepEqual(
    columns.map((column) => column.name),
    ["id", "label"],
  );
  assert.match(connection.calls.at(-1)[1], /SELECT \* FROM .* LIMIT 0/);
  await adapter.close();
});

test("reports warehouse capabilities, quoting, and concurrency limits", () => {
  for (const [type, constraints, autoBegin, microbatch] of [
    ["bigquery", ["enforced", "unenforced", "unenforced"], false, true],
    ["exasol", ["enforced", "enforced", "enforced"], true, false],
    ["trino", ["enforced", "unsupported", "unsupported"], true, false],
    ["athena", ["unsupported", "unsupported", "unsupported"], false, false],
    ["snowflake", ["unsupported", "unsupported", "unsupported"], false, true],
    ["redshift", ["unsupported", "unsupported", "unsupported"], true, false],
  ]) {
    const adapter = new AdbcAdapter(type);
    adapter.profile = { database: "warehouse", schema: "sales", threads: 3, target: {} };
    adapter.configureNodeConcurrency(adapter.profile);
    adapter.setProjectFlags({ flag: true }, { setting: true });
    assert.deepEqual(
      ["not_null", "primary_key", "foreign_key"].map((kind) => adapter.getModelConstraintSupport(kind)),
      constraints,
      type,
    );
    assert.equal(adapter.getModelConstraintSupport("check"), "unsupported");
    assert.equal(adapter.supportsModelConstraints, constraints[0] === "enforced");
    assert.equal(adapter.autoBeginTransactions, autoBegin, type);
    assert.equal(adapter.supportsMicrobatchConcurrency, microbatch, type);
    assert.equal(adapter.maxConcurrentMicrobatches, microbatch ? 3 : 1, type);
    assert.ok(adapter.maxConcurrentNodes >= 1);
    adapter.setProjectQuotingPolicy({ database: false, schema: false, identifier: false });
    if (type === "exasol") {
      adapter.exasolReservedWords.add("SELECT");
      assert.equal(adapter.renderRelation({ schema: "sales", identifier: "SELECT" }), 'sales."SELECT"');
    }
  }
});

test("uses available parallelism and adaptive limits when threads are unset or zero", (t) => {
  t.mock.method(os, "availableParallelism", () => 4);
  const unconfigured = new AdbcAdapter("bigquery");
  assert.equal(unconfigured.maxConcurrentNodeLimit, 4);
  assert.equal(unconfigured.maxConcurrentMicrobatches, 1);
  for (const [type, nodeLimit, microbatchLimit] of [
    ["bigquery", 48, 4],
    ["snowflake", 48, 4],
    ["redshift", 48, 1],
    ["trino", 1, 1],
  ]) {
    const adapter = new AdbcAdapter(type);
    adapter.profile = { threads: 0, target: {} };
    adapter.configureNodeConcurrency(adapter.profile);
    assert.equal(adapter.maxConcurrentNodeLimit, nodeLimit, type);
    assert.equal(adapter.maxConcurrentMicrobatches, microbatchLimit, type);
    assert.equal(adapter.maxConcurrentNodes, 1, type);
  }
});

test("expands only compatible ADBC target columns", async (t) => {
  for (const type of ["bigquery", "snowflake", "clickhouse", "exasol", "trino"]) {
    const adapter = new AdbcAdapter(type);
    const statements = [];
    t.mock.method(adapter, "getColumnsInRelation", async (relation) =>
      relation.identifier === "source"
        ? [
            { name: "name", type: "VARCHAR(50)" },
            { name: "amount", type: "DECIMAL(12, 4)" },
            { name: "extra", type: "INT" },
          ]
        : [
            { name: "name", type: "VARCHAR(10)" },
            { name: "amount", type: "DECIMAL(8, 2)" },
            { name: "missing", type: "INT" },
          ],
    );
    t.mock.method(adapter, "execute", async (sql) => {
      statements.push(sql);
      return { columns: [], rows: [], rowCount: 0 };
    });
    await adapter.expandTargetColumnTypes({ identifier: "source" }, { schema: "sales", identifier: "target" });
    assert.equal(statements.length, 2, type);
    assert.ok(
      statements.some((sql) => /varchar\(50\)/i.test(sql)),
      type,
    );
    assert.ok(
      statements.some((sql) => /decimal\(12,\s*4\)/i.test(sql)),
      type,
    );
    assert.ok(
      statements.every((sql) => !sql.includes("missing") && !sql.includes("extra")),
      type,
    );
  }
});

test("adjusts warehouse concurrency after successful work and backpressure", async () => {
  const { adapter } = connected("snowflake");
  const opened = [];
  adapter.database = {
    async connect() {
      const connection = new Connection();
      opened.push(connection);
      return connection;
    },
  };
  assert.equal(adapter.maxConcurrentNodes, 1);
  assert.equal(adapter.maxConcurrentNodeLimit, 3);
  for (const expected of [2, 2, 3, 3, 3]) {
    await adapter.withExecutionContext(async () => {
      const current = adapter.connection;
      await adapter.withExecutionContext(async () => assert.equal(adapter.connection, current));
    });
    assert.equal(adapter.maxConcurrentNodes, expected);
  }
  await assert.rejects(
    adapter.withExecutionContext(async () => {
      throw new Error("HTTP 429 rate limit");
    }),
    /rate limit/,
  );
  assert.equal(adapter.maxConcurrentNodes, 1);
  assert.ok(opened.every((connection) => connection.closed));
  assert.equal(opened.length, 6);
  await adapter.withMicrobatchExecutionContext(async () => {});
  assert.equal(adapter.maxConcurrentNodes, 2);
});

test("keeps fixed concurrency and closes connections after failed work", async () => {
  const { adapter } = connected("redshift");
  const connections = [];
  adapter.database = {
    async connect() {
      const connection = new Connection();
      connections.push(connection);
      return connection;
    },
  };
  assert.equal(adapter.maxConcurrentNodes, 3);
  await assert.rejects(
    adapter.withExecutionContext(async () => Promise.reject(new Error("query failed"))),
    /query failed/,
  );
  assert.equal(adapter.maxConcurrentNodes, 3);
  assert.equal(connections[0].closed, true);
  let ran = false;
  await adapter.withMicrobatchExecutionContext(async () => {
    ran = true;
  });
  assert.equal(ran, true);
  assert.equal(connections.length, 1);
});

test("records connection backpressure even when a retry succeeds", async () => {
  const { adapter } = connected("snowflake");
  adapter.profile.target = { connect_retries: 1, connect_timeout: "0ms" };
  const opened = [];
  let attempts = 0;
  adapter.database = {
    async connect() {
      if (++attempts === 1) throw new Error("HTTP 503 connection reset");
      const connection = new Connection();
      opened.push(connection);
      return connection;
    },
  };
  for (let index = 0; index < 4; index++) await adapter.withExecutionContext(async () => {});
  assert.equal(adapter.maxConcurrentNodes, 3);
  attempts = 0;
  await adapter.withExecutionContext(() => adapter.execute("SELECT id", { fetch: true }));
  assert.equal(attempts, 2);
  assert.equal(adapter.maxConcurrentNodes, 1);
  assert.ok(opened.every((connection) => connection.closed));
});

test("reduces concurrency once when a query failure reaches the execution context", async () => {
  const { adapter } = connected("snowflake");
  adapter.profile.threads = 8;
  adapter.configureNodeConcurrency(adapter.profile);
  const opened = [];
  let fail = false;
  adapter.database = {
    async connect() {
      const connection = new Connection();
      if (fail) {
        connection.query = async () => {
          throw new Error("HTTP 429 rate limit");
        };
      }
      opened.push(connection);
      return connection;
    },
  };
  for (let index = 0; index < 28; index++) await adapter.withExecutionContext(async () => {});
  assert.equal(adapter.maxConcurrentNodes, 8);
  fail = true;
  await assert.rejects(
    adapter.withExecutionContext(() => adapter.execute("SELECT id", { fetch: true })),
    /rate limit/,
  );
  assert.equal(adapter.maxConcurrentNodes, 4);
  assert.ok(opened.every((connection) => connection.closed));
});

test("retries Redshift queries outside transactions and leaves failed transactions to roll back", async (t) => {
  t.mock.method(globalThis, "setTimeout", (callback) => {
    queueMicrotask(callback);
    return 0;
  });
  const adapter = new AdbcAdapter("redshift");
  adapter.profile = { target: { retries: 1 }, threads: 3 };
  adapter.configureNodeConcurrency(adapter.profile);
  const connection = new Connection();
  adapter.defaultConnection = connection;
  const failure = new Error("conflict with concurrent transaction");
  let attempts = 0;
  connection.query = async () => {
    if ([1, 3, 4].includes(++attempts)) throw failure;
    return table();
  };
  adapter.setQueryCommentRuntime({ decorate: (sql) => sql });
  assert.equal((await adapter.execute("SELECT id", { fetch: true })).rowCount, 2);
  assert.equal(attempts, 2);
  await adapter.beginTransaction();
  await assert.rejects(adapter.execute("SELECT id", { fetch: true }), (error) => error === failure);
  assert.equal(attempts, 3);
  await adapter.rollbackTransaction();
  assert.equal((await adapter.execute("SELECT id", { fetch: true })).rowCount, 2);
  assert.equal(attempts, 5);
});
