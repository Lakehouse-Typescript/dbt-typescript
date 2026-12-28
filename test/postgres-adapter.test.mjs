import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { Client, Pool } from "pg";
import { PostgresAdapter } from "../dist/adapter/postgres/postgres-adapter.js";

test("reports disconnected PostgreSQL operations and allows idle transaction cleanup", async () => {
  const adapter = new PostgresAdapter();
  await assert.rejects(adapter.execute("SELECT 1"), { code: "ADAPTER_NOT_CONNECTED" });
  await assert.rejects(adapter.createSchema("sales"), { code: "ADAPTER_NOT_CONNECTED" });
  await assert.rejects(adapter.beginTransaction(), { code: "ADAPTER_NOT_CONNECTED" });
  await adapter.commitTransaction();
  await adapter.rollbackTransaction();
  await adapter.close();
});

test("renders PostgreSQL relations using the project quoting policy", () => {
  const adapter = new PostgresAdapter();
  const relation = { schema: "analytics", identifier: 'order"lines' };
  assert.equal(adapter.renderRelation(relation), '"analytics"."order""lines"');
  adapter.setProjectQuotingPolicy({ schema: false, identifier: null });
  assert.equal(adapter.renderRelation(relation), 'analytics."order""lines"');
  adapter.setProjectQuotingPolicy({ schema: true, identifier: false });
  assert.equal(adapter.renderRelation({ schema: "analytics", identifier: "orders" }), '"analytics".orders');
  assert.equal(adapter.renderRelation({ identifier: "orders" }), "orders");
  assert.throws(() => adapter.renderRelation({ schema: "", identifier: "" }), { code: "INVALID_RELATION" });
});

test("returns the final PostgreSQL result for multi-statement queries", async (t) => {
  const results = [
    [
      { fields: [], rows: [], rowCount: 0 },
      { fields: [{ name: "id", dataTypeID: 23 }], rows: [[7]], rowCount: null },
    ],
    [],
    { fields: [{ name: "id", dataTypeID: 23 }], rows: [{ id: 7 }], rowCount: 1 },
  ];
  t.mock.method(Pool.prototype, "query", async (sql) => {
    if (sql === "SELECT 1") return { rows: [] };
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }] };
    return results.shift();
  });
  const adapter = new PostgresAdapter();
  try {
    await adapter.connect(postgresProfile());
    assert.deepEqual(await adapter.execute("select 1; select 7 as id", { fetch: true }), {
      columns: ["id"],
      columnTypes: ["INTEGER"],
      rows: [[7]],
      rowCount: 1,
    });
    assert.deepEqual(await adapter.execute(""), { columns: [], rows: [], rowCount: 0 });
    assert.deepEqual(await adapter.execute("select 7 as id"), { columns: ["id"], columnTypes: ["INTEGER"], rows: [], rowCount: 1 });
  } finally {
    await adapter.close();
  }
});

test("decorates and tracks PostgreSQL client queries across driver response styles", async (t) => {
  const calls = [];
  const tracked = [];
  const failures = [];
  const client = {
    query(query, ...args) {
      calls.push(query);
      const sql = typeof query === "string" ? query : query.text;
      const callback = args.find((arg) => typeof arg === "function");
      if (sql.includes("throw")) throw new Error("driver threw");
      if (callback) {
        callback(sql.includes("fail") ? new Error("callback failed") : null, { rows: [] });
        return undefined;
      }
      if (sql.includes("sync")) return { rows: [] };
      if (sql.includes("reject")) return Promise.reject(new Error("promise failed"));
      return Promise.resolve({ rows: [], fields: [], rowCount: 0 });
    },
    release() {},
  };
  t.mock.method(Pool.prototype, "query", async () => ({ rows: [{ server_version_num: "160000" }] }));
  t.mock.method(Pool.prototype, "connect", async () => client);
  const adapter = new PostgresAdapter();
  adapter.setQueryCommentRuntime({
    decorate: (sql) => `/* context */ ${sql}`,
    async trackAdapterQuery(sql, execute) {
      tracked.push(sql);
      try {
        return await execute();
      } catch (error) {
        failures.push(error.message);
        throw error;
      }
    },
  });
  try {
    await adapter.connect(postgresProfile());
    await adapter.beginTransaction();
    const callbackResults = [];
    client.query({ text: "select callback", values: [1] }, (error, result) => callbackResults.push([error, result]));
    client.query("select callback fail", (error) => callbackResults.push(error.message));
    assert.deepEqual(callbackResults, [[null, { rows: [] }], "callback failed"]);
    assert.deepEqual(calls[1], { text: "/* context */ select callback", values: [1] });
    assert.throws(() => client.query("select throw", () => {}), /driver threw/);
    assert.throws(() => client.query("select throw"), /driver threw/);
    assert.deepEqual(client.query("select sync"), { rows: [] });
    await assert.rejects(client.query("select reject"), /promise failed/);
    await adapter.execute("select successful");
    assert.equal(await adapter.cancelActiveQuery(), false);
    let interrupted;
    client.query("select interrupted", (error) => {
      interrupted = error;
    });
    assert.equal(interrupted.code, "COMMAND_INTERRUPTED");
    await assert.rejects(client.query("select interrupted"), { code: "COMMAND_INTERRUPTED" });
    await adapter.rollbackTransaction().catch(() => {});
  } finally {
    await adapter.close();
  }
  assert.ok(tracked.includes("select callback"));
  assert.ok(tracked.includes("select successful"));
  assert.deepEqual(failures.sort(), ["callback failed", "driver threw", "promise failed"].sort());
});

function postgresProfile() {
  return {
    profileName: "test",
    targetName: "dev",
    adapterType: "postgres",
    schema: "public",
    threads: 1,
    credentials: {},
    target: { type: "postgres", sslmode: "disable", host: "localhost", user: "dbt", password: "secret", dbname: "analytics", retries: 0 },
  };
}

test("uses profile and public schema fallbacks for PostgreSQL functions and ephemeral models", async (t) => {
  const statements = [];
  t.mock.method(Pool.prototype, "query", async (sql) => {
    statements.push(sql);
    if (sql === "SELECT 1") return { rows: [] };
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }] };
    return { rows: [] };
  });
  const metadata = {
    language: "sql",
    type: "scalar",
    arguments: [{ name: "value", dataType: "integer" }],
    returns: { dataType: "integer" },
  };

  for (const [profileSchema, expectedSchema] of [
    ["analytics", "analytics"],
    [undefined, "public"],
  ]) {
    const profile = postgresProfile();
    profile.schema = profileSchema;
    const adapter = new PostgresAdapter();
    try {
      await adapter.connect(profile);
      await adapter.createFunction({ relation: { identifier: "double_value" }, body: "value * 2", metadata });
      await adapter.createModel({ relation: { identifier: "temporary_model" }, sql: "select 1", materialized: "ephemeral" });
      assert.ok(statements.includes(`CREATE SCHEMA IF NOT EXISTS "${expectedSchema}"`));
      assert.ok(statements.some((sql) => sql.startsWith('CREATE OR REPLACE FUNCTION "double_value"')));
      assert.ok(!statements.some((sql) => sql.includes('"temporary_model"')));
    } finally {
      await adapter.close();
    }
    statements.length = 0;
  }
});

