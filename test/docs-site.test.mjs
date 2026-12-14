import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { DbtRunner } from "../dist/cli/runner.js";
import { copyDocumentationArtifacts, docsAppHtml, documentationHtml, syncDocumentationIndex } from "../dist/cli/docs.js";

test("renders the static and interactive documentation pages with escaped project content", () => {
  const project = { config: { name: "sales & operations" } };
  const discovered = {
    docs: [{ packageName: "sales & operations", name: "__overview__", contents: "# Welcome" }],
    nodes: [
      {
        resourceType: "model",
        packageName: "sales & operations",
        uniqueId: "model.sales_ops.events",
        name: "events <today>",
        schema: "main",
        alias: "events",
        description: "Customer <events>",
        columns: [{ name: "event_type &", description: "A useful label" }],
        dependsOn: [],
      },
    ],
    sources: [],
    exposures: [],
    semanticModels: [],
    metrics: [],
    savedQueries: [],
  };

  const staticPage = documentationHtml(project, discovered);
  const interactivePage = docsAppHtml(project);
  assert.match(staticPage, /sales &amp; operations documentation/);
  assert.match(staticPage, /events &lt;today&gt;/);
  assert.match(staticPage, /event_type &amp;/);
  assert.match(interactivePage, /<h1 id="project-name">sales &amp; operations<\/h1>/);
});

test("copies documentation artifacts and synchronizes an index from inside its target", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-docs-site-test-"));
  try {
    const source = path.join(root, "source");
    const target = path.join(root, "target");
    await mkdir(path.join(source, "assets"), { recursive: true });
    await mkdir(path.join(source, "index"), { recursive: true });
    await writeFile(path.join(source, "index.html"), "<h1>Project</h1>");
    await writeFile(path.join(source, "catalog.json"), "{}");
    await writeFile(path.join(source, "manifest.json"), "{}");
    await writeFile(path.join(source, "assets", "app.js"), "export {};");
    await writeFile(path.join(source, "index", "dbt.models.parquet"), "catalog");

    await copyDocumentationArtifacts(source, target, false);
    await assert.rejects(readFile(path.join(target, "manifest.json")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(target, "assets", "app.js"), "utf8"), "export {};");
    assert.equal(await readFile(path.join(target, "index", "dbt.models.parquet"), "utf8"), "catalog");

    await copyDocumentationArtifacts(source, target, true);
    assert.equal(await readFile(path.join(target, "manifest.json"), "utf8"), "{}");

    const nestedSource = path.join(target, "index", "generated");
    await mkdir(nestedSource, { recursive: true });
    await writeFile(path.join(nestedSource, "dbt.models.parquet"), "updated catalog");
    await syncDocumentationIndex(nestedSource, target);
    assert.equal(await readFile(path.join(target, "index", "dbt.models.parquet"), "utf8"), "updated catalog");
    assert.deepEqual(await readdir(target), ["assets", "catalog.json", "index", "index.html", "manifest.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generates a documentation site from a temporary DuckDB project", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-docs-generate-e2e-"));
  const projectDirectory = path.join(root, "project");
  const profilesDirectory = path.join(root, "profiles");
  try {
    await mkdir(path.join(projectDirectory, "models"), { recursive: true });
    await mkdir(profilesDirectory, { recursive: true });
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      ["name: docs_site_e2e", "version: '1.0.0'", "config-version: 2", "profile: docs_site_e2e"].join("\n"),
    );
    await writeFile(path.join(projectDirectory, "models", "events.sql"), "select 1 as event_id");
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      ["docs_site_e2e:", "  target: dev", "  outputs:", "    dev:", "      type: duckdb", "      path: ./warehouse.duckdb", "      schema: main"].join("\n"),
    );

    const result = await new DbtRunner().invoke(["docs", "generate"], { projectDirectory, profilesDirectory });
    assert.equal(result.exitCode, 0, result.exception?.message);
    const index = await readFile(path.join(projectDirectory, "target", "index.html"), "utf8");
    assert.match(index, /docs_site_e2e documentation/);
    assert.match(index, /id="graph-tab"/);
    assert.ok((await readFile(path.join(projectDirectory, "target", "assets", "app.js"), "utf8")).includes("graph"));
    assert.ok((await readFile(path.join(projectDirectory, "target", "index", "dbt.models.parquet"))).length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
