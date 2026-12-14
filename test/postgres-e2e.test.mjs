import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Pool } from "pg";
import { DbtRunner } from "../dist/cli/runner.js";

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
  } finally {
    await pool?.end();
    await server.stop();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
