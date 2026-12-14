import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { DbtRunner } from "../dist/cli/runner.js";

test("creates a starter project and recognizes it on a later init invocation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-init-e2e-"));
  const projectDirectory = path.join(root, "analytics");
  const profilesDirectory = path.join(root, "profiles");
  try {
    const runner = new DbtRunner();
    const created = await runner.invoke(["init", "analytics", "--skip-profile-setup"], { projectDirectory, profilesDirectory });
    assert.equal(created.exitCode, 0, created.exception?.message);

    const project = await readFile(path.join(projectDirectory, "dbt_project.yml"), "utf8");
    assert.match(project, /name: analytics/);
    assert.match(project, /profile: analytics/);
    assert.equal(await readFile(path.join(projectDirectory, "models", "example.sql"), "utf8"), "select 1 as id, 'dbt-typescript' as engine\n");
    assert.match(await readFile(path.join(projectDirectory, ".gitignore"), "utf8"), /target\//);

    const existing = await runner.invoke(["init", "--skip-profile-setup"], { projectDirectory, profilesDirectory });
    assert.equal(existing.exitCode, 0, existing.exception?.message);
    assert.equal(await readFile(path.join(projectDirectory, "dbt_project.yml"), "utf8"), project);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("builds an existing project profile from typed project template defaults", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-init-profile-template-"));
  const projectDirectory = path.join(root, "project");
  const profilesDirectory = path.join(root, "profiles");
  try {
    await mkdir(projectDirectory, { recursive: true });
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      ["name: profile_template_e2e", "version: '1.0.0'", "config-version: 2", "profile: profile_template_e2e"].join("\n"),
    );
    await writeFile(
      path.join(projectDirectory, "profile_template.yml"),
      [
        "fixed:",
        "  type: duckdb",
        "  target: local",
        "  path: ./template.duckdb",
        "prompts:",
        "  schema:",
        "    type: string",
        "    default: analytics",
        "  threads:",
        "    type: int",
        "    default: 8",
        "  read_only:",
        "    type: bool",
        "    default: false",
      ].join("\n"),
    );

    const result = await new DbtRunner().invoke(["init"], { projectDirectory, profilesDirectory });
    assert.equal(result.exitCode, 0, result.exception?.message);
    const profilesDocument = parseDocument(await readFile(path.join(profilesDirectory, "profiles.yml"), "utf8"));
    const profiles = profilesDocument.toJS();
    assert.deepEqual(profiles.profile_template_e2e, {
      target: "local",
      outputs: {
        local: {
          type: "duckdb",
          path: "./template.duckdb",
          schema: "analytics",
          threads: 8,
          read_only: false,
        },
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
