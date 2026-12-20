import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stringify } from "yaml";
import {
  checkDbtVersionRequirements,
  configuredProjectDirectory,
  findProjectFile,
  loadProject,
  projectQuotingPolicyForAdapter,
  resolveProjectPath,
  validateDbtFlags,
  warnDeprecatedProjectConfig,
} from "../dist/config/project.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-project-config-"));
  const saved = new Map(
    ["DBT_ENGINE_PROJECT_DIR", "DBT_ENGINE_TARGET_PATH", "DBT_ENGINE_VERSION_CHECK", "DBT_PROJECT_TEST", "DBT_UNSET_PROJECT_TEST"].map((key) => [
      key,
      process.env[key],
    ]),
  );
  for (const key of saved.keys()) delete process.env[key];
  const write = (value) => writeFile(path.join(root, "dbt_project.yml"), typeof value === "string" ? value : stringify(value));
  const config = (extra = {}) => ({ name: "example", version: "1.0", "config-version": 2, ...extra });
  try {
    await run({ root, write, config });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

test("loads project settings, variables, quoting, dispatch and target overrides", () =>
  fixture(async ({ root, write, config }) => {
    process.env.DBT_PROJECT_TEST = "finance";
    await write(
      config({
        vars: { example: { region: "west" }, global: 4 },
        models: { example: { "+schema": "{{ env_var('DBT_PROJECT_TEST') }}", "+tags": ["{{ var('region') }}", "{{ var('global') | as_number }}"] } },
        quoting: { database: true, schema: "false", identifier: null },
        adapters: { snowflake: { quoting: { identifier: true } } },
        dispatch: [{ macro_namespace: " dbt ", search_order: [" example ", "dbt"] }],
        "target-path": "custom-target",
        "data-paths": ["data"],
      }),
    );
    const nested = path.join(root, "models", "nested");
    await mkdir(nested, { recursive: true });
    assert.equal(await findProjectFile(nested), path.join(root, "dbt_project.yml"));
    process.env.DBT_ENGINE_PROJECT_DIR = root;
    assert.equal(configuredProjectDirectory(), root);
    assert.equal(await findProjectFile(), path.join(root, "dbt_project.yml"));
    process.env.DBT_ENGINE_TARGET_PATH = "env-target";
    const project = await loadProject(undefined, { variables: { region: "east", global: 4 }, targetPath: "cli-target" });
    assert.equal(project.config.targetPath, "cli-target");
    assert.equal(project.config.modelConfig.example["+schema"], "finance");
    assert.deepEqual(project.config.modelConfig.example["+tags"], ["east", 4]);
    assert.deepEqual(project.config.usedEnvVars, ["DBT_PROJECT_TEST"]);
    assert.deepEqual(project.config.dispatch, [{ macroNamespace: "dbt", searchOrder: ["example", "dbt"] }]);
    assert.equal(projectQuotingPolicyForAdapter(project.config, "snowflake", "duckdb").identifier, true);
    assert.equal(projectQuotingPolicyForAdapter(project.config, "duckdb", "duckdb").database, true);
    assert.equal(projectQuotingPolicyForAdapter(project.config, "snowflake", "duckdb").database, null);
    assert.equal(resolveProjectPath(project, "models"), path.join(root, "models"));
    warnDeprecatedProjectConfig(project);
    warnDeprecatedProjectConfig(project);
  }));

test("validates project structure and variable sources", () =>
  fixture(async ({ root, write, config }) => {
    for (const extra of [
      { unexpected: true },
      { "config-version": 1 },
      { "model-paths": [1] },
      { profile: 2 },
      { "seed-paths": [], "data-paths": [] },
      { tests: {}, data_tests: {} },
      { "log-path": "elsewhere" },
      { "require-dbt-version": [] },
      { "require-dbt-version": "nonsense" },
      { quoting: { schema: 1 } },
      { adapters: { Bad: {} } },
      { dispatch: {} },
      { dispatch: [null] },
      { dispatch: [{ macro_namespace: "dbt", search_order: [] }] },
      { "query-comment": 3 },
      { "query-comment": { extra: true } },
      { "query-comment": { append: "yes" } },
    ]) {
      await write(config(extra));
      await assert.rejects(loadProject(root), { code: "INVALID_PROJECT_CONFIG" }, JSON.stringify(extra));
    }
    await write("name: [");
    await assert.rejects(loadProject(root), { code: "INVALID_PROJECT_YAML" });
    await write(config({ name: "Bad" }));
    await assert.rejects(loadProject(root), { code: "INVALID_PROJECT_NAME" });
    await write(config({ vars: { a: 1 } }));
    const vars = path.join(root, "vars.yml");
    await writeFile(vars, "vars: {b: 2}");
    await assert.rejects(loadProject(root), { code: "INVALID_PROJECT_CONFIG" });
    await write(config({ models: { example: { "+schema": "{{ var('b') }}" } } }));
    assert.equal((await loadProject(root)).config.modelConfig.example["+schema"], 2);
    await writeFile(vars, "vars: [");
    await assert.rejects(loadProject(root), { code: "INVALID_PROJECT_YAML" });
    await rm(vars);
    await mkdir(vars);
    await assert.rejects(loadProject(root), (error) => ["EISDIR", "EPERM", "EACCES"].includes(error.code));
  }));

test("requires a mapping at the root of the project file", () =>
  fixture(async ({ root, write }) => {
    for (const source of ["", "null\n", "example\n", "- example\n"]) {
      await write(source);
      await assert.rejects(loadProject(root), {
        code: "INVALID_PROJECT_CONFIG",
        filePath: path.join(root, "dbt_project.yml"),
        message: /must contain a YAML mapping/,
      });
    }
  }));

test("validates flag types and version check precedence", () =>
  fixture(async ({ root, write, config }) => {
    const types = { adapter_setting: "string" };
    validateDbtFlags({ debug: true, ai_provider: "local", printer_width: 80, indirect_selection: "buildable", adapter_setting: "x" }, "project", types);
    validateDbtFlags({ unknown: true }, "project", {}, true);
    validateDbtFlags({ introspect: true }, "settings", {}, false, { sourceName: "user_settings.yml", errorCode: "INVALID_USER_SETTINGS" });
    for (const flags of [
      { unknown: true },
      { debug: "yes" },
      { log_format: "bad" },
      { log_level: "bad" },
      { ai_provider: [1] },
      { printer_width: 1.5 },
      { indirect_selection: "bad" },
      { warn_error_options: [] },
    ])
      assert.throws(() => validateDbtFlags(flags, "project"), { code: "INVALID_PROJECT_CONFIG" });
    assert.throws(
      () =>
        validateDbtFlags({ use_v2_empty_sql_rewrite: true }, "settings", {}, false, { sourceName: "user_settings.yml", errorCode: "INVALID_USER_SETTINGS" }),
      { code: "INVALID_USER_SETTINGS" },
    );
    await write(config({ "require-dbt-version": ">=999.0.0" }));
    const project = await loadProject(root);
    const other = { ...project, root: path.join(root, "package") };
    assert.throws(() => checkDbtVersionRequirements([project, other]), { code: "DBT_VERSION_INCOMPATIBLE" });
    process.env.DBT_ENGINE_VERSION_CHECK = "false";
    checkDbtVersionRequirements([project, other]);
    assert.throws(() => checkDbtVersionRequirements([project, other], { versionCheck: true }), { code: "DBT_VERSION_INCOMPATIBLE" });
    process.env.DBT_ENGINE_VERSION_CHECK = "invalid";
    assert.throws(() => checkDbtVersionRequirements([project]), { code: "CLI_USAGE" });
    checkDbtVersionRequirements([project, other], { noVersionCheck: true });
  }));

test("applies version checks in CLI, environment, project, and user setting order", () =>
  fixture(async ({ root, write, config }) => {
    await write(config({ "require-dbt-version": ">=999.0.0", flags: { version_check: false } }));
    const project = await loadProject(root);
    const projects = [
      { ...project, config: { ...project.config, requireDbtVersion: undefined } },
      { ...project, root: path.join(root, "package") },
    ];
    const incompatible = (options) => assert.throws(() => checkDbtVersionRequirements(projects, options), { code: "DBT_VERSION_INCOMPATIBLE" });
    const accepted = (options) => assert.doesNotThrow(() => checkDbtVersionRequirements(projects, options));
    accepted({ userSettingsFlags: { version_check: true } });
    for (const value of ["1", "true", "YES", "on", "t", "y"]) {
      process.env.DBT_ENGINE_VERSION_CHECK = value;
      incompatible({});
      accepted({ versionCheck: false });
      accepted({ noVersionCheck: true });
    }
    for (const value of ["0", "false", "NO", "off", "f", "n"]) {
      process.env.DBT_ENGINE_VERSION_CHECK = value;
      accepted({ userSettingsFlags: { version_check: true } });
      incompatible({ versionCheck: true });
    }
    delete process.env.DBT_ENGINE_VERSION_CHECK;
    await write(config({ "require-dbt-version": ">=999.0.0" }));
    const withoutProjectFlag = await loadProject(root);
    const withoutFlag = [
      { ...withoutProjectFlag, config: { ...withoutProjectFlag.config, requireDbtVersion: undefined } },
      { ...withoutProjectFlag, root: path.join(root, "package") },
    ];
    assert.doesNotThrow(() => checkDbtVersionRequirements(withoutFlag, { userSettingsFlags: { version_check: false } }));
    assert.throws(() => checkDbtVersionRequirements(withoutFlag, { userSettingsFlags: { version_check: true } }), {
      code: "DBT_VERSION_INCOMPATIBLE",
    });
  }));

test("renders project variables, environment defaults, and typed filters", () =>
  fixture(async ({ root, write, config }) => {
    process.env.DBT_PROJECT_TEST = "north";
    await writeFile(path.join(root, "vars.yml"), stringify({ vars: { example: { region: "scoped" }, shared: "global" } }));
    await write(
      config({
        models: {
          example: {
            "+meta": {
              region: "{{ var('region') }}",
              shared: "{{ var('shared') }}",
              fallback: "{{ var('absent', default='fallback') }}",
              present: "{{ var.has_var('region') }}",
              absent: "{{ var.has_var('missing') }}",
              env: "{{ env_var('DBT_PROJECT_TEST') }}",
              env_default: "{{ env_var('DBT_UNSET_PROJECT_TEST', default='local') }}",
              boolean: "{{ 'False' | as_bool }}",
              number: "{{ '42' | as_number }}",
              native: "{{ '[1, 2]' | as_native }}",
              target: "{{ target.schema }}",
            },
          },
        },
      }),
    );
    const project = await loadProject(root, { variables: { region: "cli" }, target: { schema: "analytics" } });
    assert.deepEqual(project.config.modelConfig.example["+meta"], {
      region: "cli",
      shared: "global",
      fallback: "fallback",
      present: true,
      absent: false,
      env: "north",
      env_default: "local",
      boolean: false,
      number: 42,
      native: [1, 2],
      target: "analytics",
    });
    assert.deepEqual(project.config.usedEnvVars.sort(), ["DBT_PROJECT_TEST", "DBT_UNSET_PROJECT_TEST"]);
  }));

test("renders nested resource settings while preserving unrendered project variables", () =>
  fixture(async ({ root, write, config }) => {
    await write(
      config({
        vars: { region: "west", deferred: "{{ var('missing') }}" },
        models: {
          example: {
            "+meta": { items: [null, false, 3, { region: "{{ var('region') }}", label: "region={{ var('region') }}" }] },
          },
        },
      }),
    );
    const project = await loadProject(root, { variables: { region: "west" } });
    assert.deepEqual(project.config.modelConfig.example["+meta"], { items: [null, false, 3, { region: "west", label: "region=west" }] });
    assert.equal(project.config.vars.deferred, "{{ var('missing') }}");
  }));

test("reports invalid project template inputs with their configuration path", () =>
  fixture(async ({ root, write, config }) => {
    for (const [expression, message] of [
      ["var('missing')", /Required var/],
      ["var(1)", /requires a string name/],
      ["var.has_var(1)", /requires a string name/],
      ["env_var(1)", /requires a string name/],
      ["env_var('DBT_ENV_SECRET_TEST')", /Secret environment variables/],
      ["env_var('DBT_UNSET_PROJECT_TEST')", /was not set/],
      ["'maybe' | as_bool", /to a boolean/],
      ["'bad' | as_number", /to a number/],
      ["target.schema", /requires a selected profile target/],
    ]) {
      await write(config({ models: { example: { "+schema": `{{ ${expression} }}` } } }));
      await assert.rejects(loadProject(root), (error) => message.test(error.message), expression);
    }
    await write(config({ models: { example: { "+schema": "{{ target.schema }}" } } }));
    const deferred = await loadProject(root, { deferTarget: true });
    assert.equal(deferred.config.modelConfig.example["+schema"], "__DBT_TARGET_schema__");
  }));

test("validates adapter flag schemas and query comment settings", () =>
  fixture(async ({ root, write, config }) => {
    const configPath = path.join(root, "dbt_project.yml");
    assert.doesNotThrow(() => validateDbtFlags({ custom_flag: true }, configPath, { custom_flag: "boolean" }));
    assert.throws(() => validateDbtFlags({ Bad: true }, configPath, { Bad: "boolean" }), { code: "INVALID_PROJECT_CONFIG" });
    assert.throws(() => validateDbtFlags({ custom_flag: true }, configPath, { custom_flag: "unknown" }), { code: "INVALID_PROJECT_CONFIG" });
    assert.doesNotThrow(() => validateDbtFlags({ future_flag: true }, configPath, {}, true));
    for (const extra of [
      { dispatch: [{ macro_namespace: "", search_order: ["dbt"] }] },
      { "query-comment": { comment: 42 } },
      { "query-comment": { "job-label": "yes" } },
      { models: { example: { "+schema": "{{ target | tojson }}" } } },
    ]) {
      await write(config(extra));
      await assert.rejects(loadProject(root), (error) => error.filePath === configPath, JSON.stringify(extra));
    }
    await write(config({ models: { example: { "+schema": "{{ target.schema }}" } } }));
    const project = await loadProject(root, { target: { schema: "sales" } });
    assert.equal(project.config.modelConfig.example["+schema"], "sales");
  }));

test("accepts single project paths and validates standalone variables", () =>
  fixture(async ({ root, write, config }) => {
    await write(config({ "model-paths": "models/core", "macro-paths": "macros/shared", "clean-targets": "build" }));
    const varsPath = path.join(root, "vars.yml");
    await writeFile(varsPath, "");
    const project = await loadProject(root);
    assert.deepEqual(project.config.modelPaths, ["models/core"]);
    assert.deepEqual(project.config.macroPaths, ["macros/shared"]);
    assert.deepEqual(project.config.cleanTargets, ["build"]);
    assert.deepEqual(project.config.vars, {});
    for (const source of ["[]", "hello", "vars: []", "vars: null"]) {
      await writeFile(varsPath, source);
      await assert.rejects(loadProject(root), { code: "INVALID_PROJECT_CONFIG" }, source);
    }
  }));

test("validates values against adapter-declared flag types", () => {
  const types = { custom_text: "string", custom_list: "string-list", custom_count: "integer", custom_options: "mapping" };
  assert.doesNotThrow(() => validateDbtFlags({ custom_text: "value", custom_list: ["a"], custom_count: 3, custom_options: {} }, "project", types));
  for (const flags of [{ custom_text: 3 }, { custom_list: ["a", 3] }, { custom_count: 1.5 }, { custom_options: [] }]) {
    assert.throws(() => validateDbtFlags(flags, "project", types), { code: "INVALID_PROJECT_CONFIG" });
  }
});
