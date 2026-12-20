import assert from "node:assert/strict";
import fsPromises, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deserialize, serialize } from "node:v8";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import {
  getPartialParseContext,
  PARTIAL_PARSE_CACHE_VERSION,
  partialParseCachePath,
  partialParseFromEnvironment,
  partialParseNodeContextKey,
  partialParseNodeSignature,
  partialParseReuseIsSafe,
  preparePartialParseNodeCache,
  projectInputKey,
  readPartialParseCache,
  saveParsedNodeCache,
  writePartialParseCache,
} from "../dist/project/partial-parse.js";

test("propagates access errors when fingerprinting project inputs", async (t) => {
  await withProject(async ({ project }) => {
    const denied = Object.assign(new Error("access denied"), { code: "EACCES" });
    const originalReaddir = fsPromises.readdir;
    const originalReadFile = fsPromises.readFile;
    for (const [method, target, original] of [
      ["readdir", path.join(project.root, "models"), originalReaddir],
      ["readFile", path.join(project.root, "models", "base.sql"), originalReadFile],
    ]) {
      const mock = t.mock.method(fsPromises, method, async (file, ...options) => {
        if (String(file) === target) throw denied;
        return original(file, ...options);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(projectInputKey([project], {}, []), (error) => error === denied);
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    }
  });
});

async function withProject(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-parse-cache-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: cache_test\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "base.sql"), "select 1 as id");
    await writeFile(path.join(root, "models", "child.sql"), "select * from {{ ref('base') }}");
    await writeFile(path.join(root, "models", "other.sql"), "select 2 as id");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: true });
    await run({ project, discovered, cachePath: partialParseCachePath(project) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("validates partial parsing environment settings and precedence", () => {
  const names = ["DBT_ENGINE_PARTIAL_PARSE", "DBT_PARTIAL_PARSE"];
  const previous = names.map((name) => process.env[name]);
  try {
    for (const name of names) delete process.env[name];
    assert.equal(partialParseFromEnvironment(), undefined);
    for (const [value, expected] of [
      [" YES ", true],
      ["0", false],
      ["False", false],
      ["1", true],
    ]) {
      process.env.DBT_PARTIAL_PARSE = value;
      assert.equal(partialParseFromEnvironment(), expected);
    }
    process.env.DBT_ENGINE_PARTIAL_PARSE = "no";
    assert.equal(partialParseFromEnvironment(), false);
    process.env.DBT_ENGINE_PARTIAL_PARSE = "maybe";
    assert.throws(partialParseFromEnvironment, { code: "CLI_USAGE" });
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
});

test("rejects malformed cache records and cleans up failed writes", async () => {
  await withProject(async ({ cachePath }) => {
    const valid = deserialize(await readFile(cachePath));
    assert.ok(await readPartialParseCache(cachePath));
    for (const value of [
      null,
      [],
      { ...valid, version: -1 },
      { ...valid, inputKey: 12 },
      { ...valid, discovered: {} },
      { ...valid, discovered: { ...valid.discovered, projectEnvVars: [42] } },
      { ...valid, nodeContextKey: 1 },
      { ...valid, nodes: [] },
      { ...valid, nodes: { invalid: { signature: "a", node: { uniqueId: "x", dependsOn: [42] } } } },
    ]) {
      await writeFile(cachePath, serialize(value));
      assert.equal(await readPartialParseCache(cachePath), undefined);
    }
    await writeFile(cachePath, "invalid binary");
    assert.equal(await readPartialParseCache(cachePath), undefined);
    await writePartialParseCache(cachePath, { version: PARTIAL_PARSE_CACHE_VERSION, inputKey: "restored" });
    assert.equal((await readPartialParseCache(cachePath)).inputKey, "restored");
    await writePartialParseCache(path.join(cachePath, "child"), valid);
  });
});

test("reuses unchanged nodes and invalidates transitive dependents", async () => {
  await withProject(async ({ project, discovered, cachePath }) => {
    const context = { project, invocationId: "fixed", invocationStartedAt: new Date("2025-01-01") };
    const base = discovered.nodes.find((node) => node.name === "base");
    const child = discovered.nodes.find((node) => node.name === "child");
    const other = discovered.nodes.find((node) => node.name === "other");
    child.dependsOn = [base.uniqueId];
    const initial = await preparePartialParseNodeCache(discovered, context);
    assert.deepEqual(initial.entries, {});
    await saveParsedNodeCache(discovered, initial, discovered.nodes);
    const reused = await preparePartialParseNodeCache(discovered, context);
    assert.equal(Object.keys(reused.entries).length, 3);
    base.rawCode = "select 3 as id";
    const changed = await preparePartialParseNodeCache(discovered, context);
    assert.deepEqual(Object.keys(changed.entries), [other.uniqueId]);

    const cache = await readPartialParseCache(cachePath);
    cache.nodes["model.cache_test.removed"] = { signature: "old", node: { ...other, uniqueId: "model.cache_test.removed" } };
    await writePartialParseCache(cachePath, cache);
    assert.deepEqual((await preparePartialParseNodeCache(discovered, context)).entries, {});
    assert.equal(getPartialParseContext({}), undefined);
    assert.equal(await preparePartialParseNodeCache({}, context), undefined);
    await saveParsedNodeCache({}, initial, []);
  });
});

test("tracks invocation-dependent SQL and macros in cache signatures", async () => {
  await withProject(async ({ project, discovered }) => {
    const node = { ...discovered.nodes[0], rawCode: "select '{{ invocation_id }}'" };
    const first = { project, invocationId: "first", invocationStartedAt: new Date("2025-01-01") };
    const second = { ...first, invocationId: "second" };
    assert.notEqual(partialParseNodeSignature(node, first), partialParseNodeSignature(node, second));
    assert.equal(partialParseReuseIsSafe(node, discovered), false);
    const ordinary = { ...node, rawCode: "select 1" };
    assert.equal(partialParseReuseIsSafe(ordinary, discovered), true);
    discovered.macroFiles.push({ absolutePath: "volatile.sql", source: "{{ run_started_at }}" });
    assert.equal(partialParseReuseIsSafe(ordinary, discovered), false);
  });
});

test("includes disabled model SQL when templates read the graph", async () => {
  await withProject(async ({ project, discovered }) => {
    const context = { project, invocationId: "fixed", invocationStartedAt: new Date("2025-01-01") };
    const disabled = { ...discovered.nodes[0], uniqueId: "model.cache_test.disabled", name: "disabled", rawCode: "select 1" };
    discovered.disabledNodes.push(disabled);
    const ordinary = partialParseNodeContextKey(discovered, context);
    disabled.rawCode = "select 2";
    assert.equal(partialParseNodeContextKey(discovered, context), ordinary);
    disabled.rawCode = "{{ graph.nodes | length }}";
    const graph = partialParseNodeContextKey(discovered, context);
    assert.notEqual(graph, ordinary);
    disabled.rawCode = "{{ graph.nodes | length }} select 3";
    assert.notEqual(partialParseNodeContextKey(discovered, context), graph);
  });
});