test("configures PostgreSQL TLS certificates and connection session settings", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-postgres-tls-"));
  const configs = [];
  let requestedMode;
  t.mock.method(Pool.prototype, "query", async function () {
    configs.push(this.options);
    if (requestedMode === "allow" && this.options.ssl === false) throw new Error("no encryption");
    return { rows: [{ server_version_num: "160000" }] };
  });
  try {
    const certificates = ["root.pem", "client.key", "client.pem"].map((file) => path.join(root, file));
    for (const [index, file] of certificates.entries()) await writeFile(file, `certificate ${index}`);
    for (const mode of ["verify-ca", "verify-full", "require", "allow", "prefer"]) {
      requestedMode = mode;
      const profile = postgresProfile();
      profile.target = {
        ...profile.target,
        sslmode: mode,
        sslrootcert: certificates[0],
        sslkey: certificates[1],
        sslcert: certificates[2],
        role: 'analytics"reader',
        search_path: "analytics,public",
        application_name: "dbt-tests",
        keepalives_idle: 15,
        connect_timeout: 4,
        port: "5433",
      };
      const adapter = new PostgresAdapter();
      try {
        await adapter.connect(profile);
        const config = configs.at(-1);
        const ssl = config.ssl;
        assert.equal(ssl.rejectUnauthorized, mode.startsWith("verify-"));
        assert.deepEqual(
          [ssl.ca, ssl.key, ssl.cert].map((value) => value.toString()),
          ["certificate 0", "certificate 1", "certificate 2"],
        );
        assert.equal(config.port, 5433);
        assert.equal(config.connectionTimeoutMillis, 4000);
        assert.equal(config.keepAliveInitialDelayMillis, 15000);
        assert.equal(config.application_name, "dbt-tests");
        const queries = [];
        await config.onConnect({ query: async (...args) => queries.push(args) });
        assert.deepEqual(queries, [['SET ROLE "analytics""reader"'], ["SELECT set_config('search_path', $1, false)", ["analytics,public"]]]);
        assert.equal(await adapter.withExecutionContext(() => adapter.withExecutionContext(async () => 42)), 42);
      } finally {
        await adapter.close();
      }
    }
    for (const port of [0, 65536, "invalid", 1.5]) {
      const profile = postgresProfile();
      profile.target.port = port;
      await assert.rejects(new PostgresAdapter().connect(profile), { code: "INVALID_PROFILE" });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves PostgreSQL connection aliases and timeout defaults", async (t) => {
  const configs = [];
  t.mock.method(Pool.prototype, "query", async function () {
    configs.push(this.options);
    return { rows: [{ server_version_num: "160000" }] };
  });
  const cases = [
    {
      target: { username: "user03", database: "target_db", connect_timeout: "invalid" },
      database: "profile_db",
      expected: { user: "user03", database: "target_db", connectionTimeoutMillis: 10_000 },
    },
    {
      target: { sslmode: "disable", connect_timeout: -1 },
      database: "profile_db",
      expected: { database: "profile_db", connectionTimeoutMillis: 10_000 },
    },
    {
      target: { sslmode: "disable", user: "primary", username: "secondary", dbname: "first", database: "second", connect_timeout: 0 },
      database: "profile_db",
      expected: { user: "primary", database: "first", connectionTimeoutMillis: 0 },
    },
  ];
  for (const scenario of cases) {
    const adapter = new PostgresAdapter();
    try {
      await adapter.connect({ ...postgresProfile(), target: scenario.target, database: scenario.database });
      const config = configs.at(-1);
      for (const [key, value] of Object.entries(scenario.expected)) assert.equal(config[key], value, key);
      assert.deepEqual(config.ssl, scenario.target.sslmode === "disable" ? false : { rejectUnauthorized: false });
    } finally {
      await adapter.close();
    }
  }
});

test("retries transient PostgreSQL connections and reports permanent failures", async (t) => {
  let attempts = 0;
  t.mock.method(Pool.prototype, "query", async (sql) => {
    if (sql === "SELECT 1" && ++attempts === 1) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    return { rows: [{ server_version_num: "160000" }], fields: [], rowCount: 1 };
  });
  const adapter = new PostgresAdapter();
  try {
    const profile = postgresProfile();
    profile.target.retries = 1;
    await adapter.connect(profile);
    assert.equal(attempts, 2);
  } finally {
    await adapter.close();
  }
  t.mock.method(Pool.prototype, "query", async () => {
    throw new Error("invalid credentials");
  });
  const failed = new PostgresAdapter();
  await assert.rejects(
    failed.connect(postgresProfile()),
    (error) => error.code === "POSTGRES_CONNECTION_FAILED" && error.message.includes("invalid credentials"),
  );
  await failed.close();
});

test("cancels an active PostgreSQL query and releases the transaction", async (t) => {
  const commands = [];
  let finishQuery;
  let released = 0;
  const client = {
    processID: 1234,
    query: async (query) => {
      const sql = typeof query === "string" ? query : query.text;
      commands.push(sql);
      if (sql === "select slow")
        return new Promise((resolve) => {
          finishQuery = resolve;
        });
      return { fields: [], rows: [], rowCount: 0 };
    },
    release: () => {
      released += 1;
    },
  };
  t.mock.method(Pool.prototype, "query", async () => ({ rows: [{ server_version_num: "160000" }] }));
  t.mock.method(Pool.prototype, "connect", async () => client);
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "query", async (sql, values) => {
    assert.match(sql, /pg_cancel_backend/);
    assert.deepEqual(values, [1234]);
    return { rows: [{ cancelled: true }] };
  });
  t.mock.method(Client.prototype, "end", async () => {
    throw new Error("connection already closed");
  });
  const adapter = new PostgresAdapter();
  try {
    await adapter.connect(postgresProfile());
    await adapter.beginTransaction();
    const pending = adapter.execute("select slow", { fetch: true });
    assert.equal(await adapter.cancelActiveQuery(), true);
    finishQuery({ fields: [], rows: [], rowCount: 0 });
    await pending;
    await assert.rejects(adapter.execute("select after cancel"), { code: "COMMAND_INTERRUPTED" });
  } finally {
    await adapter.close();
  }
  assert.deepEqual(commands, ["BEGIN", "select slow", "ROLLBACK"]);
  assert.equal(released, 1);
});

test("returns PostgreSQL values with column names and stable type metadata", async (context) => {
  context.mock.method(Pool.prototype, "query", async (query) => {
    if (query === "SELECT 1") return { rows: [{ "?column?": 1 }], fields: [], rowCount: 1 };
    if (query === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }], fields: [], rowCount: 1 };
    assert.deepEqual(query, { text: "select id, label, ratio from values", rowMode: "array" });
    return {
      fields: [
        { name: "id", dataTypeID: 20 },
        { name: "label", dataTypeID: 1043 },
        { name: "ratio", dataTypeID: 1700 },
      ],
      rows: [[3, "3", "9.25"]],
      rowCount: 1,
    };
  });

  const adapter = new PostgresAdapter();
  try {
    await adapter.connect(postgresProfile());

    const result = await adapter.execute("select id, label, ratio from values", { fetch: true });
    assert.deepEqual(result, {
      columns: ["id", "label", "ratio"],
      columnTypes: ["BIGINT", "VARCHAR", "NUMERIC"],
      rows: [[3, "3", "9.25"]],
      rowCount: 1,
    });
    assert.equal(adapter.quote('Odd"Name'), '"Odd""Name"');
    assert.equal(adapter.renderRelation({ schema: "warehouse", identifier: "daily sales" }), '"warehouse"."daily sales"');
  } finally {
    await adapter.close();
  }
});

