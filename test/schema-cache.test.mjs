import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSchemaCache, saveSchemaCache } from "../dist/project/schema-cache.js";

function emptyCache() {
  return { metadata: new Map(), columns: new Map() };
}

async function withProject(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-schema-cache-"));
  try {
    await run({ root, config: { targetPath: "target" } }, path.join(root, "target/private/metadata/warehouse/schemas"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("persists relation metadata and columns with isolated identities and refresh intervals", async () => {
  await withProject(async (project, directory) => {
    const profile = { profileName: "analytics", targetName: "dev" };
    const cache = emptyCache();
    const now = Date.now();
    cache.metadata.set("orders", { type: "table", isIceberg: true });
    cache.metadata.set("missing", null);
    cache.columns.set("orders", [{ name: "id", type: "INTEGER" }]);
    cache.columns.set("future", []);
    cache.metadataCachedAt = new Map([
      ["orders", now - 10000],
      ["missing", now],
    ]);
    cache.columnsCachedAt = new Map([
      ["orders", now - 10000],
      ["future", now + 100000],
    ]);
    const absent = emptyCache();
    await loadSchemaCache(project, profile, "duckdb", absent, new Map());
    assert.equal(absent.metadata.size, 0);
    await saveSchemaCache(project, profile, "duckdb", cache);
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const file = path.join(directory, files[0]);
    assert.equal(JSON.parse(await readFile(file, "utf8")).version, 1);
    const loaded = emptyCache();
    await loadSchemaCache(
      project,
      profile,
      "duckdb",
      loaded,
      new Map([
        ["orders", 5000],
        ["future", 1],
      ]),
    );
    assert.equal(loaded.metadata.has("orders"), false);
    assert.equal(loaded.columns.has("orders"), false);
    assert.equal(loaded.metadata.get("missing"), null);
    assert.deepEqual(loaded.columns.get("future"), []);
    assert.equal(loaded.columnsCachedAt.get("future"), now + 100000);
    const other = emptyCache();
    await loadSchemaCache(project, { ...profile, targetName: "prod" }, "duckdb", other, new Map());
    assert.equal(other.metadata.size, 0);
    const all = emptyCache();
    await loadSchemaCache(project, profile, "duckdb", all, new Map());
    assert.deepEqual(all.metadata.get("orders"), cache.metadata.get("orders"));
    assert.deepEqual(all.columns.get("orders"), cache.columns.get("orders"));
  });
});

test("ignores corrupt, mismatched, and invalid cached entries", async () => {
  await withProject(async (project, directory) => {
    await saveSchemaCache(project, undefined, "duckdb", emptyCache());
    const file = path.join(directory, (await readdir(directory))[0]);
    const valid = JSON.parse(await readFile(file, "utf8"));
    for (const contents of [
      "{",
      "null",
      JSON.stringify({ ...valid, version: 2 }),
      JSON.stringify({ ...valid, identity: "other" }),
      JSON.stringify({ ...valid, entries: [] }),
    ]) {
      await writeFile(file, contents);
      const cache = emptyCache();
      await loadSchemaCache(project, undefined, "duckdb", cache, new Map());
      assert.equal(cache.metadata.size + cache.columns.size, 0);
    }
    const cachedAt = Date.now();
    await writeFile(
      file,
      JSON.stringify({
        ...valid,
        entries: {
          invalid: null,
          badTime: { metadata: { cachedAt: "yesterday", value: null } },
          badMetadata: { metadata: { cachedAt, value: { type: "table", isIceberg: "yes" } } },
          badColumns: { columns: { cachedAt, value: [{ name: "id" }] } },
          good: { metadata: { cachedAt, value: { type: "view", isTransient: false } }, columns: { cachedAt, value: [{ name: "id", type: "INT" }] } },
        },
      }),
    );
    const cache = emptyCache();
    await loadSchemaCache(project, undefined, "duckdb", cache, new Map());
    assert.deepEqual([...cache.metadata.keys()], ["good"]);
    assert.deepEqual([...cache.columns.keys()], ["good"]);
  });
});

test("rethrows schema cache read errors other than a missing file", async () => {
  await withProject(async (project, directory) => {
    await saveSchemaCache(project, undefined, "duckdb", emptyCache());
    const filePath = path.join(directory, (await readdir(directory))[0]);
    await rm(filePath);
    await mkdir(filePath);
    await assert.rejects(loadSchemaCache(project, undefined, "duckdb", emptyCache(), new Map()), { code: "EISDIR" });
  });
});
