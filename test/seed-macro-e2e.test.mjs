import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { DbtRunner } from "../dist/cli/runner.js";

test("loads a project seed and executes a project macro through the CLI", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-seed-macro-e2e-"));
  const profilesDirectory = path.join(root, "profiles");
  const projectDirectory = path.join(root, "project");
  const tables = [];
  const originalTable = console.table;
  try {
    await mkdir(path.join(projectDirectory, "models"), { recursive: true });
    await mkdir(path.join(projectDirectory, "seeds"), { recursive: true });
    await mkdir(path.join(projectDirectory, "macros"), { recursive: true });
    await mkdir(profilesDirectory, { recursive: true });
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      ["name: seed_macro_e2e", "version: '1.0.0'", "config-version: 2", "profile: seed_macro_e2e"].join("\n"),
    );
    await writeFile(path.join(projectDirectory, "seeds", "people.csv"), "id,name\n1,ada lovelace\n2,grace hopper\n");
    await writeFile(path.join(projectDirectory, "macros", "uppercase.sql"), "{% macro uppercase(identifier) %}upper({{ identifier }}){% endmacro %}\n");
    await writeFile(
      path.join(projectDirectory, "models", "uppercase_people.sql"),
      "select id, {{ uppercase('name') }} as normalized_name from {{ ref('people') }}\n",
    );
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      ["seed_macro_e2e:", "  target: dev", "  outputs:", "    dev:", "      type: duckdb", "      path: ./warehouse.duckdb", "      schema: main"].join("\n"),
    );

    const runner = new DbtRunner();
    const options = { projectDirectory, profilesDirectory };
    const seeded = await runner.invoke(["seed"], options);
    assert.equal(seeded.exitCode, 0, seeded.exception?.message);
    assert.ok(seeded.result?.some((entry) => entry.unique_id === "seed.seed_macro_e2e.people" && entry.status === "success"));

    const run = await runner.invoke(["run", "--select", "uppercase_people"], options);
    assert.equal(run.exitCode, 0, run.exception?.message);
    assert.ok(run.result?.some((entry) => entry.unique_id === "model.seed_macro_e2e.uppercase_people" && entry.status === "success"));

    console.table = (rows) => tables.push(rows);
    const shown = await runner.invoke(["show", "--inline", 'select id, normalized_name from "warehouse"."main"."uppercase_people" order by id'], options);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.deepEqual(tables[0], [
      { id: 1, normalized_name: "ADA LOVELACE" },
      { id: 2, normalized_name: "GRACE HOPPER" },
    ]);
  } finally {
    console.table = originalTable;
    await rm(root, { recursive: true, force: true });
  }
});