test("manages PostgreSQL schemas, relations, columns, and rename transactions", async (context) => {
  const queries = [];
  let relationKind = "v";
  context.mock.method(Pool.prototype, "query", async (query, values) => {
    queries.push({ sql: typeof query === "string" ? query : query.text, values });
    const sql = typeof query === "string" ? query : query.text;
    if (sql === "SELECT 1") return { rows: [], fields: [], rowCount: 1 };
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }], fields: [], rowCount: 1 };
    if (sql.includes("SELECT c.relkind FROM pg_class")) {
      return { rows: relationKind ? [{ relkind: relationKind }] : [], fields: [], rowCount: relationKind ? 1 : 0 };
    }
    if (sql.includes("SELECT n.nspname AS table_schema")) {
      return {
        rows: [
          { table_schema: "analytics", table_name: "orders", relkind: "r" },
          { table_schema: "analytics", table_name: "order_view", relkind: "v" },
        ],
        fields: [],
        rowCount: 2,
      };
    }
    if (sql.includes("SELECT a.attname AS name")) {
      return {
        rows: [
          { name: "id", type: "bigint" },
          { name: "label", type: "character varying" },
        ],
        fields: [],
        rowCount: 2,
      };
    }
    return { rows: [], fields: [], rowCount: 0 };
  });
  const clientCalls = [];
  const client = {
    query: async (sql) => {
      clientCalls.push(sql);
      return { rows: [], fields: [], rowCount: 0 };
    },
    release() {},
  };
  context.mock.method(Pool.prototype, "connect", async () => client);

  const adapter = new PostgresAdapter();
  try {
    await adapter.connect(postgresProfile());
    await adapter.createSchema('Odd"Schema');
    await adapter.dropSchema('Old"Schema');
    assert.equal(await adapter.relationExists({ schema: "public", identifier: "daily" }), true);
    assert.deepEqual(await adapter.getRelationMetadata({ schema: "public", identifier: "daily" }), { type: "view" });
    assert.deepEqual(await adapter.listRelationsInSchema({ schema: "analytics", database: "warehouse" }), [
      { database: "warehouse", schema: "analytics", identifier: "orders", type: "table" },
      { database: "warehouse", schema: "analytics", identifier: "order_view", type: "view" },
    ]);
    assert.deepEqual(await adapter.getColumnsInRelation({ schema: "analytics", identifier: "orders" }), [
      { name: "id", type: "bigint" },
      { name: "label", type: "character varying" },
    ]);

    await adapter.dropRelation({ schema: "public", identifier: "daily" });
    relationKind = "m";
    assert.deepEqual(await adapter.getRelationMetadata({ schema: "public", identifier: "monthly" }), { type: "materialized_view" });
    relationKind = undefined;
    assert.equal(await adapter.relationExists({ schema: "public", identifier: "missing" }), false);
    await adapter.dropRelation({ schema: "public", identifier: "missing" });
    relationKind = "v";
    await adapter.renameRelation({ schema: "public", identifier: "daily" }, { schema: "archive", identifier: "daily_archive" });

    assert.ok(queries.some(({ sql }) => sql === 'CREATE SCHEMA IF NOT EXISTS "Odd""Schema"'));
    assert.ok(queries.some(({ sql }) => sql === 'DROP SCHEMA IF EXISTS "Old""Schema" CASCADE'));
    assert.ok(queries.some(({ sql }) => sql === 'DROP VIEW IF EXISTS "public"."daily"'));
    assert.ok(queries.some(({ sql }) => sql.includes("SELECT a.attname AS name")));
    assert.deepEqual(clientCalls, [
      "BEGIN",
      'ALTER VIEW "public"."daily" SET SCHEMA "archive"',
      'ALTER VIEW "archive"."daily" RENAME TO "daily_archive"',
      "COMMIT",
    ]);
  } finally {
    await adapter.close();
  }
});

test("reconciles PostgreSQL model indexes and materialized view configuration changes", async (t) => {
  const queries = [];
  let kind = null;
  let indexes = [];
  let failCreate = false;
  const query = async (sql, values) => {
    queries.push(sql);
    if (sql === "SELECT 1") return { rows: [] };
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }] };
    if (sql.startsWith("SELECT c.relkind FROM pg_class")) return { rows: kind ? [{ relkind: kind }] : [] };
    if (sql.startsWith("SELECT a.attname AS name")) return { rows: [{ name: "id", type: "integer" }] };
    if (sql.startsWith("SELECT index_class.relname")) {
      assert.deepEqual(values, ["public", "orders", "__dbt_ts_idx_"]);
      return { rows: indexes };
    }
    if (sql.startsWith("CREATE MATERIALIZED VIEW")) kind = "m";
    if (sql.startsWith("CREATE TABLE")) kind = "r";
    if (sql.startsWith("DROP MATERIALIZED VIEW") || sql.startsWith("DROP TABLE")) {
      kind = null;
      indexes = [];
    }
    const drop = /^DROP INDEX IF EXISTS "public"\."([^"]+)"/.exec(sql);
    if (drop) indexes = indexes.filter((index) => index.name !== drop[1]);
    const create = /^CREATE (UNIQUE )?INDEX "([^"]+)" ON .* USING (\w+) \((.*)\)$/.exec(sql);
    if (create) {
      if (failCreate) throw new Error("index creation failed");
      indexes.push({ name: create[2], is_unique: !!create[1], method: create[3], columns: [...create[4].matchAll(/"([^"]+)"/g)].map((match) => match[1]) });
    }
    return { rows: [] };
  };
  t.mock.method(Pool.prototype, "query", query);
  t.mock.method(Pool.prototype, "connect", async () => ({ query, release() {} }));
  t.mock.method(console, "warn", () => {});
  const adapter = new PostgresAdapter();
  const relation = { schema: "public", identifier: "orders" };
  const model = { relation, sql: "select 1 as id", materialized: "materialized_view" };
  const original = [
    { columns: ["id"], unique: true },
    { columns: ["status"], type: "HASH" },
  ];
  try {
    await adapter.connect(postgresProfile());
    await adapter.createModel({ ...model, modelConfig: { indexes: original } });
    assert.equal(indexes.length, 2);
    assert.deepEqual(
      indexes.map(({ is_unique, method, columns }) => [is_unique, method, columns]),
      [
        [true, "btree", ["id"]],
        [false, "hash", ["status"]],
      ],
    );
    queries.length = 0;
    await adapter.createModel({ ...model, modelConfig: { indexes: original } });
    assert.ok(queries.some((sql) => sql.startsWith("REFRESH MATERIALIZED VIEW")));
    assert.ok(!queries.some((sql) => sql.startsWith("CREATE UNIQUE INDEX")));

    queries.length = 0;
    const partiallyChanged = [original[0], { columns: ["status"], type: "btree" }];
    await adapter.createModel({ ...model, modelConfig: { indexes: partiallyChanged, on_configuration_change: "apply" } });
    assert.equal(queries.filter((sql) => sql.startsWith("DROP INDEX")).length, 1);
    assert.equal(queries.filter((sql) => sql.startsWith("CREATE INDEX")).length, 1);
    assert.ok(!queries.some((sql) => sql.startsWith("CREATE UNIQUE INDEX")));
    assert.deepEqual(
      indexes.map(({ is_unique, method, columns }) => [is_unique, method, columns]),
      [
        [true, "btree", ["id"]],
        [false, "btree", ["status"]],
      ],
    );
    await adapter.createModel({ ...model, modelConfig: { indexes: original, on_configuration_change: "apply" } });

    const changed = [{ columns: ["status"], type: "btree" }];
    await assert.rejects(adapter.createModel({ ...model, modelConfig: { indexes: changed, on_configuration_change: "fail" } }), {
      code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED",
    });
    queries.length = 0;
    await adapter.createModel({ ...model, modelConfig: { indexes: changed, on_configuration_change: "continue" } });
    assert.equal(indexes.length, 2);
    assert.ok(queries.some((sql) => sql.startsWith("REFRESH MATERIALIZED VIEW")));
    queries.length = 0;
    await adapter.createModel({ ...model, modelConfig: { indexes: changed, on_configuration_change: "apply" } });
    assert.deepEqual(
      indexes.map(({ is_unique, method, columns }) => [is_unique, method, columns]),
      [[false, "btree", ["status"]]],
    );
    assert.equal(queries.filter((sql) => sql.startsWith("DROP INDEX")).length, 2);

    failCreate = true;
    queries.length = 0;
    await assert.rejects(adapter.createModel({ ...model, modelConfig: { indexes: original } }), /index creation failed/);
    assert.equal(queries.at(-1), "ROLLBACK");

    failCreate = false;
    kind = null;
    indexes = [];
    await adapter.createModel({ ...model, materialized: "table", modelConfig: { indexes: original } });
    assert.equal(indexes.length, 2);
    await adapter.createModel({ ...model, materialized: "incremental", incrementalStrategy: "append", modelConfig: { indexes: changed } });
    assert.deepEqual(
      indexes.map(({ columns }) => columns),
      [["status"]],
    );
    await adapter.createModel({ ...model, materialized: "incremental", incrementalStrategy: "append" });
    assert.deepEqual(indexes, []);
    queries.length = 0;
    await adapter.createModel({ ...model, materialized: "incremental", incrementalStrategy: "append" });
    assert.equal(queries.filter((sql) => sql === "BEGIN").length, 1);
    assert.equal(queries.at(-1), "COMMIT");
    assert.ok(!queries.some((sql) => /^(CREATE|DROP) INDEX/.test(sql)));
  } finally {
    await adapter.close();
  }
});

