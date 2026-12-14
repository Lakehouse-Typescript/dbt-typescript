import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

test("loads a project seed and executes a project macro through the CLI process", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-seed-macro-e2e-"));
  const profilesDirectory = path.join(root, "profiles");
  const projectDirectory = path.join(root, "project");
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

    const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const invoke = promisify(execFile);
    const projectArgs = ["--project-dir", projectDirectory, "--profiles-dir", profilesDirectory];
    const seeded = await invoke(process.execPath, [cliPath, "seed", ...projectArgs], { cwd: projectDirectory });
    assert.match(seeded.stdout, /OK loaded "warehouse"\."main"\."people"/);

    const run = await invoke(process.execPath, [cliPath, "run", "--select", "uppercase_people", ...projectArgs], { cwd: projectDirectory });
    assert.match(run.stdout, /OK created "warehouse"\."main"\."uppercase_people" \(view\)/);

    const shown = await invoke(
      process.execPath,
      [cliPath, "show", "--inline", 'select id, normalized_name from "warehouse"."main"."uppercase_people" order by id', ...projectArgs],
      { cwd: projectDirectory },
    );
    assert.match(shown.stdout, /ADA LOVELACE/);
    assert.match(shown.stdout, /GRACE HOPPER/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
