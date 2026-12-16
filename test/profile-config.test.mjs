import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stringify } from "yaml";
import {
  adapterTypeForNode,
  loadProfile,
  profileForAdapterType,
  profileForNode,
  resolveProfilesDirectory,
  resolvePropagationTarget,
} from "../dist/config/profile.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-profile-config-"));
  const directory = path.join(root, "profiles");
  const project = { root, config: { name: "analytics", profile: "analytics" } };
  const keys = [
    "DBT_ENGINE_PROFILES_DIR",
    "DBT_ENGINE_PROFILE",
    "DBT_ENGINE_TARGET",
    "DBT_TARGET",
    "DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER",
    "DBT_ENV_SECRET_TEST",
    "DBT_PROFILE_TEST",
  ];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  await mkdir(directory);
  const write = (value) => writeFile(path.join(directory, "profiles.yml"), typeof value === "string" ? value : stringify(value));
  const load = (options = {}) => loadProfile(project, { profilesDirectory: directory, ...options });
  try {
    await run({ root, directory, project, write, load });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const profile = (target) => ({ analytics: { target: "dev", outputs: { dev: target } } });
const hasCode = (code) => (error) => error.code === code;

test("resolves profile directories, names and targets in precedence order", () =>
  fixture(async ({ root, directory, project, write, load }) => {
    await write({
      analytics: { target: "dev", outputs: { dev: { type: "duckdb" }, prod: { type: "duckdb", path: "prod.db" } } },
      other: { target: "dev", outputs: { dev: { type: "duckdb", path: ":memory:" } } },
    });
    assert.equal(await resolveProfilesDirectory(project), os.homedir() + "/.dbt");
    process.env.DBT_ENGINE_PROFILES_DIR = directory;
    assert.equal(await resolveProfilesDirectory(project), directory);
    assert.equal(await resolveProfilesDirectory(project, root), root);
    await writeFile(path.join(root, "profiles.yml"), "local: {}");
    delete process.env.DBT_ENGINE_PROFILES_DIR;
    assert.equal(await resolveProfilesDirectory(project), root);
    process.env.DBT_ENGINE_PROFILE = "other";
    process.env.DBT_TARGET = "prod";
    assert.equal((await load({ targetName: "dev" })).profileName, "other");
    process.env.DBT_ENGINE_TARGET = "dev";
    assert.equal((await load({ profileName: "analytics" })).targetName, "dev");
    const selected = await load({ profileName: "analytics", targetName: "prod", threads: 3 });
    assert.equal(selected.path, path.join(directory, "prod.db"));
    assert.equal(selected.database, "prod");
    assert.equal(selected.threads, 3);
    assert.equal(selected.schema, "main");
    assert.equal(selected.allowClones, true);
    await assert.rejects(load({ profileName: "missing" }), hasCode("PROFILE_NOT_FOUND"));
    await assert.rejects(load({ profileName: "analytics", targetName: "missing" }), hasCode("PROFILE_TARGET_NOT_FOUND"));
    await assert.rejects(loadProfile(project, { profilesDirectory: path.join(root, "missing") }), hasCode("PROFILES_NOT_FOUND"));
  }));

test("renders typed profile values and secrets with Jinja", () =>
  fixture(async ({ write, load }) => {
    process.env.DBT_ENV_SECRET_TEST = "a secret with : and spaces";
    process.env.DBT_PROFILE_TEST = "warehouse";
    await write(
      profile({
        type: "duckdb",
        path: "{{ env_var('DBT_PROFILE_TEST') }}.db",
        threads: "{{ var('workers', 2) | as_number }}",
        allow_clones: "{{ 'False' | as_bool }}",
        password: "{{ env_var('DBT_ENV_SECRET_TEST') }}",
        options: ["{{ var('data') | as_native }}", "{{ true | as_text }}", "{{ {'a': 1} | tojson }}"],
      }),
    );
    const result = await load({ variables: { workers: 4, data: "[1, 2]" } });
    assert.equal(result.threads, 4);
    assert.equal(result.allowClones, false);
    assert.equal(result.target.password, process.env.DBT_ENV_SECRET_TEST);
    assert.deepEqual(result.target.options, [[1, 2], "True", '{"a": 1}']);
    assert.equal(result.database, "warehouse");
    for (const [value, code] of [
      ["{{ env_var('DBT_MISSING_TEST') }}", "INVALID_PROFILE"],
      ["{{ var('missing') }}", "INVALID_PROFILE"],
      ["{{ 'oops' | as_bool }}", "INVALID_PROFILE"],
      ["{{ 'oops' | as_number }}", "INVALID_PROFILE"],
      ["{{ env_var(3) }}", "INVALID_PROFILE"],
      ["{{ var(3) }}", "INVALID_PROFILE"],
    ]) {
      await write(profile({ type: "duckdb", path: value }));
      await assert.rejects(load(), hasCode(code));
    }
  }));

test("resolves DuckDB paths and database names", () =>
  fixture(async ({ directory, write, load }) => {
    for (const [input, expectedPath, database] of [
      [undefined, undefined, "memory"],
      [":memory:", ":memory:", "memory"],
      ["md:", "md:", "my_db"],
      ["md:analytics?token=test", "md:analytics?token=test", "analytics"],
      ["s3://bucket/warehouse.db", "s3://bucket/warehouse.db", "warehouse"],
      ["~/warehouse.db", path.join(os.homedir(), "warehouse.db"), "warehouse"],
      [String.raw`C:\warehouse\data.duckdb`, String.raw`C:\warehouse\data.duckdb`, "data"],
      ["md://[", "md://[", "["],
      ["/", "/", "memory"],
      ["nested/data.duckdb", path.join(directory, "nested/data.duckdb"), "data"],
    ]) {
      await write(profile({ type: "duckdb", ...(input === undefined ? {} : { path: input }) }));
      const result = await load();
      assert.equal(result.path, expectedPath);
      assert.equal(result.database, database);
    }
    await write(profile({ type: "duckdb", path: 12 }));
    await assert.rejects(load(), hasCode("INVALID_PROFILE"));
  }));

test("renders profile keyword defaults and uses warehouse schema fallbacks", () =>
  fixture(async ({ root, write, load }) => {
    await write(
      profile({
        type: "bigquery",
        dataset: "analytics",
        project: "billing-project",
        threads: "{{ var('workers', default=4) | as_number }}",
        path: "{{ env_var('DBT_PROFILE_OPTIONAL_PATH', default='fallback') }}",
        labels: [
          "{{ false | as_text }}",
          "{{ true | as_text }}",
          "{{ missing | as_text }}",
          "{{ none | as_text }}",
          "{{ 'plain text' | as_text }}",
          "{{ 7 | as_native }}",
          "{{ 'plain' | as_native }}",
        ],
      }),
    );
    const result = await load();
    assert.equal(result.schema, "analytics");
    assert.equal(result.database, "billing-project");
    assert.equal(result.threads, 4);
    assert.equal(result.path, path.join(root, "fallback"));
    assert.deepEqual(result.target.labels, ["False", "True", "", "None", "plain text", 7, "plain"]);
  }));

test("validates profile structure and global settings", () =>
  fixture(async ({ write, load }) => {
    await write("analytics: [\n");
    await assert.rejects(load(), hasCode("INVALID_PROFILE_YAML"));
    await write("analytics: {}\nanalytics: {}\n");
    await assert.rejects(load(), hasCode("INVALID_PROFILE_YAML"));
    for (const [definition, code] of [
      [{ analytics: [] }, "INVALID_PROFILE"],
      [{ analytics: { outputs: {} } }, "PROFILE_TARGET_NOT_FOUND"],
      [{ analytics: { target: "dev", outputs: [] } }, "INVALID_PROFILE"],
      [profile([]), "INVALID_PROFILE"],
      [profile({ type: "" }), "INVALID_PROFILE"],
      [profile({ type: "bad-type" }), "INVALID_PROFILE"],
      [profile({ type: "postgres" }), "INVALID_PROFILE"],
      [profile({ type: "duckdb", threads: -1 }), "INVALID_PROFILE"],
      [profile({ type: "duckdb", allow_clones: "yes" }), "INVALID_PROFILE"],
    ]) {
      await write(definition);
      await assert.rejects(load(), hasCode(code));
    }
    for (const config of [
      { partial_parse: "yes" },
      { static_parser: 1 },
      { debug: 1 },
      { log_path: 1 },
      { log_format: "bad" },
      { log_format_file: "otel" },
      { log_level: "bad" },
      { log_level_file: "bad" },
    ]) {
      await write({ analytics: { ...profile({ type: "duckdb" }).analytics, config } });
      await assert.rejects(load(), hasCode("INVALID_PROFILE"));
    }
    const config = {
      partial_parse: true,
      static_parser: false,
      debug: true,
      log_format: "otel",
      log_format_file: "json",
      log_level: "warn",
      log_level_file: "none",
    };
    await write({ analytics: { ...profile({ type: "duckdb" }).analytics, config } });
    assert.deepEqual((await load()).globalConfig, config);
  }));

test("selects and validates experimental adapter connections and propagation", () =>
  fixture(async ({ write, load }) => {
    const connections = [
      { type: "snowflake", name: "primary", default: true, schema: "analytics", database: "warehouse" },
      { type: "lakecompute", name: "lake" },
      { type: "databricks", name: "delta", schema: "analytics", catalog: "lake" },
    ];
    await write(profile(connections));
    await assert.rejects(load(), hasCode("MULTI_ADAPTER_EXPERIMENTAL"));
    process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = "true";
    const result = await load();
    assert.equal(result.adapterType, "snowflake");
    const lake = profileForAdapterType(result, " LakeCompute ");
    assert.equal(lake.database, "warehouse");
    assert.equal(lake.schema, "analytics");
    assert.equal(profileForNode(result, { config: { adapter: "databricks" } }).database, "lake");
    assert.equal(adapterTypeForNode({}, result), "snowflake");
    assert.equal(profileForNode(result, {}), result);
    assert.throws(() => profileForAdapterType(result, "unknown"), hasCode("ADAPTER_NOT_IN_PROFILE"));
    for (const adapter of [12, "", "bad-type"]) assert.throws(() => adapterTypeForNode({ config: { adapter } }, result), hasCode("INVALID_ADAPTER_TYPE"));
    assert.equal(resolvePropagationTarget(result, "snowflake", {}), undefined);
    assert.equal(resolvePropagationTarget(result, "lakecompute", {}), "snowflake");
    assert.equal(resolvePropagationTarget(result, "lakecompute", { propagate: [" Databricks "] }), "databricks");
    assert.equal(resolvePropagationTarget(result, "lakecompute", {}, true), "snowflake");
    for (const propagate of ["snowflake", [""], [1], ["snowflake", "databricks"], ["unknown"], ["bigquery"]]) {
      assert.throws(
        () => resolvePropagationTarget(result, "lakecompute", { propagate }),
        (error) => ["INVALID_PROPAGATION_TARGET", "ADAPTER_NOT_IN_PROFILE"].includes(error.code),
      );
    }
    assert.throws(() => resolvePropagationTarget(result, "lakecompute", { propagate: ["databricks"] }, true), hasCode("INVALID_PROPAGATION_TARGET"));
    for (const target of [
      [
        { type: "duckdb", default: true },
        { type: "duckdb", default: true },
      ],
      [{ type: "duckdb" }, { type: "postgres", schema: "public" }],
      [
        { type: "duckdb", name: "same" },
        { type: "duckdb", name: "same" },
      ],
      [{ type: "duckdb", default: "yes" }],
      [{ type: "duckdb", name: "" }],
    ]) {
      await write(profile(target));
      await assert.rejects(load(), hasCode("INVALID_PROFILE"));
    }
  }));

test("inherits the primary connection for a Lake Compute profile extension", () =>
  fixture(async ({ write, load }) => {
    process.env.DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER = "true";
    await write(profile({ type: "snowflake", database: "warehouse", schema: "analytics", lakecompute: { catalog: "lake" } }));
    const selected = await load();
    const lake = profileForAdapterType(selected, "lakecompute");
    assert.equal(lake.database, "lake");
    assert.equal(lake.schema, "analytics");
    assert.equal(resolvePropagationTarget(selected, "lakecompute", {}), "snowflake");
    await write(
      profile([
        { type: "snowflake", name: "primary", default: true, database: "first", schema: "main" },
        { type: "snowflake", name: "secondary", database: "second", schema: "other" },
        { type: "lakecompute", name: "lake" },
      ]),
    );
    const multiple = await load();
    assert.equal(multiple.adapters.snowflake.connections.length, 2);
    assert.equal(profileForAdapterType(multiple, "snowflake").database, "first");
    assert.equal(profileForAdapterType(multiple, "lakecompute").database, "first");
  }));

test("validates propagation against the default adapter and catalog requirements", () => {
  const profile = (defaultAdapterType, types) => ({
    defaultAdapterType,
    adapterType: defaultAdapterType,
    targetName: "dev",
    adapters: Object.fromEntries(types.map((type) => [type, {}])),
  });
  const bigquery = profile("bigquery", ["bigquery", "lakecompute", "snowflake", "databricks"]);
  const snowflake = profile("snowflake", ["snowflake", "lakecompute", "databricks", "bigquery"]);
  assert.equal(resolvePropagationTarget(bigquery, "lakecompute", {}), "bigquery");
  assert.equal(resolvePropagationTarget(bigquery, "lakecompute", { propagate: ["bigquery"] }), "bigquery");
  assert.throws(() => resolvePropagationTarget(bigquery, "lakecompute", {}, true), hasCode("INVALID_PROPAGATION_TARGET"));
  assert.throws(() => resolvePropagationTarget(bigquery, "lakecompute", { propagate: ["snowflake"] }), hasCode("INVALID_PROPAGATION_TARGET"));
  assert.throws(() => resolvePropagationTarget(snowflake, "lakecompute", { propagate: ["bigquery"] }), hasCode("INVALID_PROPAGATION_TARGET"));
  assert.throws(() => resolvePropagationTarget(snowflake, "lakecompute", { propagate: ["databricks"] }, true), hasCode("INVALID_PROPAGATION_TARGET"));
  assert.throws(() => resolvePropagationTarget(profile("duckdb", ["duckdb", "lakecompute"]), "lakecompute", {}, true), hasCode("INVALID_PROPAGATION_TARGET"));
  assert.equal(resolvePropagationTarget(profile("duckdb", ["duckdb", "lakecompute"]), "lakecompute", {}), undefined);
  assert.equal(resolvePropagationTarget({ adapterType: "snowflake", adapters: { snowflake: {} } }, "lakecompute", {}), undefined);
  assert.equal(resolvePropagationTarget(undefined, "lakecompute", {}), undefined);
});

test("renders and restores secrets inside native profile mappings and arrays", () =>
  fixture(async ({ write, load }) => {
    process.env.DBT_ENV_SECRET_TEST = "secret-value";
    await write(
      profile({
        type: "duckdb",
        path: ":memory:",
        options: {
          nested: ["{{ {'token': env_var('DBT_ENV_SECRET_TEST'), 'values': [env_var('DBT_ENV_SECRET_TEST')]} }}"],
        },
      }),
    );
    const result = await load();
    assert.deepEqual(result.target.options, { nested: [{ token: "secret-value", values: ["secret-value"] }] });
  }));
