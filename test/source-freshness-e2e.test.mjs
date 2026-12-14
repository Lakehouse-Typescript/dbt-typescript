import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { DbtRunner } from "../dist/cli/runner.js";

test("evaluates source freshness and writes dbt freshness artifacts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-source-freshness-e2e-"));
  const profilesDirectory = path.join(root, "profiles");
  const projectDirectory = path.join(root, "project");
  try {
    await mkdir(path.join(projectDirectory, "models"), { recursive: true });
    await mkdir(path.join(projectDirectory, "seeds"), { recursive: true });
    await mkdir(profilesDirectory, { recursive: true });
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      ["name: freshness_e2e", "version: '1.0.0'", "config-version: 2", "profile: freshness_e2e"].join("\n"),
    );
    await writeFile(path.join(projectDirectory, "seeds", "events.csv"), "id,loaded_at\n1,2099-01-01 00:00:00\n");
    await writeFile(
      path.join(projectDirectory, "models", "sources.yml"),
      [
        "version: 2",
        "sources:",
        "  - name: raw",
        "    schema: main",
        "    tables:",
        "      - name: events",
        "        loaded_at_field: loaded_at",
        "        freshness:",
        "          warn_after: {count: 1, period: day}",
        "          error_after: {count: 2, period: day}",
      ].join("\n"),
    );
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      ["freshness_e2e:", "  target: dev", "  outputs:", "    dev:", "      type: duckdb", "      path: ./warehouse.duckdb", "      schema: main"].join("\n"),
    );

    const options = { projectDirectory, profilesDirectory };
    const runner = new DbtRunner();
    const seeded = await runner.invoke(["seed"], options);
    assert.equal(seeded.exitCode, 0, seeded.exception?.message);

    const sourceFreshness = await runner.invoke(["source", "freshness"], options);
    assert.equal(sourceFreshness.exitCode, 0, sourceFreshness.exception?.message);
    const sourcesArtifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "sources.json"), "utf8"));
    assert.equal(sourcesArtifact.results[0]?.unique_id, "source.freshness_e2e.raw.events");
    assert.equal(sourcesArtifact.results[0]?.status, "pass");

    const freshness = await runner.invoke(["freshness"], options);
    assert.equal(freshness.exitCode, 0, freshness.exception?.message);
    const freshnessArtifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "freshness.json"), "utf8"));
    assert.equal(freshnessArtifact.results[0]?.unique_id, "source.freshness_e2e.raw.events");
    assert.equal(freshnessArtifact.results[0]?.status, "Pass");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
