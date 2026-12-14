import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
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
