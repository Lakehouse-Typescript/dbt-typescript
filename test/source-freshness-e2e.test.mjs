import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { DbtRunner } from "../dist/cli/runner.js";

async function createFreshnessProject({
  loadedAt = new Date().toISOString(),
  loadedAtField = "loaded_at",
  loadedAtQuery,
  warnAfter = { count: 1, period: "hour" },
  errorAfter = { count: 3, period: "hour" },
} = {}) {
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
    await writeFile(path.join(projectDirectory, "seeds", "events.csv"), `id,loaded_at\n1,${loadedAt}\n`);
    await writeFile(
      path.join(projectDirectory, "models", "sources.yml"),
      [
        "version: 2",
        "sources:",
        "  - name: raw",
        "    schema: main",
        "    tables:",
        "      - name: events",
        ...(loadedAtQuery
          ? [`        loaded_at_query: "${loadedAtQuery}"`]
          : typeof loadedAtField === "string"
            ? [`        loaded_at_field: ${loadedAtField}`]
            : []),
        "        freshness:",
        `          warn_after: {count: ${warnAfter.count}, period: ${warnAfter.period}}`,
        `          error_after: {count: ${errorAfter.count}, period: ${errorAfter.period}}`,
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
    return {
      root,
      projectDirectory,
      options,
      runner,
      close: () => rm(root, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function readArtifact(projectDirectory, name) {
  return JSON.parse(await readFile(path.join(projectDirectory, "target", name), "utf8"));
}

test("evaluates source freshness and writes dbt freshness artifacts", async () => {
  const project = await createFreshnessProject({ loadedAt: "2099-01-01 00:00:00" });
  try {
    const sourceFreshness = await project.runner.invoke(["source", "freshness"], project.options);
    assert.equal(sourceFreshness.exitCode, 0, sourceFreshness.exception?.message);
    const sourcesArtifact = await readArtifact(project.projectDirectory, "sources.json");
    assert.equal(sourcesArtifact.results[0]?.unique_id, "source.freshness_e2e.raw.events");
    assert.equal(sourcesArtifact.results[0]?.status, "pass");

    const freshness = await project.runner.invoke(["freshness"], project.options);
    assert.equal(freshness.exitCode, 0, freshness.exception?.message);
    const freshnessArtifact = await readArtifact(project.projectDirectory, "freshness.json");
    assert.equal(freshnessArtifact.results[0]?.unique_id, "source.freshness_e2e.raw.events");
    assert.equal(freshnessArtifact.results[0]?.status, "Pass");
  } finally {
    await project.close();
  }
});

test("measures freshness with fields or queries and records threshold outcomes", async (context) => {
  const cases = [
    {
      name: "field measurement passes",
      ageHours: 0,
      status: "Pass",
      exitCode: 0,
      measurement: { loaded_at_field: "loaded_at" },
    },
    {
      name: "query measurement warns",
      ageHours: 2,
      status: "Warn",
      exitCode: 0,
      measurement: { loaded_at_query: "SELECT MAX(loaded_at) FROM main.events" },
    },
    {
      name: "field measurement errors",
      ageHours: 4,
      status: "Error",
      exitCode: 1,
      measurement: { loaded_at_field: "loaded_at" },
    },
  ];

  for (const scenario of cases) {
    await context.test(scenario.name, async () => {
      const loadedAt = new Date(Date.now() - scenario.ageHours * 60 * 60 * 1000).toISOString();
      const project = await createFreshnessProject({
        loadedAt,
        ...(scenario.measurement.loaded_at_field ? { loadedAtField: scenario.measurement.loaded_at_field } : {}),
        ...(scenario.measurement.loaded_at_query ? { loadedAtQuery: scenario.measurement.loaded_at_query } : {}),
      });
      try {
        const result = await project.runner.invoke(["freshness"], project.options);
        assert.equal(result.exitCode, scenario.exitCode, result.exception?.message);
        const freshnessArtifact = await readArtifact(project.projectDirectory, "freshness.json");
        const freshnessRow = freshnessArtifact.results[0];
        assert.equal(freshnessRow?.status, scenario.status);
        assert.equal(freshnessRow?.criteria.loaded_at_field, scenario.measurement.loaded_at_field);
        assert.equal(freshnessRow?.criteria.loaded_at_query, scenario.measurement.loaded_at_query);

        const sourcesArtifact = await readArtifact(project.projectDirectory, "sources.json");
        assert.equal(sourcesArtifact.results[0]?.status, scenario.status.toLowerCase());
      } finally {
        await project.close();
      }
    });
  }
});

test("uses adapter relation metadata when no timestamp field or query is configured", async () => {
  const project = await createFreshnessProject({ loadedAtField: null });
  const original = DuckDbAdapter.prototype.getRelationLastModifiedAt;
  let requestedRelation;
  DuckDbAdapter.prototype.getRelationLastModifiedAt = async (relation) => {
    requestedRelation = relation;
    return new Date();
  };
  try {
    const result = await project.runner.invoke(["freshness"], project.options);
    assert.equal(result.exitCode, 0, result.exception?.message);
    assert.equal(requestedRelation?.identifier, "events");
    const freshnessArtifact = await readArtifact(project.projectDirectory, "freshness.json");
    assert.equal(freshnessArtifact.results[0]?.status, "Pass");
    assert.equal(freshnessArtifact.results[0]?.criteria.loaded_at_field, undefined);
    assert.equal(freshnessArtifact.results[0]?.criteria.loaded_at_query, undefined);
  } finally {
    if (original) DuckDbAdapter.prototype.getRelationLastModifiedAt = original;
    else delete DuckDbAdapter.prototype.getRelationLastModifiedAt;
    await project.close();
  }
});