test("validates PostgreSQL index and materialized view settings before writing", async (t) => {
  const queries = [];
  t.mock.method(Pool.prototype, "query", async (sql) => {
    queries.push(sql);
    return { rows: [{ server_version_num: "160000" }] };
  });
  const adapter = new PostgresAdapter();
  try {
    await adapter.connect(postgresProfile());
    const model = { relation: { schema: "public", identifier: "orders" }, sql: "select 1", materialized: "materialized_view" };
    for (const indexes of [
      "id",
      [null],
      [{}],
      [{ columns: [] }],
      [{ columns: [" "] }],
      [{ columns: ["id"], unique: "yes" }],
      [{ columns: ["id"], type: "bad" }],
      [{ columns: ["id"], extra: true }],
    ]) {
      await assert.rejects(adapter.createModel({ ...model, modelConfig: { indexes } }), { code: "INVALID_INDEX_CONFIG" });
    }
    await assert.rejects(adapter.createModel({ ...model, modelConfig: { on_configuration_change: "bad" } }), { code: "INVALID_MODEL_CONFIG" });
    assert.ok(!queries.some((sql) => sql.startsWith("CREATE MATERIALIZED VIEW")));
  } finally {
    await adapter.close();
  }
});

test("plans PostgreSQL incremental changes and rolls back invalid schemas", async (t) => {
  const queries = [];
  let version = "160000";
  let source = [];
  let target = [];
  const query = async (sql, values) => {
    queries.push(sql);
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: version }] };
    if (sql.startsWith("SELECT c.relkind FROM pg_class")) return { rows: [{ relkind: "r" }] };
    if (sql.startsWith("SELECT a.attname AS name")) return { rows: values[0].startsWith("pg_temp.") ? source : target };
    if (sql.includes('ADD COLUMN "new_value"')) target.push({ name: "new_value", type: "text" });
    if (sql.includes('ALTER COLUMN "amount" TYPE')) target = target.map((column) => (column.name === "amount" ? { ...column, type: "numeric" } : column));
    if (sql.includes('DROP COLUMN "old_value"')) target = target.filter((column) => column.name !== "old_value");
    return { rows: [] };
  };
  t.mock.method(Pool.prototype, "query", query);
  t.mock.method(Pool.prototype, "connect", async () => ({ query, release() {} }));
  const adapter = new PostgresAdapter();
  const model = {
    relation: { schema: "public", identifier: "orders" },
    sql: "select * from source",
    materialized: "incremental",
    incrementalStrategy: "merge",
    uniqueKey: "id",
  };
  try {
    await adapter.connect(postgresProfile());
    source = [
      { name: "id", type: "bigint" },
      { name: "amount", type: "numeric" },
      { name: "new_value", type: "text" },
    ];
    target = [
      { name: "id", type: "bigint" },
      { name: "amount", type: "integer" },
      { name: "old_value", type: "text" },
    ];
    await assert.rejects(adapter.createModel({ ...model, onSchemaChange: "fail" }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    assert.ok(queries.includes("ROLLBACK"));
    assert.ok(queries.some((sql) => /^CREATE TEMP TABLE "__dbt_incremental_.* ON COMMIT DROP AS/.test(sql)));
    assert.equal(queries.at(-1), "ROLLBACK");

    queries.length = 0;
    await adapter.createModel({ ...model, onSchemaChange: "sync_all_columns", nullSafeKeyEquality: true, modelConfig: { incremental_predicates: ["true"] } });
    assert.ok(queries.some((sql) => /ADD COLUMN "new_value" text/.test(sql)));
    assert.ok(queries.some((sql) => /ALTER COLUMN "amount" TYPE numeric USING/.test(sql)));
    assert.ok(queries.some((sql) => /DROP COLUMN "old_value"/.test(sql)));
    assert.ok(queries.some((sql) => /^MERGE INTO .*IS NOT DISTINCT FROM.*\(true\)/.test(sql)));

    version = "140000";
    await adapter.close();
    await adapter.connect(postgresProfile());
    queries.length = 0;
    await adapter.createModel(model);
    assert.ok(queries.some((sql) => /^UPDATE .*DBT_INTERNAL_DEST/.test(sql)));
    assert.ok(queries.some((sql) => /^INSERT .*NOT EXISTS/.test(sql)));

    queries.length = 0;
    source = [{ name: "other", type: "text" }];
    await assert.rejects(adapter.createModel(model), { code: "INCREMENTAL_SCHEMA_CHANGED" });
    assert.ok(queries.includes("ROLLBACK"));
    source = [{ name: "amount", type: "numeric" }];
    await assert.rejects(adapter.createModel(model), { code: "INVALID_INCREMENTAL_CONFIG" });
    await assert.rejects(adapter.createModel({ ...model, onSchemaChange: "unknown" }), { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
    for (const incrementalStrategy of ["merge", "delete+insert"]) {
      await assert.rejects(adapter.createModel({ ...model, incrementalStrategy, uniqueKey: undefined }), {
        code: "INVALID_INCREMENTAL_CONFIG",
        message: /requires a unique_key/,
      });
      await assert.rejects(adapter.createModel({ ...model, incrementalStrategy, uniqueKey: [] }), {
        code: "INVALID_INCREMENTAL_CONFIG",
        message: /requires a non-empty unique_key/,
      });
    }
  } finally {
    await adapter.close();
  }
});

test("creates and updates PostgreSQL snapshots with hard delete records", async (t) => {
  const queries = [];
  const source = ["id", "status", "updated_at"].map((name) => ({ name, type: "text" }));
  let target = [];
  const query = async (sql, values) => {
    queries.push(sql);
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }] };
    if (sql.startsWith("SELECT a.attname AS name")) return { rows: values[0].startsWith("pg_temp.") ? source : target };
    return { rows: [] };
  };
  t.mock.method(Pool.prototype, "query", query);
  t.mock.method(Pool.prototype, "connect", async () => ({ query, release() {} }));
  const adapter = new PostgresAdapter();
  const snapshot = {
    relation: { schema: "public", identifier: "order_history" },
    sql: "select id, status, updated_at from orders",
    config: { strategy: "timestamp", unique_key: "id", updated_at: "updated_at", hard_deletes: "new_record" },
    nullSafeKeyEquality: true,
  };
  try {
    await adapter.connect(postgresProfile());
    await adapter.createSnapshot(snapshot);
    assert.ok(queries.some((sql) => /^CREATE TABLE .*order_history/.test(sql)));
    assert.ok(queries.includes("COMMIT"));
    target = ["id", "updated_at", "dbt_valid_from", "dbt_valid_to", "dbt_scd_id", "dbt_updated_at"].map((name) => ({ name, type: "text" }));
    queries.length = 0;
    await adapter.createSnapshot(snapshot);
    assert.ok(queries.some((sql) => /ADD COLUMN "status" text/.test(sql)));
    assert.ok(queries.some((sql) => /ADD COLUMN "dbt_is_deleted" BOOLEAN/.test(sql)));
    assert.ok(queries.some((sql) => /SET "dbt_is_deleted" = FALSE/.test(sql)));
    assert.ok(queries.some((sql) => /IS NOT DISTINCT FROM/.test(sql)));
    assert.ok(queries.filter((sql) => sql.startsWith("INSERT INTO")).length >= 2);
    target = [{ name: "id", type: "text" }];
    queries.length = 0;
    await assert.rejects(adapter.createSnapshot(snapshot), { code: "INVALID_SNAPSHOT_TARGET" });
    assert.ok(queries.includes("ROLLBACK"));
    assert.match(queries.at(-1), /^DROP TABLE IF EXISTS "__dbt_snapshot_/);
  } finally {
    await adapter.close();
  }
});

test("loads PostgreSQL seeds with parameterized rows and supports empty seed tables", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-postgres-seed-"));
  const filePath = path.join(root, "people.csv");
  const queries = [];
  context.mock.method(Pool.prototype, "query", async (query, values) => {
    const sql = typeof query === "string" ? query : query.text;
    queries.push({ sql, values });
    if (sql === "SELECT 1") return { rows: [], fields: [], rowCount: 1 };
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }], fields: [], rowCount: 1 };
    if (sql.includes("SELECT c.relkind FROM pg_class")) return { rows: [], fields: [], rowCount: 0 };
    return { rows: [], fields: [], rowCount: 0 };
  });
  context.mock.method(Pool.prototype, "connect", async () => ({
    query: (...args) => Pool.prototype.query(...args),
    release() {},
  }));
  const adapter = new PostgresAdapter();
  try {
    await writeFile(filePath, "id,name\n1,User01\n2,\n");
    await adapter.connect(postgresProfile());
    await adapter.loadSeed({
      relation: { schema: "staging", identifier: "people" },
      filePath,
      config: { columnTypes: { id: "BIGINT" } },
    });
    await adapter.loadSeed({ relation: { schema: "staging", identifier: "people_empty" }, filePath, empty: true });

    assert.ok(
      queries.some(({ sql }) => sql === 'CREATE TABLE "staging"."people" ("id" BIGINT, "name" TEXT)'),
      JSON.stringify(queries),
    );
    assert.ok(queries.some(({ sql, values }) => sql === 'INSERT INTO "staging"."people" ("id", "name") VALUES ($1, $2), ($3, $4)' && values[3] === null));
    assert.ok(queries.some(({ sql }) => sql === 'CREATE TABLE "staging"."people_empty" ("id" INTEGER, "name" TEXT)'));
    assert.equal(queries.filter(({ sql }) => sql.startsWith('INSERT INTO "staging"."people_empty"')).length, 0);
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves PostgreSQL seed tables on reload and rolls back failed inserts", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-postgres-reload-"));
  const filePath = path.join(root, "seed.csv");
  const queries = [];
  let failInsert = false;
  t.mock.method(Pool.prototype, "query", async (sql) => ({
    rows: sql === "SHOW server_version_num" ? [{ server_version_num: "160000" }] : [],
    fields: [],
    rowCount: 0,
  }));
  t.mock.method(Pool.prototype, "connect", async () => ({
    async query(sql) {
      queries.push(sql);
      if (sql.includes("SELECT c.relkind")) return { rows: [{ relkind: "r" }] };
      if (sql.includes("AS matches")) return { rows: [{ matches: true }] };
      if (failInsert && sql.startsWith("INSERT")) throw new Error("insert failed");
      return { rows: [] };
    },
    release() {},
  }));
  const adapter = new PostgresAdapter();
  try {
    await writeFile(filePath, "id,name\n1,one\n");
    await adapter.connect(postgresProfile());
    const relation = { schema: "public", identifier: "seed" };
    await adapter.loadSeed({ relation, filePath, fullRefresh: true });
    assert.ok(queries.some((sql) => sql === 'TRUNCATE TABLE "public"."seed"'));
    assert.equal(queries.at(-1), "COMMIT");
    failInsert = true;
    await assert.rejects(adapter.loadSeed({ relation, filePath }), /insert failed/);
    assert.equal(queries.at(-1), "ROLLBACK");
    assert.equal(
      queries.some((sql) => sql.startsWith('DROP TABLE IF EXISTS "public"."seed"')),
      false,
    );
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("inspects PostgreSQL query columns through a temporary view and drops it", async (context) => {
  context.mock.method(Pool.prototype, "query", async (sql) => {
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }], fields: [], rowCount: 1 };
    return { rows: [], fields: [], rowCount: 1 };
  });
  const clientQueries = [];
  const client = {
    query: async (sql) => {
      clientQueries.push(sql);
      if (sql.includes("SELECT a.attname AS name")) {
        return { rows: [{ name: "answer", type: "integer" }], fields: [], rowCount: 1 };
      }
      return { rows: [], fields: [], rowCount: 0 };
    },
    release() {},
  };
  context.mock.method(Pool.prototype, "connect", async () => client);
  const adapter = new PostgresAdapter();
  try {
    await adapter.connect(postgresProfile());
    assert.deepEqual(await adapter.getColumnsInQuery("select 42 as answer", "-- contract inspection"), [{ name: "answer", type: "integer" }]);
    await assert.rejects(adapter.getColumnsInQuery(""), { code: "EMPTY_MODEL" });
    assert.ok(clientQueries.some((sql) => sql.includes("-- contract inspection\nCREATE TEMP VIEW")));
    assert.ok(clientQueries.some((sql) => sql.startsWith("DROP VIEW IF EXISTS pg_temp.")));
  } finally {
    await adapter.close();
  }
});

