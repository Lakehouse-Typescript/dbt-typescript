import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createZstdCompress } from "node:zlib";
import { DBT_CDN_ADBC_CHECKSUMS, DBT_CDN_ADBC_DRIVERS } from "../dist/adapter/adbc/driver-catalog.js";
import { DBT_CDN_ADBC_DRIVER_NAMES, installDbtCdnAdbcDriver, resolveDbtCdnAdbcDriverForAdapter } from "../dist/adapter/adbc/driver-installer.js";
import { FeatureFlagSnapshot, currentFeatureFlags, resolveFeatureFlag, withFeatureFlagSnapshot } from "../dist/config/feature-flags.js";
import { loadUserSettingsFlags } from "../dist/config/user-settings.js";
import { DbtColumn, DbtEventTimeRelation, DbtRelation, expandedColumnType } from "../dist/core/relation.js";
import { macroDependenciesFor, adapterDispatchPrefixes, adapterTypeForStateRecord } from "../dist/project/macro-dependencies.js";
import { selectRefCandidates } from "../dist/project/ref-resolution.js";
import { applyResourceLakeFormationTags } from "../dist/project/lakeformation.js";
import { readProjectGitMetadata } from "../dist/project/git-metadata.js";

const execFile = promisify(execFileCallback);

async function withTemporaryDirectory(prefix, run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function withHome(home, run) {
  const original = process.env.HOME;
  process.env.HOME = home;
  try {
    return await run();
  } finally {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function zstdCompress(value) {
  return await new Promise((resolve, reject) => {
    const compressor = createZstdCompress();
    const chunks = [];
    compressor.on("data", (chunk) => chunks.push(chunk));
    compressor.once("error", reject);
    compressor.once("end", () => resolve(Buffer.concat(chunks)));
    compressor.end(value);
  });
}

test("loads user settings flags and reports malformed, unknown, and mistyped settings", async () => {
  await withTemporaryDirectory("dbt-user-settings-", async (home) => {
    await withHome(home, async () => {
      assert.deepEqual(await loadUserSettingsFlags(), {});
      const settingsPath = path.join(home, ".dbt", "user_settings.yml");
      await mkdir(path.dirname(settingsPath), { recursive: true });

      await writeFile(settingsPath, "{}\n");
      assert.deepEqual(await loadUserSettingsFlags(), {});
      await writeFile(settingsPath, "\n");
      assert.deepEqual(await loadUserSettingsFlags(), {});
      await writeFile(
        settingsPath,
        "flags:\n  introspect: true\n  log_format: otel\n  ai_provider: openai\n  require_ref_searches_node_package_before_root: false\n",
      );
      assert.deepEqual(await loadUserSettingsFlags(), {
        introspect: true,
        log_format: "otel",
        ai_provider: "openai",
        require_ref_searches_node_package_before_root: false,
      });

      const invalidSettings = [
        ["flags: []\n", "INVALID_USER_SETTINGS"],
        ["unexpected: true\n", "INVALID_USER_SETTINGS"],
        ["flags:\n  unknown_flag: true\n", "INVALID_USER_SETTINGS"],
        ["flags:\n  introspect: no\n", "INVALID_USER_SETTINGS"],
        ["flags:\n  use_v2_empty_sql_rewrite: true\n", "INVALID_USER_SETTINGS"],
        ["flags:\n  log_format: compact\n", "INVALID_USER_SETTINGS"],
        ["flags:\n  introspect: true\n  introspect: false\n", "INVALID_USER_SETTINGS"],
        ["[unclosed\n", "INVALID_USER_SETTINGS"],
        ["- list\n", "INVALID_USER_SETTINGS"],
      ];
      for (const [source, code] of invalidSettings) {
        await writeFile(settingsPath, source);
        await assert.rejects(loadUserSettingsFlags(), (error) => error.code === code && error.filePath === settingsPath, source);
      }
      await rm(settingsPath);
      await mkdir(settingsPath);
      await assert.rejects(loadUserSettingsFlags(), (error) => error.code === "EISDIR");
    });
  });
});

test("resolves feature flags by precedence and keeps async snapshots isolated", async () => {
  const snapshot = new FeatureFlagSnapshot(
    ["git-deps-fast-path=off", "require_ref_searches_node_package_before_root=on", "latest_version_pointer_enabled_by_default=false"],
    { git_deps_fast_path: true, require_ref_searches_node_package_before_root: false },
    {
      DBT_ENGINE_FEATURES: "git_deps_fast_path=true,latest-version-pointer-enabled-by-default=1",
      DBT_DEPS_GIT_FAST_PATH: "false",
      DBT_ENGINE_REQUIRE_REF_SEARCHES_NODE_PACKAGE_BEFORE_ROOT: "false",
      DBT_LATEST_VERSION_POINTER_ENABLED_BY_DEFAULT: "false",
    },
  );
  assert.equal(snapshot.resolve("git_deps_fast_path"), false);
  assert.equal(snapshot.resolve("require_ref_searches_node_package_before_root"), true);
  assert.equal(snapshot.resolve("latest_version_pointer_enabled_by_default"), false);

  const environmentWins = new FeatureFlagSnapshot(
    [],
    { git_deps_fast_path: true },
    { DBT_ENGINE_FEATURES: "git_deps_fast_path=yes", DBT_DEPS_GIT_FAST_PATH: "false" },
  );
  assert.equal(environmentWins.resolve("git_deps_fast_path"), true);
  assert.equal(new FeatureFlagSnapshot([], {}, { DBT_DEPS_GIT_FAST_PATH: "false" }).resolve("git_deps_fast_path"), false);
  assert.equal(
    new FeatureFlagSnapshot([], { require_ref_searches_node_package_before_root: false }, {}).resolve("require_ref_searches_node_package_before_root"),
    false,
  );
  assert.equal(new FeatureFlagSnapshot([], { git_deps_fast_path: true }, {}).resolve("git_deps_fast_path"), true);
  assert.equal(new FeatureFlagSnapshot([], {}, {}).resolve("latest_version_pointer_enabled_by_default"), true);

  const warnings = new FeatureFlagSnapshot(
    ["=on", "unknown=true", "git_deps_fast_path=maybe", "git_deps_fast_path=1", "git_deps_fast_path=0"],
    {},
    { DBT_ENGINE_FEATURES: "bad=perhaps,,=yes" },
  );
  assert.equal(warnings.resolve("git_deps_fast_path"), false);
  assert.equal(warnings.warnings.length, 5);

  const ambient = currentFeatureFlags();
  assert.equal(ambient instanceof FeatureFlagSnapshot, true);
  assert.equal(resolveFeatureFlag("git_deps_fast_path"), ambient.resolve("git_deps_fast_path"));
  assert.deepEqual(
    await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=on"]), async () => ({
      enabled: resolveFeatureFlag("git_deps_fast_path"),
      result: await Promise.resolve("ok"),
    })),
    { enabled: true, result: "ok" },
  );
  assert.equal(resolveFeatureFlag("git_deps_fast_path"), ambient.resolve("git_deps_fast_path"));

  assert.equal(new FeatureFlagSnapshot(["git_deps_fast_path"], {}, {}).resolve("git_deps_fast_path"), true);
});

