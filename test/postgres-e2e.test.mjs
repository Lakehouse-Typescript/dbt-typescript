import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Pool } from "pg";
import { DbtRunner } from "../dist/cli/runner.js";
import { PostgresAdapter } from "../dist/adapter/postgres/postgres-adapter.js";

test("builds a dbt project through the PostgreSQL adapter", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-postgres-e2e-"));
  const projectDirectory = path.join(root, "project");
  const profilesDirectory = path.join(root, "profiles");
  const schemaSuffix = `postgres_e2e_${process.pid}`;
  const schemaName = `main_${schemaSuffix}`;
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
  let pool;

  try {
    await server.start();
    const [host, port] = server.getServerConn().split(":");
    pool = new Pool({ host, port: Number(port), user: "postgres", password: "postgres", database: "postgres", ssl: false, max: 1 });

    await mkdir(path.join(projectDirectory, "models"), { recursive: true });
    await mkdir(profilesDirectory, { recursive: true });
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      [
        "name: postgres_e2e",
        "version: '1.0.0'",
        "config-version: 2",
        "profile: postgres_e2e",
        "models:",
        "  postgres_e2e:",
        `    +schema: ${schemaSuffix}`,
        "    +materialized: table",
      ].join("\n"),
    );
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1::bigint as id, 'paid'::text as status\n");
    await writeFile(path.join(projectDirectory, "models", "summary.sql"), "select count(*)::int as order_count from {{ ref('orders') }}\n");
    await writeFile(
      path.join(projectDirectory, "models", "schema.yml"),
      [
        "version: 2",
        "models:",
        "  - name: orders",
        "    columns:",
        "      - name: status",
        "        data_tests:",
        "          - accepted_values:",
        "              arguments:",
        "                values: [paid, pending]",
      ].join("\n"),
    );
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      [
        "postgres_e2e:",
        "  target: dev",
        "  outputs:",
        "    dev:",
        "      type: postgres",
        `      host: ${host}`,
        `      port: ${port}`,
        "      user: postgres",
        "      password: postgres",
        "      dbname: postgres",
        "      schema: main",
        "      sslmode: disable",
        "      threads: 1",
      ].join("\n"),
    );

    const built = await new DbtRunner().invoke(["build"], { projectDirectory, profilesDirectory });
    assert.equal(built.exitCode, 0, built.exception?.message);
    assert.ok(built.result?.some((entry) => entry.unique_id === "model.postgres_e2e.orders" && entry.status === "success"));
    assert.ok(built.result?.some((entry) => entry.unique_id === "model.postgres_e2e.summary" && entry.status === "success"));
    assert.ok(built.result?.some((entry) => entry.unique_id.startsWith("test.postgres_e2e.accepted_values") && entry.status === "pass"));

    const result = await pool.query(`SELECT order_count FROM "${schemaName}"."summary"`);
    assert.equal(Number(result.rows[0]?.order_count), 1);
    const adapter = new PostgresAdapter();
    try {
      await adapter.connect({
        profileName: "postgres_e2e",
        targetName: "dev",
        adapterType: "postgres",
        schema: schemaName,
        threads: 1,
        credentials: {},
        target: { type: "postgres", host, port: Number(port), user: "postgres", password: "postgres", dbname: "postgres", sslmode: "disable", retries: 0 },
      });
      const repeated = await adapter.execute("select 0; select 1 as value, 'two'::text as value, null::int as value", { fetch: true });
      assert.deepEqual(repeated.columns, ["value", "value", "value"]);
      assert.deepEqual(repeated.rows, [[1, "two", null]]);
      const typed = await adapter.execute(
        `SELECT 'a'::"char", 'text'::text, true::boolean, 1::bigint, 1::smallint, 1::integer, 1::oid,
          'a'::char(1), 'a'::varchar, DATE '2025-01-01', TIMESTAMP '2025-01-01', TIMESTAMPTZ '2025-01-01 UTC',
          1::real, 1::double precision, 1::numeric, '{}'::jsonb`,
        { fetch: true },
      );
      assert.deepEqual(typed.columnTypes, [
        "CHAR",
        "TEXT",
        "BOOLEAN",
        "BIGINT",
        "SMALLINT",
        "INTEGER",
        "OID",
        "CHAR",
        "VARCHAR",
        "DATE",
        "TIMESTAMP",
        "TIMESTAMPTZ",
        "REAL",
        "DOUBLE PRECISION",
        "NUMERIC",
        "OID 3802",
      ]);
      const relation = { schema: schemaName, identifier: "incremental_orders" };
      const model = { relation, materialized: "incremental", uniqueKey: "id", incrementalStrategy: "delete+insert" };
      await adapter.createModel({ ...model, sql: "SELECT 1 AS id, 'open'::text AS status UNION ALL SELECT 2, 'paid'" });
      await adapter.createModel({ ...model, sql: "SELECT 2 AS id, 'shipped'::text AS status UNION ALL SELECT 3, 'new'", onSchemaChange: "fail" });
      const rows = await adapter.execute('SELECT id, status FROM "' + schemaName + '"."incremental_orders" ORDER BY id', { fetch: true });
      assert.deepEqual(rows.rows, [
        [1, "open"],
        [2, "shipped"],
        [3, "new"],
      ]);
      await assert.rejects(
        adapter.createModel({ ...model, sql: "SELECT 4 AS id, 'new'::text AS status, 1 AS extra", onSchemaChange: "fail" }),
        (error) => error.code === "INCREMENTAL_SCHEMA_CHANGED",
      );
      await adapter.createModel({ ...model, sql: "SELECT 4 AS id, 'new'::text AS status, 1 AS extra", onSchemaChange: "append_new_columns" });
      const columns = await adapter.getColumnsInRelation(relation);
      assert.ok(columns.some((column) => column.name === "extra"));
      const batchRelation = { schema: schemaName, identifier: "daily_orders" };
      const batch = { id: "day", index: 0, total: 1, eventTime: "event_time", eventTimeStart: "2025-01-01", eventTimeEnd: "2025-01-02" };
      await adapter.createModel({
        relation: batchRelation,
        materialized: "table",
        sql: "SELECT 1 AS id, DATE '2025-01-01' AS event_time, 1 AS obsolete UNION ALL SELECT 2, DATE '2025-01-02', 2",
      });
      const batchModel = {
        relation: batchRelation,
        materialized: "incremental",
        incrementalStrategy: "microbatch",
        uniqueKey: "id",
        microbatch: batch,
        sql: "SELECT 1 AS id, DATE '2025-01-01' AS event_time, 4 AS quantity",
      };
      await assert.rejects(adapter.createModel({ ...batchModel, microbatch: undefined }), { code: "INVALID_MICROBATCH_CONFIG" });
      await assert.rejects(adapter.createModel({ ...batchModel, uniqueKey: [] }), { code: "INVALID_INCREMENTAL_CONFIG" });
      await assert.rejects(adapter.createModel({ ...batchModel, onSchemaChange: "fail" }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
      await adapter.createModel({ ...batchModel, onSchemaChange: "sync_all_columns" });
      const batchRows = await adapter.execute(`SELECT id, quantity FROM ${adapter.renderRelation(batchRelation)} ORDER BY id`, { fetch: true });
      assert.deepEqual(batchRows.rows, [
        [1, 4],
        [2, null],
      ]);
      assert.deepEqual(
        (await adapter.getColumnsInRelation(batchRelation)).map((column) => column.name),
        ["id", "event_time", "quantity"],
      );
      const viewModel = {
        relation: { schema: schemaName, identifier: "order_totals" },
        materialized: "materialized_view",
        sql: "SELECT 1 AS id",
        modelConfig: { indexes: [{ columns: ["id"], unique: true }] },
      };
      await adapter.createModel(viewModel);
      await adapter.createModel(viewModel);
      await assert.rejects(
        adapter.createModel({ ...viewModel, modelConfig: { indexes: [], on_configuration_change: "fail" } }),
        (error) => error.code === "MATERIALIZED_VIEW_CONFIGURATION_CHANGED",
      );
      await adapter.createModel({ ...viewModel, modelConfig: { indexes: [], on_configuration_change: "apply" } });
      const snapshot = {
        relation: { schema: schemaName, identifier: "order_snapshot" },
        config: { strategy: "check", unique_key: "id", check_cols: ["status"] },
      };
      await adapter.createSnapshot({ ...snapshot, sql: "SELECT 1 AS id, 'open'::text AS status" });
      await adapter.createSnapshot({ ...snapshot, sql: "SELECT 1 AS id, 'paid'::text AS status" });
      const history = await adapter.execute('SELECT status FROM "' + schemaName + '"."order_snapshot" ORDER BY status', { fetch: true });
      assert.deepEqual(history.rows, [["open"], ["paid"]]);
      const composite = { schema: schemaName, identifier: "account_snapshot" };
      await adapter.createSnapshot({
        relation: composite,
        config: { strategy: "timestamp", unique_key: ["tenant", "id"], updated_at: "changed_at" },
        nullSafeKeyEquality: true,
        sql: `select *, timestamp '2025-01-01' as changed_at from
              (values ('us|east', '7'), ('us', 'east|7'), ('us', null), ('us', '')) as accounts(tenant, id)`,
      });
      const ids = await adapter.execute(`select count(distinct dbt_scd_id)::int from ${adapter.renderRelation(composite)}`, { fetch: true });
      assert.deepEqual(ids.rows, [[4]]);
      for (const mode of ["new_record", "invalidate"]) {
        const relation = { schema: schemaName, identifier: `restored_${mode}` };
        const sql = "SELECT 1 AS id, timestamp '2020-01-01' AS changed_at";
        const config = { strategy: "timestamp", unique_key: "id", updated_at: "changed_at", hard_deletes: mode };
        for (const query of [sql, `${sql} WHERE FALSE`, sql, sql]) {
          await adapter.createSnapshot({ relation, config, sql: query });
        }
        const restored = await adapter.execute(
          `SELECT count(*)::int as versions, count(distinct dbt_scd_id)::int as identities, count(*) filter (where dbt_valid_to is null)::int as current_rows,
                  bool_and(dbt_valid_from < dbt_valid_to) as positive, bool_and(dbt_valid_from >= previous_end) as ordered
             FROM (SELECT *, lag(dbt_valid_to) over (order by dbt_valid_from) as previous_end FROM ${adapter.renderRelation(relation)}) AS versions`,
          { fetch: true },
        );
        const count = mode === "new_record" ? 3 : 2;
        assert.deepEqual(restored.rows, [[count, count, 1, true, true]]);
      }
      const contractRelation = { schema: schemaName, identifier: "contract_orders" };
      const contract = {
        columns: [{ name: "id", dataType: "INTEGER", constraints: [{ type: "not_null" }] }],
        constraints: [],
      };
      const contracted = { relation: contractRelation, materialized: "table", contract, contractEnforced: true };
      await adapter.createModel({ ...contracted, sql: "SELECT 1 AS id" });
      await assert.rejects(adapter.createModel({ ...contracted, sql: "SELECT NULL::integer AS id" }));
      const preserved = await adapter.execute('SELECT id FROM "' + schemaName + '"."contract_orders"', { fetch: true });
      assert.deepEqual(preserved.rows, [[1]]);
      const appendRelation = { schema: schemaName, identifier: "contract_append" };
      const append = { relation: appendRelation, materialized: "incremental", incrementalStrategy: "append", contractEnforced: true, contract };
      await adapter.createModel({ ...append, sql: "SELECT 1 AS id" });
      await adapter.createModel({ ...append, sql: "SELECT 2 AS id" });
      await assert.rejects(adapter.createModel({ ...append, sql: "SELECT 3 AS id, 4 AS quantity" }), { code: "INCREMENTAL_SCHEMA_CHANGED" });
      await adapter.createModel({ ...append, sql: "SELECT 3 AS id, 4 AS quantity", onSchemaChange: "append_new_columns" });
      await assert.rejects(adapter.createModel({ ...append, sql: "SELECT 4 AS id" }), { code: "MODEL_CONTRACT_MISMATCH" });
      assert.deepEqual((await adapter.execute(`SELECT id, quantity FROM ${adapter.renderRelation(appendRelation)} ORDER BY id`, { fetch: true })).rows, [
        [1, null],
        [2, null],
        [3, 4],
      ]);
      await adapter.createModel({
        relation,
        materialized: "incremental",
        incrementalStrategy: "custom",
        uniqueKey: "id",
        sql: "SELECT 5 AS id, 'custom'::text AS status, 2 AS extra",
        renderIncrementalStrategySql: async ({ tempRelation }) =>
          'INSERT INTO "' + schemaName + '"."incremental_orders" SELECT * FROM "' + tempRelation.identifier + '"',
      });
      const custom = await adapter.execute('SELECT status FROM "' + schemaName + '"."incremental_orders" WHERE id = 5', { fetch: true });
      assert.deepEqual(custom.rows, [["custom"]]);

      const moved = { schema: "moved_orders", identifier: "renamed" };
      await adapter.createSchema(moved.schema);
      await adapter.renameRelation({ schema: schemaName, identifier: "contract_orders" }, moved);
      assert.equal(await adapter.relationExists(moved), true);
      assert.equal(await adapter.relationExists(contractRelation), false);
      await adapter.withExecutionContext(async () => {
        await adapter.beginTransaction();
        await assert.rejects(adapter.beginTransaction(), { code: "TRANSACTION_ALREADY_ACTIVE" });
        await adapter.execute(`INSERT INTO "moved_orders"."renamed" VALUES (2)`);
        await adapter.rollbackTransaction();
        await adapter.beginTransaction();
        await adapter.execute(`INSERT INTO "moved_orders"."renamed" VALUES (3)`);
        await adapter.commitTransaction();
        await adapter.commitTransaction();
      });
      assert.deepEqual((await adapter.execute('SELECT id FROM "moved_orders"."renamed" ORDER BY id', { fetch: true })).rows, [[1], [3]]);
      await assert.rejects(adapter.renameRelation({ ...moved, database: "a" }, { ...moved, database: "b" }), { code: "UNSUPPORTED_RELATION_RENAME" });
      await adapter.dropRelation({ schema: schemaName, identifier: "absent" });
      await adapter.dropSchema(moved.schema);

      const sourceColumns = { schema: schemaName, identifier: "wide_columns" };
      const targetColumns = { schema: schemaName, identifier: "narrow_columns" };
      await adapter.execute(`CREATE TABLE ${adapter.renderRelation(sourceColumns)} (label varchar(40))`);
      await adapter.execute(`CREATE TABLE ${adapter.renderRelation(targetColumns)} (label varchar(5))`);
      await adapter.expandTargetColumnTypes(sourceColumns, targetColumns);
      assert.match((await adapter.getColumnsInRelation(targetColumns))[0].type, /varchar\(40\)|character varying\(40\)/i);
      await adapter.expandTargetColumnTypes(sourceColumns, targetColumns);
      const functionRelation = { schema: schemaName, identifier: "increment_value" };
      await adapter.createFunction({
        relation: functionRelation,
        body: "SELECT value + 1",
        metadata: {
          language: "sql",
          type: "scalar",
          volatility: "deterministic",
          arguments: [{ name: "value", dataType: "integer" }],
          returns: { dataType: "integer" },
        },
      });
      assert.deepEqual((await adapter.execute(`SELECT ${adapter.renderRelation(functionRelation)}(41)`, { fetch: true })).rows, [[42]]);

      const seedFile = path.join(root, "seed.csv");
      await writeFile(
        seedFile,
        "id,large,amount,active,day,created,label\n1,2147483648,1.5,true,2025-01-01,2025-01-01 12:00:00,hello\n2,2147483649,2.5,false,2025-01-02,2025-01-02 12:00:00,\n",
      );
      const seed = { schema: schemaName, identifier: "seeded" };
      await adapter.loadSeed({ relation: seed, filePath: seedFile });
      assert.deepEqual(
        (await adapter.getColumnsInRelation(seed)).map((column) => column.type),
        ["integer", "bigint", "numeric", "boolean", "date", "timestamp without time zone", "text"],
      );
      assert.equal((await adapter.execute(`SELECT count(*)::int AS n FROM ${adapter.renderRelation(seed)}`, { fetch: true })).rows[0][0], 2);
      await adapter.loadSeed({ relation: seed, filePath: seedFile, empty: true });
      assert.equal((await adapter.execute(`SELECT count(*)::int AS n FROM ${adapter.renderRelation(seed)}`, { fetch: true })).rows[0][0], 0);
      const relations = await adapter.listRelationsInSchema({ schema: schemaName });
      assert.ok(relations.some((entry) => entry.identifier === "seeded" && entry.type === "table"));
      assert.ok(relations.some((entry) => entry.identifier === "order_totals" && entry.type === "materialized_view"));
      for (const csv of ["", "id,id\n1,2", "id,label\n1", ",label\n1,2"]) {
        await writeFile(seedFile, csv);
        await assert.rejects(adapter.loadSeed({ relation: seed, filePath: seedFile }), { code: "INVALID_SEED_CSV" });
      }
      await assert.rejects(adapter.loadSeed({ relation: seed, filePath: seedFile, config: { delimiter: "::" } }), { code: "INVALID_SEED_CSV" });
      await assert.rejects(adapter.getColumnsInQuery(" ; "), { code: "EMPTY_MODEL" });
      await assert.rejects(adapter.createModel({ relation, materialized: "table", sql: " ; " }), { code: "EMPTY_MODEL" });
      await assert.rejects(adapter.createSnapshot({ ...snapshot, sql: " ; " }), { code: "EMPTY_SNAPSHOT" });
      await assert.rejects(adapter.createModel({ ...model, sql: "SELECT 1 AS id", incrementalStrategy: "unknown" }), {
        code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
      });
      await assert.rejects(adapter.createModel({ ...model, sql: "SELECT 1 AS id", uniqueKey: [] }), { code: "INVALID_INCREMENTAL_CONFIG" });
      for (const indexes of [
        "id",
        [null],
        [{ columns: [] }],
        [{ columns: ["id"], unique: "yes" }],
        [{ columns: ["id"], type: "other" }],
        [{ columns: ["id"], extra: true }],
      ]) {
        await assert.rejects(adapter.createModel({ ...viewModel, modelConfig: { indexes } }), { code: "INVALID_INDEX_CONFIG" });
      }
      await assert.rejects(adapter.createModel({ ...viewModel, modelConfig: { on_configuration_change: "invalid" } }), { code: "INVALID_MODEL_CONFIG" });
    } finally {
      await adapter.close();
    }
    const connectionProfile = {
      profileName: "postgres_e2e",
      targetName: "dev",
      adapterType: "postgres",
      schema: "main",
      threads: 1,
      credentials: {},
      target: { type: "postgres", host, port: Number(port), user: "postgres", dbname: "postgres", retries: 0 },
    };
    for (const sslmode of ["prefer", "allow"]) {
      const connection = new PostgresAdapter();
      try {
        await connection.connect({ ...connectionProfile, target: { ...connectionProfile.target, sslmode, search_path: "public", keepalives_idle: 10 } });
        await connection.connect(connectionProfile);
        assert.deepEqual((await connection.execute("SELECT current_setting('search_path')", { fetch: true })).rows, [["public"]]);
      } finally {
        await connection.close();
      }
    }
    const invalid = new PostgresAdapter();
    await assert.rejects(invalid.connect({ ...connectionProfile, target: { ...connectionProfile.target, sslmode: "invalid" } }), { code: "INVALID_PROFILE" });
    await invalid.close();
  } finally {
    await pool?.end();
    await server.stop();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