test("infers PostgreSQL seed types and validates CSV before writing", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-postgres-seed-types-"));
  const filePath = path.join(root, "values.csv");
  const queries = [];
  t.mock.method(Pool.prototype, "query", async (sql, values) => {
    queries.push({ sql, values });
    return { rows: sql === "SHOW server_version_num" ? [{ server_version_num: "160000" }] : [], fields: [], rowCount: 0 };
  });
  t.mock.method(Pool.prototype, "connect", async () => ({
    query: (...args) => Pool.prototype.query(...args),
    release() {},
  }));
  const adapter = new PostgresAdapter();
  try {
    await adapter.connect(postgresProfile());
    await writeFile(
      filePath,
      "flag,small,big,huge,decimal,date,stamp,text,empty\ntrue,42,2147483648,9223372036854775808,1.25,2026-01-01,2026-01-01T12:30:00,hello,\n",
    );
    await adapter.loadSeed({ relation: { identifier: "values" }, filePath });
    const create = queries.find(({ sql }) => sql.startsWith('CREATE TABLE "values"'))?.sql;
    assert.match(
      create,
      /"flag" BOOLEAN, "small" INTEGER, "big" BIGINT, "huge" NUMERIC, "decimal" NUMERIC, "date" DATE, "stamp" TIMESTAMP, "text" TEXT, "empty" TEXT/,
    );
    assert.ok(queries.some(({ values }) => values?.at(-1) === null));
    await writeFile(filePath, "1;User01\n2;NULL\n");
    await adapter.loadSeed({ relation: { identifier: "no_header" }, filePath, config: { header: false, delimiter: ";", null_values: ["NULL"] } });
    assert.ok(queries.some(({ sql, values }) => sql.startsWith('INSERT INTO "no_header"') && values?.at(-1) === null));
    for (const [contents, config] of [
      ["", {}],
      ["id,id\n1,2\n", {}],
      ["id,name\n1\n", {}],
      ["id,name\n1,A\n", { delimiter: "::" }],
    ]) {
      await writeFile(filePath, contents);
      const before = queries.length;
      await assert.rejects(adapter.loadSeed({ relation: { identifier: "invalid" }, filePath, config }), { code: "INVALID_SEED_CSV" });
      assert.equal(queries.length, before);
    }
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("falls back between SSL modes when the server requires it", async (t) => {
  const modes = [];
  t.mock.method(Pool.prototype, "query", async function (sql) {
    if (sql === "SELECT 1") {
      modes.push(this.options.ssl);
      if (modes.length === 1) throw new Error("server does not support SSL; SSL off required");
    }
    return { rows: [{ server_version_num: "160000" }], fields: [], rowCount: 1 };
  });
  for (const mode of ["prefer", "allow"]) {
    modes.length = 0;
    const profile = postgresProfile();
    profile.target.sslmode = mode;
    const adapter = new PostgresAdapter();
    try {
      await adapter.connect(profile);
      assert.equal(modes.length, 2);
      assert.equal(modes[mode === "prefer" ? 1 : 0], false);
      assert.deepEqual(modes[mode === "prefer" ? 0 : 1], { rejectUnauthorized: false });
    } finally {
      await adapter.close();
    }
  }
});

test("releases PostgreSQL clients when rollback fails during cleanup", async (t) => {
  const calls = [];
  let releases = 0;
  const client = {
    query: async (sql) => {
      calls.push(sql);
      if (sql === "ROLLBACK") throw new Error("rollback unavailable");
      if (sql.startsWith("ALTER ")) throw new Error("alter failed");
      return { rows: [], fields: [], rowCount: 0 };
    },
    release: () => {
      releases += 1;
    },
  };
  t.mock.method(Pool.prototype, "query", async () => ({ rows: [{ server_version_num: "160000" }] }));
  t.mock.method(Pool.prototype, "connect", async () => client);
  const adapter = new PostgresAdapter();
  try {
    await adapter.connect(postgresProfile());
    adapter.getRelationMetadata = async () => ({ type: "table" });
    await assert.rejects(adapter.renameRelation({ schema: "public", identifier: "orders" }, { schema: "archive", identifier: "orders" }), /alter failed/);
    assert.deepEqual(
      calls.map((sql) => sql.split(" ")[0]),
      ["BEGIN", "ALTER", "ROLLBACK"],
    );
    assert.equal(releases, 1);

    calls.length = 0;
    adapter.getColumnsInRelation = async (relation) => [{ name: "label", type: relation.identifier === "source" ? "varchar(100)" : "varchar(10)" }];
    await assert.rejects(adapter.expandTargetColumnTypes({ identifier: "source" }, { identifier: "target" }), /alter failed/);
    assert.deepEqual(
      calls.map((sql) => sql.split(" ")[0]),
      ["BEGIN", "ALTER", "ROLLBACK"],
    );
    assert.equal(releases, 2);

    calls.length = 0;
    await adapter.beginTransaction();
    await adapter.close();
    assert.deepEqual(calls, ["BEGIN", "ROLLBACK"]);
    assert.equal(releases, 3);
  } finally {
    await adapter.close();
  }
});

test("ties incremental staging to its transaction and preserves snapshot outcomes on cleanup failure", async (t) => {
  const calls = [];
  const failure = new Error("write failed");
  let failWrite = false;
  let snapshot = false;
  let releases = 0;
  const query = async (sql, values) => {
    calls.push(sql);
    if (sql.startsWith('DROP TABLE IF EXISTS "__dbt_')) throw new Error("cleanup failed");
    if (failWrite && sql.startsWith("CREATE TEMP TABLE")) throw failure;
    if (sql.startsWith("SELECT a.attname AS name")) {
      const names = snapshot && !values[0].startsWith("pg_temp.") ? [] : ["id", "updated_at"];
      return { rows: names.map((name) => ({ name, type: "text" })) };
    }
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }] };
    return { rows: [], fields: [], rowCount: 0 };
  };
  t.mock.method(Pool.prototype, "query", query);
  t.mock.method(Pool.prototype, "connect", async () => ({ query, release: () => releases++ }));
  const adapter = new PostgresAdapter();
  const relation = { schema: "public", identifier: "orders" };
  try {
    await adapter.connect(postgresProfile());
    adapter.getRelationMetadata = async () => ({ type: "table" });
    const operations = [
      () =>
        adapter.createModel({ relation, sql: "select id, updated_at from source", materialized: "incremental", incrementalStrategy: "merge", uniqueKey: "id" }),
      () =>
        adapter.createSnapshot({
          relation,
          sql: "select id, updated_at from source",
          config: { strategy: "timestamp", unique_key: "id", updated_at: "updated_at" },
        }),
    ];
    for (const [index, operation] of operations.entries()) {
      snapshot = index === 1;
      for (const shouldFail of [false, true]) {
        calls.length = 0;
        failWrite = shouldFail;
        if (shouldFail) await assert.rejects(operation(), (error) => error === failure);
        else await operation();
        assert.ok(calls.includes(shouldFail ? "ROLLBACK" : "COMMIT"));
        if (snapshot) assert.ok(calls.some((sql) => /^DROP TABLE IF EXISTS "__dbt_snapshot_/.test(sql)));
        else assert.ok(calls.some((sql) => /^CREATE TEMP TABLE "__dbt_incremental_.* ON COMMIT DROP AS/.test(sql)));
      }
    }
    assert.equal(releases, 4);
  } finally {
    await adapter.close();
  }
});

test("creates PostgreSQL views and drops each relation kind", async (t) => {
  const statements = [];
  let relkind;
  t.mock.method(Pool.prototype, "query", async (query) => {
    const sql = typeof query === "string" ? query : query.text;
    statements.push(sql);
    const rows = sql.includes("server_version_num") ? [{ server_version_num: "160000" }] : sql.includes("SELECT c.relkind") && relkind ? [{ relkind }] : [];
    return { rows, fields: [], rowCount: rows.length };
  });
  const adapter = new PostgresAdapter();
  const relation = { schema: "public", identifier: "orders" };
  try {
    await adapter.connect(postgresProfile());
    for (const [kind, sqlKind] of [
      ["v", "VIEW"],
      ["m", "MATERIALIZED VIEW"],
      ["r", "TABLE"],
      ["f", "FOREIGN TABLE"],
    ]) {
      relkind = kind;
      await adapter.dropRelation(relation);
      assert.match(statements.at(-1), new RegExp(`DROP ${sqlKind} IF EXISTS`));
    }
    relkind = undefined;
    await adapter.createModel({ relation, materialized: "view", sql: "select 1 as id", sqlHeader: "SET application_name = 'test'" });
    assert.match(statements.at(-1), /CREATE VIEW .* AS\nselect 1 as id/);
    await assert.rejects(adapter.createModel({ relation, materialized: "external", sql: "select 1" }), { code: "UNSUPPORTED_MATERIALIZATION" });
    await assert.rejects(
      adapter.createModel({
        relation,
        materialized: "incremental",
        incrementalStrategy: "append",
        sql: "select 1",
        microbatch: { eventTime: "created_at" },
      }),
      { code: "INVALID_MICROBATCH_CONFIG" },
    );
  } finally {
    await adapter.close();
  }
});

test("installs pool event handlers for query comments and connection cleanup", async (t) => {
  const messages = [];
  let pool;
  t.mock.method(Pool.prototype, "query", async function () {
    pool = this;
    return { rows: [{ server_version_num: "160000" }] };
  });
  t.mock.method(console, "error", (...args) => messages.push(args.join(" ")));
  const adapter = new PostgresAdapter();
  adapter.setQueryCommentRuntime({ decorate: (sql) => "/* test */ " + sql, trackAdapterQuery: (_sql, run) => run() });
  try {
    await adapter.connect(postgresProfile());
    const client = { query: (sql) => sql };
    pool.emit("connect", client);
    assert.equal(client.query("select 1"), "/* test */ select 1");
    pool.emit("remove", client);
    pool.emit("error", new Error("connection lost"));
    assert.match(messages[0], /connection lost/);
  } finally {
    await adapter.close();
  }
});

test("rolls back failed PostgreSQL contract writes and preserves the original error", async (t) => {
  const calls = [];
  let failure;
  let released = 0;
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql === "ROLLBACK") throw new Error("rollback unavailable");
      if (failure && sql.startsWith("INSERT INTO")) throw failure;
      return { rows: [], fields: [], rowCount: 0 };
    },
    release() {
      released++;
    },
  };
  t.mock.method(Pool.prototype, "query", async () => ({ rows: [{ server_version_num: "160000" }] }));
  t.mock.method(Pool.prototype, "connect", async () => client);
  const adapter = new PostgresAdapter();
  adapter.getRelationMetadata = async () => ({ type: "table" });
  adapter.relationExists = async () => true;
  adapter.getColumnsInQuery = async () => [
    { name: "id", type: "integer" },
    { name: "status", type: "text" },
  ];
  adapter.readColumns = async () => [{ name: "id", type: "integer" }];
  const model = {
    relation: { schema: "public", identifier: "orders" },
    sql: "select 1 as id, 'open' as status",
    contract: {
      aliasTypes: true,
      columns: [
        { name: "id", dataType: "integer" },
        { name: "status", dataType: "string" },
      ],
    },
  };
  try {
    await adapter.connect(postgresProfile());
    failure = new Error("insert failed");
    for (const options of [
      { ...model, materialized: "table" },
      { ...model, materialized: "incremental", incrementalStrategy: "append", contractEnforced: true, onSchemaChange: "append_new_columns" },
    ]) {
      calls.length = 0;
      await assert.rejects(adapter.createModel(options), (error) => error === failure);
      assert.equal(calls.at(-1), "ROLLBACK");
    }
    assert.equal(released, 2);
    failure = undefined;
    await assert.rejects(
      adapter.createModel({ ...model, materialized: "incremental", incrementalStrategy: "append", contractEnforced: true, onSchemaChange: "fail" }),
      { code: "INCREMENTAL_SCHEMA_CHANGED" },
    );
    adapter.readColumns = async () => [{ name: "extra", type: "text" }];
    await assert.rejects(adapter.createModel({ ...model, materialized: "incremental", incrementalStrategy: "append", contractEnforced: true }), {
      code: "MODEL_CONTRACT_MISMATCH",
    });
  } finally {
    await adapter.close();
  }
});