test("orders reference candidates by the project feature flag", () => {
  const candidates = [{ packageName: "node-package" }, { packageName: "root" }, { packageName: "other" }];
  const project = { config: { name: "root", raw: { flags: { require_ref_searches_node_package_before_root: false } } } };
  assert.deepEqual(selectRefCandidates(candidates, project, "node-package"), [{ packageName: "root" }]);
  assert.deepEqual(selectRefCandidates(candidates, project, "node-package", "other"), [{ packageName: "other" }]);
  assert.deepEqual(selectRefCandidates([{ packageName: "other" }], project, "node-package"), [{ packageName: "other" }]);
});

test("resolves adapter macro dispatch chains and declared macro dependencies", () => {
  assert.deepEqual(adapterDispatchPrefixes("  Databricks "), ["databricks", "spark", "default"]);
  assert.deepEqual(adapterDispatchPrefixes("redshift"), ["redshift", "postgres", "default"]);
  assert.deepEqual(adapterDispatchPrefixes("custom"), ["custom", "default"]);
  assert.deepEqual(adapterDispatchPrefixes(""), ["default"]);
  assert.equal(adapterTypeForStateRecord({ adapter: "  SNOWFLAKE " }, "duckdb"), "snowflake");
  assert.equal(adapterTypeForStateRecord({ config: { adapter: " POSTGRES " } }, "duckdb"), "postgres");
  assert.equal(adapterTypeForStateRecord({ adapter: 4, config: { adapter: "" } }, "duckdb"), "duckdb");

  const macros = {
    "macro.root.spark__create_table": { name: "spark__create_table", package_name: "root" },
    "macro.other.databricks__create_table": { name: "databricks__create_table", package_name: "other" },
    "macro.root.default__post_hook": { name: "default__post_hook", package_name: "root" },
    "macro.dbt.default__materialization": { name: "default__materialization", package_name: "dbt" },
    "macro.root.ordinary": { name: "ordinary", package_name: "root" },
    "macro.vendor.spark__special": { name: "spark__special", package_name: "vendor" },
  };
  const record = {
    depends_on: { macros: ["macro.declared", 2, null] },
    macro_sql: [
      "{{ adapter.dispatch('create_table')() }}",
      '{{ adapter.dispatch("post_hook")() }}',
      "{{ adapter.dispatch('materialization', 'dbt')() }}",
      "{{ adapter.dispatch('special', macro_namespace='custom')() }}",
      "{{ adapter.dispatch('ordinary')() }}",
      "{{ adapter.dispatch('absent', 'missing')() }}",
      "-- adapter.dispatch('ignored')()",
    ].join("\n"),
  };
  assert.deepEqual(
    macroDependenciesFor(record, macros, {
      adapterType: "databricks",
      rootPackageName: "root",
      dispatch: [{ macroNamespace: "custom", searchOrder: ["vendor", "root"] }],
    }),
    new Set([
      "macro.declared",
      "macro.other.databricks__create_table",
      "macro.root.default__post_hook",
      "macro.dbt.default__materialization",
      "macro.vendor.spark__special",
      "macro.root.ordinary",
    ]),
  );

  assert.deepEqual(
    macroDependenciesFor({ raw_code: "{{ adapter.dispatch('create_table')() }}" }, macros, {
      adapterType: "databricks",
      rootPackageName: "root",
    }),
    new Set(["macro.other.databricks__create_table"]),
  );
  assert.deepEqual(macroDependenciesFor({ macro_sql: "no dispatch here" }, macros, { adapterType: "snowflake", rootPackageName: "root" }), new Set());
});

