import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { DbtRunner } from "../dist/cli/runner.js";

test("runs a temporary DuckDB project with incremental models, snapshots, and numeric query output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-duckdb-e2e-"));
  const profilesDirectory = path.join(root, "profiles");
  const projectDirectory = path.join(root, "project");
  const tables = [];
  const originalTable = console.table;
  try {
    await mkdir(path.join(projectDirectory, "models"), { recursive: true });
    await mkdir(path.join(projectDirectory, "snapshots"), { recursive: true });
    await mkdir(profilesDirectory, { recursive: true });
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      ["name: duckdb_e2e", "version: '1.0.0'", "config-version: 2", "profile: duckdb_e2e", "models:", "  duckdb_e2e:", "    +materialized: table"].join("\n"),
    );
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id, 'new' as status, TIMESTAMP '2026-12-01 00:00:00' as updated_at\n");
    await writeFile(path.join(projectDirectory, "models", "summary.sql"), "select count(*) as order_count from {{ ref('orders') }}\n");
    await writeFile(
      path.join(projectDirectory, "models", "incremental_orders.sql"),
      "{{ config(materialized='incremental', incremental_strategy='merge', unique_key='id') }}\nselect 1 as id, 'new' as status\n",
    );
    await writeFile(
      path.join(projectDirectory, "snapshots", "orders_snapshot.sql"),
      [
        "{% snapshot orders_snapshot %}",
        "{{ config(target_schema='main', unique_key='id', strategy='timestamp', updated_at='updated_at') }}",
        "select * from {{ ref('orders') }}",
        "{% endsnapshot %}",
      ].join("\n"),
    );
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
        "              values: [new, paid]",
      ].join("\n"),
    );
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      ["duckdb_e2e:", "  target: dev", "  outputs:", "    dev:", "      type: duckdb", "      path: ./warehouse.duckdb", "      schema: main"].join("\n"),
    );

    const runner = new DbtRunner();
    const projectOptions = { projectDirectory, profilesDirectory };
    const parsed = await runner.invoke(["parse"], projectOptions);
    assert.equal(parsed.exitCode, 0, parsed.exception?.message);

    const built = await runner.invoke(["build"], { projectDirectory, profilesDirectory });
    assert.equal(built.exitCode, 0, built.exception?.message);
    assert.ok(built.result?.some((entry) => entry.unique_id === "model.duckdb_e2e.summary" && entry.status === "success"));
    assert.ok(built.result?.some((entry) => entry.unique_id.startsWith("test.duckdb_e2e.accepted_values") && entry.status === "pass"));

    const compiled = await runner.invoke(["compile", "--select", "summary"], projectOptions);
    assert.equal(compiled.exitCode, 0, compiled.exception?.message);
    assert.ok(compiled.result?.some((entry) => entry.unique_id === "model.duckdb_e2e.summary" && entry.status === "success"));

    const documentation = await runner.invoke(["docs", "generate"], projectOptions);
    assert.equal(documentation.exitCode, 0, documentation.exception?.message);
    assert.ok(documentation.catalog?.nodes["model.duckdb_e2e.orders"]);
    const catalogFile = JSON.parse(await readFile(path.join(projectDirectory, "target", "catalog.json"), "utf8"));
    assert.ok(catalogFile.nodes["model.duckdb_e2e.summary"]);

    const initialSnapshot = await runner.invoke(["snapshot"], { projectDirectory, profilesDirectory });
    assert.equal(initialSnapshot.exitCode, 0, initialSnapshot.exception?.message);

    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id, 'paid' as status, TIMESTAMP '2026-12-02 00:00:00' as updated_at\n");
    const update = await runner.invoke(["run", "--select", "orders"], { projectDirectory, profilesDirectory });
    assert.equal(update.exitCode, 0, update.exception?.message);

    const changedSnapshot = await runner.invoke(["snapshot"], { projectDirectory, profilesDirectory });
    assert.equal(changedSnapshot.exitCode, 0, changedSnapshot.exception?.message);

    await writeFile(
      path.join(projectDirectory, "models", "incremental_orders.sql"),
      "{{ config(materialized='incremental', incremental_strategy='merge', unique_key='id') }}\nselect 1 as id, 'paid' as status union all select 2 as id, 'new' as status\n",
    );
    const incrementalUpdate = await runner.invoke(["run", "--select", "incremental_orders"], { projectDirectory, profilesDirectory });
    assert.equal(incrementalUpdate.exitCode, 0, incrementalUpdate.exception?.message);

    console.table = (rows) => tables.push(rows);
    const shown = await runner.invoke(["show", "--inline", "select 3::BIGINT as value"], { projectDirectory, profilesDirectory });
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.equal(tables[0]?.[0]?.value, 3);

    const snapshotRows = await runner.invoke(
      [
        "show",
        "--inline",
        'select count(*) as versions, count(*) filter (where dbt_valid_to is null) as current_versions, (select count(*) from "warehouse"."main"."incremental_orders") as incremental_rows, (select count(*) from "warehouse"."main"."incremental_orders" where status = \'paid\') as paid_rows from "warehouse"."main"."orders_snapshot"',
      ],
      { projectDirectory, profilesDirectory },
    );
    assert.equal(snapshotRows.exitCode, 0, snapshotRows.exception?.message);
    assert.deepEqual(tables[1]?.[0], { versions: 2, current_versions: 1, incremental_rows: 2, paid_rows: 1 });
  } finally {
    console.table = originalTable;
    await rm(root, { recursive: true, force: true });
  }
});