test("releases a PostgreSQL client when beginning a transaction fails", async (t) => {
  let fail = true;
  let releases = 0;
  const client = {
    async query(sql) {
      if (sql === "BEGIN" && fail) throw new Error("begin failed");
      return { rows: [], fields: [], rowCount: 0 };
    },
    release() {
      releases++;
    },
  };
  t.mock.method(Pool.prototype, "query", async () => ({ rows: [{ server_version_num: "160000" }] }));
  t.mock.method(Pool.prototype, "connect", async () => client);
  const adapter = new PostgresAdapter();
  try {
    await adapter.connect(postgresProfile());
    await assert.rejects(adapter.beginTransaction(), /begin failed/);
    assert.equal(releases, 1);
    fail = false;
    await adapter.beginTransaction();
    await adapter.commitTransaction();
    assert.equal(releases, 2);
  } finally {
    await adapter.close();
  }
});

test("preserves materialized view errors when PostgreSQL rollback fails", async (t) => {
  const statements = [];
  const failure = new Error("view creation failed");
  let failRollback = true;
  let releases = 0;
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.startsWith("CREATE MATERIALIZED VIEW")) throw failure;
      if (sql === "ROLLBACK" && failRollback) throw new Error("rollback failed");
      return { rows: [], fields: [], rowCount: 0 };
    },
    release() {
      releases++;
    },
  };
  t.mock.method(Pool.prototype, "query", async () => ({ rows: [{ server_version_num: "160000" }] }));
  t.mock.method(Pool.prototype, "connect", async () => client);
  const adapter = new PostgresAdapter();
  adapter.getRelationMetadata = async () => null;
  const model = { relation: { schema: "public", identifier: "orders" }, materialized: "materialized_view", sql: "select 1 as id" };
  try {
    await adapter.connect(postgresProfile());
    await assert.rejects(adapter.createModel(model), (error) => error === failure);
    assert.deepEqual(
      statements.map((sql) => sql.split(" ")[0]),
      ["BEGIN", "CREATE", "ROLLBACK"],
    );
    assert.equal(releases, 1);

    statements.length = 0;
    failRollback = false;
    await adapter.beginTransaction();
    await assert.rejects(adapter.createModel(model), (error) => error === failure);
    assert.equal(statements[0], "BEGIN");
    assert.match(statements.at(-1), /^CREATE MATERIALIZED VIEW/);
    assert.ok(!statements.includes("ROLLBACK"));
    assert.ok(!statements.includes("COMMIT"));
    assert.equal(releases, 1);
    await adapter.rollbackTransaction();
    assert.equal(statements.at(-1), "ROLLBACK");
    assert.equal(releases, 2);
  } finally {
    await adapter.close();
  }
});