test("applies Athena Lake Formation tags only when supported and configured", async () => {
  const node = {
    name: "orders",
    resourceType: "model",
    originalFilePath: "models/orders.sql",
    config: { lf_tags_config: { owner: "analytics" }, lfTagsConfig: { legacy: true } },
  };
  const relation = { database: "warehouse", schema: "analytics", identifier: "orders" };
  await applyResourceLakeFormationTags({ adapter: { type: "duckdb" }, node, relation });
  await applyResourceLakeFormationTags({ adapter: { type: "athena" }, node: { ...node, config: {} }, relation });
  await assert.rejects(
    applyResourceLakeFormationTags({ adapter: { type: "athena" }, node, relation }),
    (error) => error.code === "UNSUPPORTED_LF_TAGS" && error.filePath === node.originalFilePath,
  );
  let applied;
  await applyResourceLakeFormationTags({
    adapter: {
      type: "athena",
      async applyResourceLakeFormationTags(input) {
        applied = input;
      },
    },
    node,
    relation,
  });
  assert.deepEqual(applied, { relation, config: node.config.lf_tags_config, filePath: node.originalFilePath });
  await applyResourceLakeFormationTags({
    adapter: {
      type: "athena",
      async applyResourceLakeFormationTags(input) {
        applied = input;
      },
    },
    node: { ...node, config: { lfTagsConfig: { owner: "legacy" } } },
    relation,
  });
  assert.equal(applied.config.owner, "legacy");
});

