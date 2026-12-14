import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { PostgresAdapter } from "../dist/adapter/postgres/postgres-adapter.js";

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

test("returns PostgreSQL values with column names and stable type metadata", async (context) => {
  context.mock.method(Pool.prototype, "query", async (query) => {
    if (query === "SELECT 1") return { rows: [{ "?column?": 1 }], fields: [], rowCount: 1 };
    if (query === "SHOW server_version_num") return { rows: [{ server_version_num: "160000" }], fields: [], rowCount: 1 };
    return {
      fields: [
        { name: "id", dataTypeID: 20 },
        { name: "label", dataTypeID: 1043 },
        { name: "ratio", dataTypeID: 1700 },
      ],
      rows: [{ id: 3, label: "3", ratio: "9.25" }],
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
  const adapter = new PostgresAdapter();
  try {
    await writeFile(filePath, "id,name\n1,Ada\n2,\n");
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