test("replaces existing PostgreSQL relations with contracted tables and materialized views", async (t) => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      return { rows: [], fields: [], rowCount: 0 };
    },
    release() {},
  };
  t.mock.method(Pool.prototype, "query", async (sql) => ({ rows: sql.includes("server_version_num") ? [{ server_version_num: "160000" }] : [] }));
  t.mock.method(Pool.prototype, "connect", async () => client);
  const adapter = new PostgresAdapter();
  const relation = { schema: "public", identifier: "orders" };
  const contract = { aliasTypes: true, columns: [{ name: "id", dataType: "integer" }] };
  adapter.getColumnsInQuery = async () => [{ name: "id", type: "integer" }];
  try {
    await adapter.connect(postgresProfile());
    for (const [type, drop] of [
      ["view", "VIEW"],
      ["materialized_view", "MATERIALIZED VIEW"],
      ["table", "TABLE"],
    ]) {
      adapter.getRelationMetadata = async () => ({ type });
      adapter.relationExists = async () => true;
      for (const materialized of ["table", "materialized_view"]) {
        statements.length = 0;
        await adapter.createModel({ relation, materialized, sql: "select 1 as id", fullRefresh: true, contractEnforced: true, contract });
        assert.ok(
          statements.some((sql) => sql === `DROP ${drop}${materialized === "materialized_view" ? " IF EXISTS" : ""} "public"."orders"`),
          type,
        );
        assert.equal(statements.at(-1), "COMMIT");
      }
    }
  } finally {
    await adapter.close();
  }
});