test("renders dbt relations, type predicates, event windows, and column widening", () => {
  const relation = new DbtRelation({ database: "warehouse", schema: "analytics", identifier: "orders" }, { type: "table" });
  assert.equal(relation.render(), '"warehouse"."analytics"."orders"');
  assert.equal(relation.toString(), relation.render());
  assert.deepEqual(relation.path, { database: "warehouse", schema: "analytics", identifier: "orders" });
  assert.equal(relation.is_table, true);
  assert.equal(relation.is_view, false);
  assert.equal(relation.matches({ name: "orders", schema: "analytics" }), true);
  assert.equal(relation.matches({ identifier: "orders", database: "warehouse", schema: "analytics" }), true);
  assert.equal(relation.matches({ identifier: "orders", database: "warehouse" }), true);
  assert.equal(relation.matches({ identifier: "orders", database: null }), false);
  assert.equal(relation.matches({ identifier: "orders", schema: "elsewhere" }), false);
  assert.equal(relation.matches({ identifier: "orders" }), true);
  assert.equal(relation.matches({ table: "other" }), false);
  assert.equal(relation.matches(null), false);
  assert.equal(relation.matches({}), false);

  const limited = new DbtRelation(
    { identifier: "orders" },
    { type: "materialized view", limit: 0, emptyAliasMarker: "limited", quotePolicy: { identifier: false } },
  );
  assert.equal(limited.is_materialized_view, true);
  assert.equal(limited.render(), "(SELECT * FROM orders WHERE FALSE LIMIT 0) AS limited");
  assert.throws(() => limited.render_limited(-1), RangeError);
  assert.throws(() => limited.render_limited(1.5), RangeError);

  const rendered = new DbtRelation({ database: "db", schema: "s", identifier: "t" }, { renderedName: "CUSTOM_RELATION" });
  assert.equal(rendered.render(), "CUSTOM_RELATION");
  assert.equal(rendered.include(), "CUSTOM_RELATION");
  assert.equal(rendered.include({ schema: false }), '"db"."t"');
  assert.equal(rendered.include({ database: false, schema: false }), '"t"');
  assert.equal(rendered.include({ database: false, schema: false, identifier: false }), "");

  const incorporated = new DbtRelation(
    { database: "db", schema: "s", identifier: "t" },
    { type: "table", limit: 2, emptyAliasMarker: "limited", emptyRelationMarker: "EMPTY" },
  ).incorporate({ path: { database: null, identifier: "next" }, type: "view", include_policy: { schema: false } });
  assert.deepEqual(incorporated.path, { schema: "s", identifier: "next" });
  assert.equal(incorporated.type, "view");
  assert.equal(incorporated.toString(), "EMPTY");
  assert.equal(incorporated.render(), '(SELECT * FROM "next" LIMIT 2) AS limited');
  assert.equal(incorporated.include({ schema: true, identifier: false }), '(SELECT * FROM "s" LIMIT 2) AS limited');
  assert.equal(new DbtRelation({ identifier: 'quoted"name' }).render(), '"quoted""name"');
  assert.equal(new DbtRelation({ identifier: "t" }).render_limited(1, "t"), "(SELECT * FROM t LIMIT 1)");
  assert.equal(new DbtRelation({ identifier: "t" }).render_limited(), '(SELECT * FROM "t" WHERE FALSE LIMIT 0)');

  const adapter = {
    type: "postgres",
    quote(identifier) {
      return `"${identifier.replaceAll('"', '\\"')}"`;
    },
    renderRelation(parts) {
      return [parts.database, parts.schema, parts.identifier].filter(Boolean).join("::");
    },
  };
  const adapted = new DbtRelation({ database: "db", schema: "s", identifier: "t" }, { adapter, limit: 5 });
  assert.equal(adapted.render(), "(SELECT * FROM db::s::t LIMIT 5) AS __dbt_limit_subq");
  assert.equal(adapted.render_limited(2, "custom"), "(SELECT * FROM custom LIMIT 2) AS __dbt_limit_subq");
  assert.equal(adapted.incorporate({ path: { identifier: "next" } }).render(), "(SELECT * FROM db::s::next LIMIT 5) AS __dbt_limit_subq");
  assert.equal(
    new DbtRelation({ database: "db", identifier: "t" }, { adapter: { type: "duckdb", quote: () => undefined }, quotePolicy: { identifier: false } }).render(),
    '"db".t',
  );
  assert.equal(new DbtRelation({ identifier: "t" }, { type: "cte" }).is_cte, true);
  assert.equal(new DbtRelation({ identifier: "t" }, { type: "table_function" }).is_view, true);
  assert.equal(new DbtRelation({ identifier: "t" }, { type: "metric view" }).is_metric_view, true);
  assert.equal(new DbtRelation({ identifier: "t" }, { type: "dictionary" }).is_dictionary, true);
  assert.equal(new DbtRelation({ identifier: "t" }, { type: "streaming table" }).is_table, true);
  assert.equal(new DbtRelation({ identifier: "t" }, { type: "dynamic_table" }).is_dynamic_table, true);
  assert.equal(new DbtRelation({ identifier: "t" }, { type: "interactive_table" }).is_interactive_table, true);

  const replaced = relation.replace_path({ database: null, schema: null, identifier: "customers" });
  assert.deepEqual(replaced.path, { identifier: "customers" });
  assert.equal(replaced.type, "table");
  assert.equal(relation.incorporate({ type: "view" }).is_view, true);
  assert.equal(new DbtRelation({ identifier: "t" }, { emptyRelationMarker: "EMPTY" }).toString(), "EMPTY");
  assert.equal(new DbtRelation({ identifier: "t" }, { emptyAliasMarker: "alias" }).render_limited(2), '(SELECT * FROM "t" LIMIT 2) AS alias');

  const noWindow = new DbtEventTimeRelation({ identifier: "orders" }, {}, "created_at", [], (name) => `q_${name}`);
  assert.equal(noWindow.toString(), '"orders"');
  const windowed = new DbtEventTimeRelation(
    { identifier: "orders" },
    { emptyAliasMarker: "window" },
    "created_at",
    [
      { eventTimeStart: "2026-01-01T00:00:00'Z", eventTimeEnd: "2026-02-01T00:00:00'Z" },
      { eventTimeStart: "2026-03-01", eventTimeEnd: "2026-04-01" },
    ],
    (name) => `[${name}]`,
  );
  assert.equal(
    windowed.toString(),
    "(select * from \"orders\" where [created_at] >= '2026-01-01T00:00:00''Z' and [created_at] < '2026-02-01T00:00:00''Z' and [created_at] >= '2026-03-01' and [created_at] < '2026-04-01') AS window",
  );
  assert.equal(new DbtEventTimeRelation({ identifier: "t" }, { emptyRelationMarker: "EMPTY" }, "time", [], (name) => name).toString(), "EMPTY");

  const column = new DbtColumn("Amount", "DECIMAL(12, 3)", (name) => `[${name}]`);
  assert.equal(column.column, "Amount");
  assert.equal(column.quoted, "[Amount]");
  assert.equal(column.dtype, "decimal");
  assert.equal(column.is_numeric(), true);
  assert.equal(column.is_number(), true);
  assert.equal(column.numeric_type(), "decimal(12,3)");
  assert.equal(new DbtColumn("name", "VARCHAR(50)").char_size, 50);
  assert.equal(new DbtColumn("name", "VARCHAR").string_type(), "varchar");
  assert.equal(new DbtColumn("name", "NVARCHAR(80)").string_type(), "nvarchar(80)");
  assert.equal(new DbtColumn("code", "UUID").is_string(), true);
  assert.equal(new DbtColumn("count", "BIGSERIAL").is_integer(), true);
  assert.equal(new DbtColumn("value", "DOUBLE PRECISION").is_float(), true);
  assert.equal(new DbtColumn("money", "MONEY").is_number(), true);
  assert.equal(new DbtColumn("value", "DECIMAL").numeric_type(), "decimal");
  assert.equal(new DbtColumn("value", "DECIMAL").numeric_type("decimal", 8), "decimal(8)");
  assert.equal(new DbtColumn("name", "TEXT").toString(), "name");
  assert.equal(new DbtColumn("unknown", "CUSTOM_TYPE").is_number(), false);
  assert.equal(expandedColumnType("VARCHAR", "VARCHAR(20)"), "VARCHAR");
  assert.equal(expandedColumnType("VARCHAR(80)", "VARCHAR(20)"), "varchar(80)");
  assert.equal(expandedColumnType("DECIMAL", "DECIMAL(10, 2)"), "DECIMAL");
  assert.equal(expandedColumnType("DECIMAL", "DECIMAL"), undefined);
  assert.equal(expandedColumnType("DECIMAL(12)", "DECIMAL"), undefined);
  assert.equal(expandedColumnType("DECIMAL(12, 2)", "DECIMAL(13, 3)"), undefined);
  assert.equal(expandedColumnType("DECIMAL(20, 4)", "DECIMAL(10, 2)"), "decimal(20,4)");
  assert.equal(expandedColumnType("INT", "VARCHAR(10)"), undefined);
});

test("uses cached dbt ADBC drivers and rejects failed downloads without leaving files", async () => {
  await withTemporaryDirectory("dbt-adbc-cache-", async (cache) => {
    const originalCache = process.env.XDG_CACHE_HOME;
    const originalFetch = globalThis.fetch;
    process.env.XDG_CACHE_HOME = cache;
    try {
      const driverName = "dbt";
      const driver = DBT_CDN_ADBC_DRIVERS[driverName];
      const platform = ["manylinux_2_17-linux-gnu", "manylinux_2_28-linux-gnu"].find((name) =>
        DBT_CDN_ADBC_CHECKSUMS.has(`${driver.backend}|${name}|${os.arch() === "x64" ? "x86_64" : "aarch64"}`),
      );
      const arch = os.arch() === "x64" ? "x86_64" : "aarch64";
      assert.ok(platform);
      const driverPath = path.join(cache, "com.getdbt", "adbc", `${arch}-${platform}`, `libadbc_driver_${driver.backend}-${driver.version}.so`);
      await mkdir(path.dirname(driverPath), { recursive: true });
      await writeFile(driverPath, "cached driver");
      assert.deepEqual(DBT_CDN_ADBC_DRIVER_NAMES.includes(driverName), true);
      assert.equal(await installDbtCdnAdbcDriver(driverName), driverPath);
      assert.deepEqual(await resolveDbtCdnAdbcDriverForAdapter("unknown"), undefined);
      assert.deepEqual(await resolveDbtCdnAdbcDriverForAdapter("lakecompute"), { driver: driverPath, entrypoint: "AdbcDriverDbtInit" });

      await rm(driverPath);
      globalThis.fetch = async () => new Response("unavailable", { status: 503 });
      await assert.rejects(installDbtCdnAdbcDriver(driverName), (error) => error.code === "ADBC_DRIVER_DOWNLOAD_FAILED");

      globalThis.fetch = async () => new Response(null, { status: 200 });
      await assert.rejects(installDbtCdnAdbcDriver(driverName), (error) => error.code === "ADBC_DRIVER_DOWNLOAD_FAILED");

      globalThis.fetch = async () => {
        throw new Error("offline");
      };
      await assert.rejects(installDbtCdnAdbcDriver(driverName), (error) => error.code === "ADBC_DRIVER_INSTALL_FAILED" && /offline/.test(error.message));
      assert.equal(await resolveDbtCdnAdbcDriverForAdapter("lakecompute").catch((error) => error.code), "ADBC_DRIVER_INSTALL_FAILED");

      const decompressed = Buffer.from("small test driver library");
      const compressed = await zstdCompress(decompressed);
      const checksumKey = `${driver.backend}|${platform}|${arch}`;
      const originalChecksum = DBT_CDN_ADBC_CHECKSUMS.get(checksumKey);
      assert.ok(originalChecksum);
      globalThis.fetch = async (url) => {
        assert.match(url, /^https:\/\/public\.cdn\.getdbt\.com\/fs\/adbc\/dbt\//);
        return new Response(compressed, { status: 200 });
      };
      try {
        DBT_CDN_ADBC_CHECKSUMS.set(checksumKey, { compressed: "0".repeat(64), decompressed: sha256(decompressed) });
        await assert.rejects(installDbtCdnAdbcDriver(driverName), (error) => error.code === "ADBC_DRIVER_CHECKSUM_MISMATCH");
        DBT_CDN_ADBC_CHECKSUMS.set(checksumKey, { compressed: sha256(compressed), decompressed: "1".repeat(64) });
        await assert.rejects(installDbtCdnAdbcDriver(driverName), (error) => error.code === "ADBC_DRIVER_CHECKSUM_MISMATCH");
        DBT_CDN_ADBC_CHECKSUMS.set(checksumKey, { compressed: sha256(compressed), decompressed: sha256(decompressed) });
        assert.equal(await installDbtCdnAdbcDriver(driverName), driverPath);
        assert.equal(await readFile(driverPath, "utf8"), "small test driver library");
      } finally {
        DBT_CDN_ADBC_CHECKSUMS.set(checksumKey, originalChecksum);
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = originalCache;
    }
  });
});

test("resolves cached ADBC artifacts across supported platforms and rejects missing artifacts", async () => {
  await withTemporaryDirectory("dbt-adbc-platforms-", async (home) => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const originalArch = os.arch;
    const originalHome = process.env.HOME;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    const originalXdgCache = process.env.XDG_CACHE_HOME;
    const checksumRows = [...DBT_CDN_ADBC_CHECKSUMS.entries()];
    const driverName = "bigquery";
    const driver = DBT_CDN_ADBC_DRIVERS[driverName];
    const arch = "x86_64";
    process.env.HOME = home;
    process.env.XDG_CACHE_HOME = "relative-cache";
    os.arch = () => "x64";

    const cacheDriver = async (platform, cacheRoot, suffix, prefix) => {
      const artifactPlatform = {
        linux: "manylinux_2_17-linux-gnu",
        darwin: "apple-darwin",
        win32: "pc-windows-msvc",
      }[platform];
      assert.ok(DBT_CDN_ADBC_CHECKSUMS.has(`${driver.backend}|${artifactPlatform}|${arch}`));
      Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
      const driverPath = path.join(
        cacheRoot,
        "com.getdbt",
        "adbc",
        `${arch}-${artifactPlatform}`,
        `${prefix}adbc_driver_${driver.backend}-${driver.version}${suffix}`,
      );
      await mkdir(path.dirname(driverPath), { recursive: true });
      await writeFile(driverPath, "cached");
      assert.equal(await installDbtCdnAdbcDriver(driverName), driverPath);
      assert.deepEqual(await resolveDbtCdnAdbcDriverForAdapter("bigquery"), { driver: driverPath });
    };

    try {
      const linuxCache = path.join(home, ".cache");
      await cacheDriver("linux", linuxCache, ".so", "lib");

      const darwinCache = path.join(home, "Library", "Caches");
      await cacheDriver("darwin", darwinCache, ".dylib", "lib");

      const windowsCache = path.join(home, "windows-local-app-data");
      process.env.LOCALAPPDATA = windowsCache;
      await cacheDriver("win32", windowsCache, ".dll", "");

      Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
      os.arch = () => "riscv64";
      await assert.rejects(installDbtCdnAdbcDriver(driverName), (error) => error.code === "ADBC_DRIVER_PLATFORM_UNSUPPORTED");

      os.arch = () => "x64";
      Object.defineProperty(process, "platform", { ...originalPlatform, value: "freebsd" });
      await assert.rejects(installDbtCdnAdbcDriver(driverName), (error) => error.code === "ADBC_DRIVER_PLATFORM_UNSUPPORTED");

      Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
      DBT_CDN_ADBC_CHECKSUMS.clear();
      await assert.rejects(installDbtCdnAdbcDriver(driverName), (error) => error.code === "ADBC_DRIVER_PLATFORM_UNSUPPORTED");
    } finally {
      DBT_CDN_ADBC_CHECKSUMS.clear();
      for (const [key, value] of checksumRows) DBT_CDN_ADBC_CHECKSUMS.set(key, value);
      Object.defineProperty(process, "platform", originalPlatform);
      os.arch = originalArch;
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = originalLocalAppData;
      if (originalXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = originalXdgCache;
    }
  });
});

test("reads project git metadata for working trees and detached or unavailable repositories", async () => {
  await withTemporaryDirectory("dbt-git-metadata-", async (root) => {
    assert.deepEqual(await readProjectGitMetadata(root), { gitSha: null, gitBranch: null, gitUncommittedChanges: null });

    await execFile("git", ["init", "--quiet", "-b", "main"], { cwd: root });
    await execFile("git", ["config", "user.email", "dbt-tests@example.test"], { cwd: root });
    await execFile("git", ["config", "user.name", "dbt test"], { cwd: root });
    const sourceFile = path.join(root, "model.sql");
    await writeFile(sourceFile, "select 1\n");
    await execFile("git", ["add", "model.sql"], { cwd: root });
    await execFile("git", ["commit", "--quiet", "-m", "initial"], { cwd: root });
    const clean = await readProjectGitMetadata(root);
    assert.match(clean.gitSha, /^[a-f0-9]{40}$/);
    assert.equal(clean.gitBranch, "main");
    assert.equal(clean.gitUncommittedChanges, false);

    await writeFile(sourceFile, "select 2\n");
    assert.equal((await readProjectGitMetadata(root)).gitUncommittedChanges, true);
    const { stdout: head } = await execFile("git", ["rev-parse", "HEAD"], { cwd: root });
    await execFile("git", ["checkout", "--quiet", "--detach", head.trim()], { cwd: root });
    const detached = await readProjectGitMetadata(root);
    assert.equal(detached.gitSha, head.trim());
    assert.equal(detached.gitBranch, null);
    assert.equal(detached.gitUncommittedChanges, true);
  });
});

test("reports unknown git status when the status process cannot run", async (t) => {
  await withTemporaryDirectory("dbt-git-status-", async (root) => {
    await execFile("git", ["init", "--quiet", "-b", "main"], { cwd: root });
    let mode = "throw";
    let killed = false;
    t.mock.method(childProcess, "spawn", () => {
      if (mode === "throw") throw new Error("cannot spawn");
      const child = new EventEmitter();
      child.kill = () => {
        killed = true;
      };
      child.stdout = mode === "no stdout" ? null : new EventEmitter();
      if (mode === "error") queueMicrotask(() => child.emit("error", new Error("status failed")));
      else if (mode === "exit") queueMicrotask(() => child.emit("close", 1));
      return child;
    });
    syncBuiltinESMExports();
    try {
      for (mode of ["throw", "no stdout", "error", "exit"]) {
        assert.equal((await readProjectGitMetadata(root)).gitUncommittedChanges, null, mode);
      }
      assert.equal(killed, true);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});