test("renames PostgreSQL materialized views and reuses an active transaction", async (t) => {
  const statements = [];
  let kind = "m";
  const query = async (sql, values) => {
    statements.push({ sql, values });
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }] };
    if (sql.startsWith("SELECT c.relkind FROM pg_class")) return { rows: kind ? [{ relkind: kind }] : [] };
    return { rows: [], fields: [], rowCount: 0 };
  };
  const client = { query, release() {} };
  t.mock.method(Pool.prototype, "query", query);
  t.mock.method(Pool.prototype, "connect", async () => client);
  const adapter = new PostgresAdapter();
  const profile = { ...postgresProfile(), schema: "analytics" };
  try {
    await adapter.connect(profile);
    statements.length = 0;
    await assert.rejects(adapter.renameRelation({ database: "one", identifier: "a" }, { database: "two", identifier: "b" }), {
      code: "UNSUPPORTED_RELATION_RENAME",
    });
    assert.deepEqual(statements, []);
    await adapter.renameRelation({ identifier: "monthly" }, { schema: "archive", identifier: "old_monthly" });
    assert.deepEqual(
      statements.map(({ sql }) => sql).filter((sql) => !sql.startsWith("SELECT")),
      [
        "BEGIN",
        'ALTER MATERIALIZED VIEW "analytics"."monthly" SET SCHEMA "archive"',
        'ALTER MATERIALIZED VIEW "archive"."monthly" RENAME TO "old_monthly"',
        "COMMIT",
      ],
    );
    kind = undefined;
    statements.length = 0;
    await adapter.renameRelation({ identifier: "missing" }, { identifier: "ignored" });
    assert.equal(statements.length, 1);

    kind = "r";
    statements.length = 0;
    await adapter.withExecutionContext(async () => {
      await adapter.beginTransaction();
      await adapter.renameRelation({ schema: "analytics", identifier: "orders" }, { identifier: "renamed" });
      await adapter.commitTransaction();
    });
    assert.deepEqual(
      statements.map(({ sql }) => sql).filter((sql) => !sql.startsWith("SELECT")),
      ["BEGIN", 'ALTER TABLE "analytics"."orders" RENAME TO "renamed"', "COMMIT"],
    );
  } finally {
    await adapter.close();
  }
});

test("renders PostgreSQL custom incremental strategies with the staging connection", async (t) => {
  const calls = [];
  const columns = [
    { name: "id", type: "integer" },
    { name: "status", type: "text" },
  ];
  const query = async (connection, sql, values) => {
    calls.push({ connection, sql, values });
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }] };
    if (sql.startsWith("SELECT c.relkind FROM pg_class")) return { rows: [{ relkind: "r" }] };
    if (sql.startsWith("SELECT a.attname AS name")) return { rows: columns };
    return { rows: [], fields: [], rowCount: 0 };
  };
  t.mock.method(Pool.prototype, "query", (sql, values) => query("pool", sql, values));
  t.mock.method(Pool.prototype, "connect", async () => ({ query: (sql, values) => query("client", sql, values), release() {} }));
  const adapter = new PostgresAdapter();
  const relation = { schema: "public", identifier: "orders" };
  try {
    await adapter.connect(postgresProfile());
    for (const uniqueKey of [undefined, "id", ["id"]]) {
      calls.length = 0;
      let rendered;
      await adapter.createModel({
        relation,
        sql: "select id, status from source",
        materialized: "incremental",
        incrementalStrategy: "custom",
        ...(uniqueKey === undefined ? {} : { uniqueKey }),
        modelConfig: { incremental_predicates: ["id > 0"] },
        renderIncrementalStrategySql: async (context) => {
          rendered = context;
          await adapter.execute("select from_strategy");
          return "insert into orders select from staging";
        },
      });
      assert.deepEqual(rendered.targetRelation, relation);
      assert.match(rendered.tempRelation.identifier, /^__dbt_incremental_/);
      assert.deepEqual(rendered.destColumns, columns);
      assert.deepEqual(rendered.incrementalPredicates, ["id > 0"]);
      assert.equal(Object.hasOwn(rendered, "uniqueKey"), uniqueKey !== undefined);
      assert.deepEqual(rendered.uniqueKey, uniqueKey);
      const statements = calls.map(({ sql }) => sql);
      assert.ok(statements.indexOf("select from_strategy") < statements.indexOf("insert into orders select from staging"));
      assert.equal(calls.find(({ sql }) => sql === "select from_strategy").connection, "client");
      assert.ok(statements.indexOf("COMMIT") > statements.indexOf("insert into orders select from staging"));
    }
    calls.length = 0;
    await assert.rejects(
      adapter.createModel({
        relation,
        sql: "select id, status from source",
        materialized: "incremental",
        incrementalStrategy: "custom",
        renderIncrementalStrategySql: async () => {
          throw new Error("strategy failed");
        },
      }),
      /strategy failed/,
    );
    assert.ok(calls.some(({ sql }) => sql === "ROLLBACK"));
  } finally {
    await adapter.close();
  }
});
